# convention: handoffs are recorded with the run and delivered outside every lane

`then: start` (#1663/#1667) goes through `bean.db` `handoff_events`, never a direct call to the target.

- **Enqueue** is part of `commitRunOutcome`: one lease-checked transaction with the run's signals, before
  the history record. `firedEdges` decides. A run that took a member's todo fires nothing, because the
  target may be a sprout that member can't run; don't relax that without a per-target check.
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
- The source may be off at delivery: a `done` run ends its sprout and still hands off.
- Deleting a sprout goes through `forgetSproutCoordination`, in its lane.

Related: [[convention-signals]], [[convention-blocks-are-state-not-runs]], [[safety-one-scheduler-per-data-dir]].
