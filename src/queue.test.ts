import { describe, expect, it } from "vitest";
import { Queue, type WriteRunner } from "./queue.ts";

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

/** A runner that writes the newest bytes through `put`, every caller sharing its outcome. */
const newest =
  (put: (bytes: Uint8Array) => Promise<void>): WriteRunner =>
  async (all) => {
    await put(all.at(-1) as Uint8Array);
    return all.map(() => null);
  };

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
    const writes = [1, 2, 3].map((n) => queue.addWrite("k", new Uint8Array([n]), newest(put)));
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
    const first = queue.addWrite("k", new Uint8Array([1]), newest(slow));
    await tick();
    // The first write is running: a new one queues behind it.
    const second = queue.addWrite(
      "k",
      new Uint8Array([2]),
      newest(async (b) => void written.push(`k${b[0]}`)),
    );
    const remove = queue.add("k", async () => void written.push("remove"));
    const third = queue.addWrite(
      "k",
      new Uint8Array([3]),
      newest(async (b) => void written.push(`k${b[0]}`)),
    );
    const other = queue.addWrite(
      "j",
      new Uint8Array([4]),
      newest(async (b) => void written.push(`j${b[0]}`)),
    );
    const fourth = queue.addWrite(
      "k",
      new Uint8Array([5]),
      newest(async (b) => void written.push(`k${b[0]}`)),
    );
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
    const a = queue.addWrite("k", new Uint8Array([1]), newest(fail));
    const b = queue.addWrite("k", new Uint8Array([2]), newest(fail));
    block.release();
    await expect(a).rejects.toThrow("disk");
    await expect(b).rejects.toThrow("disk");
    expect(await queue.add(null, async () => "next")).toBe("next");
  });

  it("hands a folded write every caller's bytes, and settles each on its own outcome", async () => {
    const queue = new Queue();
    const block = gate([], "x");
    void queue.add(null, block.run);
    const seen: number[][] = [];
    const runner: WriteRunner = async (all) => {
      seen.push(all.map((b) => b[0] as number));
      return all.map((b) => (b[0] === 2 ? new Error("refused") : null));
    };
    const writes = [1, 2, 3].map((n) => queue.addWrite("k", new Uint8Array([n]), runner));
    block.release();
    const settled = await Promise.allSettled(writes);
    expect(seen).toEqual([[1, 2, 3]]);
    expect(settled.map((s) => s.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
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
