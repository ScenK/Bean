# convention: a blocked sprout is state, never a run

`requires` guards (#1663/#1666) are checked in the sprout's lane right before every admission: the
tick, each todo claim (`laneClaim`), notify-only delivery (`handOff`), and runs by hand (`refuse`).

- **No `RunRecord` for a block.** History keeps 20 (`HISTORY_CAP`), and a blocked sprout is re-checked
  every 30 s: recording checks would push out every real run. A block shows as standing, not history.
- **`held_cron_slots` = one row per sprout, two meanings.** `blocked_since` set: that slot waits, a later
  one replaces it, and it runs once when the guards pass. NULL: the slot was run, dropped or skipped and
  the row is the schedule's cursor. Don't delete it on consume: `.state.json` still has the old `lastRun`,
  so the next tick (or a restart) would hold the same slot again. Any run stamps `lastRun`, which covers
  a held slot too (`isWaiting`).
- **Every way off the schedule settles the row**: off, dated pause, `skipNext` (drops only the held slot),
  expiry, delete, and a cron/zone edit (restarts the schedule from now). Host saves call `settleHeld`; a
  bot's own save is settled by the next tick.
- A blocked watch keeps polling (its poll may be what clears a signal). Todos queue unclaimed; a
  notify-only watch's items stay **unseen**, so they're delivered later.
- `force` skips guards only, for one admission. On a todo-driven sprout it's a budget of one todo shared
  by that run's workers. It never writes a signal, and `forceProblem` refuses it on an ended or unapproved
  sprout, which a plain run by hand still starts. A new forced entry point must check it too.
- `reason` texts name no signal (`BLOCKED_REASON`); `blocked.text` does, so it stays on owner surfaces. The
  bot bridge sends only the `blocked` code.

Related: [[convention-group-holds]] (a paused group skips instead of holding), [[convention-signals]], [[convention-coordination-fields]], [[project-todo-driven-routines]].
