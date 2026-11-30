// Runs a fixed sequence of store calls until it is killed: for each
// generation g, write the save (rotating the last one into the backup), on
// every even g restore the backup (which copies the current value aside
// first), then write the progress file. Each save is 512 KiB of one repeated
// byte, its generation, so a reader can tell a whole value from a torn one.
//
// After each call finishes it appends a line to the journal with a
// synchronous write, which survives the kill, so the test knows exactly which
// calls completed. It reports ready once its first restore is done.
//
// argv: <store folder> <journal file> <kill at>. With a kill at of n > 0 it
// kills itself just before the n-th fsync or rename after ready, so a test can
// stop it at every step of a write and a restore: a temporary file written
// but not synced, synced but not renamed, the backup renamed but not the
// value, and the copy set aside but the value not yet replaced.
import { appendFileSync } from "node:fs";
import fs from "node:fs";
import { createFileStore } from "../node/fileStore.ts";

const [dir, journal, killAtArg] = process.argv.slice(2) as [string, string, string?];
const killAt = Number(killAtArg ?? 0);
let armed = false;
let events = 0;
for (const name of ["fsync", "rename"] as const) {
  const original = fs[name] as (...args: unknown[]) => unknown;
  (fs as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
    if (armed && ++events === killAt) process.kill(process.pid, "SIGKILL");
    return original.apply(fs, args);
  };
}

const store = await createFileStore(dir);
const size = 512 * 1024;
const done = (step: string) => appendFileSync(journal, `${step}\n`);
for (let generation = 1; ; generation = (generation % 250) + 1) {
  await store.write("autosave/slot.sav", new Uint8Array(size).fill(generation));
  done(`write ${generation}`);
  if (generation % 2 === 0) {
    done(`restore ${(await store.restoreBackup("autosave/slot.sav")) ? 1 : 0}`);
    if (!armed) {
      armed = true;
      process.send?.("ready");
    }
  }
  await store.write("progress.json", new TextEncoder().encode(JSON.stringify({ generation })));
  done(`progress ${generation}`);
}
