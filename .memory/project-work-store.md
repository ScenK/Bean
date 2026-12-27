# Works (`work-store.ts`, #1776)

A **work** groups the sprout runs of one ticket (epic #1775). `state`/`ask`/`close_reason` on `works` are a stored
copy of `deriveState(entries)`; never write them by hand, add or settle an entry instead.

- Writers take the caller's `DatabaseSync` and open **no transaction**: a multi-step call (`bindWork` + `openLeg`)
  belongs in the caller's `BEGIN IMMEDIATE`, with the todo or run it records.
- "Later" means **added later** (rowid), not finished later, so two sprouts give the same state in either finishing order.
- A closed work is sticky: only a `reopened` verdict lifts it. Late results are stored and change nothing.
- `settleLeg` may be called again (handoff decided, late result). It keeps the first `finished_at`; a leg settled before a
  verdict stays answered by it.
- The 48-hour stall is **never stored**: `listWorks`/`getWork` apply it on read, so don't query `works.state` for a list.

## Queued tasks (#1777)

- A todo of a task-driven sprout has a leg from the moment it is queued, written in the **todo's own transaction**. New SQL that
  inserts, claims, finishes or removes todos must call the matching `*TodoLeg` helper in `work-store.ts`.
- Answers on a plain sprout have no leg: `queueTodoDispatch` needs `answer: true` for them, the store can't tell.
- A leg takes the task's own status, read from the todo's summary (`Stopped by you`, `interrupted`, `needs attention:`). A quiet
  task is `done`, so its leg is `ok`, not `quiet`: a new work with only a quiet leg never closes and would show as Stuck after 48 h.
- Deleting a *running* todo leaves its leg running; the run still settles it by todo id.
- Older builds change todos without legs: a claim makes a missing one, `listWorks`/`getWork` repair the rest (so they may write).
