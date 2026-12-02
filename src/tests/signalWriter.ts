// Writes through a file store in a process of its own, and reports every
// change to a process signal's listeners it saw. A listener added and then
// removed sends the signal back to Node's default handling, which in an
// Electron main process ends Chromium's graceful quit on SIGTERM, so a store
// must make none.
//
// argv: <store folder>. Sends the changes as one message, then exits.
import { createFileStore } from "../node/fileStore.ts";

const SIGNALS = new Set(["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK", "SIGQUIT", "SIGABRT", "SIGALRM", "SIGUSR2"]);
const seen: string[] = [];
for (const method of [
  "on",
  "addListener",
  "once",
  "prependListener",
  "prependOnceListener",
  "off",
  "removeListener",
] as const) {
  const original = process[method].bind(process) as (event: string, listener: () => void) => NodeJS.Process;
  (process as unknown as Record<string, unknown>)[method] = (event: string, listener: () => void) => {
    if (SIGNALS.has(event)) seen.push(`${method} ${event}`);
    return original(event, listener);
  };
}

const store = await createFileStore(process.argv[2] as string);
await store.write("save.sav", new Uint8Array([1, 2, 3]));
await store.write("save.sav", new Uint8Array([4, 5, 6]));
await store.restoreBackup("save.sav");
await store.close();
process.send?.(seen, () => process.exit(0));
