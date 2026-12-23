# Storage changelog

Release notes for `@verticopolis/storage`, one `## <version>` section per
package version, newest first, written for people who build on the package.

A pull request that changes what the package ships adds its entries as a
change note under
[`.changes/`](https://github.com/Verticopolis/storage/blob/main/.changes/README.md),
and the release PR moves them here.

## 0.2.1 (2026-12-23)

- **patch**: `package.json` names the repository at its new address,
  gumlark/verticopolis-storage.

## 0.2.0 (2026-12-22)

- **minor**: `GameStore.backupKeys(prefix?)` lists the keys that hold a backup, sorted,
  so a game can find a key whose value was lost while its backup stayed and
  bring it back with `restoreBackup`. Every store in the package implements
  it; the shell protocol gains `GET backups`, and its other requests are
  unchanged. `StorageAdapter.listBackups` is optional, so an adapter written
  outside the package still works: on one without it, or on a page whose
  shell runs an older route, `backupKeys` rejects with
  `StorageUnavailableError`.

## 0.1.1 (2026-12-04)

- **patch**: The package is now published from GitHub Actions through npm trusted publishing, with a provenance statement. 0.1.0 went up by hand without one; this release carries no code change.

## 0.1.0 (2026-12-02)

- **major**: A game can list, read and prune the copies a store sets aside: `asides(key)` lists them (`{ at, size }`, newest first, as the new `AsideCopy` type), `readAside(key, at)` reads one, and `pruneAsides(key, keepNewest)` removes all but the newest few and answers how many it removed. The store still never removes one on its own. `StorageAdapter` gains `listAsides`, `getAside` and `deleteAside`, so an adapter outside the package needs them too.
- **major**: The shell's route keeps at most `MAX_ASIDES` (32) copies set aside per key: past that it refuses `aside` and `restore` as `full` until the page prunes, so a page cannot fill the disk with them. The protocol adds `GET asides/<key>`, `GET aside/<key>?at=` and `DELETE aside/<key>?at=`, and a stamp must be written without leading zeros.
- **major**: `remove(key, ifCurrent)` removes only while the value is still the one named (a `digestOf`, or `NO_VALUE`), and answers false, changing nothing, when it is not. `remove` now answers a boolean, and `StorageAdapter.delete` takes the condition and answers one too (`DELETE value/<key>?if=` in the protocol).
- **major**: `migrateLegacy` no longer removes the key's backup, or a value another write left, when a copy it wrote reads back different: it removes a bad copy only while the key holds nothing else and still has those bytes.
- **major**: The IndexedDB store keeps each copy's size in a record beside it, so `asides` reads no copy's bytes. A copy with no size record is still listed, read alone.
- **major**: A write or a restore that sets a copy aside refuses a `now` clock that is not a whole number, 0 or more, with `StorageKeyError`, and a copy past the largest stamp is refused the same way instead of searched for forever. `pruneAsides` removes the oldest copies first.
- **major**: With `NO_VALUE`, `remove` on a key that holds only a backup removes that backup (the documentation now says so).
- **major**: The file store reports a copy set aside it cannot look at instead of leaving it out of the list.
- **minor**: A write that checks the current value, and a restore that checks the backup, now act only while the value is still the one checked (`put`'s `ifCurrent` takes `NO_VALUE` for an empty key, and `restore` takes `ifBackup`), so another store writing in between can never put an unchecked value into the backup or back as the current value. After three changed tries the call rejects with `StorageIoError`. `digestOf`, `holds` and `NO_VALUE` are exported for adapters outside the package.
- **minor**: The file store's `remove` of a key that holds nothing succeeds, even when its folder does not exist, instead of failing to sync a folder that is not there.
- **minor**: The file store refuses as `unavailable` a store folder that is itself a symbolic link or a junction, so a link left at `<root>/<host>` can never hand one game another's files. The folders above it may still be links.
- **minor**: `migrateLegacy` removes an old copy only while the store holds a value for its key that reads and that the now required `options.check` takes (a call without one rejects with a `TypeError` before touching anything). Otherwise the old copy may be the last one: it stays, is never copied in again, and the result lists the key under the new `missing`. The marker key moves into the options too (`options.markerKey`).
- **minor**: On Windows the file store retries a read, as it does a write, while another program holds the file busy (`busyRetryMs`), so an autosave no longer fails as `io` while a virus scanner reads the save.
- **minor**: The docs say what `flush()`, `close()` and `flushPage`'s `flushed` mean: every earlier call settled, not that every write landed. ARCHITECTURE.md adds the policy for copies set aside and the limits of the threat model, including one process per store folder.
- **minor**: The file store's `remove` takes the backup before the value, and retries both while Windows holds a file busy, so a remove that fails partway never leaves a backup that could bring the value back. A restore syncs the folder between setting the current file aside and replacing it.
- **minor**: `busyRetryMs` must be a finite number, 0 or more: `createFileStore` rejects and `storageRoute` throws a `TypeError` otherwise (`NaN` used to retry forever).
- **minor**: After a restore lands, the next write rotates without reading and checking the value again.
- **minor**: The file store's reads no longer copy the bytes a second time.
- **minor**: The first release: `GameStore` and its contract, the key rules and errors, the memory store, the per-key legacy migration (`migrateLegacy`), the IndexedDB store (`/indexeddb`), the shell store (`/shell`), and the file store, `storageRoute` and `flushPage` for a shell's main process (`/node`).
- **patch**: The file store's writes no longer change how the host process handles signals. write-file-atomic listened for SIGTERM, SIGINT and SIGHUP during each write, and removing its last listener sent each signal back to Node's default handling, so in an Electron main process the first save ended Chromium's graceful quit on SIGTERM (a Linux logout or shutdown then killed the app at once). Writes now go through the package's own atomic write (a new temporary file beside the target, fsync, rename), and the package has no runtime dependencies. A temporary file keeps the `<file>.<digits>` shape a store clears when it opens.
