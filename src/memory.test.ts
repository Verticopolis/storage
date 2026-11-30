import { describe, expect, it } from "vitest";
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

  it("works with no options at all", async () => {
    const store = memoryStore();
    await store.write("a", new Uint8Array([1]));
    expect(await store.read("a")).toEqual(new Uint8Array([1]));
  });
});
