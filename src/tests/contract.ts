import { describe, expect, it } from "vitest";
import { StorageInvalidError, StorageKeyError, StorageTooLargeError, StorageUnavailableError } from "../errors.ts";
import { MAX_VALUE_BYTES } from "../keys.ts";
import { digestOf, NO_VALUE } from "../digest.ts";
import type { GameStore, StoreOptions } from "../store.ts";

/**
 * The behavior every store shares, run against each adapter. `open` gives a
 * fresh, empty store each time it is called with a new name, and the same
 * store again for a name it has seen (so a test can reopen one).
 */
export type OpenStore = (name: string, options?: StoreOptions) => Promise<GameStore>;

const bytes = (...values: number[]) => new Uint8Array(values);
let count = 0;
const fresh = () => `store-${++count}`;

/** A check that accepts values starting with 0x56 ("V"), like a save header. */
const headerCheck = (_key: string, value: Uint8Array) => value[0] === 0x56;

export function storeContract(label: string, open: OpenStore): void {
  describe(`${label}: the store contract`, () => {
    it("reads back exactly the bytes written, every byte value included", async () => {
      const store = await open(fresh());
      const all = new Uint8Array(256).map((_, i) => i);
      await store.write("autosave/one.sav", all);
      expect(await store.read("autosave/one.sav")).toEqual(all);
      expect(await store.read("autosave/two.sav")).toBeNull();
    });

    it("keeps a copy, so changing the written array changes nothing", async () => {
      const store = await open(fresh());
      const value = bytes(1, 2, 3);
      const writing = store.write("a", value);
      value[0] = 9;
      await writing;
      expect(await store.read("a")).toEqual(bytes(1, 2, 3));
    });

    it("writes an empty value, which is still a value", async () => {
      const store = await open(fresh());
      await store.write("empty", new Uint8Array(0));
      expect(await store.read("empty")).toEqual(new Uint8Array(0));
      expect(await store.keys()).toEqual(["empty"]);
    });

    it("moves the old value to the backup on each write", async () => {
      const store = await open(fresh());
      expect(await store.readBackup("slot")).toBeNull();
      await store.write("slot", bytes(1));
      expect(await store.readBackup("slot")).toBeNull();
      await store.write("slot", bytes(2));
      expect(await store.readBackup("slot")).toEqual(bytes(1));
      await store.write("slot", bytes(3));
      expect(await store.read("slot")).toEqual(bytes(3));
      expect(await store.readBackup("slot")).toEqual(bytes(2));
    });

    it("restores the backup, and keeps the value it replaced", async () => {
      const store = await open(fresh());
      expect(await store.restoreBackup("slot")).toBe(false);
      await store.write("slot", bytes(1));
      expect(await store.restoreBackup("slot")).toBe(false);
      expect(await store.read("slot")).toEqual(bytes(1));
      await store.write("slot", bytes(2));
      expect(await store.restoreBackup("slot")).toBe(true);
      expect(await store.read("slot")).toEqual(bytes(1));
      expect(await store.readBackup("slot")).toEqual(bytes(1));
    });

    it("removes a value and its backup", async () => {
      const store = await open(fresh());
      await store.write("slot", bytes(1));
      await store.write("slot", bytes(2));
      await store.remove("slot");
      expect(await store.read("slot")).toBeNull();
      expect(await store.readBackup("slot")).toBeNull();
      expect(await store.keys()).toEqual([]);
      await store.remove("slot");
      await store.remove("never-written");
    });

    it("removes only while the value is the one named, when asked to", async () => {
      const store = await open(fresh());
      await store.write("slot", bytes(1));
      await store.write("slot", bytes(2));
      expect(await store.remove("slot", digestOf(bytes(1)))).toBe(false);
      expect(await store.remove("slot", NO_VALUE)).toBe(false);
      expect(await store.read("slot")).toEqual(bytes(2));
      expect(await store.readBackup("slot")).toEqual(bytes(1));
      expect(await store.remove("slot", digestOf(bytes(2)))).toBe(true);
      expect(await store.read("slot")).toBeNull();
      expect(await store.readBackup("slot")).toBeNull();
      expect(await store.remove("slot", NO_VALUE)).toBe(true);
      expect(await store.remove("slot")).toBe(true);
    });

    it("lists, reads and prunes the copies set aside, newest first, and only when asked", async () => {
      let clock = 1000;
      const store = await open(fresh(), { now: () => clock });
      expect(await store.asides("slot")).toEqual([]);
      for (const n of [1, 2, 3, 4]) {
        await store.write("slot", bytes(n, n));
        await store.write("slot", bytes(n));
        clock += 10;
        // The current value (n) is set aside, and its backup (n, n) comes back.
        expect(await store.restoreBackup("slot")).toBe(true);
      }
      await store.write("other", bytes(9));
      await store.write("other", bytes(8));
      expect(await store.restoreBackup("other")).toBe(true);
      expect(await store.asides("slot")).toEqual([
        { at: 1040, size: 1 },
        { at: 1030, size: 1 },
        { at: 1020, size: 1 },
        { at: 1010, size: 1 },
      ]);
      expect(await store.readAside("slot", 1030)).toEqual(bytes(3));
      expect(await store.readAside("slot", 1031)).toBeNull();
      expect(await store.readAside("never-written", 1030)).toBeNull();
      // A remove leaves them; only a prune takes them, oldest first.
      await store.remove("slot");
      expect((await store.asides("slot")).length).toBe(4);
      expect(await store.pruneAsides("slot", 2)).toBe(2);
      expect((await store.asides("slot")).map((c) => c.at)).toEqual([1040, 1030]);
      expect(await store.readAside("slot", 1010)).toBeNull();
      expect(await store.pruneAsides("slot", 5)).toBe(0);
      expect(await store.pruneAsides("slot", 0)).toBe(2);
      expect(await store.asides("slot")).toEqual([]);
      expect(await store.asides("other")).toEqual([{ at: 1040, size: 1 }]);
      expect(await store.keys()).toEqual(["other"]);
    });

    it("refuses a clock that cannot stamp a copy, setting nothing aside", async () => {
      for (const at of [1000.5, -1, Number.NaN]) {
        const name = fresh();
        const plain = await open(name);
        await plain.write("slot", bytes(1));
        await plain.write("slot", bytes(2));
        const store = await open(name, { now: () => at });
        await expect(store.restoreBackup("slot")).rejects.toBeInstanceOf(StorageKeyError);
        expect(await store.read("slot")).toEqual(bytes(2));
        expect(await store.asides("slot")).toEqual([]);
      }
    });

    it("refuses a copy past the largest stamp instead of searching forever", async () => {
      const store = await open(fresh(), { now: () => Number.MAX_SAFE_INTEGER });
      await store.write("slot", bytes(1));
      await store.write("slot", bytes(2));
      expect(await store.restoreBackup("slot")).toBe(true);
      await store.write("slot", bytes(3));
      // The one stamp the clock gives is taken, and there is none after it.
      await expect(store.restoreBackup("slot")).rejects.toBeInstanceOf(StorageKeyError);
      expect(await store.read("slot")).toEqual(bytes(3));
      expect(await store.asides("slot")).toEqual([{ at: Number.MAX_SAFE_INTEGER, size: 1 }]);
    });

    it("refuses a bad stamp or count for copies set aside, before anything is queued", async () => {
      const store = await open(fresh());
      for (const at of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2, "1" as unknown as number]) {
        await expect(store.readAside("slot", at)).rejects.toBeInstanceOf(StorageKeyError);
      }
      for (const keep of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(store.pruneAsides("slot", keep)).rejects.toBeInstanceOf(TypeError);
      }
      await expect(store.asides("Bad")).rejects.toBeInstanceOf(StorageKeyError);
      await expect(store.remove("slot", 5 as unknown as string)).rejects.toBeInstanceOf(TypeError);
    });

    it("removes a key that holds nothing, in a folder that does not exist too", async () => {
      const store = await open(fresh());
      await expect(store.remove("never")).resolves.toBe(true);
      await expect(store.remove("no/such/folder")).resolves.toBe(true);
      await store.write("no/such/kept", bytes(1));
      await expect(store.remove("no/such/folder")).resolves.toBe(true);
      expect(await store.keys()).toEqual(["no/such/kept"]);
    });

    it("lists keys sorted, by prefix, without backups or copies set aside", async () => {
      const store = await open(fresh());
      for (const key of ["progress.json", "autosave/b.sav", "autosave/a.sav", "autosave-old", "x/y/z"]) {
        await store.write(key, bytes(1));
      }
      await store.write("autosave/a.sav", bytes(2));
      await store.restoreBackup("autosave/a.sav");
      expect(await store.keys()).toEqual([
        "autosave-old",
        "autosave/a.sav",
        "autosave/b.sav",
        "progress.json",
        "x/y/z",
      ]);
      expect(await store.keys("autosave/")).toEqual(["autosave/a.sav", "autosave/b.sav"]);
      expect(await store.keys("nothing/")).toEqual([]);
    });

    it("lists the keys holding a backup, sorted, by prefix, without copies set aside", async () => {
      const store = await open(fresh());
      for (const key of ["towers/b", "towers/a", "other", "towers/a", "towers/b", "progress.json"]) {
        await store.write(key, bytes(1, key.length));
      }
      await store.write("towers/b", bytes(3));
      await store.write("once", bytes(1));
      await store.restoreBackup("towers/a");
      expect(await store.backupKeys()).toEqual(["towers/a", "towers/b"]);
      expect(await store.backupKeys("towers/b")).toEqual(["towers/b"]);
      expect(await store.backupKeys("nothing/")).toEqual([]);
      await store.remove("towers/a");
      expect(await store.backupKeys()).toEqual(["towers/b"]);
      await expect(store.backupKeys("A")).rejects.toBeInstanceOf(StorageKeyError);
    });

    it("keeps each store's values to itself", async () => {
      const one = await open(fresh());
      const two = await open(fresh());
      await one.write("slot", bytes(1));
      expect(await two.read("slot")).toBeNull();
      expect(await two.keys()).toEqual([]);
    });

    it("keeps values when the store is opened again", async () => {
      const name = fresh();
      const first = await open(name);
      await first.write("slot", bytes(1));
      await first.write("slot", bytes(2));
      await first.flush();
      const again = await open(name);
      expect(await again.read("slot")).toEqual(bytes(2));
      expect(await again.readBackup("slot")).toEqual(bytes(1));
    });

    it("runs calls in the order they were made", async () => {
      const store = await open(fresh());
      const seen: (Uint8Array | null)[] = [];
      const calls = [
        store.write("slot", bytes(1)),
        store.read("slot").then((v) => seen.push(v)),
        store.write("slot", bytes(2)),
        store.remove("slot"),
        store.read("slot").then((v) => seen.push(v)),
        store.write("slot", bytes(3)),
      ];
      await Promise.all(calls);
      expect(seen).toEqual([bytes(1), null]);
      expect(await store.read("slot")).toEqual(bytes(3));
      expect(await store.readBackup("slot")).toBeNull();
    });

    it("writes a burst of saves once and settles every one", async () => {
      const store = await open(fresh());
      await store.write("slot", bytes(0));
      const burst = [1, 2, 3, 4, 5].map((n) => store.write("slot", bytes(n)));
      await Promise.all(burst);
      expect(await store.read("slot")).toEqual(bytes(5));
      // The first of the burst may have started before the rest came in;
      // either way the backup is a value that really was current.
      expect([bytes(0), bytes(1)]).toContainEqual(await store.readBackup("slot"));
    });

    it("never lets a write move past a remove made after it", async () => {
      const store = await open(fresh());
      const order = [store.write("slot", bytes(1)), store.remove("slot"), store.write("slot", bytes(2))];
      await Promise.all(order);
      expect(await store.read("slot")).toEqual(bytes(2));
      expect(await store.readBackup("slot")).toBeNull();
    });

    it("finishes earlier calls on close, refuses later ones, and settles a second close with the first", async () => {
      const store = await open(fresh());
      let wrote = false;
      void store.write("slot", bytes(1)).then(() => (wrote = true));
      let closedFirst = false;
      void store.close().then(() => (closedFirst = true));
      await store.close();
      expect(closedFirst).toBe(true);
      expect(wrote).toBe(true);
      await expect(store.read("slot")).rejects.toBeInstanceOf(StorageUnavailableError);
      await expect(store.write("slot", bytes(2))).rejects.toBeInstanceOf(StorageUnavailableError);
    });

    it("settles flush after every call made before it", async () => {
      const store = await open(fresh());
      let done = false;
      void store.write("slot", bytes(1)).then(() => (done = true));
      await store.flush();
      expect(done).toBe(true);
    });

    it("refuses keys that break the rules, before anything is queued", async () => {
      const store = await open(fresh());
      for (const key of [
        "",
        "A",
        "../x",
        "a/../b",
        "con",
        "nul.txt",
        "a.",
        "a/b/c/d",
        "a.bak",
        "a.123",
        "a\\b",
        "/a",
      ]) {
        await expect(store.write(key, bytes(1))).rejects.toBeInstanceOf(StorageKeyError);
        await expect(store.read(key)).rejects.toBeInstanceOf(StorageKeyError);
      }
      await expect(store.keys("A")).rejects.toBeInstanceOf(StorageKeyError);
    });

    it("refuses a value that is not a Uint8Array, or is too large", async () => {
      const store = await open(fresh());
      await expect(store.write("slot", "text" as unknown as Uint8Array)).rejects.toBeInstanceOf(TypeError);
      const huge = { byteLength: MAX_VALUE_BYTES + 1 } as Uint8Array;
      Object.setPrototypeOf(huge, Uint8Array.prototype);
      await expect(store.write("slot", huge)).rejects.toBeInstanceOf(StorageTooLargeError);
      expect(await store.read("slot")).toBeNull();
    });

    it("with a check: refuses bad bytes and writes nothing", async () => {
      const store = await open(fresh(), { check: headerCheck });
      await store.write("slot", bytes(0x56, 1));
      await expect(store.write("slot", bytes(0, 1))).rejects.toBeInstanceOf(StorageInvalidError);
      expect(await store.read("slot")).toEqual(bytes(0x56, 1));
      expect(await store.readBackup("slot")).toBeNull();
    });

    it("with a check: never rotates a corrupt value into the backup", async () => {
      const name = fresh();
      const plain = await open(name);
      await plain.write("slot", bytes(0x56, 1));
      await plain.write("slot", bytes(0xff));
      await plain.flush();
      const checked = await open(name, { check: headerCheck, now: () => 1000 });
      await checked.write("slot", bytes(0x56, 2));
      expect(await checked.read("slot")).toEqual(bytes(0x56, 2));
      expect(await checked.readBackup("slot")).toEqual(bytes(0x56, 1));
    });

    it("with a check: restores only a good backup", async () => {
      const name = fresh();
      const plain = await open(name);
      await plain.write("slot", bytes(0xff));
      await plain.write("slot", bytes(0x56, 1));
      await plain.flush();
      const checked = await open(name, { check: headerCheck });
      expect(await checked.restoreBackup("slot")).toBe(false);
      expect(await checked.read("slot")).toEqual(bytes(0x56, 1));
    });

    it("with a check that throws on new bytes: the write is refused as invalid and nothing changes", async () => {
      const store = await open(fresh(), {
        check: async () => {
          throw new Error("decoder broke");
        },
      });
      await expect(store.write("slot", bytes(1))).rejects.toBeInstanceOf(StorageInvalidError);
      expect(await store.read("slot")).toBeNull();
    });

    it("with a check that throws on the current value: it is set aside and the new save lands", async () => {
      const name = fresh();
      const plain = await open(name);
      await plain.write("slot", bytes(0x56, 1));
      await plain.write("slot", bytes(0xff));
      await plain.flush();
      const throwing = (_key: string, b: Uint8Array) => {
        if (b[0] !== 0x56) throw new Error("decoder broke");
        return true;
      };
      const checked = await open(name, { check: throwing });
      await checked.write("slot", bytes(0x56, 2));
      expect(await checked.read("slot")).toEqual(bytes(0x56, 2));
      // The refused bytes never became the backup; the good one before stays.
      expect(await checked.readBackup("slot")).toEqual(bytes(0x56, 1));
    });

    it("with a check that throws on the backup: a restore answers false", async () => {
      const name = fresh();
      const plain = await open(name);
      await plain.write("slot", bytes(0xff));
      await plain.write("slot", bytes(0x56, 1));
      await plain.flush();
      const checked = await open(name, {
        check: (_key, b) => {
          if (b[0] !== 0x56) throw new Error("decoder broke");
          return true;
        },
      });
      expect(await checked.restoreBackup("slot")).toBe(false);
      expect(await checked.read("slot")).toEqual(bytes(0x56, 1));
    });

    it("writes the newest good bytes of a burst, and refuses only the bad ones", async () => {
      const store = await open(fresh(), { check: headerCheck });
      const busy = store.read("slot");
      const good = store.write("slot", bytes(0x56, 1));
      const bad = store.write("slot", bytes(0xff));
      await busy;
      await expect(good).resolves.toBeUndefined();
      await expect(bad).rejects.toBeInstanceOf(StorageInvalidError);
      expect(await store.read("slot")).toEqual(bytes(0x56, 1));
    });

    it("with a check: a write never rotates a value it did not check into the backup", async () => {
      const name = fresh();
      const other = await open(name);
      await other.write("slot", bytes(0x56, 1));
      await other.flush();
      let raced = false;
      const checked = await open(name, {
        now: () => 1000,
        check: async (key, value) => {
          if (key === "slot" && value[1] === 1 && !raced) {
            // Another store writes a bad value between this store's check and its write.
            raced = true;
            await other.write("slot", bytes(0xff));
            await other.flush();
          }
          return headerCheck(key, value);
        },
      });
      await checked.write("slot", bytes(0x56, 3));
      expect(raced).toBe(true);
      expect(await checked.read("slot")).toEqual(bytes(0x56, 3));
      expect(await checked.readBackup("slot")).toEqual(bytes(0x56, 1));
    });

    it("with a check: a restore never puts back a backup it did not check", async () => {
      const name = fresh();
      const other = await open(name);
      await other.write("slot", bytes(0x56, 1));
      await other.write("slot", bytes(0x56, 2));
      await other.flush();
      let raced = false;
      const checked = await open(name, {
        check: async (key, value) => {
          if (key === "slot" && value[1] === 1 && !raced) {
            // The backup turns bad between this store's check and its restore.
            raced = true;
            await other.write("slot", bytes(0xff));
            await other.write("slot", bytes(0x56, 4));
            await other.flush();
          }
          return headerCheck(key, value);
        },
      });
      expect(await checked.restoreBackup("slot")).toBe(false);
      expect(raced).toBe(true);
      expect(await checked.read("slot")).toEqual(bytes(0x56, 4));
      expect(await checked.readBackup("slot")).toEqual(bytes(0xff));
    });

    it("checks a burst from its newest bytes back, so newer good bytes cost one check", async () => {
      const seen: number[] = [];
      const store = await open(fresh(), {
        check: (key, value) => key !== "slot" || (seen.push(value[1] ?? 0), headerCheck(key, value)),
      });
      const busy = store.read("slot");
      const older = store.write("slot", bytes(0xff, 1));
      const newer = store.write("slot", bytes(0x56, 2));
      await busy;
      await expect(older).resolves.toBeUndefined();
      await expect(newer).resolves.toBeUndefined();
      expect(seen).toEqual([2]);
      expect(await store.read("slot")).toEqual(bytes(0x56, 2));
    });
  });
}
