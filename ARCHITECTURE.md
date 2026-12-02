# Architecture

The package is one contract and four places to keep values. A game talks to
a `GameStore`; the store checks keys and sizes, runs the game's `check`,
queues every call, and hands each one to an adapter that knows one place.

## The pieces

```mermaid
flowchart TB
  subgraph core["@verticopolis/storage (no platform)"]
    store["store.ts<br/>createGameStore: checks, queue, backups"]
    queue["queue.ts<br/>one call at a time"]
    keys["keys.ts<br/>key rules, size limit"]
    errors["errors.ts<br/>codes, no paths"]
    memory["memory.ts"]
    migrate["migrate.ts<br/>per-key legacy migration"]
    protocol["protocol.ts<br/>the shell's requests"]
  end
  idb["/indexeddb<br/>IndexedDB adapter"]
  shell["/shell<br/>fetch adapter, close hook"]
  subgraph node["/node (main process)"]
    file["fileStore.ts<br/>files, atomic writes"]
    route["route.ts<br/>storageRoute"]
    close["closePage.ts<br/>flushPage"]
  end
  store --> queue & keys & errors
  memory & idb & shell & file --> store
  migrate --> store
  shell --> protocol
  route --> protocol & file
  close --> protocol
```

Imports only point down this picture, so there are no cycles. The core
imports nothing from Node and nothing from the DOM beyond `fetch` types;
lint refuses a `node:` import outside `src/node/`.

## A write

```mermaid
sequenceDiagram
  participant G as Game
  participant S as GameStore
  participant Q as Queue
  participant A as Adapter
  G->>S: write(key, bytes)
  S->>S: checkKey, checkSize, copy bytes
  S->>Q: addWrite (folds into the last waiting write to the same key)
  Q->>S: run with every folded caller's bytes, when every earlier call is done
  S->>S: check the newest bytes, then older ones only while refused (a throw is a refusal);<br/>callers newer than the bytes taken get StorageInvalidError, the rest settle with the write
  opt this store wrote the current value after checking it
    S->>A: put(key, bytes, rotate = true, ifCurrent = its digest)
    Note over A: lands only while the current value is still that one
  end
  loop up to three times, when there was no such write or it did not land
    S->>A: get(key), and check what it holds
    alt the current value passes the check (or there is none)
      S->>A: put(key, bytes, rotate = true, ifCurrent = what was checked)
      Note over A: old value becomes the backup
    else the current value fails the check
      S->>A: setAside(key, now)
      S->>A: put(key, bytes, rotate = false, ifCurrent = what was checked)
      Note over A: the backup keeps the last good value
    end
  end
  Note over S: still not landed: StorageIoError, nothing written
```

A store remembers the digest of each value it wrote after checking, so a run
of autosaves reads and checks a key's current value once, not on every
write. The adapter rotates on the condition that the current value still has
that digest, so a write by another store in between (another tab, another
window through the same route) is noticed and the value is read and checked
after all. A remove, a restore or a failed write forgets the key.

Every write that follows a check is conditional on the value checked
(`ifCurrent` is its digest, or `NO_VALUE` when the key held none), and a
restore is conditional on the backup checked (`ifBackup`). So another store
writing between the check and the write can never put a value no one checked
into the backup or back as the current value: the condition fails, the store
reads and checks again, and gives up with `StorageIoError` after three tries.
A copy set aside is only ever a copy, so setting aside a value that changed
meanwhile loses nothing.

## On disk

The file store keeps a key as a file holding exactly its bytes:

```text
<userData>/storage/<host>/
  progress.json
  progress.json.bak                 the value before the last write
  autosave/slot-1.sav
  autosave/slot-1.sav.bak
  autosave/slot-1.sav.unreadable-1764540000000   set aside, never deleted
  migration/legacy.json             the migration's marker
```

