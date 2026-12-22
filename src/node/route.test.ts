import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { digestOf } from "../digest.ts";
import { MAX_VALUE_BYTES } from "../keys.ts";
import { storageRoute } from "./route.ts";

const root = await mkdtemp(join(tmpdir(), "vc-storage-route-"));
afterAll(() => rm(root, { recursive: true, force: true }));

const own = "app://game";
const route = storageRoute({ root, hosts: ["game", "other"], maxBytes: 1024 });
const ours = { "X-Storage-Request": "1" };
const url = (path: string, host = "game") => `app://${host}/api/storage/v1/${path}`;

function send(
  path: string,
  init: RequestInit & { origin?: string | null; site?: string; bare?: boolean } = {},
  host?: string,
) {
  const headers = new Headers(init.headers);
  if (!init.bare) headers.set("X-Storage-Request", "1");
  const origin = init.origin === undefined ? own : init.origin;
  if (origin !== null) headers.set("Origin", origin);
  if (init.site) headers.set("Sec-Fetch-Site", init.site);
  return route.handle(new Request(url(path, host), { ...init, headers, duplex: "half" } as RequestInit));
}

const put = (key: string, body: BodyInit, extra: RequestInit & { origin?: string | null; bare?: boolean } = {}) =>
  send(`value/${key}?rotate=1`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body,
    ...extra,
  });

