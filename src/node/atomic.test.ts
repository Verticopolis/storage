import { fork } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { tempName, writeAtomic } from "./atomic.ts";

const base = await mkdtemp(join(tmpdir(), "vc-storage-atomic-"));
afterAll(() => rm(base, { recursive: true, force: true }));
let n = 0;
const folder = async () => {
  const dir = join(base, String(++n));
  await mkdir(dir);
  return dir;
};

describe("writeAtomic", () => {
  it("writes the bytes and leaves no temporary file", async () => {
    const dir = await folder();
    await writeAtomic(join(dir, "a.sav"), new Uint8Array([1, 2, 3]));
    await writeAtomic(join(dir, "a.sav"), new Uint8Array([4, 5]));
    expect(await readFile(join(dir, "a.sav"))).toEqual(Buffer.from([4, 5]));
    expect(await readdir(dir)).toEqual(["a.sav"]);
  });

  it("never writes over a file already at its temporary name", async () => {
    const dir = await folder();
    const file = join(dir, "a.sav");
    const taken = `${file}.1`;
    await writeFile(taken, "someone else's");
    const names = [taken, `${file}.2`];
    await writeAtomic(file, new Uint8Array([7]), () => names.shift() as string);
    expect(await readFile(taken, "utf8")).toBe("someone else's");
    expect(await readFile(file)).toEqual(Buffer.from([7]));
  });

  it("removes its temporary file when the rename fails", async () => {
    const dir = await folder();
    await mkdir(join(dir, "a.sav", "inside"), { recursive: true });
    await expect(writeAtomic(join(dir, "a.sav"), new Uint8Array([1]))).rejects.toBeTruthy();
    expect(await readdir(dir)).toEqual(["a.sav"]);
  });

  it("keeps the write's error when the close after it fails too", async () => {
    const dir = await folder();
    const failWith = (code: string) => Object.assign(new Error(code), { code });
    const fsync = vi
      .spyOn(fs, "fsync")
      .mockImplementation(((_fd: number, done: (e: Error) => void) => done(failWith("ENOSPC"))) as typeof fs.fsync);
    const realClose = fs.close;
    const close = vi
      .spyOn(fs, "close")
      .mockImplementation(((fd: number, done: (e: Error | null) => void) =>
        realClose(fd, () => done(failWith("EIO")))) as typeof fs.close);
    try {
      await expect(writeAtomic(join(dir, "a.sav"), new Uint8Array([1]))).rejects.toMatchObject({ code: "ENOSPC" });
    } finally {
      fsync.mockRestore();
      close.mockRestore();
    }
    expect(await readdir(dir)).toEqual([]);
  });

  it("names a temporary file the way a store clears", () => {
    expect(tempName("/x/a.sav")).toMatch(/^\/x\/a\.sav\.\d+$/);
  });
});

describe("a file store's writes", () => {
  it("add and remove no process signal listener", async () => {
    const writer = fileURLToPath(new URL("../tests/signalWriter.ts", import.meta.url));
    const seen = await new Promise<unknown>((resolve, reject) => {
      const child = fork(writer, [join(base, "signals")], { stdio: "ignore" });
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`the writer exited with ${code} before it reported`)));
    });
    expect(seen).toEqual([]);
  });
});
