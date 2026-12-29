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
  hook runs, its Bean turns abort (not with `handover`, below), and there is no `revoked` and no grace.
- **Generations.** Every remote request goes through `run(gen, fn)` — checked before *and after* its
  async work; a stale generation throws `StaleAttachmentError`, which closes that socket (`remote.ts`): answered as a
  plain refusal, a phone that slept past the heartbeat would read "Bean failed" and drop the answer pushed later.
- **Disconnect ≠ release.** No `heartbeat` for `HEARTBEAT_TIMEOUT_MS` = disconnected: Bean's in-flight
  turn is aborted (a shell with `handover` gets its answer as a `reply` push instead), delegates/live sessions keep running for `DISCONNECT_GRACE_MS` (30 min, a separate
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
  push, never replayed), which saves and `chatYield`s it, or answers why not (`KEEP_REASONS`). It moves only
  while nothing runs in it: told `working`, the opener asks again every `WAIT_MS` while the chat is on screen,
  and the holder starts no new relay meanwhile. A terminal keeps the chat only while a command runs in it; an idle shell closes with the move. No answer in `HANDOVER_MS` or a disconnected shell: the core
  frees an idle chat itself. The in-process window's silence never frees its chat; a remote shell's own old
  mount (its app was killed and restarted) is freed the same way. Shells without the `handover` feature keep
  "that chat is already open". The loser reopens with `lookOnly`, which never asks: any automatic take-back
  (focus, reattach) would ping-pong.
- **Nothing is lost in a move.** The core numbers each push that changes a transcript (`n`, counted from the
  clock so a restarted core never re-uses a number) and keeps it until a save says it holds it (`resume.upTo`, less
  `resume.except`: seen, but not placed yet); that save also brings what the saved items drop (open cards, running
  tasks, open agent sessions). The opener gets both (`resume`, `missed`) and replays `missed` through its normal
  handlers. A new transcript push kind goes in `CHAT_CONTENT`. In memory only. An off-the-record chat never
  moves: its device has the only transcript (`threads.savable`).
- **A page that was offline doesn't trust its copy.** From the drop until the core answers it saves and sends nothing
  (`uncheckedRef`). `reattached` opens the chat again on the *same* mount, look-only: held by another device, a released mount
  (`unknown chat session`), or a restarted core (no `missed`) with a transcript this page didn't write → `lost()`:
  reopened, and what only this page had goes back to the composer. Any refusal that means "not yours" ends in `lost()`.
- **One Bean turn per mount** (`STILL_ANSWERING`): a turn may still run from before the chat moved here.
- **A lost `handover` shell's work runs on**, past the grace too, until its results are saved or taken — only for a
  chat another device can open (saved, on the record); others go after the grace.
- **Check a change here with the randomized test** `packages/app/__test__/handover-interleavings.test.ts` (two real chat
  windows, the real sessions): `HANDOVER_SEEDS=400 HANDOVER_FIRST=<n> HANDOVER_STEPS=60 pnpm exec vitest run handover-interleavings`
  from `packages/app`; the default 40 seeds only guard against the obvious.
- **What the core holds for a chat moves with it** (`moveChat`: live sessions, plan, grant, card claims, staged
  images), before the old mount's release would stop it. New per-mount state needs a line there. A waiting card is
  answered once in total; the saved transcript still says `expired`, which is what a reload gets. A linked chat's
  sessions are detached and re-attached instead (`attachBound`).
