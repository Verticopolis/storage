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
    file["fileStore.ts<br/>files, write-file-atomic"]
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
  Q->>S: run when every earlier call is done
  S->>S: check(new bytes), else StorageInvalidError
  S->>A: get(key)
  alt the current value passes the check (or there is no check)
    S->>A: put(key, bytes, rotate = true)
    Note over A: old value becomes the backup
  else the current value fails the check
    S->>A: setAside(key, now)
    S->>A: put(key, bytes, rotate = false)
    Note over A: the backup keeps the last good value
  end
```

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

Each write goes through write-file-atomic: a temporary file beside the
target (`<file>.<digits>`), fsync, rename, then a sync of the folder where
the system allows it. A rotating write copies the current file to `.bak` the
same way first, so a crash leaves each file with its old bytes or its new
ones. Opening a store removes the temporary files a crash left, which is why
a key may not end in `.<digits>`. The store walks every path with `lstat`
and refuses a link or a junction at any step. On Windows a write retries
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
  R-->>P: 204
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
its own folder, and an unlisted host gets no store at all.

## Closing

A page cannot be trusted to finish async writes in `beforeunload`, and
blocking unload would turn every reload into a prompt. Instead the shell
store adds a close hook on `globalThis` (`Symbol.for(CLOSE_HOOK)`), which
runs the game's `beforeClose` and then waits for every queued write. Before
the shell closes a window, reloads it, moves it to another page or quits, it
runs `CLOSE_SCRIPT` in the page through `flushPage`, which waits at most a
deadline and answers `flushed`, `none`, `timeout` or `failed`.

## Migration

```mermaid
stateDiagram-v2
  [*] --> unseen
  unseen --> copied: store empty, write, read back, bytes match
  unseen --> copied: store already holds a value (store wins)
  unseen --> unseen: copy failed (listed in failed, old copy stays)
  copied --> removed: a later start removes the old copy
  removed --> removed: the key turns up again: only the old copy goes
```

The marker records each key's state and the run that copied it. A key is
copied once, ever, so a retry cannot write stale bytes over a newer value or
bring back a save the game cleared. A marker that does not parse stops the
run rather than starting over.
