/** A fingerprint of `bytes`: their length and two independent 32-bit hashes
 *  (FNV-1a and a multiplicative one). Enough to notice that bytes changed;
 *  never a security check. */
export function digestOf(bytes: Uint8Array): string {
  let fnv = 0x811c9dc5;
  let mul = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i] as number;
    fnv = Math.imul(fnv ^ b, 0x01000193) >>> 0;
    mul = (Math.imul(mul, 31) + b + 1) >>> 0;
  }
  return `${bytes.byteLength}:${fnv.toString(16)}:${mul.toString(16)}`;
}

/** The condition for "the key holds no value", which no digest equals. */
export const NO_VALUE = "none";

/** The digest of `bytes`, or `NO_VALUE` when there are none. */
export function conditionOf(bytes: Uint8Array | null): string {
  return bytes ? digestOf(bytes) : NO_VALUE;
}

/** Whether `current` meets `expected`: anything when it is undefined, no
 *  value for `NO_VALUE`, otherwise the value with that digest. */
export function holds(current: Uint8Array | null, expected: string | undefined): boolean {
  if (expected === undefined) return true;
  if (expected === NO_VALUE) return current === null;
  return current !== null && digestOf(current) === expected;
}
