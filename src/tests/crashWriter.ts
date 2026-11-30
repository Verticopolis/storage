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
// argv: <store folder> <journal file> <kill at> [bad]. With a kill at of
// n > 0 it kills itself just before the n-th fsync or rename after ready, so
// a test can stop it at every step of a write and a restore: a temporary file
// written but not synced, synced but not renamed, the backup renamed but not
// the value, and the copy set aside but the value not yet replaced.
//
// With `bad` it runs one checked write instead: it writes generations 1 and
// 2, plants bad bytes (all zero, which the check refuses) over the current
// save, arms, and writes generation 3 through a store whose check refuses
// them, so the store sets the bad value aside and then writes without
// rotating. It kills itself once that write is done, so every run ends the
// same way.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fs from "node:fs";
import { createFileStore } from "../node/fileStore.ts";

const [dir, journal, killAtArg, mode] = process.argv.slice(2) as [string, string, string?, string?];
const killAt = Number(killAtArg ?? 0);
let armed = false;
let events = 0;
/** Kills the writer, saying so first in the journal: on Windows a process
 *  that kills itself exits with code 1 and no signal, so the test needs the
 *  line to tell this kill from a writer that threw. */
const die = () => {
  appendFileSync(journal, "killed\n");
  process.kill(process.pid, "SIGKILL");
};
for (const name of ["fsync", "rename"] as const) {
  const original = fs[name] as (...args: unknown[]) => unknown;
  (fs as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
    if (armed && ++events === killAt) die();
    return original.apply(fs, args);
  };
}

const SAVE = "autosave/slot.sav";
const size = 512 * 1024;
const save = (generation: number) => new Uint8Array(size).fill(generation);
const done = (step: string) => appendFileSync(journal, `${step}\n`);

if (mode === "bad") {
  const plain = await createFileStore(dir);
  await plain.write(SAVE, save(1));
  await plain.write(SAVE, save(2));
  await plain.close();
  writeFileSync(join(dir, "autosave", "slot.sav"), save(0));
  const checked = await createFileStore(dir, { check: (key, bytes) => key !== SAVE || bytes[0] !== 0 });
  armed = true;
  await checked.write(SAVE, save(3));
  done("write 3");
  die();
  await new Promise(() => undefined);
}

const store = await createFileStore(dir);
for (let generation = 1; ; generation = (generation % 250) + 1) {
  await store.write(SAVE, save(generation));
  done(`write ${generation}`);
  if (generation % 2 === 0) {
    done(`restore ${(await store.restoreBackup(SAVE)) ? 1 : 0}`);
    if (!armed) {
      armed = true;
      process.send?.("ready");
    }
  }
  await store.write("progress.json", new TextEncoder().encode(JSON.stringify({ generation })));
  done(`progress ${generation}`);
}
