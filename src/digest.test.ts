import { describe, expect, it } from "vitest";
import { conditionOf, digestOf, holds, NO_VALUE } from "./digest.ts";

describe("digest conditions", () => {
  const one = new Uint8Array([1]);

  it("meets no condition with anything", () => {
    expect(holds(null, undefined)).toBe(true);
    expect(holds(one, undefined)).toBe(true);
  });

  it("meets NO_VALUE only with no value, an empty value being a value", () => {
    expect(holds(null, NO_VALUE)).toBe(true);
    expect(holds(new Uint8Array(0), NO_VALUE)).toBe(false);
    expect(holds(one, NO_VALUE)).toBe(false);
  });

  it("meets a digest only with the bytes it came from", () => {
    expect(holds(one, digestOf(one))).toBe(true);
    expect(holds(new Uint8Array([2]), digestOf(one))).toBe(false);
    expect(holds(null, digestOf(one))).toBe(false);
  });

  it("gives NO_VALUE for no bytes and a digest for any bytes, empty ones included", () => {
    expect(conditionOf(null)).toBe(NO_VALUE);
    expect(conditionOf(new Uint8Array(0))).toBe(digestOf(new Uint8Array(0)));
    expect(conditionOf(new Uint8Array(0))).not.toBe(NO_VALUE);
  });
});
