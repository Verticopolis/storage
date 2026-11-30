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

/** Whether `current` is the value with digest `expected` (null for none). */
export function holds(current: Uint8Array | null, expected: string | undefined): boolean {
  return expected === undefined || (current !== null && digestOf(current) === expected);
}
