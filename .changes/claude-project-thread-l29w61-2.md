---
package: minor
---

- A write that checks the current value, and a restore that checks the backup, now act only while the value is still the one checked (`put`'s `ifCurrent` takes `NO_VALUE` for an empty key, and `restore` takes `ifBackup`), so another store writing in between can never put an unchecked value into the backup or back as the current value. After three changed tries the call rejects with `StorageIoError`. `digestOf`, `holds` and `NO_VALUE` are exported for adapters outside the package.
- The file store's `remove` of a key that holds nothing succeeds, even when its folder does not exist, instead of failing to sync a folder that is not there.
- The file store refuses as `unavailable` a store folder that is itself a symbolic link or a junction, so a link left at `<root>/<host>` can never hand one game another's files. The folders above it may still be links.
- `migrateLegacy` removes an old copy only while the store holds a value for its key that reads and that the now required `options.check` takes (a call without one rejects with a `TypeError` before touching anything). Otherwise the old copy may be the last one: it stays, is never copied in again, and the result lists the key under the new `missing`. The marker key moves into the options too (`options.markerKey`).
- On Windows the file store retries a read, as it does a write, while another program holds the file busy (`busyRetryMs`), so an autosave no longer fails as `io` while a virus scanner reads the save.
- The docs say what `flush()`, `close()` and `flushPage`'s `flushed` mean: every earlier call settled, not that every write landed. ARCHITECTURE.md adds the policy for copies set aside and the limits of the threat model, including one process per store folder.
- The file store's `remove` takes the backup before the value, and retries both while Windows holds a file busy, so a remove that fails partway never leaves a backup that could bring the value back. A restore syncs the folder between setting the current file aside and replacing it.
- `busyRetryMs` must be a finite number, 0 or more: `createFileStore` rejects and `storageRoute` throws a `TypeError` otherwise (`NaN` used to retry forever).
- After a restore lands, the next write rotates without reading and checking the value again.
- The file store's reads no longer copy the bytes a second time.
