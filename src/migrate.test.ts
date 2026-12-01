import { describe, expect, it, vi } from "vitest";
import { StorageInvalidError, StorageIoError } from "./errors.ts";
import { MemoryAdapter, memoryStore } from "./memory.ts";
import { digestOf } from "./digest.ts";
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

/** Options for a store with no check: every value it holds counts. */
const ALL = { check: () => true };

const text = async (store: GameStore, key: string) => {
  const bytes = await store.read(key);
  return bytes && new TextDecoder().decode(bytes);
};

describe("legacy migration", () => {
  it("copies on the first start and removes the old copies on the next", async () => {
    const store = memoryStore();
    const old = legacy({ "autosave/a.sav": "A", "progress.json": "P" });
    const first = await migrateLegacy(store, old, ALL);
    expect(first).toEqual({
      copied: ["autosave/a.sav", "progress.json"],
      removed: [],
      failed: [],
      conflicts: [],
      missing: [],
    });
    expect(await text(store, "autosave/a.sav")).toBe("A");
    expect(old.kept.size).toBe(2);
    const second = await migrateLegacy(store, old, ALL);
    expect(second).toEqual({
      copied: [],
      removed: ["autosave/a.sav", "progress.json"],
      failed: [],
      conflicts: [],
      missing: [],
    });
    expect(old.kept.size).toBe(0);
    expect(await migrateLegacy(store, old, ALL)).toEqual({
      copied: [],
      removed: [],
      failed: [],
      conflicts: [],
      missing: [],
    });
  });

  it("never writes old bytes over a value the store already has", async () => {
    const store = memoryStore();
    await store.write("autosave/a.sav", enc("newer"));
    const result = await migrateLegacy(store, legacy({ "autosave/a.sav": "stale" }), ALL);
    expect(result.copied).toEqual(["autosave/a.sav"]);
    expect(await text(store, "autosave/a.sav")).toBe("newer");
    expect(await store.readBackup("autosave/a.sav")).toBeNull();
  });

  it("never brings back a save the store no longer holds, and never deletes its old copy, the last one", async () => {
    const store = memoryStore();
    const old = legacy({ "autosave/a.sav": "A" });
    await migrateLegacy(store, old, ALL);
    // Removed on purpose or lost: the store cannot tell, so neither way loses a save.
    await store.remove("autosave/a.sav");
    for (let start = 0; start < 2; start++) {
      const result = await migrateLegacy(store, old, ALL);
      expect(result).toEqual({ copied: [], removed: [], failed: [], conflicts: [], missing: ["autosave/a.sav"] });
    }
    expect(await store.read("autosave/a.sav")).toBeNull();
    expect(old.remove).not.toHaveBeenCalled();
    expect(old.kept.get("autosave/a.sav")).toBe("A");
  });

  it("removes the old copy once the game writes the key again", async () => {
    const store = memoryStore();
    const old = legacy({ a: "A" });
    await migrateLegacy(store, old, ALL);
    await store.remove("a");
    expect((await migrateLegacy(store, old, ALL)).missing).toEqual(["a"]);
    await store.write("a", enc("played on"));
    expect(await migrateLegacy(store, old, ALL)).toEqual({
      copied: [],
      removed: ["a"],
      failed: [],
      conflicts: [],
      missing: [],
    });
    expect(old.kept.size).toBe(0);
    expect(await text(store, "a")).toBe("played on");
  });

  it("keeps the old copy while the store's value is one the check refuses", async () => {
    const adapter = new MemoryAdapter();
    const check = (key: string, bytes: Uint8Array) => key !== "a" || bytes[0] === 0x56;
    const store = memoryStore({ check }, adapter);
    const old = legacy({ a: "VA" });
    await migrateLegacy(store, old, { check });
    adapter.current.set("a", enc("damaged"));
    const result = await migrateLegacy(store, old, { check });
    expect(result.missing).toEqual(["a"]);
    expect(result.removed).toEqual([]);
    expect(old.kept.get("a")).toBe("VA");
    // A check that throws refuses too.
    const throwing = () => {
      throw new Error("does not decode");
    };
    expect((await migrateLegacy(store, old, { check: throwing })).missing).toEqual(["a"]);
    expect(old.kept.get("a")).toBe("VA");
  });

  it("keeps the old copy, and lists the key as failed, when the store's value cannot be read", async () => {
    const adapter = new MemoryAdapter();
    const store = memoryStore({}, adapter);
    const old = legacy({ a: "A" });
    await migrateLegacy(store, old, ALL);
    const get = adapter.get.bind(adapter);
    adapter.get = async (key) => {
      if (key === "a") throw new StorageIoError();
      return get(key);
    };
    const result = await migrateLegacy(store, old, ALL);
    expect(result.failed).toEqual(["a"]);
    expect(old.kept.get("a")).toBe("A");
  });

  it("never brings back a key that reappears in the old place after removal, and never deletes it", async () => {
    const store = memoryStore();
    const old = legacy({ k: "1" });
    await migrateLegacy(store, old, ALL);
    await migrateLegacy(store, old, ALL);
    await store.remove("k");
    old.kept.set("k", "an old tab wrote it again");
    const result = await migrateLegacy(store, old, ALL);
    expect(result).toEqual({ copied: [], removed: [], failed: [], conflicts: ["k"], missing: [] });
    expect(await store.read("k")).toBeNull();
    expect(old.kept.get("k")).toBe("an old tab wrote it again");
  });

  it("keeps an old copy written again after it was copied, and says so on every start", async () => {
    const store = memoryStore();
    const old = legacy({ "autosave/a.sav": "A" });
    await migrateLegacy(store, old, ALL);
    // An older build still open writes the old place after the copy.
    old.kept.set("autosave/a.sav", "played on in the old build");
    for (let start = 0; start < 2; start++) {
      const result = await migrateLegacy(store, old, ALL);
      expect(result.conflicts).toEqual(["autosave/a.sav"]);
      expect(result.removed).toEqual([]);
    }
    expect(old.remove).not.toHaveBeenCalled();
    expect(old.kept.get("autosave/a.sav")).toBe("played on in the old build");
    expect(await text(store, "autosave/a.sav")).toBe("A");
  });

  it("treats keys named like an object's own properties as plain keys", async () => {
    const store = memoryStore();
    const old = legacy({ a: "A" });
    old.kept.set("constructor", "C");
    const first = await migrateLegacy(store, old, ALL);
    expect([...first.copied].sort()).toEqual(["a", "constructor"]);
    expect(await text(store, "constructor")).toBe("C");
    const second = await migrateLegacy(store, old, ALL);
    expect([...second.removed].sort()).toEqual(["a", "constructor"]);
    expect(old.kept.size).toBe(0);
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
    const first = await migrateLegacy(store, old, ALL);
    expect(first).toEqual({ copied: ["a"], removed: [], failed: ["b", "c"], conflicts: [], missing: [] });
    adapter.put = put;
    await store.write("a", enc("played since"));
    const second = await migrateLegacy(store, old, ALL);
    expect(second.removed).toEqual(["a"]);
    expect(await text(store, "a")).toBe("played since");
    expect(await text(store, "b")).toBe("B");
    expect(await text(store, "c")).toBe("C");
  });

  it("lists a key it could not copy as failed, removes the bad copy, and keeps the old one", async () => {
    const adapter = new MemoryAdapter();
    const store = memoryStore({}, adapter);
    const old = legacy({ a: "A" });
    const put = adapter.put.bind(adapter);
    adapter.put = async (key, bytes, rotate, ifCurrent) =>
      put(key, key === "a" ? enc("torn") : bytes, rotate, ifCurrent);
    const result = await migrateLegacy(store, old, ALL);
    expect(result).toEqual({ copied: [], removed: [], failed: ["a"], conflicts: [], missing: [] });
    expect(adapter.current.has("a")).toBe(false);
    expect(old.kept.has("a")).toBe(true);
    adapter.put = put;
    expect((await migrateLegacy(store, old, ALL)).copied).toEqual(["a"]);
    expect(await text(store, "a")).toBe("A");
  });

  it("never removes a newer value another write left, nor the key's backup, when the read-back differs", async () => {
    const adapter = new MemoryAdapter();
    const store = memoryStore({}, adapter);
    const old = legacy({ a: "A" });
    const put = adapter.put.bind(adapter);
    adapter.put = async (key, bytes, rotate, ifCurrent) => {
      const landed = await put(key, bytes, rotate, ifCurrent);
      // Another tab's save lands right after the migration's copy.
      if (key === "a" && new TextDecoder().decode(bytes) === "A") await put("a", enc("newer"), true);
      return landed;
    };
    const result = await migrateLegacy(store, old, ALL);
    expect(result.failed).toEqual(["a"]);
    expect(await text(store, "a")).toBe("newer");
    expect(new TextDecoder().decode((await store.readBackup("a")) as Uint8Array)).toBe("A");
    expect(old.kept.has("a")).toBe(true);
    adapter.put = put;
    // The next start takes what the store holds as newer, as for any key it already holds.
    expect((await migrateLegacy(store, old, ALL)).copied).toEqual(["a"]);
    expect(await text(store, "a")).toBe("newer");
  });

  it("removes a bad copy only while it is still the bytes read back", async () => {
    const adapter = new MemoryAdapter();
    const store = memoryStore({}, adapter);
    const old = legacy({ a: "A" });
    const put = adapter.put.bind(adapter);
    adapter.put = async (key, bytes, rotate, ifCurrent) =>
      put(key, key === "a" ? enc("torn") : bytes, rotate, ifCurrent);
    const remove = adapter.delete.bind(adapter);
    adapter.delete = async (key, ifCurrent) => {
      // A save lands between the read-back and the remove.
      await put("a", enc("newer"), false);
      return remove(key, ifCurrent);
    };
    expect((await migrateLegacy(store, old, ALL)).failed).toEqual(["a"]);
    expect(await text(store, "a")).toBe("newer");
    expect(old.kept.has("a")).toBe(true);
  });

  it("writes its marker through the store's check, which must take keys it does not know", async () => {
    // A check for save files alone refuses the marker, so nothing can move.
    const strict = memoryStore({ check: (_key, bytes) => bytes[0] === 0x56 });
    await expect(migrateLegacy(strict, legacy({ a: "VA" }), ALL)).rejects.toBeInstanceOf(StorageInvalidError);
    expect(await strict.read("a")).toBeNull();
    // The same check, passing every other key, moves the save.
    const fair = memoryStore({ check: (key, bytes) => !key.startsWith("autosave/") || bytes[0] === 0x56 });
    expect((await migrateLegacy(fair, legacy({ "autosave/a.sav": "VA" }), ALL)).copied).toEqual(["autosave/a.sav"]);
  });

  it("lists a key the store's check refuses as failed", async () => {
    const store = memoryStore({ check: (key, bytes) => key !== "a" || bytes[0] === 0x56 });
    const result = await migrateLegacy(store, legacy({ a: "bad", b: "ok" }), ALL);
    expect(result.failed).toEqual(["a"]);
    expect(result.copied).toEqual(["b"]);
  });

  it("keeps the old copy when removing it fails, and removes it next time", async () => {
    const store = memoryStore();
    const old = legacy({ a: "A" });
    await migrateLegacy(store, old, ALL);
    const remove = old.remove;
    old.remove = () => {
      throw new Error("locked");
    };
    expect((await migrateLegacy(store, old, ALL)).removed).toEqual([]);
    old.remove = remove;
    expect((await migrateLegacy(store, old, ALL)).removed).toEqual(["a"]);
  });

  it("stops, touching nothing, when the marker does not parse", async () => {
    for (const marker of [
      "not json",
      "[]",
      '{"run":"x","keys":{}}',
      '{"run":1,"keys":{"a":{"state":"odd"}}}',
      '{"run":1,"keys":{"a":{"state":"removed"}}}',
      '{"run":1,"keys":{"a":{"state":"copied","run":1}}}',
      "null",
    ]) {
      const store = memoryStore();
      await store.write(DEFAULT_MARKER_KEY, enc(marker));
      const old = legacy({ a: "A" });
      await expect(migrateLegacy(store, old, ALL)).rejects.toBeInstanceOf(StorageIoError);
      expect(await store.read("a")).toBeNull();
      expect(old.kept.has("a")).toBe(true);
    }
  });

  it("skips an old entry named like the marker, and takes another marker key", async () => {
    const store = memoryStore();
    const result = await migrateLegacy(store, legacy({ "migrate/state": "x", a: "A" }), {
      markerKey: "migrate/state",
      check: () => true,
    });
    expect(result.copied).toEqual(["a"]);
    expect(JSON.parse((await text(store, "migrate/state")) as string)).toEqual({
      run: 1,
      keys: { a: { state: "copied", run: 1, digest: digestOf(enc("A")) } },
    });
  });

  it("rejects without touching the old place when the marker cannot be written", async () => {
    const adapter = new MemoryAdapter();
    adapter.put = async () => {
      throw new StorageIoError();
    };
    const old = legacy({ a: "A" });
    await expect(migrateLegacy(memoryStore({}, adapter), old, ALL)).rejects.toBeInstanceOf(StorageIoError);
    expect(old.remove).not.toHaveBeenCalled();
  });

  it("needs the store's check, and touches nothing without one", async () => {
    const store = memoryStore();
    const old = legacy({ a: "A" });
    // @ts-expect-error: the check is required.
    await expect(migrateLegacy(store, old)).rejects.toBeInstanceOf(TypeError);
    // @ts-expect-error: the check is required.
    await expect(migrateLegacy(store, old, {})).rejects.toBeInstanceOf(TypeError);
    expect(await store.keys()).toEqual([]);
    expect(old.kept.get("a")).toBe("A");
  });
});
