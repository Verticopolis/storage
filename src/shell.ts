import { errorFor, StorageError, StorageIoError, StorageKeyError, StorageUnavailableError } from "./errors.ts";
import { ANSWER_HEADER, BYTES_TYPE, CLOSE_HOOK, REQUEST_HEADER, ROUTE_PREFIX } from "./protocol.ts";
import { isStamp } from "./keys.ts";
import { createGameStore, type AsideCopy, type GameStore, type StorageAdapter, type StoreOptions } from "./store.ts";

/**
 * The store for a page inside a desktop shell: every operation is a request
 * to the shell's main process on the page's own origin (see `protocol.ts`),
 * which keeps the bytes in files. The bytes travel as they are, never as
 * text. The page names no folder and no game: the main process takes both
 * from the origin the request came from.
 */

export interface ShellStoreOptions extends StoreOptions {
  /** Runs first when the shell is about to close, reload or quit: the
   *  game's last save. The store then finishes every queued write. */
  readonly beforeClose?: () => void | Promise<void>;
  /** The fetch to use; the page's own by default. */
  readonly fetch?: typeof fetch;
  /** The origin the requests go to; the page's own by default. */
  readonly origin?: string;
}

type Fetch = typeof fetch;

/** The store error a refused request answered with. */
async function refusal(response: Response): Promise<StorageError> {
  try {
    const body = (await response.json()) as { code?: unknown };
    return errorFor(typeof body.code === "string" ? body.code : "io");
  } catch {
    return new StorageIoError();
  }
}

class ShellAdapter implements StorageAdapter {
  private readonly fetchFn: Fetch;
  private readonly base: string;

  constructor(fetchFn: Fetch, base: string) {
    this.fetchFn = fetchFn;
    this.base = base;
  }

  /** Sends a request and answers the route's reply when its status is one
   *  of `expected`. A reply that is not the route's (no route mounted, the
   *  window going) is `StorageUnavailableError`; the route's refusal is its
   *  own error. */
  private async send(path: string, expected: readonly number[], init: RequestInit = {}): Promise<Response> {
    let response: Response;
    try {
      const headers = new Headers(init.headers);
      headers.set(REQUEST_HEADER, "1");
      response = await this.fetchFn(this.base + path, { ...init, headers, cache: "no-store" });
    } catch {
      // The shell did not answer at all: no route, or the window is going.
      throw new StorageUnavailableError();
    }
    if (response.headers.get(ANSWER_HEADER) !== "1") throw new StorageUnavailableError();
    if (expected.includes(response.status)) return response;
    if (response.ok) throw new StorageIoError();
    throw await refusal(response);
  }

  private async bytes(path: string): Promise<Uint8Array | null> {
    const response = await this.send(path, [200, 404]);
    if (response.status === 404) return null;
    if (response.headers.get("Content-Type") !== BYTES_TYPE) throw new StorageIoError();
    return new Uint8Array(await response.arrayBuffer());
  }

  get(key: string) {
    return this.bytes(`value/${key}`);
  }

  getBackup(key: string) {
    return this.bytes(`backup/${key}`);
  }

  async put(key: string, bytes: Uint8Array, rotate: boolean, ifCurrent?: string): Promise<boolean> {
    const condition = ifCurrent === undefined ? "" : `&if=${encodeURIComponent(ifCurrent)}`;
    const response = await this.send(`value/${key}?rotate=${rotate ? 1 : 0}${condition}`, [204, 412], {
      method: "PUT",
      headers: { "Content-Type": BYTES_TYPE },
      body: bytes as BodyInit,
    });
    return response.status === 204;
  }

  async setAside(key: string, at: number): Promise<void> {
    await this.send(`aside/${key}?at=${at}`, [204], { method: "POST" });
  }

  async restore(key: string, at: number, ifBackup?: string): Promise<boolean> {
    const condition = ifBackup === undefined ? "" : `&if=${encodeURIComponent(ifBackup)}`;
    const response = await this.send(`restore/${key}?at=${at}${condition}`, [200], { method: "POST" });
    const body = (await response.json().catch(() => null)) as { restored?: unknown } | null;
    if (typeof body?.restored !== "boolean") throw new StorageIoError();
    return body.restored;
  }

  async delete(key: string, ifCurrent?: string): Promise<boolean> {
    const condition = ifCurrent === undefined ? "" : `?if=${encodeURIComponent(ifCurrent)}`;
    const response = await this.send(`value/${key}${condition}`, [204, 412], { method: "DELETE" });
    return response.status === 204;
  }

  async listAsides(key: string): Promise<AsideCopy[]> {
    const response = await this.send(`asides/${key}`, [200]);
    const copies: unknown = await response.json().catch(() => null);
    const valid = (c: unknown): c is AsideCopy => {
      const { at, size } = (c ?? {}) as { at?: unknown; size?: unknown };
      return isStamp(at) && isStamp(size);
    };
    if (!Array.isArray(copies) || !copies.every(valid)) throw new StorageIoError();
    return copies.map(({ at, size }) => ({ at, size }));
  }

  getAside(key: string, at: number) {
    return this.bytes(`aside/${key}?at=${at}`);
  }

  async deleteAside(key: string, at: number): Promise<void> {
    await this.send(`aside/${key}?at=${at}`, [204], { method: "DELETE" });
  }

  list(): Promise<string[]> {
    return this.keyList("keys");
  }

  /** An older route reads `backups` as a key it refuses; this page then
   *  has no way to list backups, so it says the store is unavailable. */
  listBackups(): Promise<string[]> {
    return this.keyList("backups").catch((error: unknown) => {
      throw error instanceof StorageKeyError ? new StorageUnavailableError() : error;
    });
  }

  private async keyList(path: "keys" | "backups"): Promise<string[]> {
    const response = await this.send(path, [200]);
    const keys: unknown = await response.json().catch(() => null);
    if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string")) throw new StorageIoError();
    return keys;
  }
}

type CloseHook = () => Promise<void>;

/** The page's close hooks, kept on `globalThis` so every copy of this
 *  package loaded in the page shares them. */
function closeHooks(): Set<CloseHook> {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  const name = Symbol.for(`${CLOSE_HOOK}.hooks`);
  let hooks = holder[name] as Set<CloseHook> | undefined;
  if (!hooks) {
    hooks = new Set();
    holder[name] = hooks;
    const all = hooks;
    // The shell calls this one function. Every hook runs, in the order the
    // stores opened, even when one before it fails; then it fails with them.
    holder[Symbol.for(CLOSE_HOOK)] = async () => {
      const errors: unknown[] = [];
      for (const hook of [...all]) {
        try {
          await hook();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, "a close hook failed");
    };
  }
  return hooks;
}

/**
 * Opens the page's store in its shell. Every call rejects with
 * `StorageUnavailableError` when the shell does not answer, so a game can
 * tell the player saving is off rather than lose saves quietly. `close()`
 * removes the store's close hook.
 */
export function openShellStore(options: ShellStoreOptions = {}): GameStore {
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const origin = options.origin ?? globalThis.location.origin;
  const store = createGameStore(new ShellAdapter(fetchFn, origin + ROUTE_PREFIX), options);
  const beforeClose = options.beforeClose;
  const hooks = closeHooks();
  const hook: CloseHook = async () => {
    try {
      await beforeClose?.();
    } finally {
      await store.flush();
    }
  };
  hooks.add(hook);
  return {
    ...store,
    close: async () => {
      hooks.delete(hook);
      await store.close();
    },
  };
}
