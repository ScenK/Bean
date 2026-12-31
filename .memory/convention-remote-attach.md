# Remote attach: unix socket + stdio bridge, default-deny

`@bean/host` `remote.ts` (#809) is how a shell on another machine reaches a `bean-core`.

- **No TCP, ever.** The core listens only on `coreSocketFile(dir)` (`~/.bean/core.sock`, 0600), and
  `listenRemote` refuses unless the data dir is 0700 and owned by this user. Remote = `ssh <host>
  bean-core attach` (stdio piped byte for byte to the socket). A forwarded TCP port would give any
  local process or web page on the shell machine owner-level power, so don't add one "for convenience".
- **The bridge says who the connection is (#1976).** The socket's first frame is the preface `attachStdio` writes itself, `{type:"bridge", mode, expectedRole, …}`,
  answered `{type:"bridgeAck", role}`; only then is the client's stdin piped. `paired` (`--key-id <uuid> --device <kind>`, fixed in an SSH key's forced command)
  makes the install `key:<uuid>` whatever `shellId` the client sends, and pins its device; `legacy` (plain `bean-core attach`) keeps `shellId`, a UUID, so it can't name a
  paired install. One preface, then one `attach`: a second preface or an `update` after it ends the connection (`bean-core update` sends its `update` raw, first). Never pipe before the ack.
- **The Mac app's bridge is `attach.cjs`** (`app/src/attach-bridge.ts`): one CommonJS bundle in `Contents/Resources`, outside `app.asar`, run by the app's binary with
  `ELECTRON_RUN_AS_NODE=1`. `phone-key.ts` writes its `authorized_keys` line; Bean never edits that file. It reads the switch (`phone-attach.json`) first, then matches
  `SSH_ORIGINAL_COMMAND` whole. Exit codes, which `remote-core.ts` `exitCopy` turns into words: **78** = switch off or missing (read again when the connection ends, so save the switch *before*
  dropping sockets), **79** = on but no app on the socket, `bean-core` on it, or it hung up, **77** = switch, socket or ack not to be trusted. All keep retrying, without the `ssh-copy-id` hint.
- **Wire:** 4-byte big-endian length + UTF-8 JSON. The cap (`MAX_FRAME_BYTES`) is checked on the header
  before the body is buffered, and so is a length of 0; bytes that aren't UTF-8 fail like bad JSON, never decoded lossily, and an EOF inside a frame is an
  error on both sides (#1980; the desktop shows ssh's own reason first). Queued output, the next frame included, over `MAX_OUTBOX_BYTES` drops the connection (the
  attachment replay catches up); a push too big for a frame ends it with an `error`, never left out silently, and isn't replayed. `encodeFrame` turns half an emoji
  (a `.slice` cut) into U+FFFD, since Swift refuses the whole frame for a lone `\ud83d`. Apple's `JSONDecoder` is lax where `JSON.parse` isn't (UTF-16/32, a BOM, a trailing comma), so `FrameCodec.isStrict` checks first. `ios/BeanLink` reads the same golden frames ([convention-tests-read-own-package](convention-tests-read-own-package.md)); `MAX_IN_FLIGHT` calls per connection. The first frame after the preface must be
  `{type:"attach", shellId, contract, minContract?, maxContract?, features?, device?}` — nothing runs before it. A full
  core answers `{type:"error", code:"shell_limit", message}` (#1972); the shell names the host, leaves out the `ssh-copy-id` hint and keeps retrying ([convention-remote-core-shell](convention-remote-core-shell.md)). A connection
  that hasn't attached is dropped after `HANDSHAKE_TIMEOUT_MS`, at most `MAX_PRE_ATTACH` of them; an `update` frame is exempt from the timeout. A call `id` is a safe
  integer not already in flight, else the connection fails ([convention-attachment-lifecycle](convention-attachment-lifecycle.md)).
- **Default deny:** only `REMOTE_OPS` run. Each must be a `core` channel in `CHANNEL_CONTRACT` with the
  same arity (`channel-contract.test.ts` checks). Never add raw config/API-key reads, path opens, pty or
  `launch`. Settings (#812) is the one config path: `getConfig` blanks `openaiApiKey` (`apiKeySet` says
  if one is saved) and `saveConfig` is a patch, so the key is write-only; `saveProjects` checks a new
  typed path is an absolute directory on the core. A new remote op = one entry + its guards (same order
  as the IPC channel) — and its name in `legacy-ops.ts` `SHELL_REMOTE_OPS` (a test holds them equal).
- **v11 cutover (#1891):** the core owns every chat, so `MIN_CONTRACT_VERSION` = `CONTRACT_VERSION` = 11: a v10 shell would keep chats this core never
  sees, and is told to update the *shell* (never `bean-core update`). `chatThreadSave`, `chatMainSince`, `chatBoundSince`, `rememberOnClose` and
  `chatIncognito` are gone; `LEGACY_V9_OPS` still names them and stays frozen. A later row kind reaches a v11 shell as its `fallbackText`, drawn inertly.
  An app from before ranges (≤ 3.261228.3: `attach` with no `minContract`/`maxContract`) prints its own "Update the older one" unless the refusal's
  handshake names *its* version, so that one `error` frame carries a substitute handshake and `PRE_RANGE_REFUSAL` (#1914); never send it in `attached`.
- **Additive discovery (#1531):** the handshake may carry `ops` (what this core runs), `tz`,
  `desktopNotify`, `textDocuments` (#1628), `handoffCheck` (#1740), `workRows` (#1786); `attach` may carry `features` (`SHELL_FEATURES`, ≤32, unknown ignored, replaced on
  every attach). A handshake without `ops` = an older v9 core → frozen `LEGACY_V9_OPS` (never edit it);
  `ops: []` = none. The shell gates per call on the live handshake (`coreSupportsOp`), refusing only while
  attached so the offline errors win. New features ride these fields instead of a contract bump.
- **`ops` is per connection (#1978):** `offers()` leaves an op meant for some shells only out of `attached`, and refuses it at dispatch by the same check
  ([convention-phone-push](convention-phone-push.md)).
- **Shell wire hygiene (#1531):** `createRemoteCore.call` drops trailing `undefined` args (JSON would make
  them `null`, which `opt(...)` refuses) and sends stop/cancel controls (`isStopCall`) ahead of queued
  calls under `MAX_IN_FLIGHT`; the last slot is theirs alone, so slow calls never hold a Stop (#1944). A `roomLive` End also drops the unsent `roomAgentSend` / Continue live
  it names by `clientMsgId`, nothing else. A `roomStop` whose `roomSend` is still queued drops that turn unsent and rejects it; never queue the
  Stop behind it — the turn would run first.
- **Long work answers on admission, big reads are bounded (#1534):** an op never awaits a run — `routinesRunNow` /
  `routinesRetryLast` return `{ started }` (host `admit()`: `track()` spans admission through the run's end so a core
  update still waits) and the panels poll `routinesState`; an awaited run holds a call slot for its whole length and
  fails with the attachment on any reconnect. A read that can outgrow `MAX_FRAME_BYTES` is cut to a budget in the op
  (`boundAttempts`: 12 MiB, only `output`, tails kept, rows marked `truncated`), never left to the bare frame-cap error.
- **Sprouts authoring is remote (#1535):** every `routines*`/`todos*` op runs over the wire. The definition
  guards (`watchGuard`/`routineGuard`/`briefGuard`) live in `@bean/host` `contract.ts` and `CHANNEL_CONTRACT`
  imports them — never redefine them app-side. A typed step folder is checked like `saveProjects`
  (`checkRemoteStepProjects`: a new/changed delegate/command `project` = registered or an absolute dir on the core;
  Scratch and a step keeping its own saved folder, by id else position, pass); a build's agent may only keep the
  brief's folders (`parseBuildResult`); a watch is `describeWatchError`-checked before it's polled. A plain
  `enableWatch` (no `until`/`expect`) is idempotent — `{ count: 0, alreadyEnabled: true }` when already on and seeded —
  so a retry after a dropped link never double-queues; restore/extend are never short-circuited. Builder dirs are
  one `mkdtemp` per build in Bean's own `~/.bean/builds` (`buildsDir`, never Scratch, where a project-less run's files
  live); the boot sweep removes only builder-named dirs past the agent's timeout by mtime, never through a symlink.
- **Skills, proposals and Settings destinations are remote (#1537):** `saveSkill`/`deleteSkill`, `skillProposals*` and
  `destinations{Name,Clear,Retarget,NameRaw}` route straight to the host handlers — the name/traversal check, built-in
  protection (delete touches only the user layer), stale-hash and `toKey`/alias/owner-DM rules all live there, so the
  op adds only the arity guard. `destinationsRetarget` is `(alias, surface, conversationId)`, unlike its siblings.
- **Bot Start/Stop are remote invokes (#1538):** `chatopsStart`/`chatopsStop` (`host.handlers`, local too) settle after
  `bots.flush()` — a failed `chatops-enabled.json` write rejects that click once, the save chain recovers. Start is
  refused while the update latch is closed; Stop never is.
- **Chat history, model preferences, mount-owned cards and staging are remote (#1539):** the 7 `chatThread*` sidebar
  ops go through `sessions.history(client)` (chat window only, local IPC too). A pending send or sprout-draft card (`roomCard` since #1924) belongs to the chat (mount key) whose turn built it, is
  claimed before any `await` (a double tap posts/saves once), given back on failure only while that chat is still
  attached, and dropped with its release. Images for agents are staged by chat (`roomStageImage`, one per call so it fits a frame: project-image-support). `propose_routine` reaches
  a remote shell only if it announced the `routineDrafts` feature (`canSaveDrafts`). `setModelMemory` bounds key/value
  and checks a `desktop:live:project:*` folder like `saveProjects`. All 11 chat ops are in `CHAT_WINDOW_OPS`.
- **Persona, memories and notes are remote (#1541) — every non-push core channel is now (125 then; the count is held by
  `channel-contract.test.ts`):** the 22 ops route to the local IPC's handlers. `saveNoteImage` is the one op whose guard
  differs from its channel: bytes locally, canonical padded base64 over the wire (`decodeNoteImage`: linear alphabet scan,
  round-trip, 1..10 MiB; the shell adapter encodes a ≤10 MiB `Uint8Array`). A note card's chat images
  never cross the wire: `roomCard` only says to include them and the core has their bytes (#1924). The `noteLink` feature: a shell that announces it gets `update_note`
  turns; the link itself is the room's (#1891). `savePersona`'s `personaChanged` broadcast is the shell adapter's (`onPersonaSaved`), not the core's.
- **The signals board is its own bounded read (#1668):** `boardList` pages one section (≤100 rows, ≤256 KiB, cursor ≤512 bytes);
  `routinesState` carries only a ≤1 KiB `standing` per sprout, since it's polled every 5 s with full history. `boardSet` answers
  `{ conflict, current }` instead of throwing. `force` on `routinesRunNow`/`CheckNow`/`RetryLast` is a trailing optional argument an older core
  refuses: send it only when true and `support("boardList") === "yes"` (a chat card's `force`: `support("roomCard")`). A `routinesState` key starting with "/" is a file that
  doesn't load (`unreadable`), not a sprout.
- **Works (#1784):** `workFile` sends one kept file as base64 (10 MB is ~13.4 MiB, so it fits a frame but nothing can ride beside it); load files one
  at a time, since a few queued together pass `MAX_OUTBOX_BYTES` and drop the link. The work guards use `guard.exact` (extra keys refused):
  a new field needs its own capability check before a shell sends it.
- **Bean's turns (#1923):** `roomSend` answers on admission; the reply comes as room pushes. The old `chat` op is gone (#1928): a core whose handshake lacks
  `roomSend` gets one notice, "Update the core on <host>", and takes no message for Bean. A client can't name an outcome turn: `exact` guards refuse `source: "loopback"`,
  `settledTask`, `jobId` and `history`.
- **Confirm cards (#1924):** `roomCard` takes no fallback either: a core without it shows the note, skill, send, sprout-draft, coordination and delegate cards with
  their confirm off. Its guard is `exact`, and `actedBy` comes from the attachment, never the request.
- **Core-wide state** (not per chat — #1330: a bot started/stopped; #1331: a synced chat's sidebar row) goes out as `{type:"event", kind}`
  to every attached shell: no seq, no replay; the shell re-reads the state on every attach.
- **A socket close is not a detach:** the shell is disconnected at once and its mounts get the grace; shared work goes on without it (#1951)
  ([convention-attachment-lifecycle](convention-attachment-lifecycle.md)).
- **The socket follows the scheduler lease (#1972).** `createRemoteListener` binds only while `held()`: a standby core has no socket, a promoted one opens it
  (`HostDeps.onLease`), retrying while the last core's is still there. Lease loss or quit calls `close()` first: no more admissions, every connection
  destroyed, attached or not; it is final. Attach, calls and `update` (again right before it flips the links) check `held()` too, so a lease that lapsed without `onLost` serves nobody.
- **The Mac app listens too, when its owner says so (#1977).** `userData/phone-attach.json` `{ enabled }` (Settings → Other devices, default off) *and* the lease
  open it (`app/src/phone-attach.ts` over `@bean/host` `remote-access.ts`), with its own handshake: no host capabilities, no `coreUpdate*`, `app: true`. Never reuse the local windows' one.
  A device can't change `systemControls`, and only a message sent from the Mac's own window can run them (`systemControlHereOnly`): not one a device sent or sent again, nor a run's
  outcome turn, which has no origin. Don't guess an outcome's sender from the chat's last message: any device may have confirmed the card.
- **Shutting devices out has one order** (`shutdownRemote`): stop admitting → save the switch off (only when the owner turned it off, never on quit, update or
  lease loss) → drop the sockets → end remote private chats and release every shell → `pushController.stop` (aborts pushes; a switch-off also forgets the Mac app's phones). The save comes first or `attach.cjs` exits 79 instead of 78; a
  failed save still shuts them out. Off → on is a new listener: the old mounts are gone and the shell's `mountGone()` reopens saved chats.
- **Never unlink the path at close:** Node removes its own socket file, and by then the path may be a successor's. Only `clearStale` unlinks: `ECONNREFUSED`, a
  socket of this user, the same dev/ino as probed, and the lease held. A live socket is never replaced.
