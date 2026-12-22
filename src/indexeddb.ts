import { StorageError, StorageFullError, StorageIoError, StorageUnavailableError } from "./errors.ts";
import { holds } from "./digest.ts";
import { isStampName, nextStamp } from "./keys.ts";
import { createGameStore, type AsideCopy, type GameStore, type StorageAdapter, type StoreOptions } from "./store.ts";

/**
 * A store in the browser's IndexedDB: one database per namespace, one object
 * store, values kept as their raw bytes. Every operation that changes more
 * than one record (a write moving the old value to the backup, a restore) is
 * one `readwrite` transaction with strict durability, so it lands whole or not
 * at all. Where Web Locks exist, every change takes a lock named after the
 * namespace, so two tabs of one game never interleave theirs.
 */

const DB_PREFIX = "vc-storage-";
const VALUES = "values";
const CURRENT = "cur:";
const BACKUP = "bak:";
const ASIDE = "unreadable:";
/** Each copy's size, kept beside it so a listing never reads the copies. */
const ASIDE_SIZE = "unreadable-size:";

export interface IndexedDbOptions extends StoreOptions {
  /** The IndexedDB to use; the page's own by default. */
  readonly indexedDB?: IDBFactory;
  /** Web Locks to use; the page's own by default, none when it has none. */
  readonly locks?: LockManager | null;
}

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Keeps `bytes` as a copy of `key` set aside, with its size record, at the
 *  first stamp at or after `at` that no copy holds, so two copies stamped in
 *  the same millisecond never replace each other. Runs in the caller's
 *  transaction, so the copy and its size land together. */
async function putAside(s: IDBObjectStore, key: string, at: number, bytes: Uint8Array): Promise<void> {
  let stamp = at;
  while ((await done(s.count(`${ASIDE}${key}:${stamp}`))) > 0) stamp = nextStamp(stamp);
  s.put(bytes, `${ASIDE}${key}:${stamp}`);
  await done(s.put(bytes.byteLength, `${ASIDE_SIZE}${key}:${stamp}`));
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

/** The store error for what IndexedDB threw. */
function storageError(error: unknown): StorageError {
  if (error instanceof StorageError) return error;
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "QuotaExceededError") return new StorageFullError();
  if (name === "InvalidStateError" || name === "SecurityError") return new StorageUnavailableError();
  return new StorageIoError();
}

