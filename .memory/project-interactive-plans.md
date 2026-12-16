# project — interactive plans (chat-run Sprout subset, epic #1449)

> Sprouts in copy; routines in code — see [convention-sprouts-copy-routines-code.md](convention-sprouts-copy-routines-code.md).

Core pieces (#1454); the host executor is #1455, the PlanCard/Save as Sprout UI #1456.

- **One schema.** A chat plan is `InteractivePlan` — a subset of `RoutineStep` (`plan-grant.ts`):
  live-pool `delegate` (pinned `LiveCli`, optional `continues`) and exact `command` steps, sequential
  order plus bounded `gate`, one shared `projectPath`. `describePlanError` reuses Sprout's own
  `describeStepError` / `describeEdgeError` / `describeContinueErrors` and refuses `route`,
  `alongside`, `next`, `mode: "plan"`, `freshContext`, `skill`/`model`, and commands with hidden or
  bidi characters (they're shown verbatim and run verbatim). Don't add a second rule set.
- **The grant is the authority.** `PlanGrant` is frozen, memory-only, and moves only by transition
  id (`<step>:next|pass|fail`) from `allowedTransitions` — model text never rewrites a step. Any
  command's fail stops unless it has a gate. `generation` bumps on every pause/resume/invalidation
  and every backward gate loop (a new pass over the same ids), so a decision computed earlier is
  `stale`. A push checkpoint approval is consumed once per `(generation, stepId)` and admits exactly
  one entry; a loop or Resume re-asks. Unapproved push instructions stay out of `planOutline`.
  `maxRounds` counts settled outcomes (`settled`), not starts — Resume spends no round. Counters are
  read own-property only (a step id can be `constructor`). Idle 30 min = expired, never revived —
  steering an expired grant interrupts it. Commands refuse every default-ignorable/format char.
- **Bean's two plan turns** (`converse.ts`): `evaluatePlanStep` (only `plan_next`/`plan_pause`/
  `plan_done`; anything else = `invalid`, host pauses) and `summarizePlanNote` (zero tools, web search
  off; host writes the note). Both read output only as `quoteFence()`d user data after a constant
  system + plan outline prefix. `propose_plan` is off unless the host passes `planAvailable` (desktop
  task chats only; never with `speaker`).
- **Graduation** (`planToRoutine`): project pinned on every step, ungated commands get
  `gate: { onFail: "stop" }`, repeated agents `continues` their first step, note finale = final chat
  step + `finalStepDigest` + `sinks.note`, `notify` always, `feedBrain: false`, checkpoints dropped,
  and `enabled: false` + `schedulePending: true` on a placeholder cron. `describeRoutineError` refuses
  `enabled` while `schedulePending` is set, so no toggle/`set_sprout_enabled`/`enable` can start the
  placeholder timer; a save that drops the flag (the editor's schedule) is the only way on.
  `chatRoutineProblem` still refuses command steps from chat drafts.
