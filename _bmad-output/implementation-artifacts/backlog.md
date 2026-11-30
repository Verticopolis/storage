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

## Deferral inbox
