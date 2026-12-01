# Engineering Backlog (Verticopolis/storage)

The backlog for this repository: follow-ups, review deferrals and ideas that
are real but not actioned in the PR that found them. Must-fix items to ship a
change belong in that change's tasks.

How items flow:

1. The review skills (`bmad-code-review`, `gds-code-review`, `*-quick-dev`)
   append each `defer` finding to the **Deferral inbox** below, under a dated
   `### Deferred from:` heading.
2. The PR that parks a `defer` triages its own new inbox entries before it
   merges: it folds each into a curated row (with a mirror issue when
   unresolved), marks it absorbed or superseded with a pointer, or retires it
   with a one-line factual reason.
3. **GitHub mirror.** Every curated row that is not finished has a matching
   open issue in this repository, recorded in the `GH` column as `#N`. Close
   the issue when the row finishes and set the `GH` cell to `—`.
4. `Type`: `review-deferral`, `perf`, `feature-request`, `bug`,
   `design-decision`, `task`. `Status`: `open`, `in-progress`, `idea`,
   `parked`, `done`, `resolved`, `superseded`.
5. `Priority`: **P1** work next, **P2** when you next touch the area, **P3**
   low, gated or awaiting a spec. Within P3, Notes lead with **Ready.** or
   **Gated.**

| Date | Story | GH | Epic | Type | Priority | Severity | Owner | Status | Notes |
| ---- | ----- | -- | ---- | ---- | -------- | -------- | ----- | ------ | ----- |
| 2026-11-30 | Set-aside copies: list, read, prune | #2 | storage | design-decision | P2 | medium | — | done | **Done** (2026-12-01, owner approved finishing it before release): `asides`, `readAside`, `pruneAsides` on every store, the route bound of 32. Was: Policy decided before the first publish (ARCHITECTURE.md, "Copies set aside"): never deleted on the store's own, `asides`, `readAside` and `pruneAsides(key, keepNewest)` on the game's call, and the route refuses `aside` and `restore` as `full` at 32 copies per key. Build it when a consumer needs to show copies (IndexedDB ones are unreachable until then). |
| 2026-11-30 | IndexedDB versionchange and blocked open | #3 | storage | review-deferral | P2 | medium | — | open | From the storage#1 review. No `onversionchange`, so a later version stays blocked by open tabs; `onblocked` rejects while the open can still succeed and leak a connection. |
| 2026-11-30 | Lock the legacy migration across tabs | #4 | storage | review-deferral | P3 | low | — | open | **Gated.** On a consumer with several tabs. Two concurrent `migrateLegacy` runs can drop marker entries; take a Web Lock around the run. |
| 2026-11-30 | Retry busy reads on Windows | #5 | storage | review-deferral | P3 | low | — | done | Reads now retry a busy file within `busyRetryMs`, as writes do (`src/node/busy.ts`). |
| 2026-11-30 | lstat-then-write race | #6 | storage | review-deferral | P3 | low | — | done | Outside the threat model, now written down in ARCHITECTURE.md, "Limits". |
| 2026-11-30 | Rebuild a migration marker that does not parse | #7 | storage | review-deferral | P3 | low | — | open | **Gated.** On a consumer that migrates (none does yet). A marker that does not parse stops `migrateLegacy` for good, and a game shows its note on every start. Set it aside and rebuild it from what the store holds: a key the store holds counts as copied and is never overwritten, and a key it does not hold is never copied in again (it may have been removed on purpose), so it is marked to stay in the old place and listed under `missing`. Reported by another consumer's review. |
| 2026-11-30 | Folder sync between backup and value renames | #10 | storage | review-deferral | P3 | low | — | open | **Ready.** From the storage#9 review. A rotating `put` renames `.bak` then the value with no folder sync between; on POSIX a power cut can keep only the second. Windows is not affected. Hot path: measure the extra fsync per autosave first. |
| 2026-11-30 | Decide `digestOf` before 0.1.0 | — | storage | perf | P1 | medium | — | done | Owner decision (2026-11-30): `digestOf` stays as it is for 0.1.0. From the storage#9 review (hot path F1); the double hash on the fallback write and a restore runs only on a `known` miss. Changing it later is a major version, since markers keep it. |
| 2026-11-30 | Migration read-back mismatch removes the backup | #12 | storage | review-deferral | P2 | medium | — | done | **Done** (2026-12-01): a conditional `remove(key, ifCurrent)`, and the mismatch path removes only a bad copy while the key holds nothing else. Was: A prerequisite before any consumer migrates existing saves (owner, 2026-11-30). From the storage#9 review. `migrateLegacy`'s mismatch path calls `store.remove`, which also deletes the key's backup or a value the game wrote meanwhile. Pre-existing, rare. |
| 2026-11-30 | `remove("a/b")` under a file key | #13 | storage | review-deferral | P3 | low | — | open | **Ready.** From the storage#9 review. The file store refuses it as a key error, the memory store succeeds. Pick one answer and add it to the contract. |
| 2026-12-01 | Migration keeps a bad copy on a key that held only a backup | #15 | storage | review-deferral | P3 | low | — | open | **Ready.** From the storage#14 review (P5). A read-back mismatch on a key that held only a backup before the run skips the remove, so the bad copy stays and the next start reads the key as held. Read the backup before the write and compare after. Needs a broken disk or adapter. |
| 2026-12-01 | Prune copies set aside in one adapter call | #16 | storage | perf | P3 | low | — | open | **Ready.** From the storage#14 review (hot path F2). `pruneAsides` makes one durable call per copy (a folder sync, an IndexedDB commit or a route round trip); a batched `deleteAsides(key, ats)` would make one. Under budget at the route's bound; IndexedDB keeps none. |

## Deferral inbox

### Deferred from: review of storage#1 (2026-11-30)

- Set-aside copies have no list, read or prune path. Folded into the row for #2.
- IndexedDB `onversionchange` and blocked-open handling. Folded into the row for #3.
- Concurrent `migrateLegacy` from two tabs. Folded into the row for #4.
- Windows busy reads. Folded into the row for #5.
- `lstat`-then-write race. Folded into the row for #6.

### Deferred from: review of storage#9 (2026-11-30)

- Folder sync between the `.bak` and value renames in `put`. Folded into the row for #10.
- `digestOf` hashing twice on the fallback, and whether it stays. Folded into the row for #11.
- Migration read-back mismatch removing the backup. Folded into the row for #12.
- `remove("a/b")` under a file key. Folded into the row for #13.
