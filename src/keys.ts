import { StorageKeyError, StorageTooLargeError } from "./errors.ts";

/**
 * The key rules. A key is also a file path on disk, on Windows, macOS and
 * Linux alike, so it is kept to what every one of them stores the same way:
 * lowercase letters, digits, `.`, `_` and `-`, in at most three `/`-separated
 * segments. Lowercase only, so a case-insensitive file system cannot turn two
 * keys into one file. The store's own files sit beside a key's file (its
 * backup, a copy set aside, a write in progress), so a key may not end the way
 * those names do.
 */

/** The longest key, in characters. */
export const MAX_KEY_LENGTH = 128;
/** The most `/`-separated segments a key may have. */
export const MAX_KEY_SEGMENTS = 3;
/** The most copies set aside the shell's route keeps for one key: past
 *  this it refuses to set another aside, as `full`, until the game prunes
 *  (`GameStore.pruneAsides`). */
export const MAX_ASIDES = 32;
/** The largest value a store keeps, in bytes (a maxed tower save is a few MB). */
export const MAX_VALUE_BYTES = 64 * 1024 * 1024;

const SEGMENT = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Names Windows reserves for devices, with or without an extension. */
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/;
/** Endings the store uses for the files beside a key's own. */
const STORE_SUFFIX = /(\.bak|\.unreadable-\d+|\.\d+)$/;

/** True when `key` follows the key rules. */
export function isKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH) return false;
  const segments = key.split("/");
  if (segments.length > MAX_KEY_SEGMENTS) return false;
  for (const segment of segments) {
    if (!SEGMENT.test(segment) || segment.endsWith(".") || segment.includes("..")) return false;
    if (RESERVED.test(segment) || STORE_SUFFIX.test(segment)) return false;
  }
  return true;
}

/** Throws `StorageKeyError` unless `key` follows the key rules. */
export function checkKey(key: unknown): string {
  if (!isKey(key)) throw new StorageKeyError();
  return key;
}

/** True when `prefix` could start a key: empty, or key characters only. */
export function isKeyPrefix(prefix: unknown): prefix is string {
  return typeof prefix === "string" && prefix.length <= MAX_KEY_LENGTH && /^[a-z0-9._/-]*$/.test(prefix);
}

/** Throws `StorageKeyError` unless `prefix` could start a key. */
export function checkPrefix(prefix: unknown): string {
  if (!isKeyPrefix(prefix)) throw new StorageKeyError();
  return prefix;
}

/** True when `at` can stamp a copy set aside: a whole number, 0 or more. */
export function isStamp(at: unknown): at is number {
  return typeof at === "number" && Number.isSafeInteger(at) && at >= 0;
}

/** True when `name` is how a stamp is written in a copy's name: the
 *  digits of a stamp, with no leading zero. */
export function isStampName(name: string): boolean {
  return /^(0|[1-9]\d*)$/.test(name) && isStamp(Number(name));
}

/** Throws `StorageKeyError` unless `at` can stamp a copy set aside. */
export function checkStamp(at: unknown): number {
  if (!isStamp(at)) throw new StorageKeyError();
  return at;
}

/** The stamp after `at`, for a copy whose own stamp another copy holds.
 *  Throws `StorageKeyError` past the largest stamp, so a search for a free
 *  one always ends. */
export function nextStamp(at: number): number {
  if (at >= Number.MAX_SAFE_INTEGER) throw new StorageKeyError();
  return at + 1;
}

/** Throws `StorageTooLargeError` for a value over `MAX_VALUE_BYTES`. */
export function checkSize(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength > MAX_VALUE_BYTES) throw new StorageTooLargeError();
  return bytes;
}
