# A run is read in its sprout's History

`HistoryTab.tsx` (pure parts in `runs.ts`) lists every run the core keeps for a sprout and opens each in place (#1797; it was the
Dashboard's Runs). Runs come from `routinesState()`; the one extra read is `routinesAttempts(runId)` (#260): full step output from
bean.db's `routine_step_attempts` plus Bean's own resume command, fetched when a run's output is opened or a card's text was cut.

- **`stepPassed()` is the only "did it pass" test.** A gated step can be `ok: true` with verdict FAIL (the gate routed it).
  `attentionOf()` finds the gate that stopped a `needs-attention` run; it gets the amber NEEDS ATTENTION card.
- **Only a failed step gets a NEEDS YOU card**, numbered within its run; passed ones fold into the RESOLVED line (`splitSteps()`).
  Bean stores no dismissal of one, so there is no Dismiss. A run Bean quit under (#1773) failed with no steps: its digest says so, no card.
- **A step's position is not its step number** in a todo-driven run: it records one pass of every step per todo, and the runner
  prefixes the output with `[todo: <text>] `. `parseStep()`/`stepLabel()` name the todo instead.
- **What is open is held by run, not by place**: a run that lands while you read starts shut, and the one you read stays open.
- **Links** arrive as the Sprouts target `{ run, noWork? }`. The run can be ahead of its record (a bubble finishes before the scheduler
  writes it): the panel looks again on two more state reads, then says it isn't in the history. Picking anything else ends the wait.
- **Discuss (#1715)** attaches exactly `run.digest` to a separate chat, unsent, over the avatar's file-drop route
  (`openComponent("chat", [DroppedImage])`) — not `runInChat`, which always sends. Name, bytes and recognition: `shared/report-file.ts`.
- **A digest needs `.bean-dash-digest-body` around its `<Markdown>`**: `.bean-md` sets no font-size, so a bare digest inherits 16px
  while its own headings are 13.5px.
- **Deferred (review policy P2):** "Run from the start" on a todo-driven sprout with an empty queue records a successful no-op run.