Each write is atomic (`atomic.ts`): a temporary file beside the target
(`<file>.<digits>`, created new), fsync, rename, then a sync of the folder
where the system allows it. It listens for no process signal: a listener
added and then removed sends a signal back to Node's default handling, which
in an Electron main process ends Chromium's own graceful quit on SIGTERM. A rotating write copies the current file to `.bak` the
same way first, so a crash leaves each file with its old bytes or its new
ones. Opening a store removes the temporary files a crash left, which is why
a key may not end in `.<digits>`. The store walks every path with `lstat`
and refuses a link or a junction at any step below its folder, and opening
refuses a store folder that is itself a link or a junction (answered as
`unavailable`), so a link left at `<root>/<host>` can never hand one game
another's files. The folders above it may be links. On Windows a read or a write retries
while a scanner holds the file busy (`busyRetryMs`).

In IndexedDB, one database per game (`vc-storage-<namespace>`) holds
`cur:<key>`, `bak:<key>` and `unreadable:<key>:<at>` records, and a write
puts the backup and the value in one strict transaction.

## The shell route

```mermaid
sequenceDiagram
  participant P as Page (app://my-game)
  participant H as Protocol handler
  participant R as storageRoute
  participant F as FileAdapter (<root>/my-game)
  P->>H: PUT app://my-game/api/storage/v1/value/autosave/a.sav?rotate=1<br/>X-Storage-Request: 1
  H->>R: handle(request)
  R->>R: scheme, listed host, request header,<br/>Origin and Sec-Fetch-Site if present,<br/>method, key, query, type, Content-Length
  R->>R: queue for this host
  R->>R: read the body, stopping at the cap
  R->>F: put
  F-->>R: done
  R-->>P: 204, X-Storage-Answer: 1
```

The pinned Electron (45.5.0) passes a protocol handler no `Origin`, no
`Sec-Fetch-Site` and no referrer, even for a same-origin write, so the route
cannot tell who sent a request from its headers. `scripts/electron-check/`
records this on every run. The request header stands in for the origin:

- A page on another origin that adds the header turns its fetch into a CORS
  request. A shell scheme registered without the `corsEnabled` privilege
  blocks that before the handler sees it.
- The requests that skip CORS (a `no-cors` fetch, a form, an image) can only
  carry safelisted headers, so they arrive without it, and the route refuses
  them with 403. The Electron check sends each of these from a hostile page
  and confirms nothing changed.

The host comes from the request's own address, so a page can only ever reach
its own folder, and an unlisted host gets no store at all: it is answered
`unavailable`. The Electron check's hostile page is a second listed host,
with its own store beside the first. Every answer from the route carries
`X-Storage-Answer: 1`, and the shell store treats an answer without it (a
shell that never mounted the route, a file server's 404) as saving being
unavailable, never as "no value" or "written".

## Closing

A page cannot be trusted to finish async writes in `beforeunload`, and
blocking unload would turn every reload into a prompt. Instead each shell
store adds a close hook to a set on `globalThis`, and the function the shell
calls (`Symbol.for(CLOSE_HOOK)`) runs every hook in the order the stores
opened: each runs its game's `beforeClose` and then waits for its queued
writes. A hook that fails never stops the rest; the call fails with all of
their errors once every hook has run. A store's `close()` removes its hook,
so a store reopened while the page runs leaves no stale `beforeClose` behind. Before
the shell closes a window, reloads it, moves it to another page or quits, it
runs `CLOSE_SCRIPT` in the page through `flushPage`, which waits at most a
deadline and answers `flushed`, `none`, `timeout` or `failed`.

Finishing is not the same as landing. `flush()`, `close()` and the close hook
wait for every queued call to settle, and none of them rejects because a call
before it failed: each call's own promise says whether it landed, and that
caller has already been told. So `flushed` means every hook ran and the
queue is empty, not that every write is on disk. A game that must not close
on a save that failed awaits that save in `beforeClose` and throws when it
fails, which makes the answer `failed`, and the shell can then ask the player
before it closes.

## Copies set aside

A copy set aside is the store's last resort against losing a value: it is
made only when a value the check refuses would otherwise be replaced, and on
every restore (the value the restore replaces). The policy:

- **Retention.** The store never deletes a copy on its own. Nothing ages out
  and nothing is rotated away; a `remove` leaves them too. Copies stay few
  because they come only from a damaged value or a restore the game asked
  for.
- **Retrieval.** `asides(key)` lists a key's copies (stamp and size, newest
  first) and `readAside(key, at)` reads one, so a game can show them to the
  player or hand one to support. The file store also keeps them beside the
  key as `<file>.unreadable-<ms>`, holding exactly the bytes, so a player or
  support can copy one out by hand; in IndexedDB they are
  `unreadable:<key>:<ms>` records. A copy that is a link is never listed,
  read or removed.
