import { StorageError, StorageIoError } from "./errors.ts";
import { digestOf } from "./digest.ts";
import type { GameStore, ValueCheck } from "./store.ts";

/**
 * Moving a game's saves out of an older place (localStorage, an older
 * database) into a store without ever losing one. Call it at every start;
 * it picks up where the last start stopped.
 *
 * Each key is tracked on its own, in a marker the store keeps:
 * 1. A key not yet seen is copied in, read back and compared byte for byte,
 *    and only then marked "copied". A read-back that differs is removed, but
 *    only while it is the only thing the key holds and still those bytes, so
 *    a value another write left there is never lost; the key is listed in
 *    `failed`, and the next start finds what the store holds. A key the store already holds is marked
 *    "copied" without writing: what the game wrote to the store is newer than
 *    anything in the old place.
 * 2. On a later start, the old copy of a "copied" key is removed, and the key
 *    is marked "removed", but only while the store holds a value for it that
 *    reads and that `check` takes. Otherwise the old copy may
 *    be the last good one, so it stays and the key is listed in `missing`:
 *    the store cannot tell a save the game removed on purpose from one that
 *    was lost, so it never deletes either way. A game that removed the key on
 *    purpose removes the old copy itself.
 * A key marked once is never copied again, so a retry can never write stale
 * old bytes over a newer value, or bring back a save the game cleared. The
 * marker is written after each key, so an interrupted run loses nothing.
 * Removing the marker undoes that: the next start copies every old copy still
 * there back in, so a game keeps the marker through its own "clear
 * everything" (README, "Moving old saves in").
 *
 * The marker keeps a digest of the old bytes each key was copied from. An old
 * copy is removed only while it still has that digest: one written again
 * after the copy (by an older build, or a tab still open on one) is left
 * where it is and listed in `conflicts`, for the game to decide about.
 *
 * The marker is written through the store like any value, so the store's
 * `check` must take it (see `ValueCheck`).
 *
 * To read without two sources of truth: the store wins whenever it holds a
 * value. A game falls back to its old place only for a key listed in
 * `failed` (and only while the store has no value for it), and always writes
 * to the store.
 */

/** One old entry, already turned into the bytes the store should keep. */
export interface LegacyEntry {
  readonly key: string;
  readonly bytes: Uint8Array;
}

/** Where the old entries are: the game reads and decodes them, and removes them. */
export interface LegacySource {
  /** Every old entry still there, decoded. One the game cannot decode is
   *  left out (and left where it is). */
  entries(): readonly LegacyEntry[] | Promise<readonly LegacyEntry[]>;
  /** Remove the old copy of `key`. */
  remove(key: string): void | Promise<void>;
}

export interface MigrationResult {
  /** Keys copied (or found already in the store) by this run. */
  readonly copied: readonly string[];
  /** Keys whose old copy this run removed. */
  readonly removed: readonly string[];
  /** Keys this run could not copy; their old copies stay, and the next start tries again. */
  readonly failed: readonly string[];
  /** Keys whose old copy changed after it was copied: it stays where it is,
   *  and the store keeps what it holds. Listed again on every start until the
   *  game removes the old copy itself. */
  readonly conflicts: readonly string[];
  /** Keys copied before whose value the store no longer holds, or holds in a
   *  form the check refuses: the old copy stays, is never copied in again,
   *  and is listed on every start until the game writes the key or removes
   *  the old copy itself. */
  readonly missing: readonly string[];
}

export interface MigrateOptions {
  /** Where the marker is kept; `DEFAULT_MARKER_KEY` unless given. */
  readonly markerKey?: string;
  /** The check the game's store uses, required: a store value it refuses
   *  never counts as a copy good enough to delete the old one for. A game
   *  whose store has no check passes `() => true` on purpose. */
  readonly check: ValueCheck;
}

/** Where the marker is kept, unless the game names another key. */
export const DEFAULT_MARKER_KEY = "migration/legacy.json";

type KeyState =
  | { readonly state: "copied"; readonly run: number; readonly digest: string }
  | { readonly state: "removed"; readonly digest: string };

interface Marker {
  readonly run: number;
  /** By key, with no prototype, so any key a game uses is just a key. */
  readonly keys: Record<string, KeyState>;
}

