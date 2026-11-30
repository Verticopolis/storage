import { StorageError, StorageIoError } from "./errors.ts";
import type { GameStore } from "./store.ts";

/**
 * Moving a game's saves out of an older place (localStorage, an older
 * database) into a store without ever losing one. Call it at every start;
 * it picks up where the last start stopped.
 *
 * Each key is tracked on its own, in a marker the store keeps:
 * 1. A key not yet seen is copied in, read back and compared byte for byte,
 *    and only then marked "copied". A key the store already holds is marked
 *    "copied" without writing: what the game wrote to the store is newer than
 *    anything in the old place.
 * 2. On a later start, the old copy of a "copied" key is removed, and the key
 *    is marked "removed".
 * A key marked once is never copied again, so a retry can never write stale
 * old bytes over a newer value, or bring back a save the game cleared. The
 * marker is written after each key, so an interrupted run loses nothing.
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
}

/** Where the marker is kept, unless the game names another key. */
export const DEFAULT_MARKER_KEY = "migration/legacy.json";

type KeyState = { readonly state: "copied"; readonly run: number } | { readonly state: "removed" };

interface Marker {
  readonly run: number;
  readonly keys: Record<string, KeyState>;
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function parseState(value: unknown): KeyState | null {
  if (!value || typeof value !== "object") return null;
  const { state, run } = value as { state?: unknown; run?: unknown };
  if (state === "removed") return { state };
  if (state === "copied" && Number.isSafeInteger(run)) return { state, run: run as number };
  return null;
}

/** The marker, or a fresh one when there is none. A marker that does not
 *  parse is never treated as fresh: copying again could overwrite newer
 *  values, so the run stops instead. */
async function readMarker(store: GameStore, key: string): Promise<Marker> {
  const bytes = await store.read(key);
  if (!bytes) return { run: 0, keys: {} };
  const raw: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!raw || typeof raw !== "object") throw new StorageIoError();
  const { run, keys } = raw as { run?: unknown; keys?: unknown };
  if (!Number.isSafeInteger(run) || !keys || typeof keys !== "object") throw new StorageIoError();
  const parsed: Record<string, KeyState> = {};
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
 *  only when the marker cannot be read or written, leaving every old copy. */
export async function migrateLegacy(
  store: GameStore,
  source: LegacySource,
  markerKey: string = DEFAULT_MARKER_KEY,
): Promise<MigrationResult> {
  let marker: Marker;
  try {
    marker = await readMarker(store, markerKey);
  } catch (error) {
    throw error instanceof StorageError ? error : new StorageIoError();
  }
  const run = marker.run + 1;
  const keys = { ...marker.keys };
  const save = () => writeMarker(store, markerKey, { run, keys });
  await save();

  const copied: string[] = [];
  const removed: string[] = [];
  const failed: string[] = [];
  for (const entry of await source.entries()) {
    if (entry.key === markerKey) continue;
    const known = keys[entry.key];
    if (known?.state === "removed" || (known?.state === "copied" && known.run < run)) {
      // Copied on an earlier start (or removed before and back again): the
      // store has the newer value, so only the old copy goes.
      try {
        await source.remove(entry.key);
        keys[entry.key] = { state: "removed" };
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
          // Never leave a bad copy behind: the next start would take it as newer.
          await store.remove(entry.key);
          throw new StorageIoError();
        }
      }
      keys[entry.key] = { state: "copied", run };
      await save();
      copied.push(entry.key);
    } catch {
      failed.push(entry.key);
    }
  }
  return { copied, removed, failed };
}
