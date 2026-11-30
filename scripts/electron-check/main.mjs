// Runs the storage route inside the pinned Electron, the way a desktop shell
// mounts it, and drives a real sandboxed page against it. It checks what a
// unit test cannot: the headers Electron's protocol handler really passes,
// that another game's app:// host (listed, with a store of its own) is
// refused, that a host with no store is told saving is unavailable, that
// bytes survive the trip unchanged, and that the close hook flushes. Prints one JSON report and exits 0 only
// when every check passed.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, protocol } from "electron";
import { flushPage, storageRoute } from "../../lib/node/index.js";

const lib = fileURLToPath(new URL("../../lib/", import.meta.url));
const checks = [];
const seen = [];
const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// "other" is the second game in the shell: listed, so it has a store of its
// own, and hostile here, with no CSP to hold it back.
const HOSTILE = "other";

const page = (host) =>
  host === HOSTILE
    ? `<!doctype html><title>${host}</title>`
    : `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self'">
<title>${host}</title>
<script type="module" src="/boot.js"></script>`;

// The page's own script: the CSP allows no inline script, as in a real shell.
const boot = `import { openShellStore } from "/lib/shell.js";
globalThis.store = openShellStore({
  beforeClose: () => globalThis.store.write("autosave/last.sav", new Uint8Array([7, 7, 7])),
});`;

async function serve(route, request) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/api/storage/")) {
    seen.push({
      host: url.host,
      method: request.method,
      origin: request.headers.get("Origin"),
      site: request.headers.get("Sec-Fetch-Site"),
      referrer: request.referrer,
    });
  }
  const answer = await route.handle(request);
  if (answer) {
    if (url.pathname.startsWith("/api/storage/")) seen.at(-1).status = answer.status;
    return answer;
  }
  if (url.pathname === "/" || url.pathname === "/index.html") {
    return new Response(page(url.host), { headers: { "Content-Type": "text/html" } });
  }
  if (url.pathname === "/boot.js") return new Response(boot, { headers: { "Content-Type": "text/javascript" } });
  if (url.pathname.startsWith("/lib/") && !url.pathname.includes("..")) {
    const body = await readFile(join(lib, url.pathname.slice(5))).catch(() => null);
    if (body) return new Response(body, { headers: { "Content-Type": "text/javascript" } });
  }
  return new Response(null, { status: 404 });
}

async function open(host) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  await win.loadURL(`app://${host}/index.html`);
  if (host === HOSTILE) return win;
  await win.webContents.executeJavaScript(
    "new Promise((r, j) => { let n = 0; const t = () => globalThis.store ? r() : ++n > 500 ? j(new Error('no store')) : setTimeout(t, 10); t(); })",
  );
  return win;
}

const run = (win, code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`);

async function main() {
  const root = await mkdtemp(join(tmpdir(), "vc-storage-electron-"));
  try {
    const route = storageRoute({ root, hosts: ["game", "other"] });
    protocol.handle("app", (request) => serve(route, request));
    check("electron version", process.versions.electron === "45.5.0", process.versions.electron);

    const game = await open("game");
    const all = await run(
      game,
      `const bytes = new Uint8Array(256).map((_, i) => i);
       await store.write("autosave/one.sav", bytes);
       await store.write("autosave/one.sav", new Uint8Array([1, 2, 3]));
       const back = await store.read("autosave/one.sav");
       const backup = await store.readBackup("autosave/one.sav");
       return { back: [...back], backup: [...backup], keys: await store.keys() };`,
    );
    check("bytes round-trip", all.backup.length === 256 && all.backup.every((b, i) => b === i));
    check("current value", JSON.stringify(all.back) === "[1,2,3]");
    check("keys", JSON.stringify(all.keys) === '["autosave/one.sav"]', all.keys);

    // What Electron tells the handler about who sent a request. The route
    // needs none of it (see REQUEST_HEADER in protocol.ts); this records it.
    const writes = seen.filter((r) => r.host === "game" && r.method === "PUT");
    check("writes reached the route", writes.length > 0 && writes.every((r) => r.status === 204));
    const initiator = { origin: writes[0]?.origin, site: writes[0]?.site, referrer: writes[0]?.referrer };

    // Another game's page may not reach this game's store, by any request a
    // page can make: CORS fetches, and the no-cors ones that skip CORS.
    await run(game, `await store.write("autosave/one.sav", new Uint8Array([4, 5, 6]));`);
    const before = seen.length;
    const hostile = await open(HOSTILE);
    const cross = await run(
      hostile,
      `const out = {};
       const base = "app://game/api/storage/v1/";
       const tries = [
         ["GET", "value/autosave/one.sav", {}],
         ["GET", "keys", {}],
         ["DELETE", "value/autosave/one.sav", {}],
         ["PUT", "value/autosave/one.sav?rotate=1", { headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array([9]) }],
         ["POST", "restore/autosave/one.sav?at=1", { headers: { "X-Storage-Request": "1" } }],
         ["POST", "restore/autosave/one.sav?at=2", { mode: "no-cors" }],
         ["POST", "aside/autosave/one.sav?at=3", { mode: "no-cors", headers: { "X-Storage-Request": "1" } }],
         ["GET", "value/autosave/one.sav", { mode: "no-cors" }],
       ];
       for (const [method, path, init] of tries) {
         const name = method + " " + path + " " + (init.mode ?? "cors");
         try {
           const r = await fetch(base + path, { method, cache: "no-store", ...init });
           out[name] = r.type === "opaque" ? "opaque" : r.status;
         } catch (e) {
           out[name] = "blocked";
         }
       }
       return out;`,
    );
    const arrived = seen.slice(before).filter((r) => r.host === "game");
    check(
      "no other host's request was answered",
      arrived.every((r) => r.status === 403),
      { cross, arrived },
    );
    const after = await run(
      game,
      `return { now: [...(await store.read("autosave/one.sav"))], bak: [...(await store.readBackup("autosave/one.sav"))] };`,
    );
    check("another host changed nothing", JSON.stringify(after) === '{"now":[4,5,6],"bak":[1,2,3]}', after);
    const files = await readdir(join(root, "game", "autosave"));
    check(
      "no copy was set aside",
      files.every((f) => !f.includes("unreadable")),
      files,
    );

    // A page on a host with no store hears that saving is unavailable, and
    // nothing is written anywhere.
    const stranger = await open("stranger");
    const refused = await run(
      stranger,
      `try { await store.write("autosave/one.sav", new Uint8Array([1])); return "written"; } catch (e) { return e.code; }`,
    );
    check("a host with no store is told saving is unavailable", refused === "unavailable", refused);
    check("a host with no store gets no folder", !(await readdir(root)).includes("stranger"), await readdir(root));

    // The close hook: the page's last save lands before the shell closes it.
    const flushed = await flushPage(game.webContents, 5000);
    check("close hook flushes", flushed === "flushed", flushed);
    const saved = await readFile(join(root, "game", "autosave", "last.sav")).catch(() => null);
    check("last save on disk", saved && [...saved].join() === "7,7,7");
    const empty = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
    await empty.loadURL("data:text/html,<title>none</title>");
    check("a page with no store answers none", (await flushPage(empty.webContents, 2000)) === "none");

    process.stdout.write(`${JSON.stringify({ checks, initiator }, null, 2)}\n`);
    app.exit(checks.every((c) => c.ok) ? 0 : 1);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ checks, error: String(error?.stack ?? error) }, null, 2)}\n`);
    app.exit(1);
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

app.whenReady().then(main);
