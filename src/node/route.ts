import { join } from "node:path";
import { StorageError, StorageFullError, StorageTooLargeError, type StorageErrorCode } from "../errors.ts";
import { isKey, isStampName, MAX_ASIDES, MAX_VALUE_BYTES } from "../keys.ts";
import { ANSWER_HEADER, BYTES_TYPE, REQUEST_HEADER, ROUTE_PREFIX, STATUS_FOR } from "../protocol.ts";
import { Queue } from "../queue.ts";
import { retryBudget } from "./busy.ts";
import { FileAdapter, fileError } from "./fileStore.ts";

/**
 * The main process's side of `protocol.ts`: answers a page's storage
 * requests from a file store kept for the page's host alone, under
 * `<root>/<host>/`. A host not listed in `hosts` gets no store. The host is
 * read from the request's own address, so a page can never name another
 * game's folder.
 *
 * Every request is checked before anything is read: the scheme, the host, the
 * `REQUEST_HEADER` (which only the page's own scripts can send: see
 * `protocol.ts`), the `Origin` header and `Sec-Fetch-Site` when a browser sent
 * them, the method, the path, the key, the query and, for a write, the type
 * and the size. A body larger than `maxBytes` is refused before it is read in
 * full. Every answer carries `ANSWER_HEADER`.
 *
 * The boundary holds only while the shell registers its scheme without the
 * `corsEnabled` privilege and no shell code answers a CORS preflight for the
 * storage path: either would let a page on another host send the header.
 *
 * Requests for one host run one at a time, in order, whichever window sends
 * them.
 */

export interface StorageRouteOptions {
  /** The folder holding one folder per host. */
  readonly root: string;
  /** The hosts that get a store, such as `["my-game"]`. */
  readonly hosts: readonly string[];
  /** The shell's scheme, without the colon. */
  readonly scheme?: string;
  /** The largest value a write may carry, in bytes. */
  readonly maxBytes?: number;
  /** How long a Windows read or write keeps retrying a busy file, in ms: a
   *  finite number, 0 or more (`storageRoute` throws a `TypeError` otherwise). */
  readonly busyRetryMs?: number;
}

export interface StorageRoute {
  /** The answer to `request`, or null when it is not a storage request. */
  handle(request: Request): Promise<Response | null>;
  /** Settles once every request for `host` received so far has been answered. */
  idle(host: string): Promise<void>;
}

type Operation = "value" | "backup" | "aside" | "asides" | "restore";
const OPERATIONS = new Set<string>(["value", "backup", "aside", "asides", "restore"]);

/** The methods each operation answers. */
const METHODS: Record<Operation, readonly string[]> = {
  value: ["GET", "PUT", "DELETE"],
  backup: ["GET"],
  aside: ["GET", "POST", "DELETE"],
  asides: ["GET"],
  restore: ["POST"],
};

/** The query parameters a request must carry, each exactly once, and no others. */
function queryFor(operation: Operation, method: string, search: URLSearchParams): readonly string[] {
  if (method === "PUT") return search.has("if") ? ["rotate", "if"] : ["rotate"];
  if (operation === "value" && method === "DELETE") return search.has("if") ? ["if"] : [];
  if (operation === "restore") return search.has("if") ? ["at", "if"] : ["at"];
  if (operation === "aside") return ["at"];
  return [];
}

function refuse(code: StorageErrorCode): Response {
  return Response.json({ code }, { status: STATUS_FOR[code] });
}

function forbidden(): Response {
  return new Response(null, { status: 403 });
}

