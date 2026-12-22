# @verticopolis/storage

Async, binary-first save storage for games. Each game gets its own store of
keys and bytes. Every write is atomic and keeps the value it replaced as a
backup, and calls run one at a time, in order. The package never decodes a
value: a game owns its file names, formats and migrations. It knows no game,
no engine and no framework.

| Entry point                       | Runs in                         | Keeps values in                          |
| --------------------------------- | ------------------------------- | ---------------------------------------- |
| `@verticopolis/storage`           | anywhere                        | memory (`memoryStore`), for tests        |
| `@verticopolis/storage/indexeddb` | a browser                       | IndexedDB, one database per game         |
| `@verticopolis/storage/shell`     | a page inside a desktop shell   | the shell's main process, over its route |
| `@verticopolis/storage/node`      | the shell's main process (Node) | files, one folder per game               |

The core entry point also holds the contract (`GameStore`, `StorageAdapter`),
the key rules, the errors and the legacy migration. MIT licensed, with no
runtime dependencies.

```sh
npm install @verticopolis/storage
```

## The store

```ts
interface GameStore {
  read(key: string): Promise<Uint8Array | null>;
  readBackup(key: string): Promise<Uint8Array | null>;
  write(key: string, bytes: Uint8Array): Promise<void>;
  remove(key: string, ifCurrent?: string): Promise<boolean>; // the value and its backup
  restoreBackup(key: string): Promise<boolean>;
  asides(key: string): Promise<AsideCopy[]>; // { at, size }, newest first
  readAside(key: string, at: number): Promise<Uint8Array | null>;
  pruneAsides(key: string, keepNewest: number): Promise<number>;
  keys(prefix?: string): Promise<string[]>; // sorted
  backupKeys(prefix?: string): Promise<string[]>; // sorted
  flush(): Promise<void>; // settles after every earlier call, landed or not
  close(): Promise<void>; // the same, then refuses the rest
}
```

- **Atomic.** An interrupted write leaves the old value. The file store
  writes a temporary file beside the target, syncs it, renames it and syncs
  the folder; IndexedDB puts the value and its backup in one strict
  transaction.
- **A backup.** Each write moves the value it replaces to the key's backup.
  `restoreBackup` puts the backup back after copying the current value aside
  under a name of its own, which only `pruneAsides` removes. `backupKeys`
  lists the keys that hold a backup, so a game can find a key whose value was
  lost (to antivirus, a cleaner or a sync folder) while its backup stayed: it
  is in `backupKeys` and not in `keys`, and `restoreBackup` brings it back. A
  store that cannot list backups (an adapter without `listBackups`, or a page
  whose shell runs an older route) rejects with `StorageUnavailableError`.
- **Copies set aside.** `asides(key)` lists a key's copies (their stamp and
  size, newest first), `readAside(key, at)` reads one, and
  `pruneAsides(key, keepNewest)` removes all but the newest few. Only a prune
  removes them: a `remove` leaves them. In a desktop shell a key holds at most
  `MAX_ASIDES` (32): past that, a restore or a write that would set a value
  aside rejects with `StorageFullError` until the game prunes.
- **A conditional remove.** `remove(key, digestOf(bytes))` removes the value
  only while it is still `bytes` (`NO_VALUE` for "holds nothing"), and answers
  false, changing nothing, when it is not.
- **A check.** Pass `check(key, bytes)` to have bad bytes refused: a write of
  bytes it refuses rejects with `StorageInvalidError` and writes nothing; a
  current value it refuses is set aside instead of becoming the backup; and a
  backup it refuses is never restored. A check that throws counts as a
  refusal. For a save, the check reads its header and its payload. The check
  sees every key the store keeps, the `migrateLegacy` marker included, so a
  check for one kind of file passes the others:
  `(key, bytes) => !key.startsWith("autosave/") || isGoodSave(bytes)`. A store
  checks a key's current value once: after that, it rotates the value it
  wrote itself into the backup without reading it again, unless another
  store has written the key since.
- **In order.** Calls run one at a time, in the order they were made. A write
  that has not started, and is still the last call queued, takes in a newer
  write to the same key, so a burst of autosaves writes once: the newest
  bytes the check takes are written. The check runs on the newest bytes
  first, and on older ones only while it refuses, so a burst costs one check.
  A caller newer than the bytes written rejects with `StorageInvalidError`;
  the rest settle with the write that lands. Any call in between keeps them
  apart.
