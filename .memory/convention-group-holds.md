# A group pause is an overlay, never a sprout edit (#1671)

`group_holds` in `bean.db`, written only by `applyGroupHold`; `Routine.enabled` and the sprout files never change.

- **Identity** is `groupKey()` (trimmed, lowercased); `group` keeps the first spelling. Compare with `sameGroup`.
- **A timed pause ends on read** (`settledHold`: reads as resumed at `pausedUntil`), with no write. Always read
  through `listGroupHolds(file, now)`.
- **`version: 0` = "not paused".** A resumed row stays as a tombstone, because its `resumed_at` is the schedule's
  base: slots inside the pause must not run late, also after a restart. Asking for the state it's already in is ok.
- **Unlike a `requires` block, a paused group:** skips cron slots (and drops a held one), stops watch polls, and
  holds incoming `then` starts (24 h). A poll in flight drops its items *unseen* and its signal writes. A run in
  flight finishes but claims no more todos. `force` passes for one admission.
- The group block is checked before the guards. Its `reason` names no group; `text` does (owner surfaces only).
- **UI gate is `support("groupHold") === "yes"`**, not `boardList`: a core can have signals and no group pauses, and
  must not be asked for `section: "groups"`. A pause of a group no sprout is in any more shows only in the Dashboard's Signals.

Related: [[convention-blocks-are-state-not-runs]], [[convention-sprout-coordination-ui]], [[convention-signals]].
