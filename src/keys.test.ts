import { describe, expect, it } from "vitest";
import { StorageKeyError, StorageTooLargeError } from "./errors.ts";
import { checkKey, checkPrefix, checkSize, isKey, isKeyPrefix, MAX_KEY_LENGTH, MAX_VALUE_BYTES } from "./keys.ts";

describe("key rules", () => {
  it("accepts the keys a game uses", () => {
    for (const key of [
      "progress.json",
      "autosave/slot-1.save",
      "a/b/c",
      "0",
      "v2_save",
      "a.b.c",
      "com10",
      "lpt",
      "conf",
    ]) {
      expect(isKey(key), key).toBe(true);
    }
  });

  it("refuses what a file system would store differently, or not at all", () => {
    const bad = [
      "",
      "Slot",
      "a b",
      "a\\b",
      "/a",
      "a/",
      "a//b",
      ".",
      "..",
      "../a",
      "a/../b",
      "a..b",
      ".hidden",
      "-flag",
      "_x",
      "a.",
      "a/b.",
      "a:b",
      "a*b",
      "é",
      "a/b/c/d",
      "x".repeat(65),
      `${"a".repeat(60)}/${"b".repeat(60)}/${"c".repeat(10)}`,
    ];
    for (const key of bad) expect(isKey(key), key).toBe(false);
    expect(isKey(null)).toBe(false);
    expect(isKey(7)).toBe(false);
    expect("a".repeat(64).length).toBeLessThan(MAX_KEY_LENGTH);
  });

  it("refuses Windows device names, with or without an extension, at any depth", () => {
    for (const name of ["con", "prn", "aux", "nul", "com0", "com1", "com9", "lpt1", "lpt9"]) {
      expect(isKey(name), name).toBe(false);
      expect(isKey(`${name}.txt`), name).toBe(false);
      expect(isKey(`${name}.tar.gz`), name).toBe(false);
      expect(isKey(`saves/${name}`), name).toBe(false);
    }
  });

  it("refuses the names of the store's own files", () => {
    for (const key of ["a.bak", "a/b.bak", "a.unreadable-1", "a.unreadable-1700000000000", "a.1", "a.4294967295"]) {
      expect(isKey(key), key).toBe(false);
    }
    for (const key of ["a.bak2", "a.unreadable", "a.v1", "backup"]) expect(isKey(key), key).toBe(true);
  });

  it("throws StorageKeyError for a bad key or prefix", () => {
    expect(checkKey("ok")).toBe("ok");
    expect(() => checkKey("NO")).toThrow(StorageKeyError);
    expect(checkPrefix("")).toBe("");
    expect(checkPrefix("autosave/")).toBe("autosave/");
    expect(isKeyPrefix("Auto")).toBe(false);
    expect(isKeyPrefix(1)).toBe(false);
    expect(() => checkPrefix("x".repeat(MAX_KEY_LENGTH + 1))).toThrow(StorageKeyError);
  });

  it("throws StorageTooLargeError over the size limit", () => {
    const value = new Uint8Array(3);
    expect(checkSize(value)).toBe(value);
    const huge = { byteLength: MAX_VALUE_BYTES + 1 } as Uint8Array;
    expect(() => checkSize(huge)).toThrow(StorageTooLargeError);
  });
});
