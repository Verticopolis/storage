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
import { ANSWER_HEADER, CLOSE_HOOK, CLOSE_SCRIPT } from "./protocol.ts";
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
  delete holder[Symbol.for(`${CLOSE_HOOK}.hooks`)];
});

// Each contract store is its own host, so each gets its own folder.
const routes = new Map<string, ReturnType<typeof storageRoute>>();
storeContract("shell over the route", async (name: string, options?: StoreOptions) => {
  let route = routes.get(name);
  if (!route) routes.set(name, (route = storageRoute({ root, hosts: [name] })));
  const origin = `app://${name}`;
  return openShellStore({ ...options, origin, fetch: routeFetch(route, origin) });
});

/** An answer as the route gives one, marked as its own. */
function routeAnswer(status: number, body?: unknown, bytes?: Uint8Array): Response {
  const headers = { [ANSWER_HEADER]: "1" };
  if (bytes) {
    return new Response(bytes as BodyInit, {
      status,
      headers: { ...headers, "Content-Type": "application/octet-stream" },
    });
  }
  return body === undefined ? new Response(null, { status, headers }) : Response.json(body, { status, headers });
}

const answering = (status: number, body?: unknown) => vi.fn(async () => routeAnswer(status, body));

describe("shell store", () => {
  it("says an older route that reads backups as a key it refuses is unavailable", async () => {
    const urls: string[] = [];
    const older = vi.fn(async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return routeAnswer(400, { code: "key" });
    });
    await expect(openShellStore({ origin: "app://g", fetch: older }).backupKeys()).rejects.toBeInstanceOf(
      StorageUnavailableError,
    );
    expect(urls).toEqual([expect.stringMatching(/\/backups$/)]);
    // Other refusals keep their own error.
    await expect(
      openShellStore({ origin: "app://g", fetch: answering(507, { code: "full" }) }).backupKeys(),
    ).rejects.toBeInstanceOf(StorageFullError);
  });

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
      String(url).includes("/backup/") ? routeAnswer(200, undefined, new Uint8Array([1])) : routeAnswer(404),
    );
    await expect(openShellStore({ origin: "app://g", fetch: restore404 }).restoreBackup("a")).rejects.toBeInstanceOf(
      StorageIoError,
    );
    await expect(openShellStore({ origin: "app://g", fetch: answering(200, ["a", 1]) }).keys()).rejects.toBeInstanceOf(
      StorageIoError,
    );
    const odd = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes("/backup/")
        ? routeAnswer(200, undefined, new Uint8Array([1]))
        : routeAnswer(200, { restored: "yes" }),
    );
    await expect(openShellStore({ origin: "app://g", fetch: odd }).restoreBackup("a")).rejects.toBeInstanceOf(
      StorageIoError,
    );
    // A value that is not bytes, and a write answered as if it were a read.
    await expect(openShellStore({ origin: "app://g", fetch: answering(200, [1]) }).read("a")).rejects.toBeInstanceOf(
      StorageIoError,
    );
    await expect(
      openShellStore({ origin: "app://g", fetch: answering(200) }).write("a", new Uint8Array([1])),
    ).rejects.toBeInstanceOf(StorageIoError);
    // Copies set aside listed in a shape the protocol does not have, and a remove answered as a read.
    for (const listed of [{ at: 1 }, [{ at: -1, size: 1 }], [{ at: 1, size: "1" }], [null]]) {
      await expect(
        openShellStore({ origin: "app://g", fetch: answering(200, listed) }).asides("a"),
      ).rejects.toBeInstanceOf(StorageIoError);
    }
    await expect(openShellStore({ origin: "app://g", fetch: answering(200) }).remove("a")).rejects.toBeInstanceOf(
      StorageIoError,
    );
  });

  it("never takes an answer the route did not give, so no save is lost to a missing route", async () => {
    // A shell that never mounted the route answers from its file server.
    const files = vi.fn(async () => new Response(null, { status: 404 }));
    const store = openShellStore({ origin: "app://g", fetch: files });
    await expect(store.write("a", new Uint8Array([1]))).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(store.read("a")).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(store.remove("a")).rejects.toBeInstanceOf(StorageUnavailableError);
    const ok = vi.fn(async () => new Response(null, { status: 204 }));
    await expect(
      openShellStore({ origin: "app://g", fetch: ok }).write("a", new Uint8Array([1])),
    ).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  it("is unavailable on a host the route keeps no store for", async () => {
    const route = storageRoute({ root, hosts: ["listed"] });
    const store = openShellStore({ origin: "app://unlisted", fetch: routeFetch(route, "app://unlisted") });
    await expect(store.write("a", new Uint8Array([1]))).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(store.read("a")).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  it("sends the bytes as they are, to the page's own origin, never cached", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => routeAnswer(204));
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
      return routeAnswer(204);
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

  it("runs every store's hook in order, even after one fails, then fails with them", async () => {
    const ran: string[] = [];
    const one = openShellStore({
      origin: "app://one",
      fetch: answering(204),
      beforeClose: () => {
        ran.push("one");
        throw new Error("save failed");
      },
    });
    const two = openShellStore({
      origin: "app://two",
      fetch: vi.fn(async () => {
        ran.push("two wrote");
        return routeAnswer(204);
      }),
      beforeClose: async () => {
        ran.push("two");
        void two.write("a", new Uint8Array([1]));
      },
    });
    void one;
    await expect((0, eval)(CLOSE_SCRIPT) as Promise<boolean>).rejects.toBeInstanceOf(AggregateError);
    expect(ran).toEqual(["one", "two", "two wrote"]);
  });

  it("lets a closed store go: its hook no longer runs, and later calls are refused", async () => {
    const ran: string[] = [];
    const old = openShellStore({ origin: "app://g", fetch: answering(204), beforeClose: () => void ran.push("old") });
    const fresh = openShellStore({ origin: "app://g", fetch: answering(204), beforeClose: () => void ran.push("new") });
    await old.close();
    await old.close();
    await expect(old.write("a", new Uint8Array([1]))).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(old.read("a")).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(await ((0, eval)(CLOSE_SCRIPT) as Promise<boolean>)).toBe(true);
    expect(ran).toEqual(["new"]);
    void fresh;
  });
});
