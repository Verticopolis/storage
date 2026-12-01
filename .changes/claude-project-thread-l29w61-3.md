---
package: major
---

- A game can list, read and prune the copies a store sets aside: `asides(key)` lists them (`{ at, size }`, newest first, as the new `AsideCopy` type), `readAside(key, at)` reads one, and `pruneAsides(key, keepNewest)` removes all but the newest few and answers how many it removed. The store still never removes one on its own. `StorageAdapter` gains `listAsides`, `getAside` and `deleteAside`, so an adapter outside the package needs them too.
- The shell's route keeps at most `MAX_ASIDES` (32) copies set aside per key: past that it refuses `aside` and `restore` as `full` until the page prunes, so a page cannot fill the disk with them. The protocol adds `GET asides/<key>`, `GET aside/<key>?at=` and `DELETE aside/<key>?at=`, and a stamp must be written without leading zeros.
- `remove(key, ifCurrent)` removes only while the value is still the one named (a `digestOf`, or `NO_VALUE`), and answers false, changing nothing, when it is not. `remove` now answers a boolean, and `StorageAdapter.delete` takes the condition and answers one too (`DELETE value/<key>?if=` in the protocol).
- `migrateLegacy` no longer removes the key's backup, or a value another write left, when a copy it wrote reads back different: it removes a bad copy only while the key holds nothing else and still has those bytes.
- The IndexedDB store keeps each copy's size in a record beside it, so `asides` reads no copy's bytes. A copy with no size record is still listed, read alone.
- A write or a restore that sets a copy aside refuses a `now` clock that is not a whole number, 0 or more, with `StorageKeyError`, and a copy past the largest stamp is refused the same way instead of searched for forever. `pruneAsides` removes the oldest copies first.
- With `NO_VALUE`, `remove` on a key that holds only a backup removes that backup (the documentation now says so).
- The file store reports a copy set aside it cannot look at instead of leaving it out of the list.
