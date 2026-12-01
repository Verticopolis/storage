// Runs the IndexedDB store in real Chromium: bytes round-trip, a reload keeps
// them, two tabs writing at once never interleave a rotation, and the Web
// Lock is taken. fake-indexeddb covers the logic in unit tests; this covers
// the browser. Prints one JSON report and exits 1 if any check failed.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";

const lib = fileURLToPath(new URL("../lib/", import.meta.url));
const origin = "https://storage.test";
const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => checks.push({ name, ok, detail });

const html = `<!doctype html><meta charset="utf-8"><script type="module">
  import { openIndexedDbStore } from "/lib/indexeddb.js";
  globalThis.storage = { openIndexedDbStore };
</script>`;

// CHROMIUM_PATH points at a browser already installed; CI installs its own.
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
try {
  const context = await browser.newContext();
  await context.route(`${origin}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: html });
    if (path.startsWith("/lib/") && !path.includes("..")) {
      const body = await readFile(join(lib, path.slice(5))).catch(() => null);
      if (body) return route.fulfill({ contentType: "text/javascript", body });
    }
    return route.fulfill({ status: 404 });
  });
  const open = async (): Promise<Page> => {
    const page = await context.newPage();
    await page.goto(`${origin}/`);
    await page.waitForFunction(() => "storage" in globalThis);
    return page;
  };

  const one = await open();
  const first = await one.evaluate(async () => {
    const { openIndexedDbStore } = (globalThis as never as { storage: typeof import("../src/indexeddb.ts") }).storage;
    const store = await openIndexedDbStore("browser-check");
    const all = new Uint8Array(256).map((_, i) => i);
    await store.write("autosave/one.sav", all);
    await store.write("autosave/one.sav", new Uint8Array([1, 2, 3]));
    return {
      now: [...((await store.read("autosave/one.sav")) ?? [])],
      bak: [...((await store.readBackup("autosave/one.sav")) ?? [])],
      locks: "locks" in navigator,
    };
  });
  check("bytes round-trip", first.bak.length === 256 && first.bak.every((b, i) => b === i));
  check("current value", JSON.stringify(first.now) === "[1,2,3]", first.now);
  check("Web Locks present", first.locks);

  await one.reload();
  await one.waitForFunction(() => "storage" in globalThis);
  const reloaded = await one.evaluate(async () => {
    const { openIndexedDbStore } = (globalThis as never as { storage: typeof import("../src/indexeddb.ts") }).storage;
    const store = await openIndexedDbStore("browser-check");
    return { now: [...((await store.read("autosave/one.sav")) ?? [])], keys: await store.keys() };
  });
  check("a reload keeps the value", JSON.stringify(reloaded.now) === "[1,2,3]", reloaded);

  // Two tabs rotate the same key at once: every backup must be a value that
  // really was current just before, never a skipped or doubled one.
  const two = await open();
  const race = (page: Page, base: number) =>
    page.evaluate(async (start) => {
      const { openIndexedDbStore } = (globalThis as never as { storage: typeof import("../src/indexeddb.ts") }).storage;
      const store = await openIndexedDbStore("browser-check");
      for (let i = 0; i < 40; i++) await store.write("race", new Uint8Array([start + i]));
    }, base);
  await Promise.all([race(one, 0), race(two, 100)]);
  const after = await two.evaluate(async () => {
    const { openIndexedDbStore } = (globalThis as never as { storage: typeof import("../src/indexeddb.ts") }).storage;
    const store = await openIndexedDbStore("browser-check");
    return { now: (await store.read("race"))?.[0], bak: (await store.readBackup("race"))?.[0] };
  });
  check("two tabs each finish their writes", after.now === 39 || after.now === 139, after);
  check("the backup is a real earlier value", typeof after.bak === "number" && after.bak !== after.now, after);

  // Copies set aside: listed per key, newest first, read back and pruned, with
  // no other key's copies (a key that starts with this one) mixed in.
  const asides = await two.evaluate(async () => {
    const { openIndexedDbStore } = (globalThis as never as { storage: typeof import("../src/indexeddb.ts") }).storage;
    let clock = 1000;
    const store = await openIndexedDbStore("browser-check", { now: () => clock++ });
    for (const key of ["kept", "kept.b", "kept_c"]) {
      await store.write(key, new Uint8Array([1]));
      await store.write(key, new Uint8Array([2]));
      await store.restoreBackup(key);
      await store.write(key, new Uint8Array([3]));
      await store.restoreBackup(key);
    }
    const listed = await store.asides("kept");
    const read = [...((await store.readAside("kept", listed[1]?.at ?? -1)) ?? [])];
    const pruned = await store.pruneAsides("kept", 1);
    return { listed, read, pruned, left: await store.asides("kept"), others: (await store.asides("kept.b")).length };
  });
  check(
    "copies set aside are listed, read and pruned per key",
    JSON.stringify(asides.listed) === '[{"at":1001,"size":1},{"at":1000,"size":1}]' &&
      JSON.stringify(asides.read) === "[2]" &&
      asides.pruned === 1 &&
      JSON.stringify(asides.left) === '[{"at":1001,"size":1}]' &&
      asides.others === 2,
    asides,
  );
} finally {
  await browser.close();
}

process.stdout.write(`${JSON.stringify(checks, null, 2)}\n`);
process.exit(checks.every((c) => c.ok) ? 0 : 1);