const own = (keys: Record<string, KeyState>, key: string) => (Object.hasOwn(keys, key) ? keys[key] : undefined);

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function parseState(value: unknown): KeyState | null {
  if (!value || typeof value !== "object") return null;
  const { state, run, digest } = value as { state?: unknown; run?: unknown; digest?: unknown };
  if (typeof digest !== "string") return null;
  if (state === "removed") return { state, digest };
  if (state === "copied" && Number.isSafeInteger(run)) return { state, run: run as number, digest };
  return null;
}

/** The marker, or a fresh one when there is none. A marker that does not
 *  parse is never treated as fresh: copying again could overwrite newer
 *  values, so the run stops instead. */
async function readMarker(store: GameStore, key: string): Promise<Marker> {
  const bytes = await store.read(key);
  if (!bytes) return { run: 0, keys: Object.create(null) as Record<string, KeyState> };
  const raw: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!raw || typeof raw !== "object") throw new StorageIoError();
  const { run, keys } = raw as { run?: unknown; keys?: unknown };
  if (!Number.isSafeInteger(run) || !keys || typeof keys !== "object") throw new StorageIoError();
  const parsed = Object.create(null) as Record<string, KeyState>;
  for (const [k, v] of Object.entries(keys)) {
    const state = parseState(v);
    if (!state) throw new StorageIoError();
    parsed[k] = state;
  }
  return { run: run as number, keys: parsed };
}

function writeMarker(store: GameStore, key: string, marker: Marker): Promise<void> {
  return store.write(key, new TextEncoder().encode(JSON.stringify(marker)));
}

/** Moves the old entries one step further; see the module comment. Rejects
 *  when the marker cannot be read or written, leaving every old copy, and
 *  with a `TypeError` before touching anything when `options.check` is not a
 *  function. */
export async function migrateLegacy(
  store: GameStore,
  source: LegacySource,
  options: MigrateOptions,
): Promise<MigrationResult> {
  const check = options?.check;
  if (typeof check !== "function") throw new TypeError("migrateLegacy needs the store's check");
  const markerKey = options.markerKey ?? DEFAULT_MARKER_KEY;
  const good = async (key: string, bytes: Uint8Array) => {
    try {
      return (await check(key, bytes)) === true;
    } catch {
      return false;
    }
  };
  let marker: Marker;
  try {
    marker = await readMarker(store, markerKey);
  } catch (error) {
    throw error instanceof StorageError ? error : new StorageIoError();
  }
  const run = marker.run + 1;
  const keys = marker.keys;
  const save = () => writeMarker(store, markerKey, { run, keys });
  await save();

  const copied: string[] = [];
  const removed: string[] = [];
  const failed: string[] = [];
  const conflicts: string[] = [];
  const missing: string[] = [];
  for (const entry of await source.entries()) {
    if (entry.key === markerKey) continue;
    const known = own(keys, entry.key);
    if (known?.state === "removed" || (known?.state === "copied" && known.run < run)) {
      // Copied on an earlier start (or removed before and back again): the
      // store has the newer value, so only the old copy goes, and only while
      // it is still the bytes that were copied.
      if (digestOf(entry.bytes) !== known.digest) {
        conflicts.push(entry.key);
        continue;
      }
      let held: Uint8Array | null;
      try {
        held = await store.read(entry.key);
      } catch {
        failed.push(entry.key);
        continue;
      }
      if (!held || !(await good(entry.key, held))) {
        missing.push(entry.key);
        continue;
      }
      try {
        await source.remove(entry.key);
        keys[entry.key] = { state: "removed", digest: known.digest };
        await save();
        removed.push(entry.key);
      } catch {
        // The old copy stays; the next start removes it.
      }
      continue;
    }
    if (known) continue;
    try {
      if (!(await store.read(entry.key))) {
        await store.write(entry.key, entry.bytes);
        const back = await store.read(entry.key);
        if (!back || !same(back, entry.bytes)) {
          // Never leave a bad copy behind: the next start would take it as
          // newer. Only a copy of this run's own is removed, though: a write
          // to an empty key leaves no backup, so a backup means either another
          // write came after this one (its value is newer than the old copy)
          // or the key held only a backup before this run. Both keep the
          // value, so in the second case a bad copy stays (#15). The remove is
          // also conditional on the bytes read back, so a write landing in
          // between is never removed either.
          if (back && !(await store.readBackup(entry.key))) await store.remove(entry.key, digestOf(back));
          throw new StorageIoError();
        }
      }
      keys[entry.key] = { state: "copied", run, digest: digestOf(entry.bytes) };
      await save();
      copied.push(entry.key);
    } catch {
      failed.push(entry.key);
    }
  }
  return { copied, removed, failed, conflicts, missing };
}
