import { holds } from "./digest.ts";
import { isStampName, nextStamp } from "./keys.ts";
import { createGameStore, type AsideCopy, type GameStore, type StorageAdapter, type StoreOptions } from "./store.ts";

/**
 * A store that keeps everything in memory, for tests and for a page with no
 * storage at all. It follows the same contract as the real adapters, so a
 * game's unit tests can use it in their place.
 */
export class MemoryAdapter implements StorageAdapter {
  readonly current = new Map<string, Uint8Array>();
  readonly backups = new Map<string, Uint8Array>();
  /** Copies set aside, under `<key>.unreadable-<at>`. */
  readonly setAsideCopies = new Map<string, Uint8Array>();

  async get(key: string): Promise<Uint8Array | null> {
    const bytes = this.current.get(key);
    return bytes ? new Uint8Array(bytes) : null;
  }

  async getBackup(key: string): Promise<Uint8Array | null> {
    const bytes = this.backups.get(key);
    return bytes ? new Uint8Array(bytes) : null;
  }

  async put(key: string, bytes: Uint8Array, rotate: boolean, ifCurrent?: string): Promise<boolean> {
    const before = this.current.get(key);
    if (!holds(before ?? null, ifCurrent)) return false;
    if (rotate && before) this.backups.set(key, before);
    this.current.set(key, new Uint8Array(bytes));
    return true;
  }

  async setAside(key: string, at: number): Promise<void> {
    const before = this.current.get(key);
    if (!before) return;
    let stamp = at;
    while (this.setAsideCopies.has(`${key}.unreadable-${stamp}`)) stamp = nextStamp(stamp);
    this.setAsideCopies.set(`${key}.unreadable-${stamp}`, before);
  }

  async restore(key: string, at: number, ifBackup?: string): Promise<boolean> {
    const backup = this.backups.get(key);
    if (!backup || !holds(backup, ifBackup)) return false;
    await this.setAside(key, at);
    this.current.set(key, new Uint8Array(backup));
    return true;
  }

  async delete(key: string, ifCurrent?: string): Promise<boolean> {
    if (!holds(this.current.get(key) ?? null, ifCurrent)) return false;
    this.backups.delete(key);
    this.current.delete(key);
    return true;
  }

  async listAsides(key: string): Promise<AsideCopy[]> {
    const prefix = `${key}.unreadable-`;
    const copies: AsideCopy[] = [];
    for (const [name, bytes] of this.setAsideCopies) {
      const stamp = name.slice(prefix.length);
      if (name.startsWith(prefix) && isStampName(stamp)) copies.push({ at: Number(stamp), size: bytes.byteLength });
    }
    return copies;
  }

  async getAside(key: string, at: number): Promise<Uint8Array | null> {
    const bytes = this.setAsideCopies.get(`${key}.unreadable-${at}`);
    return bytes ? new Uint8Array(bytes) : null;
  }

  async deleteAside(key: string, at: number): Promise<void> {
    this.setAsideCopies.delete(`${key}.unreadable-${at}`);
  }

  async list(): Promise<string[]> {
    return [...this.current.keys()];
  }

  async listBackups(): Promise<string[]> {
    return [...this.backups.keys()];
  }
}

/** A `GameStore` kept in memory. */
export function memoryStore(options: StoreOptions = {}, adapter: MemoryAdapter = new MemoryAdapter()): GameStore {
  return createGameStore(adapter, options);
}
