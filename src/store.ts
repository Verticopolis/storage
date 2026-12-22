import { StorageInvalidError, StorageIoError, StorageUnavailableError } from "./errors.ts";
import { checkKey, checkPrefix, checkSize, checkStamp } from "./keys.ts";
import { conditionOf, digestOf } from "./digest.ts";
import { Queue, type WriteOutcome } from "./queue.ts";

/**
 * A game's store: keys to bytes, every call async. The store never decodes
 * the bytes it keeps; a game owns its file names, formats and migrations, and
 * can hand the store a `check` that says whether bytes are a good value.
 *
 * Calls run one at a time, in the order they were made, so a read sees every
 * write made before it and two autosaves never overlap. A write that has not
 * started yet, and is still the last call queued, takes in a newer write to
 * the same key, and only the newest bytes the `check` takes are written. The
 * check runs on the newest bytes first and on older ones only while it
 * refuses: a caller newer than the bytes written rejects with
 * `StorageInvalidError`, and the rest settle with the write that lands (an
 * older caller's bytes are replaced by newer good ones either way). Any other
 * call in between keeps the two writes apart.
 */
export interface GameStore {
  /** The value under `key`, or null when there is none. */
  read(key: string): Promise<Uint8Array | null>;
  /** The value `key` held before its last write, or null when there is none. */
  readBackup(key: string): Promise<Uint8Array | null>;
  /**
   * Keep `bytes` under `key`. Atomic: an interrupted write leaves the old
   * value. The old value becomes the backup, unless the `check` refuses it:
   * then it is set aside under a name of its own and the backup is kept.
   * Rejects with `StorageInvalidError`, writing nothing, when the `check`
   * refuses `bytes`.
   */
  write(key: string, bytes: Uint8Array): Promise<void>;
  /**
   * Remove the value under `key` and its backup. Copies set aside stay. With
   * `ifCurrent` (a `digestOf`, or `NO_VALUE`), only while the value is still
   * that one: false, and nothing changes, when it is not. True otherwise; so
   * with `NO_VALUE` on a key that holds only a backup, that backup goes.
   */
  remove(key: string, ifCurrent?: string): Promise<boolean>;
  /**
   * Put the backup back as the current value, after copying the current value
   * aside under a name of its own, which only `pruneAsides` removes. False, and
   * nothing changes, when there is no backup or the `check` refuses it.
   */
  restoreBackup(key: string): Promise<boolean>;
  /** The copies of `key` set aside (by a restore, or because the `check`
   *  refused a value a write replaced), newest first. A `remove` leaves
   *  them, so a key with no value can still have some. */
  asides(key: string): Promise<AsideCopy[]>;
  /** The copy of `key` set aside at `at` (as `asides` lists it), or null
   *  when there is none. */
  readAside(key: string, at: number): Promise<Uint8Array | null>;
  /**
   * Remove every copy of `key` set aside except the newest `keepNewest` (a
   * whole number, 0 or more; anything else is a `TypeError`). The store never
   * removes one on its own: only this call does. Answers how many it removed.
   */
  pruneAsides(key: string, keepNewest: number): Promise<number>;
  /** The keys that hold a value, sorted, optionally only those starting with `prefix`. */
  keys(prefix?: string): Promise<string[]>;
  /** The keys that hold a backup, sorted, optionally only those starting with
   *  `prefix`. A key can be in it and not in `keys`: its value was lost (a
   *  crash, a cleaner, a sync folder) while its backup stayed, and
   *  `restoreBackup` brings it back. Rejects with `StorageUnavailableError`
   *  on a store whose adapter cannot list backups (`StorageAdapter.listBackups`). */
  backupKeys(prefix?: string): Promise<string[]>;
  /** Settles once every call made before it has settled. It never rejects
   *  because one of them failed: each call's own promise says whether it
   *  landed, so a resolved flush means the queue is through, not that every
   *  write is kept. */
  flush(): Promise<void>;
  /**
   * Waits for every call made before it to settle, as `flush` does (landed or
   * not), then lets go of what the store holds (a database connection, a
   * shell's close hook). Every later call rejects with
   * `StorageUnavailableError`. Closing twice is fine.
   */
  close(): Promise<void>;
}

/** A copy set aside: when (its stamp, in milliseconds since 1970, which
 *  names it) and how many bytes it holds. */
export interface AsideCopy {
  readonly at: number;
  readonly size: number;
}

