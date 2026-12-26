# convention: coordination fields load as written, are judged separately

`Routine.triggered`, `group`, `writes`, `requires`, `then` (#1663/#1664) are hand-editable, and a broken
edit must neither hide the sprout nor make `expire()` repost its notice every tick. So:

- `describeRoutineError` (load + lifecycle saves) never judges them. The strict check is
  `describeCoordinationErrors`; user-facing saves call `coordinationSaveProblem`, which still lets a
  broken sprout be switched off. A new owner-facing save path must call it too.
- After a load the typed fields may hold anything: read them only through `coordinationOf(r)`.
- An error stops automatic runs (scheduler `broken()`; a cron slot is consumed, so fixing it catches
  nothing up) but not a run by hand or expiry. Cross-sprout findings (`coordinationCatalogProblems`)
  block nothing: warnings, except a task queued on a sprout that takes none and a `check` of a sprout without a
  `watch`, errors so they list in Needs fixing. A `check` counts for loops but starts no `triggered` sprout.
- Error texts name no signal key or value: they reach shared channels. Warnings and
  `sproutStanding` text do, so those are owner-only.
- The chat draft tool doesn't offer these fields. `inheritRoutineFields` carries them over once,
  in `converse()`, which also puts the definition it read on the draft (`ProposedRoutine.prior`). The card
  and the save compare that one, never a fresh load, and refuse a name differing only in case (`caseClash`)
  or held by a file that doesn't load (`unreadableNameProblem`; `saveRoutine` itself never replaces such a file, #1702). A chatops replacement touching them is saved by the scheduler host
  (`parentSproutReplace` → `routines.replace`, snapshot checked in the lane), never by the bot's own write.
- `standing.ts` and what it imports stay node-free (a test walks the imports).

Related: [[project-watch-triggers]], [[convention-usage-sections]], [[convention-renderer-imports-node-free-subpaths]].
