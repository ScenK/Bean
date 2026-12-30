# Delegate task grant + strict resume (epic #1111)

A confirmed delegate card authorizes one **task**: `delegate-grant.ts` (core, pure, memory-only)
scopes a follow-up that continues the same agent session without a card to surface + scope key
(desktop chat id / real chatops conversation id) + confirming actor + project, CLI, model, skill and
browser, with a 30-minute idle expiry and a generation bumped on every new grant in a scope.
Omitted request selectors inherit the grant; a named one must match. Any mismatch → the normal
card plus `GRANT_MISMATCH_TEXT[reason]`. Restart drops grants (fail closed).

- `converse()` sees the session only via `activeSession` (cli, project name, last instruction,
  JSON-quoted user-role data); never a session id or path, never in the leading system message.
  `propose_delegate.continue` exists only when `activeSession` is passed.
- A cardless continuation must run with `strictResume: true`: `runDelegate` and
  `RunRegistry.start` refuse (`resumeRefusal`) instead of every fresh fallback (rejected id, agy
  non-UUID/new conversation, codex plan, other project, busy thread), and the started session id
  must equal `resume`. Don't add a fresh retry under strict — "never start fresh" is the
  authorization boundary. Verified 2026-11: `claude -p --resume <id>` keeps the same session id.
- Desktop (#1113): grants live in `host/src/chat-sessions.ts`, one per chat, created when a
  confirmed card's run (`roomCard`, #1925) reports a valid session (`delegate-tasks`
  `onSession`), refreshed when a run on it settles, revoked by a card's Dismiss (`revokeChatGrant` for `roomIntent`) and by End:
  `roomLive {do: "end"}` (#1944; `sessionIds: []` ends only the grant). On a core without it, `liveStop`'s third argument `true` says the user pressed End, `""` standing for a session with no id yet. Without it a
  window only cleans up a session it has no use for, and the grant stays. An older core refuses that argument, one
  with `roomCard` too, so the renderer sends it only when the handshake has `liveEnd`, and otherwise a
  plain `liveStop`: the session ends, the grant doesn't (no release has rooms without `liveEnd`). A `/skill` card isn't in the
  room, so its Dismiss is that `end` with no ids (#1928); a chat with no room yet has no grant.
  Since #1920 the key is the chat's own id (`chatOf(mount)`), never the mount (one in no chat, or whose chat is off the record on another shell, gets a `mount:` key: clients pick mount ids, and a thread pin outlives the access): the grant, the
  settled runs and epochs below, the sprout threads and the send / sprout-draft / coordination cards outlive a window that
  leaves, and go when no room and no window has the chat (`chatClosed`), when it is deleted, or as it goes off the record
  (`dropAllowed`). Three ways out: `reloadClient` keeps the mount; `leaveView` still stops that window's turn, delegates, live
  sessions and plan; `endPrivate` drops everything. Ask `rooms.endsWith` before `mounts.release`: a released mount has no shell.
  Busy = `delegateTasks.busy` (a continuation reserves its id from the call, before its
  async checks) or `liveTasks.holds`; `liveResume` refuses a delegate-held id too — check both
  directions. A match starts the run before the chat reply returns (`continuedDelegate`); its
  `started` push also carries the card (`continued`), so a remote shell whose reply was lost still
  gets it from the reconnect replay (`adoptContinued`, idempotent by task id). The card's grant line follows `RoomMeta.grantCardId`
  (`grantCardOf`): derived from the grant, never saved. Change a grant only through `setGrant`, which tells the room and
  times the 30 idle minutes, so the line goes on every device.
- Desktop automatic follow-up (#1132): Bean's outcome turn may continue the session itself, at
  most `FOLLOW_UP_MAX` (2) per grant (`matchFollowUp` / `reserveFollowUp` in core: budget + the
  failure fingerprint of the last follow-up — the same failure again stops; memory-only on the
  grant, a new card resets). `chat-sessions` records a run as followable when it settles done or
  failed on the grant's session (not cancelled, not resume-refused) and no user turn (typed/skill)
  came since it started (a per-chat epoch); the loopback's `settledTask` takes that record once,
  bound to the generation it settled on. Admission re-checks the chain and spends the budget in one
  synchronous step, with `strictResume`, and never renews the idle clock (nor does the follow-up's
  settle). The budget note rides `roleNote` (system text, not history). Refusals: another
  project/CLI/model/skill/browser → the normal card; anything else → `followUpRefusedText`, no card.
- ChatOps (#1114): grants live in `chatops/bot.ts`, keyed by the real conversation id (never
  `historyId()`'s `main`), actor = the confirming tap's platform `fromId` (never the display name).
  Created when a confirmed run settles with a session unless `/new` ran since the card tap (counted
  at `onCardAction` entry, before any await — not at launch); a continuation
  that settles on its session refreshes it, one that doesn't revokes it; a settle checks the
  generation it started on, so a late completion can't touch a revoked or newer grant. `/new`
  revokes and counts as a reset (the owner DM too, though its history doesn't reset). Offered to
  `converse()` only when the speaker matches; a continuation re-checks the grant, the CLI's presence,
  the skill's browser and busy (`RunRegistry.busy` + a bound live session), then posts the compact
  running card (no Cancel until it has a run id) and sends `composedPrompt` with `strictResume`.
  Else the normal card with `GRANT_MISMATCH_TEXT` and `PendingProposal.fresh`. After the last await
  (the card post), right before dispatch, it checks again: the speaker's current role, the grant's
  generation/revocation, a live session bound meanwhile, and the reloaded skill's browser — any
  change refuses visibly, never runs. A lapsed grant (idle, `/new`) also says
  why on the speaker's next card. Role is the per-turn `permitted("delegate")` gate, not a grant field.
- ChatOps outcome turn (#1133): a done/failed run with an actor (the confirming tap, or the speaker
  of a cardless continuation) gets `outcomeTurn()` in `bot.ts` — an internal Bean turn (never a
  synthesized `onMessage`; that run's own `delegateOutcomeTurn()` as the latest turn) whose
  reply is the one post replacing the raw result / "Delegate run failed". Cancelled keeps "Run
  cancelled.". It offers the session only under `matchFollowUp` on the generation the run settled
  on; a `continue` re-checks (actor's addressed turns since the run ended — a per-conversation
  per-speaker count bumped at `onMessage` entry, so ambient chatter never counts — role, live
  session, grant/browser, CLI, busy), reserves the budget, and runs via `startRun` editing the
  run's card in place (`followUp: n`; no idle renew), the reply kept in history for that run's end.
  A skipped follow-up ends the post with why (`FOLLOW_UP_REPLIED`/`CAPPED`, `followUpRefusedText`);
  any other proposal from the turn is dropped. Non-owners count against the Discord turn cap with
  `delegate-outcome:<per-run key>`; `answeredRuns` dedupes execution (the cap re-admits a known id).
  Failed model call / empty reply / cap → the raw words (a failure keeps the agent's trimmed report).