/**
 * Says whether `bytes` are a good value for `key`: for a save, that its
 * header and its payload both read. It sees every key the store keeps,
 * including the marker `migrateLegacy` writes (`migration/legacy.json` by
 * default), so a check for one kind of file should pass every other key:
 *
 * ```ts
 * const check = (key, bytes) => !key.startsWith("saves/") || readsAsSave(bytes);
 * ```
 *
 * A check that throws counts as a refusal: new bytes are not written, and a
 * current value or backup it throws on counts as bad.
 */
export type ValueCheck = (key: string, bytes: Uint8Array) => boolean | Promise<boolean>;

export interface StoreOptions {
  /** Run on new bytes before a write, on the current value before it would
   *  become the backup, and on the backup before a restore. */
  readonly check?: ValueCheck;
  /** The clock that stamps copies set aside; tests pass their own. */
  readonly now?: () => number;
}

/**
 * What a platform provides under a `GameStore`: the same operations with no
 * queue and no checks, which `createGameStore` adds. Keys and sizes reach an
 * adapter already checked. Every operation must be safe to interrupt at any
 * point: afterwards the key holds its old value or its new one.
 */
export interface StorageAdapter {
  get(key: string): Promise<Uint8Array | null>;
  getBackup(key: string): Promise<Uint8Array | null>;
  /** Afterwards the key holds `bytes`. With `rotate`, the value it held
   *  before becomes its backup; without, the backup stays as it was. With
   *  `ifCurrent`, writes only while the current value meets it (`holds`: a
   *  `digestOf`, or `NO_VALUE` for none), and answers false, changing
   *  nothing, when it does not. */
  put(key: string, bytes: Uint8Array, rotate: boolean, ifCurrent?: string): Promise<boolean>;
  /** Copies the current value, if any, to a copy stamped `at` (milliseconds
   *  since 1970), or the next stamp no copy holds, which only `deleteAside`
   *  removes. The current value stays. */
  setAside(key: string, at: number): Promise<void>;
  /** Copies the current value aside as `setAside` does, then puts the backup
   *  back as the current value (the backup stays). False, changing nothing,
   *  when there is no backup, or with `ifBackup` when the backup is not the
   *  value with that digest. */
  restore(key: string, at: number, ifBackup?: string): Promise<boolean>;
  /** Removes the current value and the backup, the backup first. With
   *  `ifCurrent`, only while the current value meets it, answering false and
   *  changing nothing when it does not. */
  delete(key: string, ifCurrent?: string): Promise<boolean>;
  /** The key's copies set aside, in any order. */
  listAsides(key: string): Promise<AsideCopy[]>;
  /** The key's copy set aside at `at`, or null. */
  getAside(key: string, at: number): Promise<Uint8Array | null>;
  /** Removes the key's copy set aside at `at`; nothing when there is none. */
  deleteAside(key: string, at: number): Promise<void>;
  /** Every key holding a value, in any order. */
  list(): Promise<string[]>;
  /** Every key holding a backup, in any order. Optional, so an adapter from
   *  before it still works; `GameStore.backupKeys` rejects without it. */
  listBackups?(): Promise<string[]>;
  /** Lets go of anything the adapter holds open. Optional. */
  close?(): Promise<void>;
}

/** How many times a write or a restore checks again after another store
 *  changed the value under it, before it gives up with `StorageIoError`. */
const ATTEMPTS = 3;

const newestFirst = (copies: AsideCopy[]) => copies.sort((a, b) => b.at - a.at);