/** The request's body, refused once it passes `max` bytes. */
async function readCapped(request: Request, max: number): Promise<Uint8Array> {
  const length = request.headers.get("Content-Length");
  if (length !== null && !(Number(length) <= max)) throw new StorageTooLargeError();
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new StorageTooLargeError();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

function bytesAnswer(bytes: Uint8Array | null): Response {
  if (!bytes) return new Response(null, { status: 404 });
  return new Response(bytes as BodyInit, { status: 200, headers: { "Content-Type": BYTES_TYPE } });
}

function stampOf(search: URLSearchParams): number | null {
  const at = search.get("at");
  return at !== null && isStampName(at) ? Number(at) : null;
}

export function storageRoute(options: StorageRouteOptions): StorageRoute {
  const scheme = options.scheme ?? "app";
  const maxBytes = Math.min(options.maxBytes ?? MAX_VALUE_BYTES, MAX_VALUE_BYTES);
  const busyRetryMs = retryBudget(options.busyRetryMs);
  const hosts = new Set(options.hosts);
  const adapters = new Map<string, Promise<FileAdapter>>();
  const queues = new Map<string, Queue>();

  const adapterFor = (host: string) => {
    let adapter = adapters.get(host);
    if (!adapter) {
      adapter = FileAdapter.open(join(options.root, host), busyRetryMs);
      adapter.catch(() => adapters.delete(host));
      adapters.set(host, adapter);
    }
    return adapter;
  };
  const queueFor = (host: string) => {
    let queue = queues.get(host);
    if (!queue) queues.set(host, (queue = new Queue()));
    return queue;
  };

  async function answer(request: Request, host: string, rest: string, search: URLSearchParams): Promise<Response> {
    const method = request.method;
    if (rest === "keys" || rest === "backups") {
      if (method !== "GET" || [...search.keys()].length > 0) return refuse("key");
      const adapter = await adapterFor(host);
      return Response.json((await (rest === "keys" ? adapter.list() : adapter.listBackups())).sort());
    }
    const slash = rest.indexOf("/");
    const operation = rest.slice(0, slash);
    const key = rest.slice(slash + 1);
    if (slash < 0 || !OPERATIONS.has(operation) || !isKey(key)) return refuse("key");
    if (!METHODS[operation as Operation].includes(method)) return new Response(null, { status: 405 });
    const params = [...search.keys()];
    const wants = queryFor(operation as Operation, method, search);
    if (params.length !== wants.length || !wants.every((p) => search.getAll(p).length === 1)) return refuse("key");
    const adapter = await adapterFor(host);

    if (operation === "asides") return Response.json(await adapter.listAsides(key));
    if (method === "GET" && operation !== "aside") {
      const bytes = operation === "value" ? await adapter.get(key) : await adapter.getBackup(key);
      return bytesAnswer(bytes);
    }
    if (method === "PUT") {
      const rotate = search.get("rotate");
      if (rotate !== "0" && rotate !== "1") return refuse("key");
      if (request.headers.get("Content-Type") !== BYTES_TYPE) return refuse("key");
      const ifCurrent = search.get("if") ?? undefined;
      const landed = await adapter.put(key, await readCapped(request, maxBytes), rotate === "1", ifCurrent);
      return new Response(null, { status: landed ? 204 : 412 });
    }
    if (method === "DELETE" && operation === "value") {
      const removed = await adapter.delete(key, search.get("if") ?? undefined);
      return new Response(null, { status: removed ? 204 : 412 });
    }
    const at = stampOf(search);
    if (at === null) return refuse("key");
    if (operation === "aside" && method === "GET") return bytesAnswer(await adapter.getAside(key, at));
    if (operation === "aside" && method === "DELETE") {
      await adapter.deleteAside(key, at);
      return new Response(null, { status: 204 });
    }
    // Both make a copy set aside, so both stop at the bound until the page prunes.
    if ((await adapter.listAsides(key)).length >= MAX_ASIDES) throw new StorageFullError();
    if (operation === "aside") {
      await adapter.setAside(key, at);
      return new Response(null, { status: 204 });
    }
    return Response.json({ restored: await adapter.restore(key, at, search.get("if") ?? undefined) });
  }

  async function route(request: Request): Promise<Response | null> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }
    if (url.protocol !== `${scheme}:` || !url.pathname.startsWith(ROUTE_PREFIX)) return null;
    const host = url.host;
    if (!hosts.has(host)) return refuse("unavailable");
    const own = `${scheme}://${host}`;
    const origin = request.headers.get("Origin");
    if (origin !== null && origin !== own) return forbidden();
    const site = request.headers.get("Sec-Fetch-Site");
    if (site !== null && site !== "same-origin") return forbidden();
    if (request.headers.get(REQUEST_HEADER) !== "1") return forbidden();
    const rest = url.pathname.slice(ROUTE_PREFIX.length);
    if (rest.includes("%") || url.hash) return refuse("key");
    return queueFor(host).add(null, async () => {
      try {
        return await answer(request, host, rest, url.searchParams);
      } catch (error) {
        const refusal = error instanceof StorageError ? error : fileError(error);
        return refuse(refusal.code);
      }
    });
  }

  return {
    async handle(request) {
      const answered = await route(request);
      answered?.headers.set(ANSWER_HEADER, "1");
      return answered;
    },
    idle: (host) => queueFor(host).add(null, async () => undefined),
  };
}
