# Project Context: Verticopolis storage (AI agent rules)

Foundational context every BMAD agent (bmm / cis / gds) must carry when
working in gumlark/verticopolis-storage. Concise on purpose: only the non-obvious
rules an LLM needs reminding of. [CLAUDE.md](../CLAUDE.md),
[README.md](../README.md), [ARCHITECTURE.md](../ARCHITECTURE.md) and
[CONTRIBUTING.md](../CONTRIBUTING.md) hold the full rules.

## What this is
- The **`@verticopolis/storage`** package, MIT: async, binary-first save
  storage for games. One `GameStore` contract, a memory store, an IndexedDB
  store, a store for a page inside a desktop shell, and the file store,
  route and close hook the shell's main process runs.
- It knows **no game, no engine and no framework**. A game owns its key
  names, formats, versions and migrations, and passes a `check` to have bad
  bytes refused. No game's code, formats or player data ever lands here.
- Public, published to npm, standard SemVer: outside consumers may depend on
  it, so the exports, the key rules, the protocol and the on-disk layout are
  all API.

## Durability rules
- Writes are atomic (`src/node/atomic.ts` in Node, one strict transaction in
  IndexedDB). The replaced value becomes the backup. Nothing in the package
  listens for a process signal: adding and removing a listener resets the
  host's handling, which breaks Electron's graceful quit.
- Bytes the `check` refuses are never written, never rotated into the
  backup, and never deleted: a refused current value is set aside under
  `.unreadable-<ms>`. A restore copies the current value aside first.
- Calls run one at a time in order; only a write still last in the queue
  absorbs a newer write to the same key.
- The legacy migration tracks each key in a marker: copied once, removed on
  a later start, never overwriting a value the store holds, never bringing
  back a cleared key. A marker that does not parse stops the run.
- Every change here states what happens if the process dies at each step,
  with a test.

## Shell boundary
- The route serves only `src/protocol.ts`, per listed host, from
  `<root>/<host>/`, for requests carrying `X-Storage-Request: 1`. Electron
  45 passes the handler no `Origin`, `Sec-Fetch-Site` or referrer, so the
  header is the guard: another origin cannot send it without a CORS request
  the scheme blocks, and no-cors requests cannot carry it.
- Keys are lowercase, three segments at most, no Windows device names, no
  trailing dots, no `..`, nothing ending like the store's own files. The
  file store never follows a link or a junction.
- A change that widens the route or the key rules needs a test showing
  another origin still cannot reach a store, and `npm run test:electron`.

## Engineering rules
- Quality gates: `npm run typecheck`, `npm run lint`, `npm run format:check`,
  `npm run test:coverage`, `npm run build`, plus `test:electron` and
  `test:browser` for the route and browser-side stores.
- Every store runs `src/tests/contract.ts`. No guard tests.
- Change notes under `.changes/`, never a version edit; no npm publish
  without the owner's explicit OK.
- American English, no em-dashes in prose, merge commits only, an
  independent review before every merge.
