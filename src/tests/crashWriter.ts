// Writes ever newer values to one key until it is killed, restoring the
// backup every fifth write (which copies the current value aside first). Each
// value is 512 KiB of one repeated byte, its generation, so a reader can tell
// a whole value from a torn one.
import { createFileStore } from "../node/fileStore.ts";

const dir = process.argv[2] as string;
const store = await createFileStore(dir);
const size = 512 * 1024;
process.send?.("ready");
for (let generation = 1; ; generation = (generation % 250) + 1) {
  await store.write("autosave/slot.sav", new Uint8Array(size).fill(generation));
  if (generation % 5 === 0) await store.restoreBackup("autosave/slot.sav");
  await store.write("progress.json", new TextEncoder().encode(JSON.stringify({ generation })));
}
