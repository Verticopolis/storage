import { StorageInvalidError } from "./errors.ts";
import { checkKey, checkPrefix, checkSize } from "./keys.ts";
import { Queue } from "./queue.ts";

/**
 * A game's store: keys to bytes, every call async. The store never decodes
 * the bytes it keeps; a game owns its file names, formats and migrations, and
 * can hand the store a `check` that says whether bytes are a good value.
 *
 * Calls run one at a time, in the order they were made, so a read sees every
 * write made before it and two autosaves never overlap. A write that has not
 * started yet, and is still the last call queued, takes the bytes of a newer
 * write to the same key; both promises settle when it lands. Any other call
 * in between keeps the two writes apart.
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
  /** Remove the value under `key` and its backup. Copies set aside stay. */
  remove(key: string): Promise<void>;
  /**
   * Put the backup back as the current value, after copying the current value
   * aside under a name of its own that the store never deletes. False, and
   * nothing changes, when there is no backup or the `check` refuses it.
   */
  restoreBackup(key: string): Promise<boolean>;
  /** The keys that hold a value, sorted, optionally only those starting with `prefix`. */
  keys(prefix?: string): Promise<string[]>;
  /** Settles once every call made before it has finished. */
  flush(): Promise<void>;
}

/** Says whether `bytes` are a good value for `key`: for a save, that its
 *  header and its payload both read. */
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
   *  before becomes its backup; without, the backup stays as it was. */
  put(key: string, bytes: Uint8Array, rotate: boolean): Promise<void>;
  /** Copies the current value, if any, to a copy stamped `at` (milliseconds
   *  since 1970) that the store never deletes. The current value stays. */
  setAside(key: string, at: number): Promise<void>;
  /** Copies the current value aside as `setAside` does, then puts the backup
   *  back as the current value (the backup stays). False when there is no
   *  backup. */
  restore(key: string, at: number): Promise<boolean>;
  /** Removes the current value and the backup. */
  delete(key: string): Promise<void>;
  /** Every key holding a value, in any order. */
  list(): Promise<string[]>;
}

/** A `GameStore` over `adapter`: checks every key and value, and queues every call. */
export function createGameStore(adapter: StorageAdapter, options: StoreOptions = {}): GameStore {
  const queue = new Queue();
  const check = options.check;
  const now = options.now ?? Date.now;
  const good = async (key: string, bytes: Uint8Array) => !check || (await check(key, bytes));

  async function put(key: string, bytes: Uint8Array): Promise<void> {
    if (!(await good(key, bytes))) throw new StorageInvalidError();
    if (!check) return adapter.put(key, bytes, true);
    const current = await adapter.get(key);
    if (current && !(await good(key, current))) {
      // Known bad bytes never become the backup; they are kept aside instead.
      await adapter.setAside(key, now());
      return adapter.put(key, bytes, false);
    }
    return adapter.put(key, bytes, true);
  }

  async function restore(key: string): Promise<boolean> {
    const backup = await adapter.getBackup(key);
    if (!backup || !(await good(key, backup))) return false;
    return adapter.restore(key, now());
  }

  return {
    read: async (key) => queue.add(checkKey(key), () => adapter.get(key)),
    readBackup: async (key) => queue.add(checkKey(key), () => adapter.getBackup(key)),
    write: async (key, bytes) => {
      checkKey(key);
      if (!(bytes instanceof Uint8Array)) throw new TypeError("write takes a Uint8Array");
      checkSize(bytes);
      return queue.addWrite(key, new Uint8Array(bytes), (kept) => put(key, kept));
    },
    remove: async (key) => queue.add(checkKey(key), () => adapter.delete(key)),
    restoreBackup: async (key) => queue.add(checkKey(key), () => restore(key)),
    keys: async (prefix = "") => {
      checkPrefix(prefix);
      return queue.add(null, async () => (await adapter.list()).filter((key) => key.startsWith(prefix)).sort());
    },
    flush: () => queue.add(null, async () => undefined),
  };
}
