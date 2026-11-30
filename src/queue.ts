/**
 * The queue behind a `GameStore`: one job at a time, in the order they were
 * added. A write that has not started and is still the last job takes in a
 * newer write to the same key, so a burst of autosaves writes once; any job
 * added in between keeps the writes apart, so no call ever moves past
 * another. A folded write hands its runner every caller's bytes, oldest
 * first, and settles each caller on its own outcome.
 */

interface Settle {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

/** What a folded write did for one caller: null when its write landed, or
 *  the error that caller's promise rejects with. */
export type WriteOutcome = unknown;

/** Writes the newest of `all` it can and answers one outcome per entry. */
export type WriteRunner = (all: readonly Uint8Array[]) => Promise<readonly WriteOutcome[]>;

interface Job {
  readonly key: string | null;
  readonly run: () => Promise<unknown>;
  readonly settle: Settle[];
  /** A write's bytes, one per caller, oldest first. Unset for other jobs. */
  readonly bytes?: Uint8Array[];
}

/** A job's answer when it settled its callers itself. */
const SETTLED = Symbol("settled");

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
  addWrite(key: string, bytes: Uint8Array, put: WriteRunner): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const settle = { resolve: resolve as Settle["resolve"], reject };
      const last = this.waiting.at(-1);
      if (last && last.key === key && last.bytes) {
        last.bytes.push(bytes);
        last.settle.push(settle);
        return;
      }
      const all = [bytes];
      const settles = [settle];
      const job: Job = {
        key,
        bytes: all,
        settle: settles,
        // Each caller settles on its own outcome; the job itself only fails
        // when the runner throws, which rejects every caller.
        run: async () => {
          const outcomes = await put(all);
          settles.forEach((s, i) => (outcomes[i] == null ? s.resolve(undefined) : s.reject(outcomes[i])));
          return SETTLED;
        },
      };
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
        (value) => {
          if (value !== SETTLED) job.settle.forEach((s) => s.resolve(value));
        },
        (error: unknown) => job.settle.forEach((s) => s.reject(error)),
      )
      .finally(() => {
        this.running = false;
        this.pump();
      });
  }
}
