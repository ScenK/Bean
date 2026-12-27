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
