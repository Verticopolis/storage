import { errorFor, StorageError, StorageIoError, StorageUnavailableError } from "./errors.ts";
import { BYTES_TYPE, CLOSE_HOOK, REQUEST_HEADER, ROUTE_PREFIX } from "./protocol.ts";
import { createGameStore, type GameStore, type StorageAdapter, type StoreOptions } from "./store.ts";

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

  private async send(path: string, init: RequestInit = {}): Promise<Response> {
    let response: Response;
    try {
      const headers = new Headers(init.headers);
      headers.set(REQUEST_HEADER, "1");
      response = await this.fetchFn(this.base + path, { ...init, headers, cache: "no-store" });
    } catch {
      // The shell did not answer at all: no route, or the window is going.
      throw new StorageUnavailableError();
    }
    if (!response.ok && response.status !== 404) throw await refusal(response);
    return response;
  }

  private async bytes(path: string): Promise<Uint8Array | null> {
    const response = await this.send(path);
    if (response.status === 404) return null;
    return new Uint8Array(await response.arrayBuffer());
  }

  get(key: string) {
    return this.bytes(`value/${key}`);
  }

  getBackup(key: string) {
    return this.bytes(`backup/${key}`);
  }

  async put(key: string, bytes: Uint8Array, rotate: boolean): Promise<void> {
    await this.send(`value/${key}?rotate=${rotate ? 1 : 0}`, {
      method: "PUT",
      headers: { "Content-Type": BYTES_TYPE },
      body: bytes as BodyInit,
    });
  }

  async setAside(key: string, at: number): Promise<void> {
    await this.send(`aside/${key}?at=${at}`, { method: "POST" });
  }

  async restore(key: string, at: number): Promise<boolean> {
    const response = await this.send(`restore/${key}?at=${at}`, { method: "POST" });
    if (response.status === 404) throw new StorageIoError();
    const body = (await response.json()) as { restored?: unknown };
    return body.restored === true;
  }

  async delete(key: string): Promise<void> {
    await this.send(`value/${key}`, { method: "DELETE" });
  }

  async list(): Promise<string[]> {
    const response = await this.send("keys");
    if (response.status === 404) throw new StorageIoError();
    const keys: unknown = await response.json();
    if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string")) throw new StorageIoError();
    return keys;
  }
}

type CloseHook = () => Promise<void>;

/** Adds `hook` to the page's close hooks, which the shell runs in order. */
function addCloseHook(hook: CloseHook): void {
  const name = Symbol.for(CLOSE_HOOK);
  const holder = globalThis as unknown as Record<symbol, CloseHook | undefined>;
  const before = holder[name];
  holder[name] = before
    ? async () => {
        await before();
        await hook();
      }
    : hook;
}

/**
 * Opens the page's store in its shell. Every call rejects with
 * `StorageUnavailableError` when the shell does not answer, so a game can
 * tell the player saving is off rather than lose saves quietly.
 */
export function openShellStore(options: ShellStoreOptions = {}): GameStore {
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const origin = options.origin ?? globalThis.location.origin;
  const store = createGameStore(new ShellAdapter(fetchFn, origin + ROUTE_PREFIX), options);
  const beforeClose = options.beforeClose;
  addCloseHook(async () => {
    try {
      await beforeClose?.();
    } finally {
      await store.flush();
    }
  });
  return store;
}
