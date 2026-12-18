# Claude delegate exit grace (#1505)

Claude Code can finish its turn and never exit — an MCP child (codegraph, …) keeps its pipes open
or stalls shutdown — so a run sat in `Working` until the 30-min timeout. `runDelegate()` now gives
claude a two-tier grace and stops the tree itself (`DelegateGrace`, tests pass smaller values).
Tests stub `process.kill` with fake pids: sweep `killAllDelegates()` before restoring the stub.

- **Tier 1 — `type: "result"` seen:** tail line `✓ Finished — closing Claude Code…`, then
  `resultMs` (5 s). On expiry: stop the tree and settle as if it exited — 0 for a success
  (`onDone`, `FAILED:` still checked), 1 for `is_error`/`error_*` (`onError`, or the pre-init
  non-strict resume's one fresh retry; strict still refuses).
- **Tier 2 — no `result`, a top-level `assistant` with `stop_reason: "end_turn"`, prose and no
  `tool_use`:** `endTurnMs` (30 s), restarted by any later event, dropped by a `tool_use` or a
  `result`. Never armed for a sub-agent (`parent_tool_use_id`) or a missing/null `stop_reason`.
  On expiry: stop the tree, `onError(new DelegateUnconfirmedError(), final)`.
- **Post-exit drain (every CLI):** after the process `exit`s, both graces are dropped (the real
  exit code decides; late output can't re-arm them) and stdout is read for `exitDrainMs` (2 s,
  restarted by output — but not once a cancel or timeout began, so a chatty grandchild can't hold a
  stop open), then the run settles without waiting for `close`. This is also what settles a
  `cancel()` that lands after the exit. Precedence: timeout > cancel > refused > exit. An error
  `result` stays an error even on exit 0.
- **Quit sweep:** `killAllDelegates()` marks each run settled (no callback, no late retry from a
  close that arrives after the kill).

`DelegateUnconfirmedError` is a failure **no automatic follow-up may run on** (Claude may have
pushed/posted): host `delegate-tasks` flags `completionUnconfirmed` on the `failed` event and
`chat-sessions` never records it as followable; chatops `RunEvents.onError`'s trailing
`unconfirmed` makes `answerFor` drop the grant generation (outcome turn, no session offered).
Routines just reject (fail closed). Match by class, never by message text.

Process tree: claude's stop/kill now snapshot `treeGroups(pid)` like opencode (SIGTERM every
group + `escalateKill`; `killAllDelegates` stays synchronous, `killTree(…, "SIGKILL")`). Known
limit (smoke-tested): once the claude process has *exited*, a grandchild that moved to its own
process group is reparented and no longer findable — only claude's own group is signalled. The
run still settles; don't add stale-pgid snapshots to chase it (pid reuse could hit a stranger).
Smoke (branch `pnpm dist:mac` Bean.app runtime, fake claude with one same-group and one own-group
child): hang-after-result, cancel and end_turn leave nothing; exit-then-hold leaves only the
own-group child.
