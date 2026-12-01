import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { StorageUnavailableError } from "../errors.ts";

/** Copies set aside whose `lstat` fails with this code; none while null. */
let failCopies: string | null = null;

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: vi.fn(async (path: string, ...rest: []) => {
      if (failCopies && /\.unreadable-\d+$/.test(path)) {
        throw Object.assign(new Error(`${failCopies}: ${path}`), { code: failCopies });
      }
      return fs.lstat(path, ...rest);
    }),
  };
});

const { createFileStore } = await import("./fileStore.ts");

const base = await mkdtemp(join(tmpdir(), "vc-storage-lstat-"));
afterAll(() => rm(base, { recursive: true, force: true }));

describe("file store listing copies set aside", () => {
  it("reports a copy it cannot look at, and leaves out only one already gone", async () => {
    const store = await createFileStore(join(base, "game"), { now: () => 5 });
    await store.write("slot", new Uint8Array([1]));
    await store.write("slot", new Uint8Array([2]));
    expect(await store.restoreBackup("slot")).toBe(true);
    try {
      failCopies = "EACCES";
      await expect(store.asides("slot")).rejects.toBeInstanceOf(StorageUnavailableError);
      // Removed between reading the folder and looking at it: simply gone.
      failCopies = "ENOENT";
      expect(await store.asides("slot")).toEqual([]);
    } finally {
      failCopies = null;
    }
    expect(await store.asides("slot")).toEqual([{ at: 5, size: 1 }]);
  });
});
