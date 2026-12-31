# Attachment lifecycle (remote shells)

`@bean/host`'s `attachments.ts` (#808) is how a **remote** shell holds chats; the in-process Electron
shell never attaches, so local behavior (window close releases at once) is unchanged.

- **Up to `MAX_REMOTE_SHELLS` (10) at once (#1972),** next to this computer's own windows; nobody is displaced, in any order. One more gets
  `shell_limit` before anything is allocated. `shellId` is the persistent per-install UUID (`shellClientId(file)`): the same install attaching again
  keeps its (negative) client id and chats, takes its own place even at 10/10, and its old socket is closed. An install that comes
  back after its grace or a `detach` is a new client.
- **Disconnected shells are kept for their grace,** at most `MAX_RETAINED_SHELLS` (32); past that the one gone longest is expired early.
- **A client nobody is = `UNKNOWN_SHELL`, never `LOCAL_SHELL`** (`installOf`/`shellOf`): a late call or push of a departed shell must not read as this
  Mac's. `UNKNOWN_SHELL` owns and may see no private chat.
- **An older app's `ifFree` / `takeoverGeneration` / `idleS` are ignored,** and the core never sends `busy` or `revoked`. The desktop still sends the first and last, and reads those two, for older cores only (#1973).
- **`releaseAll()` (#1977)** ends every attachment now, those in grace too, with no catch-up: the Mac app's switch, quit and lease loss. `seen()` is who was here since
  the app started (RAM-only), for Settings → Other devices. A connected device is on the core-switch card only (`core-switch.ts` `withDevices`), never in `coreUpdate.busy()`.
- **Generations.** Every remote request goes through `run(gen, fn)` — checked before *and after* its
  async work; a stale generation throws `StaleAttachmentError`.
  Something that can't be taken back (a card claim, a message to agents) calls `recheck()` after its last `await`, right before it.
- **Disconnect ≠ release.** Its socket closing (at once, #1972) or no `heartbeat` for `HEARTBEAT_TIMEOUT_MS` = disconnected; `disconnected(gen)` is bound to
  the generation, so a replaced socket's late close starts nobody's grace. Shared
  work never depends on a shell: Bean's turns (#1923), saved chats' delegates (#1926), agents and plans (#1951) go on in the chat's room, past the grace too; off-the-record chats keep running for `DISCONNECT_GRACE_MS` (30 min, a separate
  constant from `LIVE_SESSION_IDLE_MS`). Expiry runs `expireClient`: a host-side close catch-up from the
  turns the host saw (incognito → nothing), then release (ends only that client's off-the-record chats, with all their work). `detach` is
  the deliberate quit: release now, the shell sends its own catch-up first. Routines/bots never depend on a shell.
- **An old mount never locks a chat (#1938).** A remote shell's mount shares its thread pin (`shares`): beside another
  computer, this Mac's windows included, or after a crash and relaunch on the same install, a new mount works in the chat at once. The old mount keeps its pin and work until its own
  grace or quit — don't release it or move its pin — so a thread can have several `holdersOf`. Two local mounts still refuse each other.
- **Replay.** A remote chat's pushes get a per-mount `seq` and sit in a buffer bounded by `REPLAY_LIMIT`
  — only `output` lines are evicted by count; everything else (a delegate's result, a live `turn`'s answer, prose,
  receipts, ends) survives until acked, up to `REPLAY_MAX_BYTES` (2 MiB) a chat, oldest dropped first. Don't narrow that to "terminal events": a live answer rides on
  `turn`, not `ended`. Nothing is delivered between `attach` and `resume(gen, acks)`, which replays past
  the acks once per connection (a repeat is a no-op). Heartbeat acks trim. In memory only, never
  persisted. Requests are never replayed (process starts included).
- **Chat-room pushes (`room()`, #1885) skip all of that**: no `seq`, no buffer, no wait for `resume`. They carry their own rev; the shell subscribes again on attach.
- **Attention (#1975, `attention.ts`)** = what a device's person looks at: `foreground`, `idleS`, and `activeChatId` or `activeReportId` (a run id), never both.
  Remote shells put it on the `heartbeat` (the desktop: every 10 s, on attach, and at once on a change); this Mac's windows go through `localAttention`, said again every 10 s.
  Missing or bad fields, or another shell's off-the-record chat, clear that connection's snapshot and never its `acks`. It goes with the connection, is stale at 30 s
  (`ATTENTION_STALE_MS`), and nobody is looking once `idleS` + the time since reaches 120 s (`VIEWING_IDLE_S`). In memory only: never log, save or broadcast it. Ask `isViewingChat` (any device),
  `shellViewingHome` / `shellViewingReport` (one shell). In the app the renderer only names what it shows (`deviceAttention`); `device-attention.ts` in main decides
  whether it is seen (focus, visibility, lock, sleep). The chat window names the room it views (`onRoom`), off the record or not; `activeId` is a saved chat only.
- **Catch-up gap:** the host's close transcript holds only Bean `chat()` turns; agent-mode input isn't
  in it (live sends carry no typed-vs-skill provenance).
- **Loopback dedupe** is in the core: it sends the outcome turns itself, claimed once per run ([project-chat-rooms](project-chat-rooms.md)). A replayed
  `done` only redraws.
