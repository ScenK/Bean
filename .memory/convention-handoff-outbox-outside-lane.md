# convention: handoffs are recorded with the run and delivered outside every lane

`then` (#1663/#1667, `queue` #1672, `check` #1739) goes through `bean.db` `handoff_events`, never a direct call to the target.

- **Enqueue** is part of `commitRunOutcome`: one lease-checked transaction with the run's signals, before
  the history record. `firedEdges` decides. A run that took a member's todo starts nothing, because the
  target may be a sprout that member can't run; don't relax that without a per-target check, as `queue` has.
- **A lost save shows on the run** (#1751). Run now works without the lease, so `commitRun` returns the run as recorded and
  delivered: `needs-attention` plus one fixed `⚠` line that names no sprout or signal. Use its result, not the runner's. Nothing is kept for later.
- **Deliver** in `wakeHandoffs`, after the source's lane and slot are free. It takes the *target's* lane, so
  awaiting it inside any `withSprout` deadlocks an A↔B chain. Passes never overlap.
- **A handoff isn't a run by hand.** `startRunNow` skips `enabled`, the lease and watch hours;
  `judgeHandoff` checks them all, twice: before reserving, and again in the lane right before `fill`.
- **`starting` is never replayed.** It's written before the target is touched, so after a crash or a lost
  lease the start may have happened. The next pass fails the row; `pending` and `held` ones resume.
- `held` = may pass by itself (guard, pause, hours, busy) for up to 24 h from creation. Everything
  else is `refused` with a reason. Only claims that didn't go back to `held` count toward the hourly cap.
- Hops grow by one per handoff and carry the run's `lineage`. Work that arrives by a poll starts a new chain,
  so a loop through a watch is stopped only by the hourly cap.
- **`queue` never holds or claims.** `enqueueHandoffTodo` inserts the todo and settles the row in one
  transaction, whatever blocks the target (its queue waits, not the handoff), then a tick drains it. The literal
  `task` is copied at enqueue, so later edits to the edge don't refuse it; it is never filled from output.
- **Merging is pending-only and per author** (`todos_open_dedupe`): a running todo may have read stale state, and
  merging a member's into the owner's would give it the owner's rights. `created_by` rides run → event → todo
  (a drain's `on` route counts only the todos that took it; several members' is refused, never given to one), checked with `memberTodoEligible` at enqueue and again at
  drain. Any new path back to `pending` must handle that index (`releaseTodo` drops the key, `retryTodo` refuses).
- **`check` is claimed as a batch and polled outside the pass.** `claimChecks` reserves the longest chain (the lead) and
  every other waiting check of that target; one poll answers them all and only the lead is charged. The pass launches
  `runCheckPoll` and moves on, because a source can take a minute and a pass delivers everyone's handoffs.
  - Its rows stay `starting` across passes, so `recoverHandoffs` must get `inFlightChecks` as exclusions; without them
    the next pass fails a live check. Settling happens after the poll, never awaited by a pass or a lane.
  - `runCheckPoll` alone holds and releases `polling` for it (`reserved`), also when settling throws. Every
    release of `polling` must call `wakeRecheck`, or checks held as "already checking" wait for the next tick.
  - Verdict and reservation share one synchronous stretch in the target's lane: `poll()` takes `polling` without the lane.
  - A busy target or empty queue doesn't hold a check. A stopped or lease-less host settles nothing; recovery fails the rows.
    Reasons never carry the poll's error or a signal's name.
- A drain's chain is the longest among its todos (`result.chain`), and a merge keeps the longer one, so loops still
  reach the hop cap.
- The source may be off at delivery: a `done` run ends its sprout and still hands off.
- Deleting a sprout goes through `forgetSproutCoordination`, in its lane.

## The works a handoff carries (#1780)

- A leg of a sprout with `then` settles as `handoff: "pending"`: tasks are saved one by one, the edges only after the run. `commitRunOutcome`
  makes it `sent` for the legs an edge hands on (`tasksOf`: the tasks that took its route, or went well and weren't quiet). `decideRunHandoffs`
  makes the rest `none`; it runs after every run, needs no lease, and writes what was lost or kept back as `problem`.
- `handoff_legs` holds what is **still on its way**: `endHandoff` deletes the rows and turns `sent` into `none`. So `sent` never outlives an
  arrival, and `deriveState` keeps a `pending`/`sent` leg's work open even when another sprout's leg came later.
- Open the target's legs **before** `endHandoff`, in one transaction, or the work closes in between. `queue` does both in `handTodoOn`; a `start`
  of a plain sprout in `openRunLegs`, from the outbox ids in `RunOpts.handoffs` (merged ones too), so "delivered" alone doesn't end it.
- A `check`, and a `start` of a task-driven sprout, add no leg and just end. Such a start refused with "nothing queued" is no problem.
- Any new path to `refused`/`failed` must call `tellLegs`, or the work never shows as Stuck. Held is only read, from `handoff_events`.
- A run that threw or crashed before deciding is found by its `pending` legs (`loseRunHandoffs`, `interruptLegs`).
- `deriveState` looks at every leg of a sprout for handoffs, not just its latest: tasks of one drain can share a work. A lost one (`problemAt`)
  is answered only by a leg of that sprout that **started after** it was lost.
- A quiet plain run's own work is dropped only once nothing is on its way and nothing was lost (`dropQuietWork`), because `includeQuiet` edges hand on too.
- A todo can have one leg per work. The legs of one try share `started_at` (`LAST_TRY`): settle, retry and name them together.

Related: [[project-work-store]], [[convention-signals]], [[convention-blocks-are-state-not-runs]], [[safety-one-scheduler-per-data-dir]].
