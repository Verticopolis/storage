import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// A scanner holding the save: the first reads of it, or the first removals
// of the file whose name ends in `busyUnlinkOf`, fail busy, as on Windows.
let busyReads = 0;
let busyUnlinks = 0;
let busyUnlinkOf = "slot.sav";
const busy = () => Object.assign(new Error("EBUSY"), { code: "EBUSY" });
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    readFile: vi.fn(async (...args: Parameters<typeof real.readFile>) => {
      if (String(args[0]).endsWith("slot.sav") && busyReads > 0) {
        busyReads--;
        throw busy();
      }
      return real.readFile(...args);
    }),
    unlink: vi.fn(async (...args: Parameters<typeof real.unlink>) => {
      if (String(args[0]).endsWith(busyUnlinkOf) && busyUnlinks > 0) {
        busyUnlinks--;
        throw busy();
      }
      return real.unlink(...args);
    }),
  };
});

const { createFileStore } = await import("./fileStore.ts");
const base = await mkdtemp(join(tmpdir(), "vc-storage-busy-"));
afterAll(() => rm(base, { recursive: true, force: true }));

const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  busyReads = 0;
  busyUnlinks = 0;
  busyUnlinkOf = "slot.sav";
});

describe("a read of a busy file", () => {
  it("on Windows, waits for the file and reads it", async () => {
    const store = await createFileStore(join(base, "windows"));
    await store.write("slot.sav", new Uint8Array([4, 2]));
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    busyReads = 3;
    expect(await store.read("slot.sav")).toEqual(new Uint8Array([4, 2]));
    expect(busyReads).toBe(0);
  });

  it("elsewhere, fails at once", async () => {
    const store = await createFileStore(join(base, "linux"));
    await store.write("slot.sav", new Uint8Array([1]));
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    busyReads = 1;
    await expect(store.read("slot.sav")).rejects.toMatchObject({ code: "io" });
  });
});

describe("removing a busy file", () => {
  it("on Windows, waits for the value and its backup and removes both", async () => {
    const store = await createFileStore(join(base, "remove-windows"));
    await store.write("slot.sav", new Uint8Array([1]));
    await store.write("slot.sav", new Uint8Array([2]));
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    busyUnlinkOf = "slot.sav.bak";
    busyUnlinks = 3;
    await store.remove("slot.sav");
    busyUnlinkOf = "slot.sav";
    busyUnlinks = 3;
    await store.write("slot.sav", new Uint8Array([3]));
    await store.remove("slot.sav");
    expect(busyUnlinks).toBe(0);
    expect(await store.read("slot.sav")).toBeNull();
    expect(await store.readBackup("slot.sav")).toBeNull();
  });

  it("takes the backup first, so a remove that fails can never bring the value back", async () => {
    const store = await createFileStore(join(base, "remove-order"));
    await store.write("slot.sav", new Uint8Array([1]));
    await store.write("slot.sav", new Uint8Array([2]));
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    busyUnlinks = 1;
    await expect(store.remove("slot.sav")).rejects.toMatchObject({ code: "io" });
    // The value stays, with no backup left behind it.
    expect(await store.read("slot.sav")).toEqual(new Uint8Array([2]));
    expect(await store.readBackup("slot.sav")).toBeNull();
    expect(await store.restoreBackup("slot.sav")).toBe(false);
  });
});

describe("the retry budget", () => {
  it("refuses one that is not a finite number of milliseconds, 0 or more", async () => {
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      await expect(createFileStore(join(base, "budget"), { busyRetryMs: bad })).rejects.toBeInstanceOf(TypeError);
    }
    await createFileStore(join(base, "budget"), { busyRetryMs: 0 });
  });
});