function bytesOf(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

class IndexedDbAdapter implements StorageAdapter {
  private readonly db: IDBDatabase;
  private readonly lockName: string;
  private readonly locks: LockManager | null;

  constructor(db: IDBDatabase, lockName: string, locks: LockManager | null) {
    this.db = db;
    this.lockName = lockName;
    this.locks = locks;
  }

  /** Runs `body` in one transaction and settles once it has committed. */
  private async tx<T>(mode: IDBTransactionMode, body: (store: IDBObjectStore) => Promise<T>): Promise<T> {
    const run = async () => {
      let tx: IDBTransaction | null = null;
      try {
        tx = this.db.transaction(VALUES, mode, { durability: mode === "readwrite" ? "strict" : "default" });
        const end = committed(tx);
        end.catch(() => undefined);
        const result = await body(tx.objectStore(VALUES));
        await end;
        return result;
      } catch (error) {
        try {
          tx?.abort();
        } catch {
          // Already finished or aborted.
        }
        throw storageError(error);
      }
    };
    if (mode === "readwrite" && this.locks) return this.locks.request(this.lockName, run) as Promise<T>;
    return run();
  }

  get(key: string): Promise<Uint8Array | null> {
    return this.tx("readonly", async (s) => bytesOf(await done(s.get(CURRENT + key))));
  }

  getBackup(key: string): Promise<Uint8Array | null> {
    return this.tx("readonly", async (s) => bytesOf(await done(s.get(BACKUP + key))));
  }

  put(key: string, bytes: Uint8Array, rotate: boolean, ifCurrent?: string): Promise<boolean> {
    return this.tx("readwrite", async (s) => {
      if (rotate || ifCurrent !== undefined) {
        const before = bytesOf(await done(s.get(CURRENT + key)));
        if (!holds(before, ifCurrent)) return false;
        if (rotate && before) s.put(before, BACKUP + key);
      }
      await done(s.put(bytes, CURRENT + key));
      return true;
    });
  }

  setAside(key: string, at: number): Promise<void> {
    return this.tx("readwrite", async (s) => {
      const before = bytesOf(await done(s.get(CURRENT + key)));
      if (before) await putAside(s, key, at, before);
    });
  }

  restore(key: string, at: number, ifBackup?: string): Promise<boolean> {
    return this.tx("readwrite", async (s) => {
      const backup = bytesOf(await done(s.get(BACKUP + key)));
      if (!backup || !holds(backup, ifBackup)) return false;
      const before = bytesOf(await done(s.get(CURRENT + key)));
      if (before) await putAside(s, key, at, before);
      await done(s.put(backup, CURRENT + key));
      return true;
    });
  }

  delete(key: string, ifCurrent?: string): Promise<boolean> {
    return this.tx("readwrite", async (s) => {
      if (ifCurrent !== undefined && !holds(bytesOf(await done(s.get(CURRENT + key))), ifCurrent)) return false;
      s.delete(BACKUP + key);
      await done(s.delete(CURRENT + key));
      return true;
    });
  }

  listAsides(key: string): Promise<AsideCopy[]> {
    return this.tx("readonly", async (s) => {
      // A key's copies sort between "unreadable:<key>:" and "unreadable:<key>;",
      // and no key holds a ":", so no other key's copies fall in between. The
      // sizes come from their records, so no copy's bytes are read.
      const range = (prefix: string) => IDBKeyRange.bound(`${prefix}${key}:`, `${prefix}${key};`, false, true);
      const [names, sizeNames, sizes] = await Promise.all([
        done(s.getAllKeys(range(ASIDE))),
        done(s.getAllKeys(range(ASIDE_SIZE))),
        done(s.getAll(range(ASIDE_SIZE))),
      ]);
      const sizeOf = new Map(sizeNames.map((name, i) => [String(name).slice(ASIDE_SIZE.length), sizes[i]]));
      const copies: AsideCopy[] = [];
      for (const name of names) {
        const stamp = String(name).slice(ASIDE.length + key.length + 1);
        if (!isStampName(stamp)) continue;
        let size = sizeOf.get(`${key}:${stamp}`);
        // A copy with no size record: read it alone, one at a time.
        if (!Number.isSafeInteger(size)) size = bytesOf(await done(s.get(name)))?.byteLength;
        if (size !== undefined) copies.push({ at: Number(stamp), size: size as number });
      }
      return copies;
    });
  }

  getAside(key: string, at: number): Promise<Uint8Array | null> {
    return this.tx("readonly", async (s) => bytesOf(await done(s.get(`${ASIDE}${key}:${at}`))));
  }

  deleteAside(key: string, at: number): Promise<void> {
    return this.tx("readwrite", async (s) => {
      s.delete(`${ASIDE_SIZE}${key}:${at}`);
      await done(s.delete(`${ASIDE}${key}:${at}`));
    });
  }

  list(): Promise<string[]> {
    return this.tx("readonly", async (s) => {
      // Every current key sorts between "cur:" and "cur;" (";" follows ":").
      const range = IDBKeyRange.bound(CURRENT, "cur;", false, true);
      const keys = await done(s.getAllKeys(range));
      return keys.map((k) => String(k).slice(CURRENT.length));
    });
  }

  listBackups(): Promise<string[]> {
    return this.tx("readonly", async (s) => {
      // Every backup's key sorts between "bak:" and "bak;".
      const range = IDBKeyRange.bound(BACKUP, "bak;", false, true);
      const keys = await done(s.getAllKeys(range));
      return keys.map((k) => String(k).slice(BACKUP.length));
    });
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

function openDb(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(VALUES)) request.result.createObjectStore(VALUES);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new StorageUnavailableError());
  });
}

/**
 * Opens the store for `namespace` (one per game, letters, digits and `-`).
 * Rejects with `StorageUnavailableError` where IndexedDB is missing or
 * refuses (some private windows). Asks the browser once to keep the data
 * persistent; a refusal changes nothing else.
 */
export async function openIndexedDbStore(namespace: string, options: IndexedDbOptions = {}): Promise<GameStore> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(namespace))
    throw new TypeError("a namespace is lowercase letters, digits and -");
  const factory = options.indexedDB ?? globalThis.indexedDB;
  if (!factory) throw new StorageUnavailableError();
  let db: IDBDatabase;
  try {
    db = await openDb(factory, DB_PREFIX + namespace);
  } catch (error) {
    throw error instanceof StorageError ? error : new StorageUnavailableError();
  }
  const nav = globalThis.navigator as Navigator | undefined;
  void nav?.storage?.persist?.().catch(() => false);
  const locks = options.locks === undefined ? (nav?.locks ?? null) : options.locks;
  return createGameStore(new IndexedDbAdapter(db, DB_PREFIX + namespace, locks), options);
}
