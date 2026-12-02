import { randomBytes } from "node:crypto";
import fs from "node:fs";

/** How many temporary names a write tries before it gives up. */
const NAME_TRIES = 8;

function codeOf(error: unknown): string {
  return String((error as { code?: unknown } | null)?.code ?? "");
}

/** Runs a callback-style `fs` call as a promise. */
function call<T>(run: (done: (error: NodeJS.ErrnoException | null, value?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => run((error, value) => (error ? reject(error) : resolve(value as T))));
}

/** A temporary name beside `file`: `<file>.<digits>`, the shape a store
 *  clears when it opens. */
export function tempName(file: string): string {
  return `${file}.${randomBytes(4).readUInt32BE(0)}`;
}

/** Writes all of `bytes` to `fd`. */
async function writeAll(fd: number, bytes: Uint8Array): Promise<void> {
  for (let at = 0; at < bytes.byteLength;) {
    at += await call<number>((done) => fs.write(fd, bytes, at, bytes.byteLength - at, null, done));
  }
}

/**
 * Writes `bytes` to `file` atomically: a temporary file beside it, created
 * new (never one that is there already), written, flushed to disk, then
 * renamed over `file`. A failure removes the temporary file; a crash may
 * leave one, which the store clears when it next opens.
 *
 * It listens for no process signal, so it never changes how the host
 * process (an Electron main process included) handles one.
 */
export async function writeAtomic(file: string, bytes: Uint8Array, name = tempName): Promise<void> {
  let temp = "";
  let fd = -1;
  for (let tries = 1; fd < 0; tries++) {
    temp = name(file);
    try {
      fd = await call<number>((done) => fs.open(temp, "wx", done));
    } catch (error) {
      if (codeOf(error) !== "EEXIST" || tries >= NAME_TRIES) throw error;
    }
  }
  let renamed = false;
  try {
    let written = false;
    try {
      await writeAll(fd, bytes);
      await call((done) => fs.fsync(fd, done));
      written = true;
    } finally {
      // A close that fails after a failed write keeps the first error (an
      // ENOSPC stays an ENOSPC).
      const closing = call((done) => fs.close(fd, done));
      await (written ? closing : closing.catch(() => undefined));
    }
    await call((done) => fs.rename(temp, file, done));
    renamed = true;
  } finally {
    if (!renamed) await call((done) => fs.unlink(temp, done)).catch(() => undefined);
  }
}