- **Pruning.** `pruneAsides(key, keepNewest)` removes all but the newest few,
  only when the game calls it, never on its own.
- **The bound.** The shell's route refuses `aside` and `restore` as `full`
  once a key holds `MAX_ASIDES` (32) copies, so a page cannot fill the disk
  with them. A restore, or a checked write over a value the check refuses,
  then rejects with `StorageFullError`; the game prunes, and saving goes on.
  A restore is refused at the bound even when it would set nothing aside,
  since the route does not read the value first.

## Limits

What the store defends against, and what it does not:

- **One file store per folder, in one process.** A store folder belongs to
  one file store, or one route, in one process at a time. Opening a file
  store clears the temporary files a crash left, which would delete another
  store's write in flight, and the file store's read, check and write are
  atomic only among one store's own calls, so two file stores (in two
  processes, or opened twice in one) rotating the same key can lose a
  backup. The shell keeps it to one process with
  `app.requestSingleInstanceLock()`, and opens one route, which opens one
  file store per host and keeps it. Never open a second file store on a
  folder a route or another file store has open, and never share a store
  folder with another program, a second copy of the shell, or a sync client
  that writes into it. Every page's requests for a host go through that
  host's queue in the route, and the shell store's writes and restores are
  conditional on the value they checked, so two windows of one game cannot
  slip an unchecked value in. The contract's race tests, which open two
  stores on one name, model that case (two windows on one route), and two
  tabs on one IndexedDB database or two memory stores on one adapter, not
  two file stores on one folder.
- **Accidents, not a local attacker.** The store survives crashes, power
  cuts, a scanner holding a file, links planted at or below a store folder,
  and pages of other games reaching another game's folder. A page can still
  fill the disk within the bounds: up to `MAX_ASIDES` copies set aside per
  key, each up to 64 MiB, across as many keys as it writes. It does not
  defend against a program running as the same user: that program can read
  and change the folder directly, or swap a folder for a link between the
  store's `lstat` and its write (#6).
  The link checks guard against accidents and planted links, not against a
  local process racing the store.
- **No secrecy or signing.** Values are kept as they are. The digest only
  notices that bytes changed; it is not a security check.
- **The file system's word.** A write is durable once the file system says
  `fsync` and the folder sync are done. Network drives, some removable
  drives and folders a cloud client syncs may say so early.

## Migration

```mermaid
stateDiagram-v2
  [*] --> unseen
  unseen --> copied: store empty, write, read back, bytes match
  unseen --> copied: store already holds a value (store wins)
  unseen --> unseen: copy failed (listed in failed, old copy stays)
  copied --> removed: a later start finds a good value in the store and removes the old copy
  copied --> copied: the store holds no value, or none the check takes (listed in missing, the old copy stays)
  removed --> removed: the key turns up again with the bytes copied: only the old copy goes
  copied --> copied: the old copy changed since (listed in conflicts, it stays)
  removed --> removed: the key turns up with other bytes (listed in conflicts, it stays)
```

The marker records each key's state, the run that copied it and a digest of
the old bytes it was copied from. An old copy is removed only while it
still has that digest, so a save an older build wrote there after the copy
is never deleted; it stays, listed in `conflicts`, for the game to decide. A key is
copied once, ever, so a retry cannot write stale bytes over a newer value or
bring back a save the game cleared. A marker that does not parse stops the
run rather than starting over.
