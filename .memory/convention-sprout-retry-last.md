# Retry a failed sprout run from its last step (#1499)

`retryLastEligible` (core `retry-last.ts`) is the one gate, re-run by the scheduler's `retryLast` inside the
sprout's lane — the renderer's `retryLast` flag on `routinesState` is a hint, never trusted. Only a plain
sequence qualifies (no gate/route/next/alongside, not todo-driven, last step doesn't `continues`), only the
sprout's **newest** run, only when its last step alone failed, it wasn't stopped (`RunRecord.stopped`), its
`stepsHash` equals the current steps' hash (older records have none — never eligible), and every earlier step
has an ok attempt. A command last step also needs the previous saved output under `STEP_OUTPUT_CAP`
(80k; it reads it uncapped, and the saved copy is the tail) and not exactly 20,000 long (cut by the pre-#1571 cap). Keep that cap at least `PRIOR_OUTPUT_CAP`, so a
retried agent step is handed what the full run handed it (#1571). A command attempt saves its stdout untrimmed + `\n(exit N)` (`rawCommandOutput`) so the retry hands the next command the same bytes; attempts carrying a `todoId` are refused.

The retry is a normal run (new id, usual sinks); reused steps keep their record summary, carry
`reusedFrom: <prior startedAt>`, and write **no** attempts — so a retry that fails again is not itself
retryable. `routinesRetryLast` is in `REMOTE_OPS` since #1534 (as is every non-push core channel since #1541) (like `routinesRunNow`, it answers on admission —
`startRetryLast`; the scheduler's `retryLast` still awaits the run). The History tab shows **Retry last step** (beside
**Run from the start**) only when `routinesState.retryLast` equals the card's run id, the card isn't a todo pass, and the
core runs the op (`caps.support("routinesRetryLast") === "yes"`; an older remote core doesn't). Reused steps read "Reused from <time>".
