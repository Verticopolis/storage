<!--
Thanks for contributing to @verticopolis/storage! Fill in the sections below.
The package keeps bytes for games; it never decodes a save, and it holds no
game's rules, formats or player data. Use American English and write no
em-dashes.
Keep every ## heading and write something under each one: "None" or
"n/a: <reason>" where a section does not apply. The PR template check
(.github/workflows/pr-template.yml) fails a description that drops a heading.
Opening a PR through the API or `gh pr create --body` skips this template, so
start that body from this file.
-->

## What & why

<!-- What does this change do, and what problem does it solve? Link any related issue. -->

Closes #

## Type of change

- [ ] Bug fix (non-breaking change that fixes an issue)
- [ ] New export or option
- [ ] Breaking change (an export, the key rules, the protocol, or what a store keeps on disk)
- [ ] Refactor / internal-only (no API or on-disk change)
- [ ] Docs / tooling

## Quality gates

<!-- All must be green before merge. -->

- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm run format:check` (`npm run format` fixes it)
- [ ] `npm run test:coverage` (the thresholds in `vitest.config.ts` hold)
- [ ] `npm run test:electron` and `npm run test:browser`, when the route, the shell store or the IndexedDB store changed

## Versioning

<!--
Only a release PR, which the Cut release workflow opens, edits `version`
in package.json and CHANGELOG.md; merging it releases that version. A change
to what the package ships adds a change note under .changes/ named after its
branch, with its level (**major**, **minor**, **patch** or none) and its
changelog entries (.changes/README.md).
-->

- [ ] Left `version` alone, **or** this is a release PR
- [ ] Added a change note with its level under `.changes/`, **or** this PR changes nothing the package ships
- [ ] Updated the README and ARCHITECTURE.md where they went stale, **or** read them and they did not

## Durability and security

<!--
For a change to a store, the queue, the key rules, the route or the
migration: what happens if the process dies at each step, what a page on
another origin can do, and the test that shows it. Any other change may write
"n/a: <reason>".
-->

## Notes for reviewers

<!-- Trade-offs, follow-ups, anything that helps the review. "None" if nothing. -->
