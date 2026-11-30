/**
 * What a store's promises reject with. Each error carries a stable `code` and
 * a fixed message, and never a path, a key or the bytes: a message can end up
 * in a log or a usage event, and a path on a player's computer holds their
 * account name. A game turns the code into words for the player.
 */

/** The reasons a store can refuse. */
export type StorageErrorCode = "full" | "unavailable" | "key" | "too-large" | "invalid" | "io";

const MESSAGES: Record<StorageErrorCode, string> = {
  full: "There is no room left to save.",
  unavailable: "Saving is not available here.",
  key: "That is not a key this store accepts.",
  "too-large": "That value is larger than a store keeps.",
  invalid: "The store's check refused that value.",
  io: "The store could not finish reading or writing.",
};

export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode) {
    super(MESSAGES[code]);
    this.code = code;
    this.name = "StorageError";
  }
}

/** The disk or the browser's quota has no room for the write. */
export class StorageFullError extends StorageError {
  constructor() {
    super("full");
    this.name = "StorageFullError";
  }
}

/** The store cannot be used at all: no IndexedDB, a read-only folder, no access. */
export class StorageUnavailableError extends StorageError {
  constructor() {
    super("unavailable");
    this.name = "StorageUnavailableError";
  }
}

/** A key that breaks the key rules (`checkKey`), or one that names a folder. */
export class StorageKeyError extends StorageError {
  constructor() {
    super("key");
    this.name = "StorageKeyError";
  }
}

/** A value over `MAX_VALUE_BYTES`. */
export class StorageTooLargeError extends StorageError {
  constructor() {
    super("too-large");
    this.name = "StorageTooLargeError";
  }
}

/** A value the store's `check` refused: the write did not happen. */
export class StorageInvalidError extends StorageError {
  constructor() {
    super("invalid");
    this.name = "StorageInvalidError";
  }
}

/** Anything else that went wrong while reading or writing. */
export class StorageIoError extends StorageError {
  constructor() {
    super("io");
    this.name = "StorageIoError";
  }
}

/** The error for `code`, as the shell route sends it back to the page. */
export function errorFor(code: string): StorageError {
  switch (code) {
    case "full":
      return new StorageFullError();
    case "unavailable":
      return new StorageUnavailableError();
    case "key":
      return new StorageKeyError();
    case "too-large":
      return new StorageTooLargeError();
    case "invalid":
      return new StorageInvalidError();
    default:
      return new StorageIoError();
  }
}
