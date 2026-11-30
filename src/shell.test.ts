import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  StorageFullError,
  StorageInvalidError,
  StorageIoError,
  StorageKeyError,
  StorageUnavailableError,
} from "./errors.ts";
import { storageRoute } from "./node/route.ts";
import { CLOSE_HOOK, CLOSE_SCRIPT } from "./protocol.ts";
import { openShellStore } from "./shell.ts";
import type { StoreOptions } from "./store.ts";
import { storeContract } from "./tests/contract.ts";
import { routeFetch } from "./tests/routeFetch.ts";

const root = await mkdtemp(join(tmpdir(), "vc-storage-shell-"));
afterAll(() => rm(root, { recursive: true, force: true }));

const hook = Symbol.for(CLOSE_HOOK);
const holder = globalThis as unknown as Record<symbol, unknown>;
afterEach(() => {
  delete holder[hook];
});

// Each contract store is its own host, so each gets its own folder.
const routes = new Map<string, ReturnType<typeof storageRoute>>();
storeContract("shell over the route", async (name: string, options?: StoreOptions) => {
  let route = routes.get(name);
  if (!route) routes.set(name, (route = storageRoute({ root, hosts: [name] })));
  const origin = `app://${name}`;
  return openShellStore({ ...options, origin, fetch: routeFetch(route, origin) });
});

const answering = (status: number, body?: unknown) =>
  vi.fn(async () => (body === undefined ? new Response(null, { status }) : Response.json(body, { status })));

describe("shell store", () => {
  it("rejects with StorageUnavailableError when the shell does not answer", async () => {
    const store = openShellStore({
      origin: "app://game",
      fetch: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await expect(store.read("slot")).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(store.write("slot", new Uint8Array([1]))).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  it("turns each refusal code into its error", async () => {
    const cases = [
      [507, { code: "full" }, StorageFullError],
      [400, { code: "key" }, StorageKeyError],
      [422, { code: "invalid" }, StorageInvalidError],
      [503, { code: "unavailable" }, StorageUnavailableError],
      [500, { code: 7 }, StorageIoError],
      [500, undefined, StorageIoError],
    ] as const;
    for (const [status, body, error] of cases) {
      const store = openShellStore({ origin: "app://game", fetch: answering(status, body) });
      await expect(store.read("slot")).rejects.toBeInstanceOf(error);
    }
  });

  it("refuses answers that are not what the protocol says", async () => {
    await expect(openShellStore({ origin: "app://g", fetch: answering(404) }).keys()).rejects.toBeInstanceOf(
      StorageIoError,
    );
    // A backup to restore, then a restore the shell says it does not know.
    const restore404 = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes("/backup/") ? new Response(new Uint8Array([1])) : new Response(null, { status: 404 }),
    );
    await expect(openShellStore({ origin: "app://g", fetch: restore404 }).restoreBackup("a")).rejects.toBeInstanceOf(
      StorageIoError,
    );
    await expect(openShellStore({ origin: "app://g", fetch: answering(200, ["a", 1]) }).keys()).rejects.toBeInstanceOf(
      StorageIoError,
    );
    const odd = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes("/backup/") ? new Response(new Uint8Array([1])) : Response.json({ restored: "yes" }),
    );
    expect(await openShellStore({ origin: "app://g", fetch: odd }).restoreBackup("a")).toBe(false);
  });

  it("sends the bytes as they are, to the page's own origin, never cached", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal("location", { origin: "app://my-game" });
    try {
      const store = openShellStore({ fetch: fetch as typeof globalThis.fetch });
      await store.write("autosave/one.sav", new Uint8Array([0, 255]));
    } finally {
      vi.unstubAllGlobals();
    }
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("app://my-game/api/storage/v1/value/autosave/one.sav?rotate=1");
    expect(init.method).toBe("PUT");
    expect(init.cache).toBe("no-store");
    expect(new Uint8Array(init.body as Uint8Array)).toEqual(new Uint8Array([0, 255]));
  });

  it("runs the game's last save, then every queued write, when the shell closes", async () => {
    const order: string[] = [];
    let land: () => void = () => undefined;
    const fetch = vi.fn(async () => {
      order.push("write started");
      await new Promise<void>((resolve) => (land = resolve));
      order.push("write landed");
      return new Response(null, { status: 204 });
    });
    const store = openShellStore({
      origin: "app://game",
      fetch,
      beforeClose: async () => {
        order.push("last save");
        void store.write("autosave/a.sav", new Uint8Array([1]));
      },
    });
    const closing = (0, eval)(CLOSE_SCRIPT) as Promise<boolean>;
    await vi.waitFor(() => expect(order).toContain("write started"));
    land();
    expect(await closing).toBe(true);
    expect(order).toEqual(["last save", "write started", "write landed"]);
  });

  it("answers false from the close script when the page has no store", async () => {
    expect(await ((0, eval)(CLOSE_SCRIPT) as Promise<boolean>)).toBe(false);
  });

  it("runs every store's hook in order, and still flushes when the last save throws", async () => {
    const flushed: string[] = [];
    const ok = vi.fn(async () => {
      flushed.push("first");
      return new Response(null, { status: 204 });
    });
    const one = openShellStore({ origin: "app://one", fetch: ok });
    void one.write("a", new Uint8Array([1]));
    const two = openShellStore({
      origin: "app://two",
      fetch: answering(204),
      beforeClose: () => {
        throw new Error("save failed");
      },
    });
    void two;
    await expect((0, eval)(CLOSE_SCRIPT) as Promise<boolean>).rejects.toThrow("save failed");
    expect(flushed).toEqual(["first"]);
  });
});
