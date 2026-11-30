# Change notes

A pull request does not edit `CHANGELOG.md` or the version. It adds one note
here, named after its branch (`claude/project-thread-abc123` becomes
`claude-project-thread-abc123.md`), so two open pull requests never touch the
same file:

```
---
package: minor    # major | minor | patch | none
---
- `GameStore.keys` takes an optional prefix.
```

- `package` is the level from the README's "Releasing", in standard SemVer:
  **major** for a breaking change to an export, the key rules, the protocol
  or what a store keeps on disk, **minor** for a new export or option,
  **patch** for a fix. While the package is
  0.x a major note raises the minor version. `none` says the pull request
  changes nothing the package ships; such a note has no entries.
- Each entry is one `- ` bullet, written for people who build on the package
  and starting where the text after `- **<level>**: ` would, with any further
  lines indented two spaces. The release leads each entry with the note's
  level, so leave the level out of the entry.
- A pull request that changes what the package ships needs a note: `src/`
  outside its tests, `package.json` (its exports and dependencies),
  `tsconfig.build.json`, `scripts/build-lib.sh`, the declaration rewrite
  (`scripts/dts-extensions.ts`, `scripts/dtsExtensions.ts`), `scripts/pack-storage.sh`
  or `LICENSE`. A
  `package: none` note covers a change there that ships nothing new, such as
  a devDependency bump. CI, the Electron and browser checks and docs alone
  need none, and neither do Dependabot's branches, which cannot write one.
- Notes sit directly in `.changes/`, never in a subfolder.
- A feature pull request leaves `version` in `package.json` and
  `package-lock.json` and the version sections of `CHANGELOG.md` alone: a
  version raise on `main` publishes a release, so only the release PR makes
  one.
- A note that is already on `main` belongs to the pull request that merged
  it. A follow-up pull request from the same branch name adds
  `<branch-slug>-2.md` instead of editing it; only the release PR removes a
  pending note.

**Cut release** (`.github/workflows/cut-release.yml`, README "Releasing")
raises the version by the highest pending level, writes every note's entries
into the new version's section of `CHANGELOG.md` (the highest level first),
and deletes the notes. The **Change notes** check
(`.github/workflows/change-notes.yml`) runs
`node scripts/change-notes-check.ts --base origin/main` on every pull
request; the rules are in `scripts/changeNotes.ts`.
