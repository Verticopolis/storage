import { describe, expect, it } from "vitest";
import { Queue } from "./queue.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A job that waits until `release` is called, and records when it runs. */
function gate(log: string[], name: string) {
  let release: () => void = () => undefined;
  const done = new Promise<void>((resolve) => (release = resolve));
  return {
    run: async () => {
      log.push(name);
      await done;
      return name;
    },
    release: () => release(),
  };
}

describe("queue", () => {
  it("runs one job at a time, in order", async () => {
    const log: string[] = [];
    const queue = new Queue();
    const a = gate(log, "a");
    const b = gate(log, "b");
    const pa = queue.add(null, a.run);
    const pb = queue.add(null, b.run);
    await tick();
    expect(log).toEqual(["a"]);
    a.release();
    expect(await pa).toBe("a");
    await tick();
    expect(log).toEqual(["a", "b"]);
    b.release();
    expect(await pb).toBe("b");
  });

  it("folds a write into the last waiting write to the same key", async () => {
    const log: string[] = [];
    const queue = new Queue();
    const first = gate(log, "busy");
    void queue.add(null, first.run);
    const written: number[] = [];
    const put = async (bytes: Uint8Array) => {
      written.push(bytes[0] as number);
    };
    const writes = [1, 2, 3].map((n) => queue.addWrite("k", new Uint8Array([n]), put));
    first.release();
    await Promise.all(writes);
    expect(written).toEqual([3]);
  });

  it("never folds across another job, or into a write that has started", async () => {
    const log: string[] = [];
    const queue = new Queue();
    const written: string[] = [];
    let release: () => void = () => undefined;
    const slow = (bytes: Uint8Array) =>
      new Promise<void>((resolve) => {
        written.push(`k${bytes[0]}`);
        release = resolve;
      });
    const first = queue.addWrite("k", new Uint8Array([1]), slow);
    await tick();
    // The first write is running: a new one queues behind it.
    const second = queue.addWrite("k", new Uint8Array([2]), async (b) => void written.push(`k${b[0]}`));
    const remove = queue.add("k", async () => void written.push("remove"));
    const third = queue.addWrite("k", new Uint8Array([3]), async (b) => void written.push(`k${b[0]}`));
    const other = queue.addWrite("j", new Uint8Array([4]), async (b) => void written.push(`j${b[0]}`));
    const fourth = queue.addWrite("k", new Uint8Array([5]), async (b) => void written.push(`k${b[0]}`));
    release();
    await Promise.all([first, second, remove, third, other, fourth]);
    expect(written).toEqual(["k1", "k2", "remove", "k3", "j4", "k5"]);
    expect(log).toEqual([]);
  });

  it("rejects every folded promise when the write fails, and carries on", async () => {
    const queue = new Queue();
    const block = gate([], "x");
    void queue.add(null, block.run);
    const fail = async () => {
      throw new Error("disk");
    };
    const a = queue.addWrite("k", new Uint8Array([1]), fail);
    const b = queue.addWrite("k", new Uint8Array([2]), fail);
    block.release();
    await expect(a).rejects.toThrow("disk");
    await expect(b).rejects.toThrow("disk");
    expect(await queue.add(null, async () => "next")).toBe("next");
  });

  it("turns a job that throws before it awaits into a rejection", async () => {
    const queue = new Queue();
    const bad = (() => {
      throw new Error("sync");
    }) as unknown as () => Promise<void>;
    await expect(queue.add(null, bad)).rejects.toThrow("sync");
    expect(await queue.add(null, async () => 1)).toBe(1);
  });
});
