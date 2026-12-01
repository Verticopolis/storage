/**
 * The platform-free core: the store contract, the key rules, the errors, the
 * in-memory store and the legacy migration. Each platform's store has its own
 * entry point: `/indexeddb` for a browser, `/shell` for a page inside a
 * desktop shell, `/node` for the shell's main process.
 */
export {
  StorageError,
  StorageFullError,
  StorageInvalidError,
  StorageIoError,
  StorageKeyError,
  StorageTooLargeError,
  StorageUnavailableError,
  errorFor,
  type StorageErrorCode,
} from "./errors.ts";
export {
  MAX_ASIDES,
  MAX_KEY_LENGTH,
  MAX_KEY_SEGMENTS,
  MAX_VALUE_BYTES,
  checkKey,
  isKey,
  isKeyPrefix,
  isStamp,
} from "./keys.ts";
export { NO_VALUE, digestOf, holds } from "./digest.ts";
export {
  createGameStore,
  type AsideCopy,
  type GameStore,
  type StorageAdapter,
  type StoreOptions,
  type ValueCheck,
} from "./store.ts";
export { MemoryAdapter, memoryStore } from "./memory.ts";
export {
  DEFAULT_MARKER_KEY,
  migrateLegacy,
  type LegacyEntry,
  type LegacySource,
  type MigrateOptions,
  type MigrationResult,
} from "./migrate.ts";
export { BYTES_TYPE, CLOSE_HOOK, CLOSE_SCRIPT, REQUEST_HEADER, ROUTE_PREFIX, STATUS_FOR } from "./protocol.ts";
