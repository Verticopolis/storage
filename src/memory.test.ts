import { describe, expect, it, vi } from "vitest";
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

  it("checks again after a remove, a restore, a failed write or another store's write", async () => {
    const adapter = new MemoryAdapter();
    const store = memoryStore({ check: (_key, bytes) => bytes[0] !== 0, now: () => 1 }, adapter);
    const get = vi.spyOn(adapter, "get");
    const reads = () => get.mock.calls.filter(([key]) => key === "slot").length;
    await store.write("slot", new Uint8Array([1]));
    await store.remove("slot");
    await store.write("slot", new Uint8Array([2]));
    expect(reads()).toBe(2);
    await store.write("slot", new Uint8Array([3]));
    await store.restoreBackup("slot");
    await store.write("slot", new Uint8Array([4]));
    expect(reads()).toBe(3);
    const put = adapter.put.bind(adapter);
    adapter.put = async () => {
      throw new Error("disk");
    };
    await expect(store.write("slot", new Uint8Array([5]))).rejects.toThrow("disk");
    adapter.put = put;
    await store.write("slot", new Uint8Array([6]));
    expect(reads()).toBe(4);
    // Another store, with no check, writes bad bytes under the same key: the
    // next write finds them, sets them aside, and keeps the good backup.
    await memoryStore({}, adapter).write("slot", new Uint8Array([0]));
    await store.write("slot", new Uint8Array([7]));
    expect(adapter.current.get("slot")).toEqual(new Uint8Array([7]));
    expect(adapter.backups.get("slot")).toEqual(new Uint8Array([6]));
    expect([...adapter.setAsideCopies.values()]).toContainEqual(new Uint8Array([0]));
  });

  it("works with no options at all", async () => {
    const store = memoryStore();
    await store.write("a", new Uint8Array([1]));
    expect(await store.read("a")).toEqual(new Uint8Array([1]));
  });
});
