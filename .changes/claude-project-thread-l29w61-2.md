---
package: minor
---

- A write that checks the current value, and a restore that checks the backup, now act only while the value is still the one checked (`put`'s `ifCurrent` takes `NO_VALUE` for an empty key, and `restore` takes `ifBackup`), so another store writing in between can never put an unchecked value into the backup or back as the current value. After three changed tries the call rejects with `StorageIoError`. `digestOf`, `holds` and `NO_VALUE` are exported for adapters outside the package.
- The file store's `remove` of a key that holds nothing succeeds, even when its folder does not exist, instead of failing to sync a folder that is not there.