- **Closing.** `close()` finishes every call made before it and lets go of
  what the store holds (a database connection, a shell's close hook). Later
  calls reject with `StorageUnavailableError`, and a second `close()` settles
  with the first.
- **Finished is not landed.** `flush()` and `close()` settle once every
  earlier call has settled, and never reject because one of those failed:
  they say the queue is through, not that everything in it landed. Each
  call's own promise says whether it landed. A game that must know, before
  it closes, awaits its last write (in a shell, inside `beforeClose`, so a
  failure there makes `flushPage` answer `failed`).
- **One file store per folder.** A store folder belongs to one file store,
  or one route, in one process: never open a second on a folder one already
  has open. See "Limits" in ARCHITECTURE.md for that and the rest of the
  threat model.
- **Binary.** Values are `Uint8Array`s and travel as they are, never as base64
  or text. A store keeps its own copy of what it is given. The largest value
  is 64 MiB (`MAX_VALUE_BYTES`).

### Keys

A key is also a file path, so it is kept to what Windows, macOS and Linux
store alike: lowercase letters, digits, `.`, `_` and `-`, in at most three
`/`-separated segments of up to 64 characters, 128 in all. A segment starts
with a letter or digit, does not end in `.`, holds no `..`, is not a Windows
device name (`con`, `nul`, `com1`, `lpt1` and the rest, with or without an
extension), and does not end the way the store's own files do (`.bak`,
`.unreadable-<n>`, `.<digits>`). `isKey` and `checkKey` apply the rules.

```ts
"autosave/slot-1.sav"; // a key
"progress.json"; // a key
"Saves/One.sav"; // not a key: uppercase
"con.txt"; // not a key: a Windows device name
```

### Errors

Every rejection is a `StorageError` with a stable `code` and a fixed message
that never holds a path, a key or the bytes, so it is safe to log:

| Code          | Error                     | When                                                              |
| ------------- | ------------------------- | ----------------------------------------------------------------- |
| `full`        | `StorageFullError`        | no room on the disk or in the quota, or too many copies set aside |
| `unavailable` | `StorageUnavailableError` | no IndexedDB, a read-only folder, no shell answer                 |
| `key`         | `StorageKeyError`         | a key that breaks the rules, or names a folder                    |
| `too-large`   | `StorageTooLargeError`    | a value over `MAX_VALUE_BYTES`                                    |
| `invalid`     | `StorageInvalidError`     | the `check` refused the bytes                                     |
| `io`          | `StorageIoError`          | anything else                                                     |

In the shell, `full` also comes when a key already keeps `MAX_ASIDES` copies
set aside and a write or a restore needs to set one more aside: prune with
`pruneAsides` and retry.

A game turns the code into words for the player, such as "Saving is off: the
disk is full."

## In a browser

```ts
import { openIndexedDbStore } from "@verticopolis/storage/indexeddb";

const store = await openIndexedDbStore("my-game", { check: isGoodSave });
await store.write("autosave/slot-1.sav", bytes);
```

The namespace is lowercase letters, digits and `-`. Where Web Locks exist,
every change takes a lock named after it, so two tabs never interleave a
write and its backup. The store asks the browser once to keep its data
persistent. It rejects with `StorageUnavailableError` where IndexedDB is
missing or refused (some private windows).

## In a desktop shell

The page and the main process each take half. The page names no folder and
no game: the main process takes both from the address the request came to.

```ts
// The page (no preload, sandboxed, CSP connect-src 'self').
import { openShellStore } from "@verticopolis/storage/shell";

const store = openShellStore({ check: isGoodSave, beforeClose: () => saveNow() });
```

```ts
// The main process (Electron shown; any shell with a protocol handler works).
import { flushPage, storageRoute } from "@verticopolis/storage/node";

const route = storageRoute({ root: join(app.getPath("userData"), "storage"), hosts: ["my-game"] });
protocol.handle("app", async (request) => (await route.handle(request)) ?? serveAppFile(request));

// Before closing, reloading or leaving a page, and before quitting:
const result = await flushPage(win.webContents, 5000); // "flushed" | "none" | "timeout" | "failed"
```

- The route answers only requests under `/api/storage/v1/` carrying the
  `X-Storage-Request: 1` header the shell store sends, and keeps a store only
  for a listed host: any other host is told saving is unavailable. It checks
  the origin when the browser names one (Electron 45 passes a protocol
  handler none), then the method, the key, the query, the type and the size
  before it touches a file, and refuses a body over the cap before reading it
  in full. Every answer carries `X-Storage-Answer: 1`, and the shell store
  takes no other: a shell that never mounted the route makes every call
  reject with `StorageUnavailableError`, so no save is lost to it quietly.
  `src/protocol.ts` has the requests.
- The boundary between games rests on the header: a page on another host
  cannot send it, because a custom header makes its fetch a CORS request,
  which the scheme refuses. So register the scheme **without** the
  `corsEnabled` privilege, and let no shell code answer a CORS preflight for
  the storage path.
- Each host gets a file store at `<root>/<host>/`, and its requests run one
  at a time whichever window sends them. A host whose folder is a link or a
  junction is answered as `unavailable`, never followed. Run one shell process per
  `root`: Electron's `app.requestSingleInstanceLock()` does that.
- `flushPage` runs the page's close hooks (each open store's `beforeClose`,
  then its queued writes, in the order the stores opened; one that fails
  never stops the rest) and waits at most the given time. Call it, then
  close. A store's `close()` removes its hook.

