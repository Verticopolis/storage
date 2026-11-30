import { CLOSE_SCRIPT } from "../protocol.ts";

/**
 * The main process's half of the close hook: before it closes a window,
 * reloads it, moves it to another page or quits, the shell asks the page to
 * finish saving, and waits a bounded time for the answer.
 */

/** The part of Electron's `WebContents` this needs. */
export interface ScriptRunner {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

/**
 * How the page answered:
 * - `flushed`: every close hook ran without throwing and every queued call
 *   settled. A queued write can have failed: it told its caller. A game that
 *   must not close on a failed save awaits it in `beforeClose` and throws.
 * - `none`: the page has no store, so there was nothing to wait for.
 * - `timeout`: no answer within the deadline; the writes may still land.
 * - `failed`: the hook threw, or the page could not run the script.
 */
export type FlushResult = "flushed" | "none" | "timeout" | "failed";

/** Runs the page's close hooks and settles with how that went, within `timeoutMs`. */
export async function flushPage(page: ScriptRunner, timeoutMs = 5000): Promise<FlushResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<FlushResult>((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const answer = (async (): Promise<FlushResult> => {
    try {
      return (await page.executeJavaScript(CLOSE_SCRIPT)) === true ? "flushed" : "none";
    } catch {
      return "failed";
    }
  })();
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}
