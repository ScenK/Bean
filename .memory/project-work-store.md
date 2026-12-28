# Works (`work-store.ts`, #1776)

A **work** groups the sprout runs of one ticket (epic #1775). `state`/`ask`/`close_reason` on `works` are a stored
copy of `deriveState(entries)`; never write them by hand, add or settle an entry instead.

- Writers take the caller's `DatabaseSync` and open **no transaction**: a multi-step call (`bindWork` + `openLeg`)
  belongs in the caller's `BEGIN IMMEDIATE`, with the todo or run it records.
- "Later" means **added later** (rowid), not finished later, so two sprouts give the same state in either finishing order.
- A closed work is sticky: only a `reopened` verdict lifts it. Late results are stored and change nothing.
- A send-back makes `close` and undeclared legs ask to accept only until the next verdict. After accept + reopen, just the leg
  that was accepted still asks (#1799).
- Reopened with no ask to bring back, a work stays Stuck ("Reopened") until a leg is **added**. An older leg still going can only
  replace that with its own failure, never close the work.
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

## Runs without a task (#1778)

- `routine-host.ts` `runOneRoutine` owns them, with or without the scheduler lease: `openRunLegs` before the first step, `settleRunLeg`
  at the end or on a throw. A work that can't be written is logged and never stops the run.
- Repeated failures share one work: a run joins its sprout's Stuck work only when that work has no ref and no task leg, and this sprout's
  own failure is what asks. A run a handoff started also gets a leg on each work it carries ([[convention-handoff-outbox-outside-lane]]). Unlike the other writers these two open their own transaction. A quiet leg after its sprout's own failure on that work carries `clears`, which `deriveState` counts as an ok leg; any other quiet leg changes nothing.
- The host makes the run id and writes it on a task's leg when the task is taken (`markTodoRun`). That is how a result that comes after
  a recovery finds its own leg. One drain can take a retried task again under the same run id, so a running leg goes first, else the
  newest try: never settle every leg of a run id. If the task was queued again meanwhile, the late result changes only that old leg, not the todo.
- Recovery (`recoverInterruptedTodos`) spares only the runs of its own process (`host.liveRunIds()`). Another core's live run by hand
  shows as interrupted until its result replaces that.

## What a sprout asks for (#1781)

- `Routine.asks` loads as written: read it only through `asksOf` (`coordination-types.ts`). A broken value is an error in Needs fixing and
  on save, but stops no run and counts as nothing declared, so it is **not** in `describeCoordinationErrors`.
- A leg stores `for` and `series` as its run was admitted (`markTodoRun`, `openRunLegs`), never at queue time. `sendTo` is never stored on a
  leg: read it from the sprout when it's needed.
- `routinesSave` without `asks` keeps the stored one (older shells); `null` clears it. `inheritRoutineFields` always keeps the saved `sendTo`.
- `series` marks the sprout's older unread legs `replaced` rather than closing their works, so another sprout's leg on the same work still
  counts. An answer to a send-back is never replaced.

## Read and close from a shell (#1784)

- `work-view.ts` is the only read path for a shell (`workList`/`workGet`/`workAct`/`workFile`, owner only; bots and members get none).
  `listWorks` is its unpaged source. A cursor is the last row's own sort key, so every order must end in the id and use keys that don't
  change while other work closes (`createdAt`, `closedAt`; never `updatedAt`).
- Work that only waits in a queue is **not** a row of `moving`: it is counted in `queued`, unless its sprout's guards or group hold it
  or its sprout is turned off (`hold.off`).
  Work that closed by itself with no ending set is counted in `undeclared`/`hidden`, unless the filter asks for it.
- `WorkRow.stuck` is the kind a shell picks its word and buttons by; `reason` is the finished sentence. Never parse `reason`.
- `running` matches a leg to the live bubble by run id (`TaskJob.runId`). A running leg without one runs in another process.
- `workFile`'s sibling `locate` returns a path: it is for `workFileReveal` in main only, never a remote op or a renderer value (#1787).
- A verdict names the entry it answers and is refused when that is no longer the ask; a repeat of the verdict in force is `ok`.

## Start and stop from a work (#1785)

- `work-actions.ts` `workRunAct`: verdict, task and leg are one transaction, the start comes after it. A start that fails or is
  refused leaves the task `queued`; never undo the verdict for it.
- `sendTo` is checked inside that transaction, in the target sprout's lane. `runTodo` takes that lane itself, so call it outside.
- After a send-back a run that went well asks to **accept**, also when its sprout declares `read`. The next send-back goes to the same
  sprout, or is refused when that one can't take tasks any more; it never moves to the asking sprout's own `sendTo`.
- The owner's text and the ticket go into the task with `> ` before **every line**. A `<<<` fence would not do: the runner's own
  `quoteFence` rewrites the markers inside a task, and then a real one and an imitated one look the same.
- An answer (`answer`, #1791) goes to the sprout that asked, whose task writes it on the ticket: Bean itself never does. In its transaction the task comes
  **before** `settleQuestion`, or the work closes with nothing outstanding. The first to settle wins (`desk`, `ticket`, `replaced`); a repeat is refused, not `ok`,
  so a second window is told. `WorkRow.answerable` is what offers the form; an older core doesn't send it, so the ticket link stays.
- Stop goes by the leg's run id to the live job, then by that job's id to `stopRuns`, with no `await` in between: the job id
  (`routineRunId`) is the same for the sprout's next run.
- A plain sprout's retry passes `works` to `openRunLegs`; without it a run a handoff had started would open a new work and leave this one Stuck.

## Combined works (#1794)

- `combineWorks` moves entries, files, refs and children, and stamps every entry of **both** works with its `side` (`work_entries.side`). An entry added later has none.
  `deriveState` derives each side with what was added since (`pathsOf`) and takes the strongest: a verdict or a newer run of one side never answers the other's,
  so combining closes nothing by itself. A send-back still open on one side makes later runs ask to accept. Code that looks back over a work's entries for a verdict or an
  earlier run of a sprout must go by side too (`sameSide`, `pathsOf`).
- A combined work has several tickets. `payload.ref` says which one an entry is about (null = it came from work without one, absent = the work's own, the first);
  a task made from an entry, its leg, and the poll or newer question that settles a question all go by it. New code that opens a leg because of another entry passes `ref` on.
- `combined_into` always names the work that is open now, also after a second combine. Only `workGet` follows it; an action on the old id is refused, so a stale Close
  can't close the other work. The page goes by `detail.work.id`, not the id it was opened with.
- `WorkRow.combinable` offers it (an older core would answer `ok` to an action it doesn't know).

## A chat's agents (#1792)

- One work per saved chat (`origin: "chat"`, unique `thread_id`), one leg per **turn** of a live session or per delegate run, never one per session:
  so a restart interrupts only what was running. `deriveChat` gives its state: a turn that started after another ended supersedes it, the 48 h stall
  never applies, and seeing a failure doesn't clear it. The row carries `chat` and **no** `leg`; everything that acts on a run refuses it.
- Host `chat-work.ts` writes the legs. A turn can begin before its chat's first save: it waits in memory until `onSaved`, and an off-the-record chat never
  saves, so nothing of it is written. Home has no work. A detached linked session (`mountId` `""`) finds its chat through `bound.desktopId`.
- In `live-tasks` every sign of a turn goes through `beginTurn`, and the turn ends on record **before** its event is pushed: the window reads the work on
  hearing it. `forceKillAll` forgets the open turn on purpose, so a quit leaves it `running` for the next boot to call interrupted.
- `recoverInterruptedTodos` must be given `liveChatRuns` too: the lease can be won while chat agents run.
- The chat's row and its work change together: delete and prune unlink it (a delete also closes it), off the record removes it, a rename renames it.
  The prune passes over a chat with open work, in `searchableDesktopChats` too.
- A plan (#1793) is one `plan` entry (`run_id` = its plan id), updated in place. While it is on it alone gives the chat's state, and once over it speaks for
  the turns that ran inside it; one cut off speaks also for a turn that ended later (a quit ends the plan, the next start's recovery its turn). `chatWork.plan` adds it only as the plan begins, so a chat that went off the record gets nothing back. `interruptLegs`
  ends plans **after** legs, so the plan is what asks. See [[project-interactive-plans]].

What a command step reports about its work: [[convention-work-out]].
