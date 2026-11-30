# Contributing to @verticopolis/storage

Pull requests and issues for the storage package open here. A game takes a
change when it raises its `@verticopolis/storage` pin. [README.md](README.md)
has the API, the checks and releasing, and [ARCHITECTURE.md](ARCHITECTURE.md)
has the design in diagrams.

## The rules

- **Bytes in, bytes out.** The package never decodes a value. A game owns its
  file names, formats, versions and migrations, and hands the store a
  `check` when it wants bad bytes refused. Nothing here knows a game, an
  engine or a platform beyond the ones its entry points name, and no game's
  code, formats or player data ever lands here.
- **No value is ever lost quietly.** A write is atomic, the value it replaces
  becomes the backup, and bytes the `check` refuses are set aside, never
  deleted and never rotated into the backup. A change to a store, the queue
  or the migration says in its pull request what happens if the process
  dies at each step, and a test shows it.
- **No weaker boundaries.** The route takes only the requests in
  `src/protocol.ts`, for the host it is asked on, with the request header,
  and checks every key and size before it touches a file. The file store
  never follows a link or a junction and never writes outside its folder.
  A change that widens what a page can ask for needs a test that shows a
  page on another origin still cannot.
- **Standard SemVer.** Anyone may depend on this package, so a change to an
  export, the key rules, the protocol or what a store keeps on disk is
  breaking. Change notes carry the level; never edit a version
  ([`.changes/README.md`](.changes/README.md)).
- **Tests assert what they name.** Every store runs the shared contract in
  `src/tests/contract.ts`. No test reads source, workflow or configuration
  files.
- **A 500-line ceiling per source file.** Test files and generated files are
  exempt.
- **American English, and no em-dashes in prose** (docs, comments, commit
  and pull request text).
- **An independent GO before every merge.** The review comes from someone
  other than the pull request's author, on its head commit, with every
  review thread resolved.
- **Merge commits only** to `main`, never a squash, and never a force-push
  to `main`. Force-pushing your own pull request branch is fine; keep its
  history readable before it merges.

Before you push, run `npm run typecheck`, `npm run lint`,
`npm run format:check`, `npm run test:coverage` and `npm run build`; after a
change to the route, the shell store or the IndexedDB store, also
`npm run test:electron` and `npm run test:browser` (README, "Checks").
Prettier owns the layout, so run `npm run format` first. Fill in every
heading of the pull request template.

## The BMAD setup

Every Verticopolis repository carries the same BMAD install (core and bmm
6.9.0, cis v0.2.1, gds v0.6.0, listed in `_bmad/_config/manifest.yaml`) and
its own outputs. Only `_bmad/custom/` (this repository's overrides) and
`_bmad-output/` (its context, backlog, records and party memory) differ from
one repository to the next.

- A change to a skill in `.agents/skills/`, to `_bmad/` outside
  `_bmad/custom/`, or a BMAD upgrade ships to every repository on the same
  day, as one pull request per repository, each linking the others.
- Before such a pull request opens, compare the install with
  Verticopolis/web's from checkouts side by side. The only differences should
  be the ones the change explains:

  ```sh
  diff -r ../web/.agents/skills .agents/skills
  diff -r -x custom ../web/_bmad _bmad
  ```

- A need of this repository alone goes in `_bmad/custom/<skill>.toml`, never
  into the installer-managed files.
- The hot-path checklist stays one page,
  `docs/performance/hot-path-review.md` in Verticopolis/web; the review
  overrides here read it from there.
