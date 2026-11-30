import { lstat, mkdir, open, readdir, readFile, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import writeFileAtomic from "write-file-atomic";
import { StorageError, StorageFullError, StorageIoError, StorageKeyError, StorageUnavailableError } from "../errors.ts";
import { holds } from "../digest.ts";
import { isKey, MAX_KEY_SEGMENTS } from "../keys.ts";
import { createGameStore, type GameStore, type StorageAdapter, type StoreOptions } from "../store.ts";

/**
 * A store in a folder, for a desktop shell's main process. A key is a file
 * (`autosave/one.sav` is `<folder>/autosave/one.sav`, holding exactly the
 * bytes written), its backup sits beside it as `<file>.bak`, and a copy set
 * aside as `<file>.unreadable-<ms>`.
 *
 * Every write goes through write-file-atomic (a temporary file beside the
 * target, fsync, rename), retried on Windows while a scanner holds the file,
 * then the folder is synced where the system allows it. A crash at any point
 * leaves each file with its old bytes or its new ones. The store never
 * follows a symbolic link or a junction inside its folder, and never writes
 * outside it.
 */

export interface FileStoreOptions extends StoreOptions {
  /** How long a Windows write keeps retrying a busy file, in ms. */
  readonly busyRetryMs?: number;
}

const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
   *  unavailable. The folders above it may be links. */
  static async open(dir: string, busyRetryMs = 2000): Promise<FileAdapter> {
    try {
      const at = resolve(dir);
      const before = await lstat(at).catch(() => null);
      if (before?.isSymbolicLink()) throw new StorageUnavailableError();
      await mkdir(at, { recursive: true });
      const stat = await lstat(at);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new StorageUnavailableError();
      const adapter = new FileAdapter(join(await realpath(dirname(at)), basename(at)), busyRetryMs);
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

  private async readMaybe(file: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(file));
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

  /** write-file-atomic, retried while Windows reports the file busy. */
  private async writeAtomic(file: string, bytes: Uint8Array): Promise<void> {
    const deadline = Date.now() + this.busyRetryMs;
    for (let wait = 10; ; wait = Math.min(wait * 2, 200)) {
      try {
        await writeFileAtomic(file, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { fsync: true });
        return;
      } catch (error) {
        if (process.platform !== "win32" || !BUSY.has(codeOf(error)) || Date.now() >= deadline) throw error;
        await sleep(wait);
      }
    }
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
    while (await this.exists(await this.path(key, `.unreadable-${stamp}`))) stamp++;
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
      // between leaves it as it was, with a spare copy beside it.
      await this.copyAside(key, file, at);
      await this.writeAtomic(file, backup);
      await this.syncFolder(file);
      return true;
    });
  }

  delete(key: string) {
    return this.guard(async () => {
      const file = await this.path(key);
      let removed = false;
      for (const target of [file, await this.path(key, ".bak")]) {
        removed =
          (await unlink(target).then(
            () => true,
            (error: unknown) => {
              if (codeOf(error) !== "ENOENT") throw error;
              return false;
            },
          )) || removed;
      }
      // So a removed value cannot come back after a power cut. With nothing
      // removed there is nothing to sync, and maybe no folder to open.
      if (removed) await this.syncFolder(file);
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
