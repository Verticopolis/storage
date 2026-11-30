import { fork } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createFileStore } from "./fileStore.ts";

const base = await mkdtemp(join(tmpdir(), "vc-storage-crash-"));
afterAll(() => rm(base, { recursive: true, force: true }));

const writer = fileURLToPath(new URL("../tests/crashWriter.ts", import.meta.url));
const SAVE = "autosave/slot.sav";
const SIZE = 512 * 1024;

/** What one key holds, as generations (null for nothing). */
interface Held {
  readonly current: number | null;
  readonly backup: number | null;
}

/** The store as the test sees it: the save, the progress file and how many
 *  copies of the save are set aside. */
interface State {
  readonly save: Held;
  readonly progress: Held;
  readonly aside: number;
}

/** A call the writer made, from its journal line. */
type Step = { kind: "write" | "progress"; generation: number } | { kind: "restore"; restored: boolean };

function stepOf(line: string): Step {
  const [kind, value] = line.split(" ");
  if (kind === "restore") return { kind, restored: value === "1" };
  return { kind: kind as "write" | "progress", generation: Number(value) };
}

/** The writer's calls, in order, for its first `count` steps (as `crashWriter.ts` makes them). */
function plan(count: number): Step[] {
  const steps: Step[] = [];
  for (let generation = 1; steps.length < count; generation = (generation % 250) + 1) {
    steps.push({ kind: "write", generation });
    if (generation % 2 === 0) steps.push({ kind: "restore", restored: true });
    steps.push({ kind: "progress", generation });
  }
  return steps.slice(0, count);
}

const rotate = (held: Held, generation: number): Held => ({
  current: generation,
  backup: held.current ?? held.backup,
});

/** The state after `step`, and every state a kill partway through it may leave. */
function apply(state: State, step: Step): { after: State; partway: State[] } {
  if (step.kind === "write") {
    const after = { ...state, save: rotate(state.save, step.generation) };
    // A rotating write replaces the backup first, then the value.
    const halfway = {
      ...state,
      save: { current: state.save.current, backup: state.save.current ?? state.save.backup },
    };
    return { after, partway: [state, halfway, after] };
  }
  if (step.kind === "progress") {
    const after = { ...state, progress: rotate(state.progress, step.generation) };
    const halfway = {
      ...state,
      progress: { current: state.progress.current, backup: state.progress.current ?? state.progress.backup },
    };
    return { after, partway: [state, halfway, after] };
  }
  if (state.save.backup === null) return { after: state, partway: [state] };
  // A restore copies the value aside first, then puts the backup back.
  const aside = state.aside + (state.save.current === null ? 0 : 1);
  const halfway = { ...state, aside };
  const after = { ...state, aside, save: { current: state.save.backup, backup: state.save.backup } };
  return { after, partway: [state, halfway, after] };
}

/** One generation from a whole save, or NaN for a torn one. */
function generationOf(value: Uint8Array | null): number | null {
  if (!value) return null;
  const first = value[0] as number;
  return value.byteLength === SIZE && value.every((b) => b === first) ? first : Number.NaN;
}

const progressOf = (value: Uint8Array | null): number | null =>
  value ? (JSON.parse(new TextDecoder().decode(value)) as { generation: number }).generation : null;

/** Reads what the store holds, checking that every copy set aside is whole
 *  and that no temporary file is left once the store has opened. */
async function look(dir: string): Promise<State> {
  const store = await createFileStore(dir);
  const state: State = {
    save: { current: generationOf(await store.read(SAVE)), backup: generationOf(await store.readBackup(SAVE)) },
    progress: {
      current: progressOf(await store.read("progress.json")),
      backup: progressOf(await store.readBackup("progress.json")),
    },
    aside: 0,
  };
  const files = [...(await readdir(dir)), ...(await readdir(join(dir, "autosave")).catch(() => []))];
  expect(files.filter((f) => /\.\d+$/.test(f))).toEqual([]);
  const asides = files.filter((f) => f.startsWith("slot.sav.unreadable-"));
  for (const aside of asides) {
    expect(generationOf(new Uint8Array(await readFile(join(dir, "autosave", aside))))).not.toBeNaN();
  }
  // Still usable: a new write lands and reads back.
  await store.write("probe", new Uint8Array([1, 2, 3]));
  expect(await store.read("probe")).toEqual(new Uint8Array([1, 2, 3]));
  await store.remove("probe");
  await store.close();
  return { ...state, aside: asides.length };
}

/** Runs the writer on `dir` until it dies: killed by this test `ms` after it
 *  is ready, or by itself at `killAt`. Answers the steps it finished. */
async function runUntilKilled(dir: string, journal: string, how: { ms?: number; killAt?: number }): Promise<Step[]> {
  await writeFile(journal, "");
  await new Promise<void>((resolve, reject) => {
    const child = fork(writer, [dir, journal, String(how.killAt ?? 0)], { stdio: "ignore" });
    child.once("error", reject);
    if (how.ms !== undefined) child.once("message", () => setTimeout(() => child.kill("SIGKILL"), how.ms));
    child.once("exit", () => resolve());
  });
  const lines = (await readFile(journal, "utf8")).split("\n").filter(Boolean);
  return lines.map(stepOf);
}

/** Checks one killed run against the plan: the store holds exactly the state
 *  after the last call the journal records, or a state the next call can
 *  leave partway, so nothing committed is ever missing or older. */
function expectRecoverable(before: State, done: readonly Step[], seen: State): void {
  const steps = plan(done.length + 1);
  expect(done.map((s) => s.kind)).toEqual(steps.slice(0, done.length).map((s) => s.kind));
  let state = before;
  for (const step of done) state = apply(state, step).after;
  const next = steps[done.length] as Step;
  const allowed = apply(state, next).partway;
  expect(allowed).toContainEqual(seen);
}

describe("a write or a restore killed partway", () => {
  it("at a random moment: keeps every call the writer finished, and leaves the next one done or not done", async () => {
    const dir = join(base, "random");
    const journal = join(base, "random.journal");
    let state = await look(dir);
    let restores = 0;
    for (let round = 0; round < 12; round++) {
      const done = await runUntilKilled(dir, journal, { ms: 20 + ((round * 37) % 120) });
      const seen = await look(dir);
      expectRecoverable(state, done, seen);
      restores += done.filter((s) => s.kind === "restore").length;
      // Never lost: the save, its backup and the progress file were all
      // written before the writer was ready.
      expect(seen.save.current).not.toBeNull();
      expect(seen.save.backup).not.toBeNull();
      expect(seen.progress.current).not.toBeNull();
      state = seen;
    }
    expect(restores).toBeGreaterThan(0);
  }, 60000);

  it("at every fsync and rename of a write, a restore and the next write: same promise, step by step", async () => {
    // After ready the writer does: progress 2, write 3, progress 3, write 4,
    // restore, progress 4. A rotating write is 4 events (backup synced,
    // renamed, value synced, renamed); the restore is 4 too (the copy set
    // aside, then the value). 26 events cover all of them.
    for (let killAt = 1; killAt <= 26; killAt++) {
      const dir = join(base, `step-${killAt}`);
      const journal = join(base, `step-${killAt}.journal`);
      const empty = await look(dir);
      const done = await runUntilKilled(dir, journal, { killAt });
      const seen = await look(dir);
      expectRecoverable(empty, done, seen);
      expect(seen.save.current).not.toBeNull();
      expect(seen.save.backup).not.toBeNull();
    }
  }, 120000);
});
