import { describe, expect, it, vi } from "vitest";
import { StorageIoError } from "./errors.ts";
import { MemoryAdapter, memoryStore } from "./memory.ts";
import { DEFAULT_MARKER_KEY, migrateLegacy, type LegacySource } from "./migrate.ts";
import type { GameStore } from "./store.ts";

const enc = (text: string) => new TextEncoder().encode(text);

/** An old place holding `entries`, like a game's localStorage. */
function legacy(entries: Record<string, string>) {
  const kept = new Map(Object.entries(entries));
  const source: LegacySource & { kept: Map<string, string> } = {
    kept,
    entries: () => [...kept].map(([key, text]) => ({ key, bytes: enc(text) })),
    remove: vi.fn((key: string) => void kept.delete(key)),
  };
  return source;
}

const text = async (store: GameStore, key: string) => {
  const bytes = await store.read(key);
  return bytes && new TextDecoder().decode(bytes);
};

describe("legacy migration", () => {
  it("copies on the first start and removes the old copies on the next", async () => {
    const store = memoryStore();
    const old = legacy({ "autosave/a.sav": "A", "progress.json": "P" });
    const first = await migrateLegacy(store, old);
    expect(first).toEqual({ copied: ["autosave/a.sav", "progress.json"], removed: [], failed: [] });
    expect(await text(store, "autosave/a.sav")).toBe("A");
    expect(old.kept.size).toBe(2);
    const second = await migrateLegacy(store, old);
    expect(second).toEqual({ copied: [], removed: ["autosave/a.sav", "progress.json"], failed: [] });
    expect(old.kept.size).toBe(0);
    expect(await migrateLegacy(store, old)).toEqual({ copied: [], removed: [], failed: [] });
  });

  it("never writes old bytes over a value the store already has", async () => {
    const store = memoryStore();
    await store.write("autosave/a.sav", enc("newer"));
    const result = await migrateLegacy(store, legacy({ "autosave/a.sav": "stale" }));
    expect(result.copied).toEqual(["autosave/a.sav"]);
    expect(await text(store, "autosave/a.sav")).toBe("newer");
    expect(await store.readBackup("autosave/a.sav")).toBeNull();
  });

  it("never brings back a save the game cleared after it was copied", async () => {
    const store = memoryStore();
    const old = legacy({ "autosave/a.sav": "A" });
    await migrateLegacy(store, old);
    await store.remove("autosave/a.sav");
    // The old copy is still there (the second start never came), and now it does.
    await migrateLegacy(store, old);
    expect(await store.read("autosave/a.sav")).toBeNull();
    expect(old.kept.size).toBe(0);
  });

  it("never brings back a key that reappears in the old place after removal", async () => {
    const store = memoryStore();
    const old = legacy({ k: "1" });
    await migrateLegacy(store, old);
    await migrateLegacy(store, old);
    await store.remove("k");
    old.kept.set("k", "an old tab wrote it again");
    const result = await migrateLegacy(store, old);
    expect(result.removed).toEqual(["k"]);
    expect(await store.read("k")).toBeNull();
  });

  it("resumes after an interrupted run without copying a key twice", async () => {
    const adapter = new MemoryAdapter();
    const store = memoryStore({}, adapter);
    const old = legacy({ a: "A", b: "B", c: "C" });
    const put = adapter.put.bind(adapter);
    let writes = 0;
    adapter.put = async (key, bytes, rotate) => {
      // The marker, then a, then the marker: everything after that is lost.
      if (++writes >= 4) throw new Error("killed");
      return put(key, bytes, rotate);
    };
    const first = await migrateLegacy(store, old);
    expect(first).toEqual({ copied: ["a"], removed: [], failed: ["b", "c"] });
    adapter.put = put;
    await store.write("a", enc("played since"));
    const second = await migrateLegacy(store, old);
    expect(second.removed).toEqual(["a"]);
    expect(await text(store, "a")).toBe("played since");
    expect(await text(store, "b")).toBe("B");
    expect(await text(store, "c")).toBe("C");
  });

  it("lists a key it could not copy as failed, removes the bad copy, and keeps the old one", async () => {
    const adapter = new MemoryAdapter();
    const store = memoryStore({}, adapter);
    const old = legacy({ a: "A" });
    const get = adapter.get.bind(adapter);
    adapter.get = async (key) => (key === "a" && adapter.current.has("a") ? enc("torn") : get(key));
    const result = await migrateLegacy(store, old);
    expect(result).toEqual({ copied: [], removed: [], failed: ["a"] });
    expect(adapter.current.has("a")).toBe(false);
    expect(old.kept.has("a")).toBe(true);
    adapter.get = get;
    expect((await migrateLegacy(store, old)).copied).toEqual(["a"]);
  });

  it("lists a key the store's check refuses as failed", async () => {
    const store = memoryStore({ check: (key, bytes) => key !== "a" || bytes[0] === 0x56 });
    const result = await migrateLegacy(store, legacy({ a: "bad", b: "ok" }));
    expect(result.failed).toEqual(["a"]);
    expect(result.copied).toEqual(["b"]);
  });

  it("keeps the old copy when removing it fails, and removes it next time", async () => {
    const store = memoryStore();
    const old = legacy({ a: "A" });
    await migrateLegacy(store, old);
    const remove = old.remove;
    old.remove = () => {
      throw new Error("locked");
    };
    expect((await migrateLegacy(store, old)).removed).toEqual([]);
    old.remove = remove;
    expect((await migrateLegacy(store, old)).removed).toEqual(["a"]);
  });

  it("stops, touching nothing, when the marker does not parse", async () => {
    for (const marker of [
      "not json",
      "[]",
      '{"run":"x","keys":{}}',
      '{"run":1,"keys":{"a":{"state":"odd"}}}',
      "null",
    ]) {
      const store = memoryStore();
      await store.write(DEFAULT_MARKER_KEY, enc(marker));
      const old = legacy({ a: "A" });
      await expect(migrateLegacy(store, old)).rejects.toBeInstanceOf(StorageIoError);
      expect(await store.read("a")).toBeNull();
      expect(old.kept.has("a")).toBe(true);
    }
  });

  it("skips an old entry named like the marker, and takes another marker key", async () => {
    const store = memoryStore();
    const result = await migrateLegacy(store, legacy({ "migrate/state": "x", a: "A" }), "migrate/state");
    expect(result.copied).toEqual(["a"]);
    expect(JSON.parse((await text(store, "migrate/state")) as string)).toEqual({
      run: 1,
      keys: { a: { state: "copied", run: 1 } },
    });
  });

  it("rejects without touching the old place when the marker cannot be written", async () => {
    const adapter = new MemoryAdapter();
    adapter.put = async () => {
      throw new StorageIoError();
    };
    const old = legacy({ a: "A" });
    await expect(migrateLegacy(memoryStore({}, adapter), old)).rejects.toBeInstanceOf(StorageIoError);
    expect(old.remove).not.toHaveBeenCalled();
  });
});
