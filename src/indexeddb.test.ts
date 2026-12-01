import { IDBFactory } from "fake-indexeddb";
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { StorageFullError, StorageIoError, StorageUnavailableError } from "./errors.ts";
import { openIndexedDbStore } from "./indexeddb.ts";
import type { StoreOptions } from "./store.ts";
import { storeContract } from "./tests/contract.ts";

const factory = new IDBFactory();
storeContract("IndexedDB", (name: string, options?: StoreOptions) =>
  openIndexedDbStore(name, { ...options, indexedDB: factory, locks: null }),
);

/** A lock manager that runs each request in turn, and records the names asked for. */
function fakeLocks() {
  const names: string[] = [];
  let tail: Promise<unknown> = Promise.resolve();
  const locks = {
    request: (name: string, run: () => Promise<unknown>) => {
      names.push(name);
      const next = tail.then(run, run);
      tail = next.catch(() => undefined);
      return next;
    },
  } as unknown as LockManager;
  return { locks, names };
}

describe("IndexedDB store", () => {
  it("refuses a namespace that is not lowercase letters, digits and -", async () => {
    for (const bad of ["", "Game", "a_b", "-a", "a".repeat(65)]) {
      await expect(openIndexedDbStore(bad, { indexedDB: factory })).rejects.toBeInstanceOf(TypeError);
    }
  });

  it("answers unavailable where there is no IndexedDB", async () => {
    await expect(openIndexedDbStore("game", { indexedDB: undefined as unknown as IDBFactory })).resolves.toBeDefined();
    const saved = globalThis.indexedDB;
    vi.stubGlobal("indexedDB", undefined);
    try {
      await expect(openIndexedDbStore("game")).rejects.toBeInstanceOf(StorageUnavailableError);
    } finally {
      vi.stubGlobal("indexedDB", saved);
    }
  });

  it("answers unavailable when the database will not open", async () => {
    const broken = {
      open: () => {
        const request = {} as IDBOpenDBRequest;
        queueMicrotask(() => request.onerror?.(new Event("error")));
        return request;
      },
    } as unknown as IDBFactory;
    await expect(openIndexedDbStore("game", { indexedDB: broken })).rejects.toBeInstanceOf(StorageUnavailableError);
    const blocked = {
      open: () => {
        const request = {} as IDBOpenDBRequest;
        queueMicrotask(() => request.onblocked?.(new Event("blocked") as IDBVersionChangeEvent));
        return request;
      },
    } as unknown as IDBFactory;
    await expect(openIndexedDbStore("game", { indexedDB: blocked })).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  it("takes the namespace's lock for every change, and none for a read", async () => {
    const { locks, names } = fakeLocks();
    const store = await openIndexedDbStore("locked", { indexedDB: new IDBFactory(), locks });
    await store.write("a", new Uint8Array([1]));
    await store.write("a", new Uint8Array([2]));
    await store.read("a");
    await store.readBackup("a");
    await store.keys();
    expect(names).toHaveLength(2);
    expect(await store.restoreBackup("a")).toBe(true);
    await store.remove("a");
    expect(names).toEqual(Array(4).fill("vc-storage-locked"));
  });

  it("keeps two games apart in one browser profile", async () => {
    const shared = new IDBFactory();
    const one = await openIndexedDbStore("one", { indexedDB: shared, locks: null });
    const two = await openIndexedDbStore("two", { indexedDB: shared, locks: null });
    await one.write("slot", new Uint8Array([1]));
    expect(await two.read("slot")).toBeNull();
  });

  it("maps a full quota to StorageFullError, and anything else to StorageIoError", async () => {
    const shared = new IDBFactory();
    const store = await openIndexedDbStore("quota", { indexedDB: shared, locks: null });
    await store.write("slot", new Uint8Array([1]));
    const put = IDBObjectStore.prototype.put;
    try {
      IDBObjectStore.prototype.put = function () {
        throw new DOMException("no room", "QuotaExceededError");
      };
      await expect(store.write("slot", new Uint8Array([2]))).rejects.toBeInstanceOf(StorageFullError);
      IDBObjectStore.prototype.put = function () {
        throw new DOMException("closed", "InvalidStateError");
      };
      await expect(store.write("slot", new Uint8Array([2]))).rejects.toBeInstanceOf(StorageUnavailableError);
      IDBObjectStore.prototype.put = function () {
        throw new Error("odd");
      };
      await expect(store.write("slot", new Uint8Array([2]))).rejects.toBeInstanceOf(StorageIoError);
    } finally {
      IDBObjectStore.prototype.put = put;
    }
    expect(await store.read("slot")).toEqual(new Uint8Array([1]));
    expect(await store.readBackup("slot")).toBeNull();
  });

  it("leaves both records as they were when a rotating write fails halfway", async () => {
    const shared = new IDBFactory();
    const store = await openIndexedDbStore("half", { indexedDB: shared, locks: null });
    await store.write("slot", new Uint8Array([1]));
    await store.write("slot", new Uint8Array([2]));
    const put = IDBObjectStore.prototype.put;
    let calls = 0;
    try {
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
        // The backup goes first; the current value's put then fails.
        if (++calls === 2) throw new Error("power cut");
        return put.apply(this, args);
      };
      await expect(store.write("slot", new Uint8Array([3]))).rejects.toBeInstanceOf(StorageIoError);
    } finally {
      IDBObjectStore.prototype.put = put;
    }
    expect(await store.read("slot")).toEqual(new Uint8Array([2]));
    expect(await store.readBackup("slot")).toEqual(new Uint8Array([1]));
  });

  it("keeps both copies set aside in the same millisecond", async () => {
    const shared = new IDBFactory();
    const plain = await openIndexedDbStore("stamps", { indexedDB: shared, locks: null });
    await plain.write("slot", new Uint8Array([1]));
    await plain.write("slot", new Uint8Array([2]));
    const store = await openIndexedDbStore("stamps", { indexedDB: shared, locks: null, now: () => 9 });
    expect(await store.restoreBackup("slot")).toBe(true);
    expect(await store.restoreBackup("slot")).toBe(true);
    await store.close();
    await plain.close();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = shared.open("vc-storage-stamps", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const keys = await new Promise<IDBValidKey[]>((resolve) => {
      const request = db.transaction("values").objectStore("values").getAllKeys();
      request.onsuccess = () => resolve(request.result);
    });
    db.close();
    expect(keys.filter((k) => String(k).startsWith("unreadable:")).sort()).toEqual([
      "unreadable:slot:10",
      "unreadable:slot:9",
    ]);
  });

  it("lists copies set aside from their size records, never reading a copy", async () => {
    const shared = new IDBFactory();
    let clock = 5;
    const store = await openIndexedDbStore("sizes", { indexedDB: shared, locks: null, now: () => clock++ });
    await store.write("slot", new Uint8Array([1]));
    await store.write("slot", new Uint8Array([2, 2, 2]));
    expect(await store.restoreBackup("slot")).toBe(true);
    await store.write("slot", new Uint8Array([4, 4]));
    expect(await store.restoreBackup("slot")).toBe(true);
    const get = vi.spyOn(IDBObjectStore.prototype, "get");
    const getAll = vi.spyOn(IDBObjectStore.prototype, "getAll");
    try {
      expect(await store.asides("slot")).toEqual([
        { at: 6, size: 2 },
        { at: 5, size: 3 },
      ]);
      expect(get).not.toHaveBeenCalled();
      for (const [range] of getAll.mock.calls)
        expect(String((range as IDBKeyRange).lower)).toMatch(/^unreadable-size:/);
      expect(await store.pruneAsides("slot", 1)).toBe(1);
    } finally {
      get.mockRestore();
      getAll.mockRestore();
    }
    await store.close();
    // A copy with no size record (one an earlier build wrote) is read alone.
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = shared.open("vc-storage-sizes", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const left = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const tx = db.transaction("values", "readwrite");
      const values = tx.objectStore("values");
      values.delete("unreadable-size:slot:6");
      const request = values.getAllKeys();
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    // The pruned copy took its size record with it.
    expect(left.filter((k) => String(k).startsWith("unreadable")).sort()).toEqual(["unreadable:slot:6"]);
    const reopened = await openIndexedDbStore("sizes", { indexedDB: shared, locks: null });
    expect(await reopened.asides("slot")).toEqual([{ at: 6, size: 2 }]);
    await reopened.close();
  });

  it("lets go of its database when closed, so it can be deleted", async () => {
    const shared = new IDBFactory();
    const store = await openIndexedDbStore("closing", { indexedDB: shared, locks: null });
    await store.write("slot", new Uint8Array([1]));
    await store.close();
    await expect(store.read("slot")).rejects.toBeInstanceOf(StorageUnavailableError);
    const deleted = await new Promise<string>((resolve) => {
      const request = shared.deleteDatabase("vc-storage-closing");
      request.onsuccess = () => resolve("deleted");
      request.onblocked = () => resolve("blocked");
    });
    expect(deleted).toBe("deleted");
  });

  it("asks the browser once to keep the data", async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal("navigator", { storage: { persist } });
    try {
      await openIndexedDbStore("persist", { indexedDB: new IDBFactory(), locks: null });
      expect(persist).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
