import { fork } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createFileStore } from "./fileStore.ts";

const base = await mkdtemp(join(tmpdir(), "vc-storage-crash-"));
afterAll(() => rm(base, { recursive: true, force: true }));

const writer = fileURLToPath(new URL("../tests/crashWriter.ts", import.meta.url));

/** Starts the writer, lets it run for `ms` after its first restore, then
 *  kills it outright. */
function killDuring(dir: string, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = fork(writer, [dir], { stdio: "ignore" });
    child.once("error", reject);
    child.once("message", () => setTimeout(() => child.kill("SIGKILL"), ms));
    child.once("exit", () => resolve());
  });
}

/** True when `value` is one generation's whole value. */
function whole(value: Uint8Array | null): boolean {
  if (!value) return true;
  return value.byteLength === 512 * 1024 && value.every((b) => b === value[0]);
}

describe("a write or a restore killed partway", () => {
  it("leaves every file with its old bytes or its new ones, every copy set aside whole, and no temporary files", async () => {
    const dir = join(base, "run");
    let saved = 0;
    let restored = 0;
    for (let round = 0; round < 12; round++) {
      await killDuring(dir, 20 + ((round * 37) % 120));
      const store = await createFileStore(dir);
      const current = await store.read("autosave/slot.sav");
      const backup = await store.readBackup("autosave/slot.sav");
      expect(whole(current)).toBe(true);
      if (current) saved++;
      expect(whole(backup)).toBe(true);
      const progress = await store.read("progress.json");
      if (progress) expect(JSON.parse(new TextDecoder().decode(progress))).toHaveProperty("generation");
      const files = [...(await readdir(dir)), ...(await readdir(join(dir, "autosave")).catch(() => []))];
      expect(files.filter((f) => /\.\d+$/.test(f))).toEqual([]);
      for (const aside of files.filter((f) => f.startsWith("slot.sav.unreadable-"))) {
        restored++;
        expect(whole(new Uint8Array(await readFile(join(dir, "autosave", aside))))).toBe(true);
      }
    }
    expect(saved).toBeGreaterThan(0);
    expect(restored).toBeGreaterThan(0);
  }, 60000);
});
