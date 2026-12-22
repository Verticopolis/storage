import type { StorageErrorCode } from "./errors.ts";

/**
 * The requests a page inside a desktop shell sends to the shell's main
 * process, on the page's own origin. Each one is one `StorageAdapter`
 * operation; the page's `GameStore` queues and checks them, and the main
 * process serves them from a file store for that origin's host alone.
 *
 * | Request                              | Operation | Answer                       |
 * | ------------------------------------ | --------- | ---------------------------- |
 * | GET    value/<key>                   | get       | 200 bytes, or 404            |
 * | GET    backup/<key>                  | getBackup | 200 bytes, or 404            |
 * | PUT    value/<key>?rotate=1|0[&if=c] | put       | 204, or 412 when `c` fails   |
 * | POST   aside/<key>?at=<ms>           | setAside  | 204, or 507 `full`           |
 * | POST   restore/<key>?at=<ms>[&if=d]  | restore   | 200 JSON `{"restored":bool}`, or 507 `full` |
 * | DELETE value/<key>[?if=c]            | delete    | 204, or 412 when `c` fails   |
 * | GET    asides/<key>                  | listAsides | 200 JSON `[{"at":ms,"size":n}]` |
 * | GET    aside/<key>?at=<ms>           | getAside  | 200 bytes, or 404            |
 * | DELETE aside/<key>?at=<ms>           | deleteAside | 204                        |
 * | GET    keys                          | list      | 200 JSON array of keys       |
 * | GET    backups                       | listBackups | 200 JSON array of keys     |
 *
 * `if` makes a write, a remove or a restore conditional (`StorageAdapter.put`,
 * `delete` and `restore`): `c` is the current value's digest or `none`, `d`
 * the backup's digest.
 *
 * A key holds at most `MAX_ASIDES` copies set aside: past that, `aside` and
 * `restore` are refused as `full` until the page prunes some.
 *
 * A refusal answers JSON `{"code": <StorageErrorCode>}` with the status below.
 * A host the shell keeps no store for is refused as `unavailable`. Every
 * answer the route gives carries `ANSWER_HEADER: 1`, so the page can tell the
 * route's answer (a 404 for a key with no value, say) from a shell that never
 * mounted the route; an answer without it, or with a status the table does
 * not list for that request, means saving is unavailable.
 *
 * Every request carries `REQUEST_HEADER: 1`. A shell's protocol handler cannot
 * count on knowing who sent a request: Electron 45 passes it no `Origin`, no
 * `Sec-Fetch-Site` and no referrer, even for a same-origin write. The header
 * stands in: a page on another origin cannot send it, because a custom header
 * makes its fetch a CORS request, which a shell scheme without the
 * `corsEnabled` privilege blocks before the handler sees it, and the requests
 * that skip CORS (a `no-cors` fetch, a form, an image) cannot carry one.
 */

/** The header every storage request carries, with the value `1`. */
export const REQUEST_HEADER = "X-Storage-Request";

/** The header every answer from the route carries, with the value `1`. */
export const ANSWER_HEADER = "X-Storage-Answer";

/** Every storage request's path starts with this. */
export const ROUTE_PREFIX = "/api/storage/v1/";

/** The status each refusal answers with. */
export const STATUS_FOR: Record<StorageErrorCode, number> = {
  key: 400,
  invalid: 422,
  "too-large": 413,
  full: 507,
  unavailable: 503,
  io: 500,
};

/** The content type of every value sent either way. */
export const BYTES_TYPE = "application/octet-stream";

/** The name of the page's close hook on `globalThis`, as `Symbol.for(...)`. */
export const CLOSE_HOOK = "verticopolis.storage.close";

/**
 * The script a shell's main process runs in a page before it closes the
 * window, reloads it or quits: it runs the page's close hooks (the game's
 * last save, then every queued write) and settles with true once they have
 * all finished, or with false when the page has no store.
 */
export const CLOSE_SCRIPT = `(async () => { const hook = globalThis[Symbol.for(${JSON.stringify(CLOSE_HOOK)})]; if (typeof hook !== "function") return false; await hook(); return true; })()`;
