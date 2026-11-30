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

/** The store as the test sees it: the save, the progress file and the
 *  generation of each copy of the save set aside, in order. */
interface State {
  readonly save: Held;
  readonly progress: Held;
  readonly aside: readonly number[];
}

/** Which of the states a step may leave a kill found. */
type Phase = "before" | "halfway" | "after";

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

/** The state after `step`, and every state a kill partway through it may
 *  leave, by phase. */
function apply(state: State, step: Step): { after: State; partway: Record<Phase, State> } {
  const phases = (halfway: State, after: State) => ({ after, partway: { before: state, halfway, after } });
  if (step.kind === "write") {
    // A rotating write replaces the backup first, then the value.
    const halfway = {
      ...state,
      save: { current: state.save.current, backup: state.save.current ?? state.save.backup },
    };
    return phases(halfway, { ...state, save: rotate(state.save, step.generation) });
  }
  if (step.kind === "progress") {
    const halfway = {
      ...state,
      progress: { current: state.progress.current, backup: state.progress.current ?? state.progress.backup },
    };
    return phases(halfway, { ...state, progress: rotate(state.progress, step.generation) });
  }
  if (state.save.backup === null) return phases(state, state);
  // A restore copies the value it replaces aside first, then puts the backup back.
  const aside = state.save.current === null ? state.aside : [...state.aside, state.save.current];
  const halfway = { ...state, aside };
  return phases(halfway, { ...state, aside, save: { current: state.save.backup, backup: state.save.backup } });
}

/** One generation from a whole save, or NaN for a torn one. */
function generationOf(value: Uint8Array | null): number | null {
  if (!value) return null;
  const first = value[0] as number;
  return value.byteLength === SIZE && value.every((b) => b === first) ? first : Number.NaN;
}

const progressOf = (value: Uint8Array | null): number | null =>
  value ? (JSON.parse(new TextDecoder().decode(value)) as { generation: number }).generation : null;

/** Reads what the store holds, with the generation of every copy set aside
 *  in the order it was set aside, checking that each is whole and that no
 *  temporary file is left once the store has opened. */
async function look(dir: string): Promise<State> {
  const store = await createFileStore(dir);
  const state: State = {
    save: { current: generationOf(await store.read(SAVE)), backup: generationOf(await store.readBackup(SAVE)) },
    progress: {
      current: progressOf(await store.read("progress.json")),
      backup: progressOf(await store.readBackup("progress.json")),
    },
    aside: [],
  };
  const files = [...(await readdir(dir)), ...(await readdir(join(dir, "autosave")).catch(() => []))];
  expect(files.filter((f) => /\.\d+$/.test(f))).toEqual([]);
  const stamp = (name: string) => Number(name.slice("slot.sav.unreadable-".length));
  const asides = files.filter((f) => f.startsWith("slot.sav.unreadable-")).sort((a, b) => stamp(a) - stamp(b));
  const aside: number[] = [];
  for (const name of asides) {
    const generation = generationOf(new Uint8Array(await readFile(join(dir, "autosave", name))));
    expect(generation).not.toBeNaN();
    aside.push(generation as number);
  }
  // Still usable: a new write lands and reads back.
  await store.write("probe", new Uint8Array([1, 2, 3]));
  expect(await store.read("probe")).toEqual(new Uint8Array([1, 2, 3]));
  await store.remove("probe");
  await store.close();
  return { ...state, aside };
}

/** Runs the writer on `dir` until it is killed: by this test `ms` after it
 *  is ready, or by itself at `killAt` (or, with `bad`, once its one write is
 *  done). Answers the steps it finished. Any other end, such as the writer
 *  throwing, fails the test. */
async function runUntilKilled(
  dir: string,
  journal: string,
  how: { ms?: number; killAt?: number; bad?: boolean },
): Promise<Step[]> {
  await writeFile(journal, "");
  const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const args = [dir, journal, String(how.killAt ?? 0), ...(how.bad ? ["bad"] : [])];
    const child = fork(writer, args, { stdio: "ignore" });
    child.once("error", reject);
    if (how.ms !== undefined) child.once("message", () => setTimeout(() => child.kill("SIGKILL"), how.ms));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const lines = (await readFile(journal, "utf8")).split("\n").filter(Boolean);
  // A kill by this test ends on SIGKILL. The writer's own kill journals
  // "killed" first, since on Windows it exits with code 1 and no signal.
  const selfKilled = lines.at(-1) === "killed";
  if (ended.signal !== "SIGKILL" && !selfKilled) {
    throw new Error(`the writer ended without being killed (code ${ended.code}, signal ${ended.signal})`);
  }
  return (selfKilled ? lines.slice(0, -1) : lines).map(stepOf);
}

/** Checks one killed run against the plan: the store holds exactly the state
 *  after the last call the journal records, or a state the next call can
 *  leave partway, so nothing committed is ever missing or older. Answers the
 *  next call's kind and the phase of it the kill found. */
function expectRecoverable(before: State, done: readonly Step[], seen: State): { kind: Step["kind"]; phase: Phase } {
  const steps = plan(done.length + 1);
  expect(done.map((s) => s.kind)).toEqual(steps.slice(0, done.length).map((s) => s.kind));
  let state = before;
  for (const step of done) state = apply(state, step).after;
  const next = steps[done.length] as Step;
  const allowed = apply(state, next).partway;
  expect(Object.values(allowed)).toContainEqual(seen);
  // The first phase that matches: a step that changes nothing matches all three.
  const phase = (["before", "halfway", "after"] as const).find(
    (p) => JSON.stringify(allowed[p]) === JSON.stringify(seen),
  ) as Phase;
  return { kind: next.kind, phase };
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
    const found = new Set<string>();
    for (let killAt = 1; killAt <= 26; killAt++) {
      const dir = join(base, `step-${killAt}`);
      const journal = join(base, `step-${killAt}.journal`);
      const empty = await look(dir);
      const done = await runUntilKilled(dir, journal, { killAt });
      const seen = await look(dir);
      const { kind, phase } = expectRecoverable(empty, done, seen);
      found.add(`${kind} ${phase}`);
      expect(seen.save.current).not.toBeNull();
      expect(seen.save.backup).not.toBeNull();
    }
    // Every important partway state was really reached, not only allowed.
    for (const kind of ["write", "restore", "progress"]) {
      expect(found).toContain(`${kind} halfway`);
    }
  }, 120000);

  it("at every fsync and rename of a checked write over bad bytes: the bad value is kept whole, the backup untouched", async () => {
    // The checked write sets the bad value aside (2 events: synced,
    // renamed), then writes without rotating (2 more). A kill at 5 never
    // comes: the write finishes and the writer kills itself.
    const phases = new Set<string>();
    for (let killAt = 1; killAt <= 5; killAt++) {
      const dir = join(base, `bad-${killAt}`);
      const journal = join(base, `bad-${killAt}.journal`);
      const done = await runUntilKilled(dir, journal, { killAt, bad: true });
      const seen = await look(dir);
      expect(seen.save.backup).toBe(1);
      if (seen.save.current === 0) {
        // Not written yet: the bad value is still there, maybe also aside.
        expect(done).toEqual([]);
        expect([[], [0]]).toContainEqual(seen.aside);
        phases.add(seen.aside.length === 0 ? "before" : "halfway");
      } else {
        expect(seen.save.current).toBe(3);
        expect(seen.aside).toEqual([0]);
        phases.add("after");
      }
      if (done.length > 0) expect(seen.save.current).toBe(3);
    }
    expect([...phases].sort()).toEqual(["after", "before", "halfway"]);
  }, 60000);
});
