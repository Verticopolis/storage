/** The codes Windows gives while another program (a virus scanner, an
 *  indexer, a backup tool) holds a file open. */
const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function codeOf(error: unknown): string {
  return String((error as { code?: unknown } | null)?.code ?? "");
}

/** How long a Windows read or write keeps retrying a busy file unless told. */
export const DEFAULT_BUSY_RETRY_MS = 2000;

/** `ms` as a retry budget: a finite number of milliseconds, 0 or more. Any
 *  other value (NaN would retry forever) is a `TypeError`. */
export function retryBudget(ms: number | undefined): number {
  if (ms === undefined) return DEFAULT_BUSY_RETRY_MS;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    throw new TypeError("busyRetryMs must be a finite number of milliseconds, 0 or more");
  }
  return ms;
}

/**
 * Runs `run`, and on Windows runs it again while it fails because the file
 * is busy, waiting 10 ms and then longer each time, for at most `retryMs`.
 * Any other failure, and any failure elsewhere, is thrown at once.
 */
export async function whileBusy<T>(run: () => Promise<T>, retryMs: number, platform = process.platform): Promise<T> {
  const deadline = Date.now() + retryMs;
  for (let wait = 10; ; wait = Math.min(wait * 2, 200)) {
    try {
      return await run();
    } catch (error) {
      if (platform !== "win32" || !BUSY.has(codeOf(error)) || Date.now() >= deadline) throw error;
      await sleep(wait);
    }
  }
}