## Moving old saves in

`migrateLegacy(store, source, options)` moves a game's saves out of an
older place, such as localStorage, without losing one. Call it at every
start: a key is copied, read back and compared on one start, and its old
copy is removed on a later one, but only while the store still holds a value
for it that reads and that `options.check` takes. The check is required:
pass the store's own check (a store with none passes `() => true`). Each key
is tracked in a marker the store keeps (`migration/legacy.json`), so a run
can stop anywhere and the next one picks up. A value the store already holds
is never overwritten, and a key cleared after it was copied is never copied
in again. Read from the store, and fall back to the old place only for a key
the result lists as `failed`. The marker keeps a digest of what each key was
copied from, and an old copy is removed only while it still matches: one
written again since (by an older build still open) stays, and the result
lists it under `conflicts`. The marker is written through the store, so the
store's check must take it. Pass `options.markerKey` to keep it under
another key.

A key under `missing` was copied before, but the store now holds no value
for it, or one the check refuses. The store cannot tell a save the game
removed on purpose from one that was lost, so it never deletes the old copy
then: it may be the only good one. What the game does with it:

- When the game removed the key on purpose (the player deleted the save),
  remove the old copy too, with the same `source.remove`.
- Otherwise offer it to the player as a save that can be brought back. To
  bring it back, write its bytes to the store under its key; the next start
  then finds a good value and removes the old copy. A marked key is never
  copied in again by itself, so nothing else brings it back.

Keep the marker through a game's "clear everything": with the marker gone,
the next start copies every old copy still there (each `missing` and
`conflicts` key) back in, which brings back saves the player removed. A game
that clears everything also clears the old place first, or keeps the marker.

```ts
const result = await migrateLegacy(
  store,
  {
    entries: () => oldSlots().map((slot) => ({ key: `autosave/${slot.id}.sav`, bytes: decode(slot) })),
    remove: (key) => localStorage.removeItem(oldNameFor(key)),
  },
  { check },
);
```

## Checks

```sh
npm ci
npm run typecheck
npm run lint
npm run format:check    # npm run format fixes it
npm run test:coverage   # unit tests; coverage thresholds in vitest.config.ts
npm run build           # lib/
npm run test:package    # the packed tarball, installed and imported in an empty project
npm run test:electron   # the route in the pinned Electron (xvfb-run on Linux)
npm run test:browser    # the IndexedDB store in Chromium (Playwright)
```

Every store runs one shared contract (`src/tests/contract.ts`): the memory
store, IndexedDB (through fake-indexeddb), the file store, and the shell
store talking to a real route. The file store's tests also kill a writing
child process partway through and check that every file holds its old bytes
or its new ones. CI runs the unit tests on Linux, Windows and macOS.

## Releasing

A pull request that changes what the package ships adds a change note under
[`.changes/`](.changes/README.md), named after its branch, with its level
in standard SemVer: **major** for a breaking change to an export, the key
rules, the protocol or what a store keeps on disk, **minor** for a new export
or option, **patch** for a fix, and `none` for a change that ships nothing
new. The **Change notes** check requires one when a pull request changes what
the package ships, and refuses a feature pull request that changes the
version or the changelog's version sections.

**Cut release** (`.github/workflows/cut-release.yml`) opens the release PR:
run it from the Actions tab on `main`. It takes the highest level among the
change notes, raises `version` with `npm version`, writes the notes into a
new section of `CHANGELOG.md`, deletes them, and opens the "Release storage
<version>" PR. While the package is 0.x, a **major** note raises the minor
version. The PR comes from the workflow token, which starts no checks, so
start them with the run button on the PR, or close and reopen it.

When the release PR merges, **Release storage**
(`.github/workflows/release.yml`) packs that commit, tags `v<version>`,
publishes the GitHub release with the changelog section, the tarball and its
checksum, and then publishes that tarball to npm with a provenance
statement. Only the npm publish waits on the `registry` environment, which
only the owner approves. npm publishing uses trusted publishing, so no npm
token is stored anywhere. 0.1.0 was published by hand and has no provenance
statement; every release from 0.1.1 on goes out through this workflow.

## The Verticopolis repositories

| Repository                                                                                     | What it holds                                                                        |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **[gumlark/verticopolis-storage](https://github.com/gumlark/verticopolis-storage)** (this one) | This package                                                                         |
| [gumlark/verticopolis-engine](https://github.com/gumlark/verticopolis-engine)                  | The Rust simulation engine, its WebAssembly package and the conformance lock         |
| [gumlark/verticopolis-components](https://github.com/gumlark/verticopolis-components)          | The renderer, windows and menus, and audio a frontend builds on                      |
| [gumlark/verticopolis-web](https://github.com/gumlark/verticopolis-web)                        | The web game at [verticopolis.com](https://verticopolis.com) and its player's manual |

The package depends on none of them, and none of them is needed to use it.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) has the rules. Pull requests and issues
open here.
