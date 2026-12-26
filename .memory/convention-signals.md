# convention: signals are written once, at the end, through one transaction

Shared signals (#1663/#1665) live in `bean.db` `coordination_signals`; refused writes in `signal_rejections`.

- **Writers.** A `command` step or command watch writes JSONL to `$BEAN_BOARD_OUT` (`withBoardOut`: 0600,
  per run, under `~/.bean/tmp/board-out/`); a `delegate`/`chat` step with declared `writes` ends with
  `SIGNAL: <key>=<value>` lines above any `VERDICT:`/`ROUTE:`. A command batch is all or nothing (one
  undeclared write refuses it); model lines are judged one by one. Nothing here changes a verdict.
- **An unreadable report is a refused write too** (#1700): `op: set`, an empty `key`, the reason in `value`. Keep reasons
  fixed Bean wording — report text would leak, and a per-run path would make every repeat a new row.
  It is kept or dropped exactly where a valid write would be: a completed step's survives a later step's failure.
- **Commit.** The runner only collects (`RoutineRunResult.signals`: completed steps, latest round, never a
  stopped run or a member's todo); the scheduler hands it to `commitRunOutcome` before the run record is
  saved. That transaction re-checks the scheduler lease itself, so don't add another write path.
  A refusal or a failed write marks the run ([[convention-handoff-outbox-outside-lane]]); a poll has no run to mark.
  Previews and seeding checks pass no `onWrites`, which is what drops their signals.
- **`version` is what the owner's edit is checked against.** It is the AUTOINCREMENT key: `INSERT OR REPLACE`
  gives a new one, an explicit one keeps it. Keep it on a same-value refresh and on shadow updates — watches
  poll all day, and a moving version would refuse every owner edit.
- **Read through `listSignals`**: an expired pin resolves on read, with no write.
- A watch commits as the poll's very last act, after the hand-off, seen marks and state save: a poll that failed anywhere commits nothing.
- **What the brain may say (#1668, `sprout-awareness.ts`).** Signal keys, values, writers, groups and handoffs reach the model only on the
  desktop or in the owner's own DM (`awarenessView`); an owner in a channel, or a desk chat linked to a thread, reads "blocked", a member
  "on hold"/"waiting". Redaction is in the tool result: there, a sprout with coordination fields, or any definition, skill, history or digest naming a known key, `BEAN_BOARD_OUT` or
  `SIGNAL:`, is withheld whole (`signalText`), never masked — masked text would be saved back by a rewrite. A new tool that shows a sprout
  must take a `view`. Never put a live key in a tool spec, nor a signal's note in a result.
- `stepsHash` covers the step `writes`, so a retry never reuses output captured under other declarations.
- `SIGNAL:` lines are stripped before prompts, digests and retries see the output; `routine_step_attempts`
  keeps the raw text (a declared writer's `FAILED:` reply too), so anything new that reuses an attempt must call `splitSignalLines`. `failedReason` is
  checked again behind them, so a `SIGNAL:` line can't hide a `FAILED:` one.

Related: [[convention-coordination-cards]], [[convention-coordination-fields]], [[safety-one-scheduler-per-data-dir]], [[project-watch-triggers]].
