# Attachment lifecycle (remote shells)

`@bean/host`'s `attachments.ts` (#808) is how a **remote** shell holds chats; the in-process Electron
shell never attaches, so local behavior (window close releases at once) is unchanged.

- **One shell per core.** A legacy `attach(shellId, send)` sends `revoked` to whoever is attached
  *before* returning the new generation. The displaced shell's chats are not adopted — they get their own grace.
  `shellId` is the persistent per-install UUID (`shellClientId(file)`); a reconnect from the same
  install keeps its (negative) client id and its chats.
- **Safe attach (#1378).** `attach(…, { ifFree })` displaces another shell only if `working(clientId)`
  is false *and* its last heartbeat reported `idleS ≥ IDLE_TAKEOVER_S` (900); otherwise it returns
  `busy {generation, working, idleS?}` and touches nothing (no client allocated). `{ takeoverGeneration }`
  = the user confirmed; it displaces only if that is still the current generation. `working` is per
  client (Bean turn, delegate running *or still in its async start* — `delegateTasks.hasMount`, a live
  session starting/busy/queued) — not `coreUpdate.busy()`, which counts sprouts and bots. `idleS` is
  stored as reported, cleared by a heartbeat without it, never extrapolated; unknown = active.
  Generations start at a random value so a restarted core can't match a stale confirmation.
- **Same install reattaching** (its old socket lingered) is never `busy`: the old connection's `close`
  hook runs, its Bean turns abort, and there is no `revoked` and no grace.
- **Generations.** Every remote request goes through `run(gen, fn)` — checked before *and after* its
  async work; a stale generation throws `StaleAttachmentError`.
- **Disconnect ≠ release.** No `heartbeat` for `HEARTBEAT_TIMEOUT_MS` = disconnected: Bean's in-flight
  turn is aborted, delegates/live sessions keep running for `DISCONNECT_GRACE_MS` (30 min, a separate
  constant from `LIVE_SESSION_IDLE_MS`). Expiry runs `expireClient`: a host-side close catch-up from the
  turns the host saw (incognito → nothing), then release (cancels only that client's work). `detach` is
  the deliberate quit: release now, the shell sends its own catch-up first. Routines/bots never depend on a shell.
- **Replay.** A remote chat's pushes get a per-mount `seq` and sit in a buffer bounded by `REPLAY_LIMIT`
  — only `output` lines are evicted; everything else (a delegate's result, a live `turn`'s answer, prose,
  receipts, ends) survives until acked. Don't narrow that to "terminal events": a live answer rides on
  `turn`, not `ended`. Nothing is delivered between `attach` and `resume(gen, acks)`, which replays past
  the acks once per connection (a repeat is a no-op). Heartbeat acks trim. In memory only, never
  persisted. Requests are never replayed (process starts included).
- **Catch-up gap:** the host's close transcript holds only Bean `chat()` turns; agent-mode input isn't
  in it (liveStart/liveSend carry no typed-vs-skill provenance).
- **Loopback dedupe** is in the renderer: `applyDelegateEventToItems` ignores events for a settled task,
  so a replayed `done` can't loop a result back twice.
- **Handover.** One client writes a chat; opening it elsewhere (`chatThreadTake`) asks the holder (`handover`
  push, never replayed), which saves and `chatYield`s it, or answers why not (`KEEP_REASONS`). No answer in
  `HANDOVER_MS` or a disconnected shell: the core frees the chat itself, but never with work running or with
  unacked pushes in the replay buffer (only that shell can still save them). The in-process window's silence
  never frees its chat. Shells without the `handover` feature keep "that chat is already open". The loser reopens
  with `lookOnly`, which never asks: any automatic take-back (focus, reattach) would ping-pong.
- **Cards go with a handover**, still tappable: the holder makes them inert first, then names their item ids in
  `chatYield`; the core's claims (send, sprout draft, signal) are re-owned with `move(from, to)` before the release,
  so a card is answered once in total. The saved transcript still says `expired`, which is what a reload or a chat
  freed from a lost phone gets. A new card kind with a core-side claim store needs `move` too.
