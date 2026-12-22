---
package: minor
---

- `GameStore.backupKeys(prefix?)` lists the keys that hold a backup, sorted,
  so a game can find a key whose value was lost while its backup stayed and
  bring it back with `restoreBackup`. Every store in the package implements
  it; the shell protocol gains `GET backups`, and its other requests are
  unchanged. `StorageAdapter.listBackups` is optional, so an adapter written
  outside the package still works: on one without it, or on a page whose
  shell runs an older route, `backupKeys` rejects with
  `StorageUnavailableError`.