describe("storage route", () => {
  it("leaves alone a request that is not a storage request", async () => {
    expect(await route.handle(new Request("https://game/api/storage/v1/keys"))).toBeNull();
    expect(await route.handle(new Request("app://game/index.html"))).toBeNull();
    expect(await route.handle({ url: "not a url" } as Request)).toBeNull();
  });

  it("refuses an unlisted host as unavailable", async () => {
    const answer = await send("keys", { origin: "app://stranger" }, "stranger");
    expect(answer?.status).toBe(503);
    expect(await answer?.json()).toEqual({ code: "unavailable" });
    expect(answer?.headers.get("X-Storage-Answer")).toBe("1");
  });

  it("marks every answer it gives as its own", async () => {
    for (const answer of [
      await send("value/never", { origin: null }),
      await send("keys"),
      await send("keys", { bare: true }),
      await send("value/A"),
      await put("marked", new Uint8Array([1])),
    ]) {
      expect(answer?.headers.get("X-Storage-Answer")).toBe("1");
    }
  });

  it("lists the keys holding a backup, sorted, apart from the keys holding a value", async () => {
    await put("listed/b", new Uint8Array([1]));
    await put("listed/b", new Uint8Array([2]));
    await put("listed/a", new Uint8Array([1]));
    await put("listed/a", new Uint8Array([2]));
    await put("listed/c", new Uint8Array([1]));
    const answer = await send("backups");
    expect(answer?.status).toBe(200);
    expect(((await answer?.json()) as string[]).filter((k) => k.startsWith("listed/"))).toEqual([
      "listed/a",
      "listed/b",
    ]);
    const stranger = await send("backups", { origin: "app://stranger" }, "stranger");
    expect(stranger?.status).toBe(503);
  });

  it("round-trips bytes, and answers 404 for a missing value", async () => {
    expect((await put("slot", new Uint8Array([0, 1, 255])))?.status).toBe(204);
    const got = await send("value/slot", { origin: null });
    expect(got?.status).toBe(200);
    expect(got?.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(new Uint8Array(await (got as Response).arrayBuffer())).toEqual(new Uint8Array([0, 1, 255]));
    expect((await send("value/none", { origin: null }))?.status).toBe(404);
    expect((await send("backup/slot", { origin: null }))?.status).toBe(404);
  });

  it("writes on a condition only while the current value has the digest named", async () => {
    await put("cond", new Uint8Array([1]));
    const conditional = (bytes: number[], digest: string) =>
      send(`value/cond?rotate=1&if=${encodeURIComponent(digest)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(bytes),
      });
    expect((await conditional([2], "1:0:0"))?.status).toBe(412);
    expect(new Uint8Array(await ((await send("value/cond")) as Response).arrayBuffer())).toEqual(new Uint8Array([1]));
    expect((await conditional([2], digestOf(new Uint8Array([1]))))?.status).toBe(204);
    expect(new Uint8Array(await ((await send("value/cond")) as Response).arrayBuffer())).toEqual(new Uint8Array([2]));
    expect((await send("value/cond?rotate=1&if=a&if=b", { method: "PUT" }))?.status).toBe(400);
  });

  it("writes on the condition none only while the key holds no value", async () => {
    const conditional = () =>
      send("value/fresh?rotate=1&if=none", {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array([7]),
      });
    expect((await conditional())?.status).toBe(204);
    expect((await conditional())?.status).toBe(412);
  });

  it("restores on a condition only while the backup has the digest named", async () => {
    await put("back", new Uint8Array([1]));
    await put("back", new Uint8Array([2]));
    const restore = async (digest: string) =>
      (
        (await (await send(`restore/back?at=5&if=${encodeURIComponent(digest)}`, { method: "POST" }))?.json()) as {
          restored: boolean;
        }
      ).restored;
    expect(await restore(digestOf(new Uint8Array([9])))).toBe(false);
    expect(new Uint8Array(await ((await send("value/back")) as Response).arrayBuffer())).toEqual(new Uint8Array([2]));
    expect(await restore(digestOf(new Uint8Array([1])))).toBe(true);
    expect(new Uint8Array(await ((await send("value/back")) as Response).arrayBuffer())).toEqual(new Uint8Array([1]));
    expect((await send("restore/back?at=5&if=a&if=b", { method: "POST" }))?.status).toBe(400);
  });

  it("works with no Origin, Sec-Fetch-Site or referrer, the way Electron passes a request", async () => {
    expect((await send("keys", { origin: null }))?.status).toBe(200);
    expect((await put("slot", new Uint8Array([1]), { origin: null }))?.status).toBe(204);
    expect((await send("aside/slot?at=1", { method: "POST", origin: null }))?.status).toBe(204);
    expect((await send("value/slot", { method: "DELETE", origin: null }))?.status).toBe(204);
    const unsure = new Request(url("keys"), { headers: ours });
    expect((await route.handle(unsure))?.status).toBe(200);
  });

  it("refuses every request without the request header, a read included", async () => {
    await put("kept", new Uint8Array([1]));
    expect((await send("keys", { bare: true }))?.status).toBe(403);
    expect((await send("backups", { bare: true }))?.status).toBe(403);
    expect((await send("value/kept", { bare: true, origin: null }))?.status).toBe(403);
    expect((await send("restore/kept?at=1", { method: "POST", bare: true }))?.status).toBe(403);
    expect((await send("value/kept", { method: "DELETE", bare: true }))?.status).toBe(403);
    expect(
      (await put("kept", new Uint8Array([2]), { headers: { "Content-Type": "application/octet-stream" }, bare: true }))
        ?.status,
    ).toBe(403);
    expect((await send("value/kept", { headers: { "X-Storage-Request": "true" }, bare: true }))?.status).toBe(403);
    expect((await send("value/kept", { method: "OPTIONS" }))?.status).toBe(405);
    expect(new Uint8Array(await ((await send("value/kept")) as Response).arrayBuffer())).toEqual(new Uint8Array([1]));
  });

  it("refuses another origin in the header, even for a read", async () => {
    expect((await send("keys", { origin: "app://other" }))?.status).toBe(403);
    expect((await send("keys", { origin: "https://evil.example" }))?.status).toBe(403);
    expect((await send("keys", { origin: "null" }))?.status).toBe(403);
    expect((await send("backups", { origin: "app://other" }))?.status).toBe(403);
    expect((await put("slot", new Uint8Array([9]), { origin: "app://other" }))?.status).toBe(403);
  });

  it("refuses a cross-site or same-site fetch", async () => {
    expect((await send("keys", { site: "cross-site" }))?.status).toBe(403);
    expect((await send("keys", { site: "same-site" }))?.status).toBe(403);
    expect((await send("keys", { site: "none" }))?.status).toBe(403);
    expect((await send("keys", { site: "same-origin" }))?.status).toBe(200);
  });

  it("keeps each host in its own folder", async () => {
    await put("mine", new Uint8Array([1]));
    const theirs = await route.handle(new Request(url("value/mine", "other"), { headers: ours }));
    expect(theirs?.status).toBe(404);
    expect((await readdir(root)).sort()).toEqual(["game", "other"]);
  });

  it("refuses as unavailable a host whose folder is a link to another host's, touching neither", async () => {
    const shared = await mkdtemp(join(tmpdir(), "vc-storage-linked-"));
    try {
      await mkdir(join(shared, "first"));
      await writeFile(join(shared, "first", "slot"), "first's save");
      await symlink(join(shared, "first"), join(shared, "second"), process.platform === "win32" ? "junction" : "dir");
      const linked = storageRoute({ root: shared, hosts: ["first", "second"] });
      const ask = (host: string, path: string, init: RequestInit = {}) =>
        linked.handle(new Request(url(path, host), { ...init, headers: { ...ours, ...init.headers } }));
      const read = await ask("second", "value/slot");
      expect(read?.status).toBe(503);
      expect(await read?.json()).toEqual({ code: "unavailable" });
      const write = await ask("second", "value/slot?rotate=1", {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array([1]),
      });
      expect(write?.status).toBe(503);
      expect((await ask("second", "value/slot", { method: "DELETE" }))?.status).toBe(503);
      expect(await readFile(join(shared, "first", "slot"), "utf8")).toBe("first's save");
      expect((await ask("first", "value/slot"))?.status).toBe(200);
    } finally {
      await rm(shared, { recursive: true, force: true });
    }
  });

  it("refuses bad keys, encoded paths, fragments and unknown operations", async () => {
    for (const path of [
      "value/../x",
      "value/%2e%2e/x",
      "value/a%2Fb",
      "value/A",
      "value/con",
      "value/a.bak",
      "value/a.",
      "value/",
      "valuex/a",
      "nothing",
      "value/a#x",
    ]) {
      expect((await send(path, { origin: null }))?.status, path).toBe(400);
    }
  });

  it("allows each operation only its own methods and query", async () => {
    expect((await send("value/slot", { method: "POST" }))?.status).toBe(405);
    expect((await send("backup/slot", { method: "PUT" }))?.status).toBe(405);
    expect((await send("aside/slot?at=1", { method: "PUT", body: "x" }))?.status).toBe(405);
    expect((await send("asides/slot", { method: "DELETE" }))?.status).toBe(405);
    expect((await send("asides/slot?at=1"))?.status).toBe(400);
    expect((await send("aside/slot"))?.status).toBe(400);
    expect((await send("aside/slot?at=01"))?.status).toBe(400);
    expect((await send("aside/slot?at=1", { method: "DELETE" }))?.status).toBe(204);
    expect((await send("value/slot?if=none&x=1", { method: "DELETE" }))?.status).toBe(400);
    expect((await send("keys", { method: "POST" }))?.status).toBe(400);
    expect((await send("keys?x=1"))?.status).toBe(400);
    expect((await send("backups", { method: "POST" }))?.status).toBe(400);
    expect((await send("backups?x=1"))?.status).toBe(400);
    expect((await send("value/slot?x=1"))?.status).toBe(400);
    expect((await send("aside/slot", { method: "POST" }))?.status).toBe(400);
    expect((await send("aside/slot?at=1&at=2", { method: "POST" }))?.status).toBe(400);
    expect((await send("aside/slot?at=-1", { method: "POST" }))?.status).toBe(400);
    expect((await send("aside/slot?at=1.5", { method: "POST" }))?.status).toBe(400);
    expect((await send("value/slot?rotate=2", { method: "PUT", body: "x" }))?.status).toBe(400);
  });

  it("lists, reads and removes a key's copies set aside, and removes a value only on its condition", async () => {
    await put("kept", new Uint8Array([1]));
    await put("kept", new Uint8Array([2]));
    expect((await send("restore/kept?at=7", { method: "POST" }))?.status).toBe(200);
    const listed = await send("asides/kept");
    expect(await listed?.json()).toEqual([{ at: 7, size: 1 }]);
    const copy = await send("aside/kept?at=7");
    expect(copy?.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(new Uint8Array(await (copy as Response).arrayBuffer())).toEqual(new Uint8Array([2]));
    expect((await send("aside/kept?at=8"))?.status).toBe(404);
    expect((await send("value/kept?if=none", { method: "DELETE" }))?.status).toBe(412);
    const now = encodeURIComponent(digestOf(new Uint8Array([1])));
    expect((await send(`value/kept?if=${now}`, { method: "DELETE" }))?.status).toBe(204);
    expect((await send("value/kept"))?.status).toBe(404);
    expect((await send("aside/kept?at=7", { method: "DELETE" }))?.status).toBe(204);
    expect(await (await send("asides/kept"))?.json()).toEqual([]);
  });

  it("refuses to set a copy aside past the bound until one is pruned", async () => {
    await put("bounded", new Uint8Array([1]));
    for (let at = 1; at <= 32; at++) {
      expect((await send(`aside/bounded?at=${at}`, { method: "POST" }))?.status).toBe(204);
    }
    const full = await send("aside/bounded?at=99", { method: "POST" });
    expect(full?.status).toBe(507);
    expect(await full?.json()).toEqual({ code: "full" });
    await put("bounded", new Uint8Array([2]));
    expect((await send("restore/bounded?at=99", { method: "POST" }))?.status).toBe(507);
    expect(new Uint8Array(await (await send("value/bounded"))!.arrayBuffer())).toEqual(new Uint8Array([2]));
    expect((await send("aside/bounded?at=1", { method: "DELETE" }))?.status).toBe(204);
    expect((await send("restore/bounded?at=99", { method: "POST" }))?.status).toBe(200);
    expect(await (await send("asides/bounded"))?.json()).toHaveLength(32);
  });

  it("takes a write only as raw bytes", async () => {
    const asText = await send("value/slot?rotate=0", {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: "x",
    });
    expect(asText?.status).toBe(400);
  });

  it("refuses a body over the cap by its length, before reading it", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(512));
      },
    });
    const response = await put("big", body, {
      headers: { "Content-Type": "application/octet-stream", "Content-Length": "4096" },
    });
    expect(response?.status).toBe(413);
    expect(await response?.json()).toEqual({ code: "too-large" });
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it("stops reading a streamed body as soon as it passes the cap", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(512));
      },
    });
    const response = await put("big", body);
    expect(response?.status).toBe(413);
    expect(pulled).toBeLessThan(6);
    expect((await send("value/big", { origin: null }))?.status).toBe(404);
  });

  it("refuses a retry budget that is not a finite number of milliseconds, 0 or more", () => {
    for (const bad of [Number.NaN, -5, Number.POSITIVE_INFINITY]) {
      expect(() => storageRoute({ root, hosts: ["game"], busyRetryMs: bad })).toThrow(TypeError);
    }
    expect(storageRoute({ root, hosts: ["game"], busyRetryMs: 0 })).toBeTruthy();
  });

  it("never raises the cap past the store's own limit", async () => {
    const wide = storageRoute({ root, hosts: ["game"], maxBytes: MAX_VALUE_BYTES * 2 });
    const request = new Request(url("value/slot?rotate=1"), {
      method: "PUT",
      headers: {
        ...ours,
        Origin: own,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(MAX_VALUE_BYTES + 1),
      },
      body: new Uint8Array(1),
    });
    expect((await wide.handle(request))?.status).toBe(413);
  });

  it("answers set aside and restore as the protocol says", async () => {
    await put("r", new Uint8Array([1]));
    await put("r", new Uint8Array([2]));
    expect((await send("aside/r?at=10", { method: "POST" }))?.status).toBe(204);
    const restored = await send("restore/r?at=11", { method: "POST" });
    expect(await restored?.json()).toEqual({ restored: true });
    const none = await send("restore/fresh?at=12", { method: "POST" });
    expect(await none?.json()).toEqual({ restored: false });
    expect((await readdir(join(root, "game"))).filter((f) => f.startsWith("r.")).sort()).toEqual([
      "r.bak",
      "r.unreadable-10",
      "r.unreadable-11",
    ]);
  });

  it("answers a file system refusal with its code and no path", async () => {
    const blocked = storageRoute({ root: join(root, "game", "mine"), hosts: ["x"] });
    const response = await blocked.handle(new Request("app://x/api/storage/v1/keys", { headers: ours }));
    expect(response?.status).toBe(400);
    const text = await (response as Response).text();
    expect(text).toBe('{"code":"key"}');
  });

  it("runs one host's requests in order, whichever window sends them", async () => {
    const writes = [1, 2, 3, 4, 5].map((n) => put("ordered", new Uint8Array([n])));
    const read = send("value/ordered", { origin: null });
    await Promise.all(writes);
    expect(new Uint8Array(await ((await read) as Response).arrayBuffer())).toEqual(new Uint8Array([5]));
    await route.idle("game");
  });

  it("uses the scheme it is given", async () => {
    const custom = storageRoute({ root, hosts: ["game"], scheme: "vc" });
    expect(await custom.handle(new Request(url("keys")))).toBeNull();
    const response = await custom.handle(new Request("vc://game/api/storage/v1/keys", { headers: ours }));
    expect(response?.status).toBe(200);
  });
});
