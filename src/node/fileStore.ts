import { lstat, mkdir, open, readdir, readFile, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { StorageError, StorageFullError, StorageIoError, StorageKeyError, StorageUnavailableError } from "../errors.ts";
import { holds } from "../digest.ts";
import { writeAtomic } from "./atomic.ts";
import { retryBudget, whileBusy } from "./busy.ts";
import { isKey, isStampName, MAX_KEY_SEGMENTS, nextStamp } from "../keys.ts";
import { createGameStore, type AsideCopy, type GameStore, type StorageAdapter, type StoreOptions } from "../store.ts";

/**
 * A store in a folder, for a desktop shell's main process. A key is a file
 * (`autosave/one.sav` is `<folder>/autosave/one.sav`, holding exactly the
 * bytes written), its backup sits beside it as `<file>.bak`, and a copy set
 * aside as `<file>.unreadable-<ms>`.
 *
 * Every write is atomic (a temporary file beside the target, fsync, rename,
 * in `atomic.ts`), retried on Windows while a scanner holds the file,
 * then the folder is synced where the system allows it. A crash at any point
 * leaves each file with its old bytes or its new ones. The store never
 * follows a symbolic link or a junction inside its folder, and never writes
 * outside it.
 */

export interface FileStoreOptions extends StoreOptions {
  /** How long a Windows read or write keeps retrying a busy file, in ms: a
   *  finite number, 0 or more (2000 unless given; anything else rejects the
   *  open with a `TypeError`). */
  readonly busyRetryMs?: number;
}

const TEMP = /\.\d+$/;

function codeOf(error: unknown): string {
  return String((error as { code?: unknown } | null)?.code ?? "");
}

/** The store error for a file system error; never carries the path. */
export function fileError(error: unknown): StorageError {
  if (error instanceof StorageError) return error;
  switch (codeOf(error)) {
    case "ENOSPC":
    case "EDQUOT":
      return new StorageFullError();
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return new StorageUnavailableError();
    case "ENOTDIR":
    case "EISDIR":
    case "ELOOP":
    case "ENAMETOOLONG":
      return new StorageKeyError();
    default:
      return new StorageIoError();
  }
}

export class FileAdapter implements StorageAdapter {
  private readonly root: string;
  private readonly busyRetryMs: number;

  private constructor(root: string, busyRetryMs: number) {
    this.root = root;
    this.busyRetryMs = busyRetryMs;
  }

  /** Opens (and creates) the folder `dir`, and clears writes a crash left
   *  behind. The folder itself must be a real folder: a link or a junction
   *  there could hand one store another's files, so it is refused as
   *  unavailable. The folders above it may be links. A `busyRetryMs` that is
   *  not a finite number, 0 or more, is a `TypeError`. */
  static async open(dir: string, busyRetryMs?: number): Promise<FileAdapter> {
    const retryMs = retryBudget(busyRetryMs);
    try {
      const at = resolve(dir);
      const before = await lstat(at).catch(() => null);
      if (before?.isSymbolicLink()) throw new StorageUnavailableError();
      await mkdir(at, { recursive: true });
      const stat = await lstat(at);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new StorageUnavailableError();
      const adapter = new FileAdapter(join(await realpath(dirname(at)), basename(at)), retryMs);
      await adapter.clearTemps();
      return adapter;
    } catch (error) {
      throw fileError(error);
    }
  }

  /** The file for `key`, after checking no folder on the way, and not the
   *  file itself, is a link. */
  private async path(key: string, suffix = ""): Promise<string> {
    if (!isKey(key)) throw new StorageKeyError();
    const parts = key.split("/");
    let at = this.root;
    for (let i = 0; i < parts.length; i++) {
      at = join(at, parts.at(i) as string);
      const last = i === parts.length - 1;
      const stat = await lstat(last ? at + suffix : at).catch((error: unknown) => {
        if (codeOf(error) === "ENOENT") return null;
        throw error;
      });
      if (!stat) {
        if (last) break;
        continue;
      }
      if (stat.isSymbolicLink()) throw new StorageKeyError();
      if (last ? !stat.isFile() : !stat.isDirectory()) throw new StorageKeyError();
    }
    return at + suffix;
  }

  /** The file's bytes, or null when there is none; retried on Windows while
   *  the file is busy, as a write is. A view on the buffer read, which
   *  nothing else holds, so the bytes are not copied again. */
  private async readMaybe(file: string): Promise<Uint8Array | null> {
    try {
      const read = await whileBusy(() => readFile(file), this.busyRetryMs);
      return new Uint8Array(read.buffer, read.byteOffset, read.byteLength);
    } catch (error) {
      if (codeOf(error) === "ENOENT") return null;
      throw error;
    }
  }

  private async exists(file: string): Promise<boolean> {
    try {
      await lstat(file);
      return true;
    } catch (error) {
      if (codeOf(error) === "ENOENT") return false;
      throw error;
    }
  }

  /** An atomic write, retried while Windows reports the file busy. */
  private writeAtomic(file: string, bytes: Uint8Array): Promise<void> {
    return whileBusy(() => writeAtomic(file, bytes), this.busyRetryMs);
  }

  /** Syncs the folder holding `file`, so a rename survives a power cut. Not
   *  possible on Windows, which syncs a rename with the file itself. */
  private async syncFolder(file: string): Promise<void> {
    if (process.platform === "win32") return;
    const folder = file.slice(0, file.lastIndexOf(sep));
    const handle = await open(folder, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw fileError(error);
    }
  }

  get(key: string) {
    return this.guard(async () => this.readMaybe(await this.path(key)));
  }

  getBackup(key: string) {
    return this.guard(async () => this.readMaybe(await this.path(key, ".bak")));
  }

  put(key: string, bytes: Uint8Array, rotate: boolean, ifCurrent?: string) {
    return this.guard(async () => {
      const file = await this.path(key);
      await this.path(key, ".bak");
      await mkdir(file.slice(0, file.lastIndexOf(sep)), { recursive: true });
      if (rotate || ifCurrent !== undefined) {
        const before = await this.readMaybe(file);
        if (!holds(before, ifCurrent)) return false;
        if (rotate && before) await this.writeAtomic(file + ".bak", before);
      }
      await this.writeAtomic(file, bytes);
      await this.syncFolder(file);
      return true;
    });
  }

  /** Copies the current file aside, under a stamp no other copy has. */
  private async copyAside(key: string, file: string, at: number): Promise<void> {
    const before = await this.readMaybe(file);
    if (!before) return;
    let stamp = at;
    while (await this.exists(await this.path(key, `.unreadable-${stamp}`))) stamp = nextStamp(stamp);
    await this.writeAtomic(`${file}.unreadable-${stamp}`, before);
  }

  setAside(key: string, at: number) {
    return this.guard(async () => {
      const file = await this.path(key);
      await this.copyAside(key, file, at);
      await this.syncFolder(file);
    });
  }

  restore(key: string, at: number, ifBackup?: string) {
    return this.guard(async () => {
      const file = await this.path(key);
      const backup = await this.readMaybe(await this.path(key, ".bak"));
      if (!backup || !holds(backup, ifBackup)) return false;
      // The current file is copied first and replaced second, so a crash in
      // between leaves it as it was, with a spare copy beside it. The folder
      // is synced in between so a power cut cannot keep the second rename
      // and drop the first.
      await this.copyAside(key, file, at);
      await this.syncFolder(file);
      await this.writeAtomic(file, backup);
      await this.syncFolder(file);
      return true;
    });
  }

  /** Unlinks `file`, retried while Windows holds it busy. False when there
   *  was no file. */
  private unlinkMaybe(file: string): Promise<boolean> {
    return whileBusy(() => unlink(file), this.busyRetryMs).then(
      () => true,
      (error: unknown) => {
        if (codeOf(error) !== "ENOENT") throw error;
        return false;
      },
    );
  }

  delete(key: string, ifCurrent?: string) {
    return this.guard(async () => {
      const file = await this.path(key);
      if (ifCurrent !== undefined && !holds(await this.readMaybe(file), ifCurrent)) return false;
      let removed = false;
      // The backup goes first: a crash or a busy file between the two then
      // leaves the value with no backup, never a backup that could bring a
      // removed value back.
      for (const target of [await this.path(key, ".bak"), file]) {
        removed = (await this.unlinkMaybe(target)) || removed;
      }
      // So a removed value cannot come back after a power cut. With nothing
      // removed there is nothing to sync, and maybe no folder to open.
      if (removed) await this.syncFolder(file);
      return true;
    });
  }

  listAsides(key: string) {
    return this.guard(async () => {
      const file = await this.path(key);
      const folder = file.slice(0, file.lastIndexOf(sep));
      const prefix = `${basename(file)}.unreadable-`;
      const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
        if (codeOf(error) === "ENOENT") return [];
        throw error;
      });
      const copies: AsideCopy[] = [];
      for (const entry of entries) {
        const stamp = entry.name.slice(prefix.length);
        // A link is never a copy: the store never follows one.
        if (!entry.isFile() || !entry.name.startsWith(prefix) || !isStampName(stamp)) continue;
        const at = Number(stamp);
        // A copy removed since the folder was read is simply gone; any other
        // failure is the store's to report, never a copy quietly left out.
        const stat = await lstat(join(folder, entry.name)).catch((error: unknown) => {
          if (codeOf(error) === "ENOENT") return null;
          throw error;
        });
        if (stat?.isFile()) copies.push({ at, size: stat.size });
      }
      return copies;
    });
  }

  getAside(key: string, at: number) {
    return this.guard(async () => this.readMaybe(await this.path(key, `.unreadable-${at}`)));
  }

  deleteAside(key: string, at: number) {
    return this.guard(async () => {
      const copy = await this.path(key, `.unreadable-${at}`);
      if (await this.unlinkMaybe(copy)) await this.syncFolder(copy);
    });
  }

  list() {
    return this.guard(async () => {
      const keys: string[] = [];
      await this.walk(this.root, "", 1, (key) => {
        if (isKey(key)) keys.push(key);
      });
      return keys;
    });
  }

  listBackups() {
    return this.guard(async () => {
      const keys: string[] = [];
      await this.walk(this.root, "", 1, (name) => {
        const key = name.slice(0, -".bak".length);
        if (name.endsWith(".bak") && isKey(key)) keys.push(key);
      });
      return keys;
    });
  }

  /** Calls `visit` with the key-shaped name of every file under `dir`, at
   *  most `MAX_KEY_SEGMENTS` deep, never through a link. */
  private async walk(dir: string, prefix: string, depth: number, visit: (name: string) => void): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isFile()) visit(name);
      else if (entry.isDirectory() && depth < MAX_KEY_SEGMENTS) {
        await this.walk(join(dir, entry.name), name + "/", depth + 1, visit);
      }
    }
  }

  /** Removes the temporary files of writes a crash interrupted. Runs before
   *  the first write: one shell process uses the folder at a time. */
  private async clearTemps(): Promise<void> {
    const stale: string[] = [];
    await this.walk(this.root, "", 1, (name) => {
      if (!TEMP.test(name)) return;
      const target = name.replace(TEMP, "");
      if (isKey(target.replace(/\.(bak|unreadable-\d+)$/, ""))) stale.push(name);
    });
    for (const name of stale) await unlink(join(this.root, ...name.split("/"))).catch(() => undefined);
  }
}

/** Opens the store kept in the folder `dir`, creating it when needed. */
export async function createFileStore(dir: string, options: FileStoreOptions = {}): Promise<GameStore> {
  return createGameStore(await FileAdapter.open(dir, options.busyRetryMs), options);
}
