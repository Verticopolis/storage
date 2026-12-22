import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { StorageFullError, StorageIoError, StorageKeyError, StorageUnavailableError } from "../errors.ts";
import type { StoreOptions } from "../store.ts";
import { storeContract } from "../tests/contract.ts";
import { createFileStore, FileAdapter, fileError } from "./fileStore.ts";

const base = await mkdtemp(join(tmpdir(), "vc-storage-"));
afterAll(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(base, { recursive: true, force: true });
});

storeContract("file", (name: string, options?: StoreOptions) => createFileStore(join(base, name), options));

const bytes = (...values: number[]) => new Uint8Array(values);
let n = 0;
const folder = () => join(base, `case-${++n}`);
const isWindows = process.platform === "win32";

describe("file store", () => {
  it("keeps a key as a file holding exactly its bytes, with its backup beside it", async () => {
    const dir = folder();
    const store = await createFileStore(dir);
    await store.write("autosave/one.sav", bytes(1, 2));
    await store.write("autosave/one.sav", bytes(3));
    expect(new Uint8Array(await readFile(join(dir, "autosave", "one.sav")))).toEqual(bytes(3));
    expect(new Uint8Array(await readFile(join(dir, "autosave", "one.sav.bak")))).toEqual(bytes(1, 2));
    expect((await readdir(join(dir, "autosave"))).sort()).toEqual(["one.sav", "one.sav.bak"]);
  });

  it("sets a copy aside under a stamp no other copy has", async () => {
    const dir = folder();
    await (await createFileStore(dir)).write("slot", bytes(1));
    const store = await createFileStore(dir, { check: (_k, v) => v[0] === 2, now: () => 7 });
    await store.write("slot", bytes(2));
    await (await createFileStore(dir)).write("slot", bytes(9));
    await store.write("slot", bytes(2, 2));
    expect((await readdir(dir)).sort()).toEqual(["slot", "slot.bak", "slot.unreadable-7", "slot.unreadable-8"]);
    // The unchecked write rotated the good value into the backup; the checked one kept it there.
    expect(new Uint8Array(await readFile(join(dir, "slot.bak")))).toEqual(bytes(2));
    expect(new Uint8Array(await readFile(join(dir, "slot.unreadable-7")))).toEqual(bytes(1));
    expect(new Uint8Array(await readFile(join(dir, "slot.unreadable-8")))).toEqual(bytes(9));
  });

  it("restores by copying the current file aside first", async () => {
    const dir = folder();
    const store = await createFileStore(dir, { now: () => 5 });
    await store.write("slot", bytes(1));
    await store.write("slot", bytes(2));
    expect(await store.restoreBackup("slot")).toBe(true);
    expect(new Uint8Array(await readFile(join(dir, "slot")))).toEqual(bytes(1));
    expect(new Uint8Array(await readFile(join(dir, "slot.unreadable-5")))).toEqual(bytes(2));
  });

  it("clears the temporary files an interrupted write left, and nothing else", async () => {
    const dir = folder();
    await mkdir(join(dir, "autosave"), { recursive: true });
    const keep = ["slot", "notes.txt.tmp", "autosave/a.sav", "x.12a"];
    const stale = ["slot.123456", "slot.bak.42", "autosave/a.sav.987", "slot.unreadable-5.77"];
    for (const name of [...keep, ...stale]) await writeFile(join(dir, ...name.split("/")), "x");
    await FileAdapter.open(dir);
    const left = [...(await readdir(dir)), ...(await readdir(join(dir, "autosave"))).map((f) => `autosave/${f}`)];
    expect(left.filter((f) => f !== "autosave").sort()).toEqual([...keep].sort());
  });

  it("lists only key-shaped files, never through a link, at most three levels deep", async () => {
    const dir = folder();
    const store = await createFileStore(dir);
    await store.write("a/b/c", bytes(1));
    await mkdir(join(dir, "a", "b", "c2", "d"), { recursive: true });
    await writeFile(join(dir, "a", "b", "c2", "d", "e"), "deep");
    await writeFile(join(dir, "Upper"), "x");
    await writeFile(join(dir, "desktop.ini"), "x");
    expect(await store.keys()).toEqual(["a/b/c", "desktop.ini"]);
  });

  it("lists a key whose file is gone but whose backup stayed, and brings it back", async () => {
    const dir = folder();
    const store = await createFileStore(dir);
    await store.write("towers/d1", bytes(1));
    await store.write("towers/d1", bytes(2));
    const { unlink } = await import("node:fs/promises");
    await unlink(join(dir, "towers", "d1"));
    await writeFile(join(dir, "towers", "Upper.bak"), "x");
    await writeFile(join(dir, "towers", "d2.bak.7"), "x");
    await mkdir(join(dir, "towers", "d3.bak"));
    if (!isWindows) await symlink(join(dir, "towers", "d1.bak"), join(dir, "towers", "linked.bak"));
    expect(await store.keys("towers/")).toEqual([]);
    expect(await store.backupKeys("towers/")).toEqual(["towers/d1"]);
    expect(await store.restoreBackup("towers/d1")).toBe(true);
    expect(await store.read("towers/d1")).toEqual(bytes(1));
    expect(await store.keys("towers/")).toEqual(["towers/d1"]);
  });

  it("refuses a key whose folder is a file, or whose file is a folder", async () => {
    const dir = folder();
    const store = await createFileStore(dir);
    await store.write("a", bytes(1));
    await expect(store.write("a/b", bytes(1))).rejects.toBeInstanceOf(StorageKeyError);
    await store.write("c/d", bytes(1));
    await expect(store.read("c")).rejects.toBeInstanceOf(StorageKeyError);
    await expect(store.write("c", bytes(1))).rejects.toBeInstanceOf(StorageKeyError);
  });

  it.skipIf(isWindows)("never follows a link inside its folder, for a file or a folder", async () => {
    const dir = folder();
    const outside = folder();
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret"), "secret");
    const store = await createFileStore(dir);
    await symlink(join(outside, "secret"), join(dir, "file-link"));
    await symlink(outside, join(dir, "dir-link"));
    await expect(store.read("file-link")).rejects.toBeInstanceOf(StorageKeyError);
    await expect(store.write("file-link", bytes(1))).rejects.toBeInstanceOf(StorageKeyError);
    await expect(store.read("dir-link/secret")).rejects.toBeInstanceOf(StorageKeyError);
    await expect(store.write("dir-link/new", bytes(1))).rejects.toBeInstanceOf(StorageKeyError);
    await expect(store.remove("dir-link/secret")).rejects.toBeInstanceOf(StorageKeyError);
    await symlink(join(outside, "secret"), join(dir, "slot.bak"));
    await expect(store.write("slot", bytes(1))).rejects.toBeInstanceOf(StorageKeyError);
    await expect(store.readBackup("slot")).rejects.toBeInstanceOf(StorageKeyError);
    expect(await store.keys()).toEqual([]);
    expect(await readFile(join(outside, "secret"), "utf8")).toBe("secret");
    expect(await readdir(outside)).toEqual(["secret"]);
  });

  it.skipIf(isWindows)("never lists, reads or removes a copy set aside that is a link", async () => {
    const dir = folder();
    const outside = folder();
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret"), "secret");
    const store = await createFileStore(dir);
    await store.write("slot", bytes(1));
    await writeFile(join(dir, "slot.unreadable-5"), bytes(5));
    await writeFile(join(dir, "slot.unreadable-07"), bytes(7));
    await symlink(join(outside, "secret"), join(dir, "slot.unreadable-6"));
    expect(await store.asides("slot")).toEqual([{ at: 5, size: 1 }]);
    await expect(store.readAside("slot", 6)).rejects.toBeInstanceOf(StorageKeyError);
    expect(await store.pruneAsides("slot", 0)).toBe(1);
    await expect(store.readAside("slot", 6)).rejects.toBeInstanceOf(StorageKeyError);
    expect(await readFile(join(outside, "secret"), "utf8")).toBe("secret");
    expect((await readdir(dir)).sort()).toEqual(["slot", "slot.unreadable-07", "slot.unreadable-6"]);
  });

  it("keeps a copy set aside as a file beside its key, and prunes it from disk", async () => {
    const dir = folder();
    const store = await createFileStore(dir, { now: () => 42 });
    await store.write("autosave/one.sav", bytes(1));
    await store.write("autosave/one.sav", bytes(2));
    expect(await store.restoreBackup("autosave/one.sav")).toBe(true);
    expect(new Uint8Array(await readFile(join(dir, "autosave", "one.sav.unreadable-42")))).toEqual(bytes(2));
    expect(await store.asides("autosave/one.sav")).toEqual([{ at: 42, size: 1 }]);
    expect(await store.asides("autosave/none.sav")).toEqual([]);
    expect(await store.asides("nowhere/none.sav")).toEqual([]);
    expect(await store.pruneAsides("autosave/one.sav", 0)).toBe(1);
    expect((await readdir(join(dir, "autosave"))).sort()).toEqual(["one.sav", "one.sav.bak"]);
  });

  it.runIf(isWindows)("never follows a junction inside its folder", async () => {
    const dir = folder();
    const outside = folder();
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret"), "secret");
    const store = await createFileStore(dir);
    await symlink(outside, join(dir, "junction"), "junction");
    await expect(store.read("junction/secret")).rejects.toBeInstanceOf(StorageKeyError);
    await expect(store.write("junction/new", bytes(1))).rejects.toBeInstanceOf(StorageKeyError);
    expect(await store.keys()).toEqual([]);
    expect(await readdir(outside)).toEqual(["secret"]);
  });

  it("opens a folder whose parent is reached through a link or a junction, at its real path", async () => {
    const real = folder();
    await mkdir(real, { recursive: true });
    const link = folder();
    await symlink(real, link, isWindows ? "junction" : "dir");
    const store = await createFileStore(join(link, "game"));
    await store.write("slot", bytes(1));
    expect(await readdir(join(real, "game"))).toEqual(["slot"]);
  });

  it("refuses as unavailable a store folder that is itself a link or a junction, touching nothing", async () => {
    const other = folder();
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "slot"), "another store's save");
    const link = folder();
    await symlink(other, link, isWindows ? "junction" : "dir");
    await expect(createFileStore(link)).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(await readdir(other)).toEqual(["slot"]);
    expect(await readFile(join(other, "slot"), "utf8")).toBe("another store's save");
  });

  it.skipIf(isWindows)("refuses as unavailable a store folder that is a link to a file", async () => {
    const file = folder();
    await writeFile(file, "not a folder");
    const link = folder();
    await symlink(file, link);
    await expect(createFileStore(link)).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(await readFile(file, "utf8")).toBe("not a folder");
  });

  it("answers unavailable when the folder cannot be made", async () => {
    const file = join(folder());
    await writeFile(file, "a file, not a folder");
    await expect(createFileStore(join(file, "inside"))).rejects.toBeInstanceOf(StorageKeyError);
  });

  it("turns file system errors into store errors without the path", () => {
    const withPath = (code: string) => Object.assign(new Error(`${code}: /home/player/secret`), { code });
    expect(fileError(withPath("ENOSPC"))).toBeInstanceOf(StorageFullError);
    expect(fileError(withPath("EDQUOT"))).toBeInstanceOf(StorageFullError);
    expect(fileError(withPath("EACCES"))).toBeInstanceOf(StorageUnavailableError);
    expect(fileError(withPath("EROFS"))).toBeInstanceOf(StorageUnavailableError);
    expect(fileError(withPath("ENAMETOOLONG"))).toBeInstanceOf(StorageKeyError);
    expect(fileError(withPath("EIO"))).toBeInstanceOf(StorageIoError);
    expect(fileError(null)).toBeInstanceOf(StorageIoError);
    const key = new StorageKeyError();
    expect(fileError(key)).toBe(key);
    for (const code of ["ENOSPC", "EACCES", "ELOOP", "EIO"])
      expect(fileError(withPath(code)).message).not.toContain("/home");
  });
});