/** A `GameStore` over `adapter`: checks every key and value, and queues every call. */
export function createGameStore(adapter: StorageAdapter, options: StoreOptions = {}): GameStore {
  const queue = new Queue();
  const check = options.check;
  const now = options.now ?? Date.now;
  let closed = false;
  let closing: Promise<void> | undefined;
  // The digest of each key's current value when this store wrote it after
  // checking it. The next write rotates it into the backup without reading
  // and checking it again, on the condition that it is still that value (so
  // another store's write in between is caught). A landed restore keeps the
  // backup's digest, since the value is now that backup, checked. A remove,
  // a restore that did not land or a failed write forgets the key; the first
  // write to a key always checks.
  const known = new Map<string, string>();

  const good = async (key: string, bytes: Uint8Array) => {
    if (!check) return true;
    try {
      return (await check(key, bytes)) === true;
    } catch {
      return false;
    }
  };

  /** Writes `bytes`, which the check took, rotating or setting aside the current value. */
  async function put(key: string, bytes: Uint8Array): Promise<void> {
    if (!check) {
      await adapter.put(key, bytes, true);
      return;
    }
    const wrote = known.get(key);
    if (wrote !== undefined && (await adapter.put(key, bytes, true, wrote))) return;
    // Each write is conditional on the value just checked, so another store
    // writing in between can never slip an unchecked value into the backup.
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const current = await adapter.get(key);
      const checked = conditionOf(current);
      if (current && !(await good(key, current))) {
        // Known bad bytes never become the backup; they are kept aside instead.
        await adapter.setAside(key, checkStamp(now()));
        if (await adapter.put(key, bytes, false, checked)) return;
      } else if (await adapter.put(key, bytes, true, checked)) return;
    }
    throw new StorageIoError();
  }

  /** Writes the newest of `all` the check takes, checking from the newest
   *  back; one outcome per caller. */
  async function putNewest(key: string, all: readonly Uint8Array[]): Promise<WriteOutcome[]> {
    let newest = all.length - 1;
    while (newest >= 0 && !(await good(key, all[newest] as Uint8Array))) newest--;
    if (newest < 0) return all.map(() => new StorageInvalidError());
    let outcome: WriteOutcome = null;
    try {
      const bytes = all[newest] as Uint8Array;
      await put(key, bytes);
      if (check) known.set(key, digestOf(bytes));
    } catch (error) {
      known.delete(key);
      outcome = error;
    }
    return all.map((_, i) => (i > newest ? new StorageInvalidError() : outcome));
  }

  async function restore(key: string): Promise<boolean> {
    known.delete(key);
    // Conditional on the backup just checked, as `put` is on the current value.
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const backup = await adapter.getBackup(key);
      if (!backup || !(await good(key, backup))) return false;
      const digest = digestOf(backup);
      if (await adapter.restore(key, checkStamp(now()), digest)) {
        if (check) known.set(key, digest);
        return true;
      }
    }
    throw new StorageIoError();
  }

  /** Queues `run`, or refuses once the store is closed. */
  const queued = <T>(key: string | null, run: () => Promise<T>): Promise<T> =>
    closed ? Promise.reject(new StorageUnavailableError()) : queue.add(key, run);

  return {
    read: async (key) => queued(checkKey(key), () => adapter.get(key)),
    readBackup: async (key) => queued(checkKey(key), () => adapter.getBackup(key)),
    write: async (key, bytes) => {
      checkKey(key);
      if (!(bytes instanceof Uint8Array)) throw new TypeError("write takes a Uint8Array");
      checkSize(bytes);
      if (closed) throw new StorageUnavailableError();
      return queue.addWrite(key, new Uint8Array(bytes), (all) => putNewest(key, all));
    },
    remove: async (key, ifCurrent) => {
      checkKey(key);
      if (ifCurrent !== undefined && typeof ifCurrent !== "string") throw new TypeError("ifCurrent is a digest");
      return queued(key, async () => {
        known.delete(key);
        return adapter.delete(key, ifCurrent);
      });
    },
    asides: async (key) => queued(checkKey(key), async () => newestFirst(await adapter.listAsides(key))),
    readAside: async (key, at) => {
      checkKey(key);
      checkStamp(at);
      return queued(key, () => adapter.getAside(key, at));
    },
    pruneAsides: async (key, keepNewest) => {
      checkKey(key);
      if (!Number.isSafeInteger(keepNewest) || keepNewest < 0) {
        throw new TypeError("keepNewest is a whole number, 0 or more");
      }
      return queued(key, async () => {
        // Oldest first, so a prune that fails part-way keeps the newer copies.
        const old = newestFirst(await adapter.listAsides(key))
          .slice(keepNewest)
          .reverse();
        for (const copy of old) await adapter.deleteAside(key, copy.at);
        return old.length;
      });
    },
    restoreBackup: async (key) => queued(checkKey(key), () => restore(key)),
    keys: async (prefix = "") => {
      checkPrefix(prefix);
      return queued(null, async () => (await adapter.list()).filter((key) => key.startsWith(prefix)).sort());
    },
    backupKeys: async (prefix = "") => {
      checkPrefix(prefix);
      return queued(null, async () => {
        if (!adapter.listBackups) throw new StorageUnavailableError();
        return (await adapter.listBackups()).filter((key) => key.startsWith(prefix)).sort();
      });
    },
    flush: () => queued(null, async () => undefined),
    close: () => {
      closed = true;
      closing ??= queue.add(null, async () => adapter.close?.());
      return closing;
    },
  };
}
