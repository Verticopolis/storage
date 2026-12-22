import { describe, expect, it, vi } from "vitest";
import { StorageIoError, StorageUnavailableError } from "./errors.ts";
import { MemoryAdapter, memoryStore } from "./memory.ts";
import type { StoreOptions } from "./store.ts";
import { storeContract } from "./tests/contract.ts";

const adapters = new Map<string, MemoryAdapter>();
storeContract("memory", async (name: string, options?: StoreOptions) => {
  let adapter = adapters.get(name);
  if (!adapter) adapters.set(name, (adapter = new MemoryAdapter()));
  return memoryStore(options, adapter);
});

describe("memory store", () => {
  it("rejects backupKeys as unavailable on an adapter that cannot list backups, and keeps going", async () => {
    const adapter = new MemoryAdapter();
    const older = Object.assign(Object.create(adapter) as MemoryAdapter, { listBackups: undefined });
    const store = memoryStore({}, older);
    await store.write("slot", new Uint8Array([1]));
    await expect(store.backupKeys()).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(await store.keys()).toEqual(["slot"]);
  });

  it("sets a corrupt value aside under its stamp before replacing it", async () => {
    const adapter = new MemoryAdapter();
    await memoryStore({}, adapter).write("slot", new Uint8Array([0]));
    const store = memoryStore({ check: (_k, v) => v[0] === 1, now: () => 42 }, adapter);
    await store.write("slot", new Uint8Array([1]));
    expect(adapter.setAsideCopies.get("slot.unreadable-42")).toEqual(new Uint8Array([0]));
    expect(adapter.backups.has("slot")).toBe(false);
  });

  it("keeps both copies set aside in the same millisecond", async () => {
    const adapter = new MemoryAdapter();
    const plain = memoryStore({}, adapter);
    await plain.write("slot", new Uint8Array([1]));
    await plain.write("slot", new Uint8Array([2]));
    const store = memoryStore({ now: () => 9 }, adapter);
    expect(await store.restoreBackup("slot")).toBe(true);
    expect(await store.restoreBackup("slot")).toBe(true);
    expect(adapter.setAsideCopies.get("slot.unreadable-9")).toEqual(new Uint8Array([2]));
    expect(adapter.setAsideCopies.get("slot.unreadable-10")).toEqual(new Uint8Array([1]));
  });

  it("reads and checks a key's current value only on its first write", async () => {
    const adapter = new MemoryAdapter();
    const check = vi.fn((_key: string, bytes: Uint8Array) => bytes[0] !== 0);
    const store = memoryStore({ check }, adapter);
    const get = vi.spyOn(adapter, "get");
    for (const n of [1, 2, 3]) await store.write("slot", new Uint8Array([n]));
    expect(get).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(3);
    expect(adapter.backups.get("slot")).toEqual(new Uint8Array([2]));
  });

  it("checks again after a remove, a failed write or another store's write", async () => {
    const adapter = new MemoryAdapter();
    const store = memoryStore({ check: (_key, bytes) => bytes[0] !== 0, now: () => 1 }, adapter);
    const get = vi.spyOn(adapter, "get");
    const reads = () => get.mock.calls.filter(([key]) => key === "slot").length;
    await store.write("slot", new Uint8Array([1]));
    await store.remove("slot");
    await store.write("slot", new Uint8Array([2]));
    expect(reads()).toBe(2);
    const put = adapter.put.bind(adapter);
    adapter.put = async () => {
      throw new Error("disk");
    };
    await expect(store.write("slot", new Uint8Array([5]))).rejects.toThrow("disk");
    adapter.put = put;
    await store.write("slot", new Uint8Array([6]));
    expect(reads()).toBe(3);
    // Another store, with no check, writes bad bytes under the same key: the
    // next write finds them, sets them aside, and keeps the good backup.
    await memoryStore({}, adapter).write("slot", new Uint8Array([0]));
    await store.write("slot", new Uint8Array([7]));
    expect(adapter.current.get("slot")).toEqual(new Uint8Array([7]));
    expect(adapter.backups.get("slot")).toEqual(new Uint8Array([6]));
    expect([...adapter.setAsideCopies.values()]).toContainEqual(new Uint8Array([0]));
  });

  it("writes after a restore without reading the value again: it is the backup just checked", async () => {
    const adapter = new MemoryAdapter();
    const check = vi.fn((_key: string, bytes: Uint8Array) => bytes[0] !== 0);
    const store = memoryStore({ check, now: () => 1 }, adapter);
    await store.write("slot", new Uint8Array([1]));
    await store.write("slot", new Uint8Array([2]));
    const get = vi.spyOn(adapter, "get");
    expect(await store.restoreBackup("slot")).toBe(true);
    await store.write("slot", new Uint8Array([3]));
    expect(get).not.toHaveBeenCalled();
    expect(adapter.backups.get("slot")).toEqual(new Uint8Array([1]));
    // A value changed behind the store after the restore is still caught.
    adapter.current.set("slot", new Uint8Array([0]));
    await store.write("slot", new Uint8Array([4]));
    expect(get).toHaveBeenCalledOnce();
    expect(adapter.backups.get("slot")).toEqual(new Uint8Array([1]));
  });

  it("forgets the value after a restore that found no good backup", async () => {
    const adapter = new MemoryAdapter();
    const store = memoryStore({ check: (_key, bytes) => bytes[0] !== 0 }, adapter);
    await store.write("slot", new Uint8Array([1]));
    const get = vi.spyOn(adapter, "get");
    expect(await store.restoreBackup("slot")).toBe(false);
    await store.write("slot", new Uint8Array([2]));
    expect(get).toHaveBeenCalledOnce();
  });

  it("never rotates bad bytes another store wrote into an empty key between the read and the write", async () => {
    const adapter = new MemoryAdapter();
    const get = adapter.get.bind(adapter);
    let raced = false;
    adapter.get = async (key) => {
      const found = await get(key);
      if (!raced) {
        raced = true;
        adapter.current.set(key, new Uint8Array([0]));
      }
      return found;
    };
    const store = memoryStore({ check: (_key, bytes) => bytes[0] !== 0, now: () => 3 }, adapter);
    await store.write("slot", new Uint8Array([1]));
    expect(adapter.current.get("slot")).toEqual(new Uint8Array([1]));
    expect(adapter.backups.has("slot")).toBe(false);
    expect(adapter.setAsideCopies.get("slot.unreadable-3")).toEqual(new Uint8Array([0]));
  });

  it("gives up with an io error, writing nothing, when the value keeps changing under a write or a restore", async () => {
    const adapter = new MemoryAdapter();
    const plain = memoryStore({}, adapter);
    await plain.write("slot", new Uint8Array([1]));
    await plain.write("slot", new Uint8Array([2]));
    let n = 10;
    const get = adapter.get.bind(adapter);
    adapter.get = async (key) => {
      const found = await get(key);
      adapter.current.set(key, new Uint8Array([n++]));
      return found;
    };
    const getBackup = adapter.getBackup.bind(adapter);
    adapter.getBackup = async (key) => {
      const found = await getBackup(key);
      adapter.backups.set(key, new Uint8Array([n++]));
      return found;
    };
    const store = memoryStore({ check: () => true }, adapter);
    const backupBefore = adapter.backups.get("slot");
    await expect(store.write("slot", new Uint8Array([99]))).rejects.toBeInstanceOf(StorageIoError);
    // Only the racing reads changed the value: the store wrote nothing.
    expect(adapter.current.get("slot")).toEqual(new Uint8Array([n - 1]));
    expect(adapter.backups.get("slot")).toBe(backupBefore);
    expect(adapter.setAsideCopies.size).toBe(0);
    const current = adapter.current.get("slot");
    await expect(store.restoreBackup("slot")).rejects.toBeInstanceOf(StorageIoError);
    expect(adapter.current.get("slot")).toBe(current);
    expect(adapter.backups.get("slot")).toEqual(new Uint8Array([n - 1]));
    expect(adapter.setAsideCopies.size).toBe(0);
  });

  it("settles flush and close after a write that failed, which only that write's caller hears about", async () => {
    const adapter = new MemoryAdapter();
    adapter.put = async () => {
      throw new StorageIoError();
    };
    const store = memoryStore({}, adapter);
    const write = store.write("slot", new Uint8Array([1]));
    await expect(store.flush()).resolves.toBeUndefined();
    await expect(write).rejects.toBeInstanceOf(StorageIoError);
    const again = store.write("slot", new Uint8Array([2]));
    await expect(store.close()).resolves.toBeUndefined();
    await expect(again).rejects.toBeInstanceOf(StorageIoError);
    expect(adapter.current.has("slot")).toBe(false);
  });

  it("works with no options at all", async () => {
    const store = memoryStore();
    await store.write("a", new Uint8Array([1]));
    expect(await store.read("a")).toEqual(new Uint8Array([1]));
  });
});
