import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// A scanner holding the save: the first reads of it fail busy, as on Windows.
let busyReads = 0;
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    readFile: vi.fn(async (...args: Parameters<typeof real.readFile>) => {
      if (String(args[0]).endsWith("slot.sav") && busyReads > 0) {
        busyReads--;
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return real.readFile(...args);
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
