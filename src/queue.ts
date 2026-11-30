/**
 * The queue behind a `GameStore`: one job at a time, in the order they were
 * added. A write that has not started and is still the last job takes the
 * bytes of a newer write to the same key, so a burst of autosaves writes once;
 * any job added in between keeps the writes apart, so no call ever moves
 * past another.
 */

interface Settle {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

interface Job {
  readonly key: string | null;
  readonly run: () => Promise<unknown>;
  readonly settle: Settle[];
  /** A write's bytes, replaceable while the job waits. Unset for other jobs. */
  bytes?: Uint8Array;
}

export class Queue {
  private readonly waiting: Job[] = [];
  private running = false;

  /** Queue `run`; settles with what it settles with. */
  add<T>(key: string | null, run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.waiting.push({ key, run, settle: [{ resolve: resolve as Settle["resolve"], reject }] });
      this.pump();
    });
  }

  /** Queue a write of `bytes` to `key` through `put`, or fold it into the
   *  last waiting job when that is a write to the same key. */
  addWrite(key: string, bytes: Uint8Array, put: (bytes: Uint8Array) => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const settle = { resolve: resolve as Settle["resolve"], reject };
      const last = this.waiting.at(-1);
      if (last && last.key === key && last.bytes) {
        last.bytes = bytes;
        last.settle.push(settle);
        return;
      }
      const job: Job = { key, run: () => put(job.bytes as Uint8Array), settle: [settle], bytes };
      this.waiting.push(job);
      this.pump();
    });
  }

  private pump(): void {
    if (this.running) return;
    const job = this.waiting.shift();
    if (!job) return;
    this.running = true;
    let result: Promise<unknown>;
    try {
      result = job.run();
    } catch (error) {
      result = Promise.reject(error);
    }
    void result
      .then(
        (value) => job.settle.forEach((s) => s.resolve(value)),
        (error: unknown) => job.settle.forEach((s) => s.reject(error)),
      )
      .finally(() => {
        this.running = false;
        this.pump();
      });
  }
}
