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
  hook runs, its plans pause (`disconnected`), and there is no `revoked` and no grace.
- **Generations.** Every remote request goes through `run(gen, fn)` — checked before *and after* its
  async work; a stale generation throws `StaleAttachmentError`.
- **Disconnect ≠ release.** No `heartbeat` for `HEARTBEAT_TIMEOUT_MS` = disconnected: a running plan
  pauses unless another connected window has its chat; Bean's turn goes on in the chat's room, past the grace too (#1923); so do a saved chat's delegates (#1926); live sessions and off-the-record chats keep running for `DISCONNECT_GRACE_MS` (30 min, a separate
  constant from `LIVE_SESSION_IDLE_MS`). Expiry runs `expireClient`: a host-side close catch-up from the
  turns the host saw (incognito → nothing), then release (stops only that client's live agents and plans; its off-the-record chats end with their delegates). `detach` is
  the deliberate quit: release now, the shell sends its own catch-up first. Routines/bots never depend on a shell.
- **An old mount never locks a chat (#1938).** A remote shell's mount shares its thread pin (`shares`): after a takeover,
  or a crash and relaunch on the same install, a new mount works in the chat at once. The old mount keeps its pin and work until its own
  grace or quit — don't release it or move its pin — so a thread can have several `holdersOf`. Local mounts still refuse a second one.
- **Replay.** A remote chat's pushes get a per-mount `seq` and sit in a buffer bounded by `REPLAY_LIMIT`
  — only `output` lines are evicted; everything else (a delegate's result, a live `turn`'s answer, prose,
  receipts, ends) survives until acked. Don't narrow that to "terminal events": a live answer rides on
  `turn`, not `ended`. Nothing is delivered between `attach` and `resume(gen, acks)`, which replays past
  the acks once per connection (a repeat is a no-op). Heartbeat acks trim. In memory only, never
  persisted. Requests are never replayed (process starts included).
- **Chat-room pushes (`room()`, #1885) skip all of that**: no `seq`, no buffer, no wait for `resume`. They carry their own rev; the shell subscribes again on attach.
- **Catch-up gap:** the host's close transcript holds only Bean `chat()` turns; agent-mode input isn't
  in it (liveStart/liveSend carry no typed-vs-skill provenance).
- **Loopback dedupe** is in the core: it sends the outcome turns itself, claimed once per run ([project-chat-rooms](project-chat-rooms.md)). A replayed
  `done` only redraws.
