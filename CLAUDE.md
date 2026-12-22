# CLAUDE.md

This repository is the Verticopolis storage package (`@verticopolis/storage`):
async, binary-first save storage for games, with one store per game, atomic
writes and a backup. It has a store for IndexedDB in a browser, a store for a
page inside a desktop shell, and the file store and route the shell's main
process serves that page from. It knows no game and no engine.
[README.md](README.md) has the API, the checks and releasing, and
[ARCHITECTURE.md](ARCHITECTURE.md) has the design in diagrams. Read both.

## The BMAD setup

This repository carries its own BMAD install: the BMAD/BMGD skills in
`.agents/skills/` (`.claude/skills` links to it), the workflow engine in
`_bmad/`, this repository's overrides in `_bmad/custom/`, and its own
outputs in `_bmad-output/`: the project context
(`_bmad-output/project-context.md`), the backlog
(`_bmad-output/implementation-artifacts/backlog.md`), specs, plans and party
findings. Run the skills from this repository's root so they read its config
and write to its backlog. Run `/bmad-code-review` on every non-trivial
change here; its correctness is save durability and the shell's security
boundary. The queue, the stores and the route are hot paths (every autosave
goes through them) and also get the hot-path checklist
(`docs/performance/hot-path-review.md`), which stays one page in
[gumlark/verticopolis-web](https://github.com/gumlark/verticopolis-web); the review
overrides read it from there. Keeping the install in step with the other
repositories is in CONTRIBUTING.md, "The BMAD setup".

## Non-negotiables

- **Bytes in, bytes out, for any game.** The package never decodes a value,
  and holds no game's names, formats, rules or player data, and no
  engine dependency. A game passes a `check` to have bad bytes refused.
- **No value is ever lost quietly.** Writes are atomic; the replaced value
  becomes the backup; bytes the `check` refuses are set aside, never deleted
  or rotated into the backup; a restore copies the current value aside
  first; the migration never overwrites a newer value and never brings back
  a cleared one. A change to any of this says what happens if the process
  dies at each step, with a test.
- **No weaker boundaries.** The route serves only `src/protocol.ts`, per
  host, with the request header, checking keys and sizes before any file is
  touched; the file store never follows a link or a junction. A change that
  widens either needs a test showing another origin still cannot reach it,
  and `npm run test:electron` run on the pinned Electron.
- **Standard SemVer.** Outside consumers may depend on it. A change to an
  export, the key rules, the protocol or the on-disk layout is major.
- **Change notes, never a version edit.** A PR that changes what the package
  ships adds `.changes/<branch-slug>.md` with its `package:` tier (major,
  minor, patch or none). Only the release PR raises the version and writes
  `CHANGELOG.md` (`.changes/README.md`).
- **Ask before publishing.** No npm publish and no release PR merge without
  the owner's explicit OK.
- **Quality gates before pushing:** `npm run typecheck`, `npm run lint`,
  `npm run format:check`, `npm run test:coverage`, `npm run build`, and
  `npm run test:electron` and `npm run test:browser` after a change to the
  route or a browser-side store. Prettier owns code layout; run
  `npm run format` before committing.
- **Every store runs the shared contract** (`src/tests/contract.ts`), and
  tests assert what they name.
- **No guard tests.** Never add a test that reads source, CSS, workflow
  or configuration files. Check workflows with actionlint and real CI runs.
- **A 500-line ceiling per source file.** Test files and generated files
  are exempt.
- **American English everywhere. No em-dashes in prose** (docs, comments,
  commit and PR text); use commas, colons, parentheses or separate
  sentences. Skip the "X, not Y" emphatic pattern and marketing
  vocabulary.
- **An independent GO before every merge.** The review comes from a
  separate thread or person, never the PR's author, on the PR's head
  commit, with every review thread resolved.
- **Merge commits only** to `main`, never a squash, and never force-push
  `main`. Force-pushing your own PR branch is fine. Keep a branch's own
  history readable before it merges.
- **PR descriptions follow `.github/PULL_REQUEST_TEMPLATE.md`:** keep every
  `## ` heading and fill each one.
