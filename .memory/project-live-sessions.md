# Live sessions (chat-bridged interactive agent)

Chat-bridged multi-turn Claude Code, Codex, opencode or agy sessions on Discord and Teams.

- `core/live-session.ts` = multi-turn sibling of `delegate.ts`: a long-lived
  `claude -p --input-format stream-json --output-format stream-json --verbose
  --replay-user-messages --dangerously-skip-permissions --chrome` process, user turns written as JSON lines to stdin, one
  `result` event per turn. The permissions bypass is a **deliberate spec decision** (true
  bypass, explicitly stronger than the desktop UI's "Auto" mode, which still prompts on
  dangerous actions) — do not "fix" it into a safer mode without re-checking the spec; the
  war-room use case (a whole channel steering a shell-capable agent on the host Mac) already
  accepted this risk in exchange for zero-friction streaming.
- **Browser (#597):** claude live sessions always pass `--chrome` (desktop, Discord, Teams; fresh
  and resumed), so anyone allowed to steer one drives the owner's logged-in Chrome. Bounded by
  owner-only launch + `restricted` steering by default; war-room (`open`) widens it to the
  channel — the same audience that already has a permission-bypassed shell (codex live sessions
  already exposed browser/computer tools there). Web pages are a new prompt-injection source.
- **Artifacts:** `claude -p` starts without its claude.ai artifact tools. The host's `liveSpawnFn` turns them on with
  `CLAUDE_CODE_ARTIFACT=1`, for claude in desktop chats (and threads linked to one) only. Keep it out of delegates, sprouts
  and bot-started sessions: they read untrusted text with permissions bypassed, and an artifact leaves the machine.
  The variable is undocumented (works on 2.1.354); if the tools vanish after a CLI update, check it first.
- `chatops/live-sessions.ts` `LiveSessionRegistry` binds channelId → session. While bound,
  `bot.onMessage` routes the channel's messages straight to the session (bypassing
  `converse()` entirely) until someone says `stop` or the 30-minute idle timeout fires.
  Rendering (throttled post/edit, rollover, seals, typing, images, final flush) lives in
  `chatops/live-render.ts` `createLiveRenderer(sink)` (#1584) — the registry only feeds it, so a
  host-held session can reuse the same Discord output. The
  render buffer is the source of truth: a failed Discord post/edit retries on the next
  ~1.5s tick without losing content — but this took a real bug fix to get right (see below).
- **Four real concurrency bugs, now fixed** — all in the same class (async
  work racing new output arriving mid-flight):
  1. The rollover-split loop truncated the buffer *before* the network call that persisted
     the truncated chunk succeeded, so a rejected send (rate limit) permanently dropped up
     to ~1900 chars.
  2. `teardown()` could fire `onEnded` while a flush was still in-flight, because
     `flush` (live-render.ts)'s own `rendering` guard made the teardown-triggered call a silent no-op.
  3. (Found post-merge by an automated PR reviewer.) On a turn-closing send
     (`closeAfterFlush`), any output that arrived *while that send was still awaited* got
     silently wiped by a blind `s.buf = ""` reset once the send resolved — the reset assumed
     `s.buf` still equaled what was just sent, which isn't true if the next turn's first
     token arrived in the meantime.
  Fixed by: tracking the in-flight flush as a promise (`ActiveSession.inFlight`); never
  truncating the buffer until the corresponding send resolves.
  4. (#564) A turn boundary was a single `closeAfterFlush` boolean applied at the *next*
     flush, so next-turn output arriving before that tick (per-turn engines start the next
     turn synchronously; claude answers queued stdin right after `result`) was edited into
     the previous turn's message above the user's new one, and a turn ending mid-edit
     orphaned its footer as a separate message.
  Now `onTurnComplete` pushes `s.buf.length` onto `s.seals` (strictly increasing offsets, one
  per finished message) the moment the turn ends; `flush` (live-render.ts) re-reads `seals[0]` before
  every send. **Important asymmetry to preserve if you touch `flush` (live-render.ts) again**: `s.buf`
  for the unsealed tail is the message's full cumulative content and must NOT be truncated
  after an ordinary send — only rollover chunks and sealed segments ever leave it, always via
  `consumePrefix` *after* the send succeeds, which rebases every remaining seal by what was
  removed (output and seals can be appended during any await, so never rebase from a
  pre-await snapshot). `send()` deliberately does not seal: a mid-turn message's answer is
  the next turn.
- **Typing across claude turns (#568)**: claude emits `system/init` at the start of *every* turn
  (~0.2s after the previous `result`), so the engine's `afterResult` flag reports `onTurnStart` on
  the first `init` (or `assistant`, fallback) after a `result`, never while `stopping` — a message
  queued while claude was writing is answered as its own turn and the registry relights typing.
  A message sent *during a tool run* is instead injected into the running turn (one `result` covers
  both), so there's no turn boundary to signal. Don't add a pending-send counter or grace timer:
  injection/merging makes them show false typing. Discord's `effectsFor` supplies `sendTyping`
  (`.catch`ed), so its live-session typing lasts the whole turn, not just the ~10s ingress ping.
  Same rule for the desktop's `busy` (`live-tasks.ts`, #725): claude's
  busy follows the stream (idle at `result`, relit by onTurnStart); only per-turn CLIs keep a
  `queued` flag for a mid-turn send. A send counter stuck `busy` forever once claude merged sends.
- **Pickup signal (#745)**: `onConsumed(n)` reports when the agent actually takes in sent
  messages — separate from `onTurnStart` (busy/typing). Claude: `--replay-user-messages` echoes
  each stdin message as `{type:"user",isReplay:true}` when it enters context (after `system/init`,
  also on `--resume`; mid-turn right after a `tool_result`) → `onConsumed(1)`. Tool results and
  the interrupt notice are `user` events without `isReplay`. Per-turn CLIs: accepted sends merged
  into `pending` are counted, reported at the turn's spawn (opening/lazy first = 1). Chatops'
  `claudeText`/`claudeTailLine` read only `assistant`, so the echo is invisible there.
- **Turn interrupt (#723)**: `handle.interrupt()` ends the running turn and keeps the session
  (false = no turn running). Claude: one stream-json `control_request` `{subtype:"interrupt"}` per
  turn; the closing `result` of subtype `error_during_execution` → `TurnSummary.interrupted`. Per-turn
  CLIs: kill the turn's child (adapter stop + `escalateKill`); `completed` wins, else an
  `interrupted` summary and the queue drains; a fresh session with no id yet ends clean. The flag
  is local to `runTurn`, so it never leaks into the next turn. Chatops doesn't call it.
- The stream sink rides `BotEffects`, preferring the optional **`postStream(text)→id` /
  `editStream(id,text)`** text effects, falling back to `postCard({content})` /
  `updateCard(id,{content})` when a surface omits them. Discord omits them — its `postCard`
  takes plain `MessageCreateOptions` so `{content}` already IS a text message. **Teams MUST
  supply `postStream`/`editStream`** (real `sendActivity({text})` / `updateActivity`), because
  its `postCard` wraps the arg as an adaptive-card attachment and `{content: text}` is not a
  valid AdaptiveCard — it would render broken. This is why Teams was originally hard-disabled;
  it is now **enabled** (`liveSessionsEnabled: () => clis().some(isLiveCli)`, same as Discord)
  with those effects wired. Every Teams effect (stream ones included) posts on the stored ref's
  own `serviceUrl` via `proactiveEffects` (`app.api.clone({ serviceUrl })…activities(id)`), never
  the turn context — turns stream in after the triggering turn ends (#1271). Do not re-route the live stream through `postCard`
  on Teams.
- Each surface exports one `CardBuilders` object — Teams `teamsCards` (`cards.ts`), Discord
  `discordCards` (`components.ts`) — and its `server.ts` passes it as `cards`.
- Gating differs by surface. **Desktop** starts from the chat window over IPC (see the Desktop
  section below; its old `config.json` opt-in flag was dead and was deleted in #473). **Discord** has no config
  opt-in: `liveSessionsEnabled: () => clis().some(isLiveCli)` — always on when a live CLI is
  present, since the allowlist + the confirm-first card are the authorization boundary there.
  Launch is always confirm-first via a card even though the session itself runs with
  permissions bypassed once started.
- On both surfaces, owner/admin/guest roles (`chatops/roles.ts`) gate normal chat — but **an
  active live session in a channel is itself the authorization boundary for steering it**: any
  non-bot message in a capturing channel reaches the session's starter/co-driver/war-room check
  regardless of role (explicit decision). Every *launch* entry point (propose_live_session,
  `/live-session`, resume-live, Start, the Discord live-* card controls) is owner-only. Don't
  widen the launch gate to match the steering bypass.
- **Discord: a live session never binds a top-level channel (#533).** `live-session` is not in
  `KEYWORD_RE`, so a typed top-level `@Bean /live-session …` opens a thread like any mention; an
  owner's top-level slash pick creates a thread too (`channel.threads.create`, same two permissions,
  falling back to the channel). A channel-bound session would capture everyone's messages there.
- **Busy rule (#533):** while a session is bound, a `/live-session …` (start or resume) is never a
  steer — the owner gets "A <cli> session is already running here — `stop` it first.", anyone else
  is dropped; `proposeLiveSessionFrom` refuses the same way, so a slash pick posts no card.
- Discord's SIGTERM shutdown handler calls `liveSessions.forceKillAll()`, not `stopAll()` —
  `stop()`'s graceful SIGTERM-then-SIGKILL-after-5s escalation relies on a `setTimeout` that
  would never fire before `process.exit()` runs immediately after, orphaning a
  permissions-bypassed child that ignores SIGTERM. `forceKillAll()` sends SIGKILL to every
  active session's process group synchronously, no grace period — correct specifically
  because the bot process itself is about to disappear anyway.
- `startLiveSession` drains `child.stderr` (kept as a bounded 4000-char tail, same pattern as
  `delegate.ts`) and folds its tail into a crashed session's exit error. This isn't optional
  polish: an unread stderr pipe fills its OS buffer once the child (or a hook/plugin under it)
  writes enough to it, which then blocks the child on its next write — a session can hang
  silently while still showing as "active" if this is ever removed.
- `LiveSessionRegistry.teardown()`'s final flush retries a bounded number of times
  (`finalFlush`, 5 attempts / 500ms apart) before firing `onEnded` — the interval is already
  cleared and the session already removed from `byChannel` by the time teardown runs, so
  there's no later tick left to catch a transient Discord failure on the very last flush.
  Gives up gracefully (notice says output "may be incomplete") rather than retrying forever,
  since a genuinely broken sink (revoked token, deleted channel) must not hang teardown.
- One live session per **channel**; sessions and delegate runs share a project freely (#385
  removed the per-project reservation — each agent works in its own worktree). Each session
  writes a run record (`run-queue.ts`'s `recordRun`/`releaseRun`/`updateRunPid`,
  `~/.bean/runs/<runId>.json`) for crash cleanup. `LiveSessionRegistry`'s constructor REQUIRES
  `{ dir }` (no default) — every test construction needs a temp `dir` (`mkdtempSync`, fresh per
  test/call), and both server.ts files pass their real `beanDir()`. The record is released in
  `teardown()` (only reached once the child is confirmed dead) — NOT in `forceKillAll()`, which
  leaves it for boot cleanup, mirroring `RunRegistry.interruptAll()`.
  Every live proposal claim (bot Start/Cancel) and every
  Discord picker/edit/mode mutation checks `conversationId` against the acting channel first,
  same as delegate cards.
  Gotcha if you write a test for this: don't use pid `1` as a fake "alive" pid — `isLive()`'s
  `process.kill(pid, 0)` throws `EPERM` (not `ESRCH`) for a system pid you can't signal, and
  the liveness check currently treats both the same way (dead), which silently defeats the
  reservation in tests. Use `process.pid` (the test process itself) instead.
- `bot.ts`'s live-session capture block advances `deps.conversations.setAmbientCutoff(...)` to
  `Date.now()` on every captured message (including `stop`) — without this, the ambient-chatter
  fetch (`fetchRecent`'s 15-min window, keyed off that same cutoff) would re-pull those same
  already-captured messages from Discord history after the session ends and hand them to
  `converse()` a second time as duplicate ambient context.
- `startLiveSession`'s `close` handler distinguishes an external signal kill (operator `kill
  -9`, an OOM reaper) from our own `stop()`/idle-timeout path: Node reports both as `code:
  null`, so only the `stopping` flag tells them apart — check it explicitly rather than
  treating every `code === null` as a clean end, or a session someone else killed gets
  reported as "ended" instead of "died".
- **Teams surface parity** (`teams/server.ts`): mirrors Discord's wiring — `liveSessions` /
  `liveSessionProposals` are hoisted (not inline in deps) so the `/api/messages` handler can
  `has()`-check to **capture** every message in a bound conversation (forwarded to `onMessage`
  even without an @mention — the bound session is its own auth boundary, same as Discord), and
  the SIGTERM handler can `forceKillAll()` the permissions-bypassed children. `mentionIds(a)`
  (mention entities minus the bot's own id) is passed as `mentionedIds` so `+driver`/`-driver`
  works. Group-channel capture still needs the manifest RSC permission `ChannelMessage.Read.Group`
  (same constraint as ambient); 1:1 chats are always addressed so it's moot there.
- Manual end-to-end smoke test (real Discord bot + real `claude` CLI) was not run as part of
  the implementation — it needs live Discord credentials and a test server that weren't
  available in the implementing session. Full monorepo test/typecheck gate is green; the
  interactive loop (proposal card → start → streaming → steer with a non-allowlisted user →
  stop → crash-path → bot restart while a session is active) still needs a human to drive
  once against a real bot.
- **Continue live (#234)**: a finished Claude delegate (Discord/Teams) can reopen as a live
  session — the finished card's `Continue live` button (`bean:resume-live:<id>` / Teams
  `beanAction: "resume-live"`, id in the `proposalId` slot) or `/live-session resume <id>`.
  `findDelegateRun()` (`delegate-runs.ts`) is the only source of the project path — never a card
  submit or picker (`LiveSessionProposalStore.update` and the Start handler drop `projectPath`
  for a `resume` proposal), and Start re-checks the row. A resumed Start needs a real starter id
  (no restricted→open fallback). claude rejects a bad `--resume` id with an error `result` event
  and exit 1 **before** `system/init`: `startLiveSession` ignores pre-init `result`s on a resume
  and reports `RESUME_REJECTED`, never a fresh session. The id doesn't change, so the ended card
  re-offers the button and nothing new is recorded.
- **Continue live cards say what they resume (#1002)**: finished and ended cards carry agent,
  project, instruction/prompt (a resume's ended card shows the original instruction), outcome,
  live turn count and the last thing the agent said (`lastSaidLine`, 200 chars — from the
  unthrottled stream: `RunEvents` error/cancel carry `last`, live sessions use `onAgentText`, so a
  cancel or a turn stopped mid-way still shows where it stopped), plus one line
  beside the button (`continueLiveLine`) or why there is none (`noContinue`: live sessions off /
  CLI gone / `surface` — not a live id shape, or Discord's 100-char `custom_id`, decided in the
  Discord builder). bot.ts's `continueLive()` is the one gate for both cards. A fresh session's
  ended card offers the id from `onSessionId`, which the registry fires only after its
  `delegate_runs` row is written (so the button always resolves); it is passed for every starter,
  not just owners — only the catalog binding stays owner-only.
- **Lazy resume (#531)**: every Continue live (desktop, chatops card, `/live-session resume`) starts
  with `prompt: ""` — no synthetic opening turn (the old `RESUME_OPENING` is gone). Both engines
  then spawn **nothing until the first `send()`**, which becomes turn 1 (with the git trailer); the
  idle timer arms at start, and a stop/idle before any send ends clean with no spawn. A rejected id
  therefore fails *that first send* with `RESUME_REJECTED` ("Nothing was sent."). Consequences:
  claude's `pid` is a getter and is undefined until then, so both hosts move the run record to
  claude's child on the first send too (`trackPid`), not only at start; the resume card has no
  prompt or skill (nothing to frame); the channel gets no typing ping until someone types; the
  desktop composer isn't busy, and a rejection hands the unanswered text back to the composer
  (`LiveState.unopened`, refilled when the session fails before its `session` receipt).
- **Codex engine (#233)**: `core/codex-live-session.ts`, a second `LiveSessionHandle` picked by
  `cli` (registry's default StartFn dispatches; tests inject one fake and read `req.cli`). Codex
  has no multi-turn stdin, so it is **one `codex exec [resume <thread>]` spawn per turn**
  (`codexExecArgs`, shared with `delegateCommand`; no FAILED sentinel). Load-bearing rules:
  - Next turn spawns only after the previous child's `close`; mid-turn messages merge into one
    next turn, capped at 4000 chars — `send` returns false past that and the bot replies
    `CODEX_QUEUE_FULL` without appending to history.
  - Stop = **SIGINT** (then SIGKILL after 5s), not SIGTERM: codex runs tool commands in their own
    process group and only SIGINT stops them (#237). `stopping` is checked first on close because
    a SIGINT exit is code 1. `forceKillAll` SIGKILLs each child's whole process tree (`killTree`, #246), not just its group.
  - **The run record stays on the bot pid** for the whole codex session (registry skips
    `updateRunPid`); a dead between-turns child's pid would get swept. Accepted ceiling: boot
    cleanup misses a turn still running after a bot hard-crash. `pid` is a getter for the current
    turn's child so `forceKillAll` reaches it.
  - **Codex resume ids must be UUIDs**: codex treats a non-UUID as a thread *name* and silently
    starts a new thread. Checked in `findDelegateRun`, the receipt button, and before spawn; the
    emitted `thread.started.thread_id` is compared too (mismatch → stopped, `CODEX_THREAD_MISMATCH`).
    "no rollout found" on resumed turn 1 → `RESUME_REJECTED`; never a fresh fallback (unlike runDelegate).
  - A failed later turn (`turn.failed`/error/non-zero exit) shows `— turn failed: …`, skips history,
    and the session stays bound; a turn 1 that never got `thread.started` ends the session.
  - The CLI is frozen from the `delegate_runs` row on a resume (`resume.cli`), re-checked at Start;
    an undetected CLI refuses ("codex isn't installed…") — another CLI never substitutes. A live
    model is kept only if that CLI's `clis.json` list offers it, else the CLI's own default.
    One membership rule: core `cliOffersModel` (dash-led values never pass) — chatops falls back,
    desktop `start()` (#611) refuses with `{ error }` instead (optional `model`, no spawn).
- **Desktop per-agent picks (#612)**: the composer's agent chip has a Model section (rows disabled
  while a session runs — picking never ends one). `ChatSession` keeps each agent's `{project, model}`
  in a ref seeded at mount from model memory: `live:model:<cli>` is **shared with chatops** (a pick
  on either surface is the other's next default), `desktop:live:project:<cli>` is desktop-only —
  never touch chatops' global `live:project`. Restored synchronously in `switchMode` (after its
  same-agent guard) because `@claude <ask>` switches and starts in one tick; stale model → default,
  removed project → scratch. Offers use `offerLaunch()` (registered offer project wins, else the
  agent's remembered one) for both the card and Start. Only chip/slash fresh starts persist (model
  then project, awaited in order; a failed write doesn't fail the session) — not offers, not resumes.
- **Shared per-turn engine (#238)**: codex, opencode and agy (#1079) run `core/turn-live-session.ts`
  `startTurnLiveSession(adapter, …)`; each CLI is a small `TurnAdapter` (`codexTurnAdapter`,
  `opencodeTurnAdapter`, `agyTurnAdapter`) — argv, a per-turn `parser()` (agy buffers prose deltas by
  step, so parse state must not outlive a turn or be shared across sessions) → `{sessionId, completed, failure, result, tail, text}`,
  pre-spawn id check, resume-rejected stderr, mismatch notice, stop, end messages. The codex rules
  above (spawn after close, 4000-char merged queue `TURN_QUEUE_FULL`, bot-pid reservation, failed
  later turn stays bound, no fresh fallback) now hold for both. The registry dispatches by `cli`,
  moves the reservation to the child pid **only for claude**, and builds `VERBATIM_END` from the
  adapters' `endMessages`.
  - Spawn invariants for every per-turn CLI: stdin `ignore` (**opencode blocks forever on an open
    stdin pipe**), `detached`, env `PWD=projectPath` (opencode prefers an inherited `PWD` over the
    spawn cwd, #247).
  - Stop: claude (`live-session.ts`) also SIGTERMs every group of its tree + `escalateKill`: a tool it
    backgrounds (a dev server, a test Electron) sits in its own group and a plain group kill on End
    orphaned it.
  - Stop: codex SIGINTs its own group; agy and opencode SIGTERM every group of their tree (both reap
    tools on neither signal — agy 1.5.14 probed in #1079; agy's conversation stays resumable). Both then `escalateKill` the snapshotted groups after 5s, deliberately not
    cancelled on close (#246). Unit tests that stop a session must mock `execFileSync` (the `ps`
    snapshot) and call `killPendingGroups()` while `process.kill` is still mocked.
  - opencode: turn done = `step_finish` with `part.reason: "stop"` (`"tool-calls"` means another
    step follows); `sessionID` on any non-`error` event proves the session; an `error` event's
    `error.data.message` can echo an API-key prefix, so only `name` + `statusCode` reach chat
    (401/403 → `OPENCODE_SIGNED_OUT`). Resume ids must be `ses_…` (`isLiveSessionId`, also gating
    `findDelegateRun` and the receipt button); a bad id fails fast with `Session not found`.
  - No first-event watchdog: provider stalls of 35–90s with no events are normal, and a tool is
    silent until it finishes, so the 30-min idle timer is the only ceiling.
  - Start refuses a `browser: true` skill on opencode (`OPENCODE_BROWSER_REFUSAL`) and a picked
    skill that's gone/disabled **before claiming the card**, so the user can re-pick on it.

## Desktop (#476, epic #472)

- `host/src/live-tasks.ts` `createLiveTasks` hosts desktop sessions over core's `startLiveEngine`
  — not `LiveSessionRegistry` (its 1900-char rollover, 1.5s throttle and co-drivers are
  Discord/multi-user shapes). Registry is keyed by **session id**; "one session **per CLI** per chat"
  (#1451) is only a check in `start()`/`resume()` (`refusal(owner, cli, project)`). **The chat owns a session (#1943)**: `LiveOwner` =
  `chatId` (`chatOf`: the chat's id, `mount:<id>` for a mount in none) + the holder (`clientId` + `mountId`, #517; IPC refuses an
  unattached mount). Any window of the chat may send, stop or interrupt; only the holder gets `live` pushes, and its leaving (`stopMount` /
  `stopClient`) still ends the session (until #1951). Every window shows the sessions from `RoomMeta.live` (`liveOf`: id from the start's first
  moment, state, turns, model, effort) through `live-meta.ts`: ones it didn't start are *adopted* (dropped when the room stops listing them), its own
  end by their `ended` event, which has the reason; an agent whose start or reopen is unanswered is left alone. `adopted` = held elsewhere, so it isn't
  close work here: `liveBoundAttach` says so (`elsewhere`; it leaves out one whose project check still runs, shown from the room with no project), and a live push for it means this window holds it. **Project pin**: every
  open (non-stopping) session of a chat runs in one project — compared by `canonicalPath`
  (`realpathSync.native`: `/p/` = `/p`, a symlink = its target; never JS `realpathSync`, which folds
  `..` before following links, or `resolve` — unresolvable stays as given), and every turn spawns in that resolved
  directory (a link retargeted later can't move per-turn CLIs elsewhere; records/events keep the path as given),
  scratch included — reserved at registration, before the project check's await; a mismatched
  start/resume is refused until they all stop. At most `LIVE_SESSION_CAP`
  (10) sessions at once, global — they run with permissions bypassed — counting pending starts and
  still-stopping ones; the cap refusal names two holders and counts the rest (`capReached`; an off-the-record chat only as "an off-the-record chat"), and
  `canStart(owner, cli)` gates the hand-off offer (any enabled live CLI still free in the chat). (The
  Continue in Discord hand-over and its `HANDOVER_FREEZE` are gone since #1587: agent chats link.) A fresh start's
  renderer binds only the `started` whose `requestId` is its own key (a remote replay of an older
  same-agent start must not claim it); a Continue live binds only from its own reply
  (`roomLive`'s, then the session the room lists; an auto-resume's `liveResume`; sends queue until then) — its `started` has no requestId. A synchronous spawn failure (a NUL byte in a turn's argv) ends
  the session through `onExit` (`turn-live-session` catches it — never a throw out of `send()` or a
  queued turn's `close`); the host answers that send/start with an error. Events carry `mountId` so a hidden chat still gets them; release `stopMount`s, window
  `closed` `stopOwner`s (by sender). The pending entry is registered **before** awaiting the project
  check, so a window close mid-startup (`stopOwner`) means the child is never spawned.
- **`roomLive` (#1944, host `room-live.ts`)** is every control on a chat's sessions: End / End all, Stop, Continue live, Steer from Discord,
  and a message to the bot's session. What changed comes back in `RoomMeta.live`, not in the answer.
  - `end` names the sessions the window saw, never "all": a late End must not end a newer one. It ends the delegate grant too (`[]` = only that).
    A session still starting also goes by its start's `requestId`, which a remote shell uses to drop the start unsent.
  - `end` and `interrupt` run before the `room.refusal` check: never put a core-update or read-only check ahead of them.
  - `resume` takes the row id; the host reads the CLI session from its own copy of the row and the project from the recorded run, and checks the project
    *before* reopening. An agent already open or on its way in the chat gets "Already open in this chat.". A session that never opened
    again is in the room's `rejectedReceipts` (memory only) and is refused from then on.
  - The renderer falls back to `liveStop` / `liveInterrupt` only on a core without the op, or in a chat with no room yet. `@agent` auto-resume still uses `liveResume` until #1945.
- **Stop / Esc Esc (#724)**: banner Stop (shown while the renderer's `live.busy`) and composer Esc
  Esc (800 ms; the first press isn't `preventDefault`ed, so an overlay's Escape still closes it) call
  `roomLive {do: "interrupt", sessionId, turns}` → `live-tasks.interrupt`, which drops the press when
  the host has emitted more `turn`s than the renderer's `turns` (that turn already ended — don't cut the
  queued one). The host forwards `onTurnStart` as a `turn-start` event so the renderer's busy (and Stop)
  returns for a queued turn before its first output; the host's own `busy` never drives the button
  (it can stick for claude, #725; `RoomMeta.live` follows the stream too, never `unread`). An interrupted `turn` footers "— turn interrupted"; the bubble
  keeps its streamed `display`.
- **Pickup split + "Not read yet" (#746)**: the host forwards `onConsumed(n)` as a `consumed`
  LiveEvent. Live user rows carry `pending: { [agent]: <LiveState.key> }` (key, not session id — an old
  session's late `ended`/`consumed` must not clear the next session's rows). `consumeLive` (pure,
  core chat-transcript-live.ts) clears the oldest `n` rows of the current key and, when the session's open bubble
  sits above the newest cleared row, closes it (no footer; dropped if empty) and reopens Working at
  the end — so the final `turn` lands on the newest bubble and split bubbles keep `text: ""`
  (chatTurns keeps one answer). Refused `deliver`, failed start/resume, `endSession` and the
  current `ended` clear rows; `deliver` opens Working only while its row is still pending (a
  consume can beat the IPC reply). `pending` is never saved (normalizeItem). CSS reveals the
  outline/caption after 1.5s so an idle pickup never flashes it.
- **Multi-recipient `UserItem` (#1510)**: one row per message, however many it went to — never a copy
  per agent. Saved form is canonical (`validRouting`, core chat-transcript.ts): one recipient = `to`/`live`
  (Bean-only = neither), 2–5 = `targets`/`lives` (per-CLI stamps, keys ⊆ targets); malformed or
  inconsistent multi metadata drops the row. Read through `userTargets`/`userLiveFor`/`hasPending`
  (chat-types.ts), never the raw fields. `pending` is `PerLive<string>` (one entry cleared per
  pickup, the map dropped once empty — an empty `{}` would pin `boundLive`); Bean's composer queue is
  `beanQueued`, not a `pending` sentinel. `HandoffItem.to` stays singular on the wire: a multi row
  rides with no `to` and a `[to Claude Code, Codex]` text prefix (`addressedTo`). Close-time memory
  (`rememberNow`) reads `shared()`, so unaccepted rows never become memory evidence.
- **Multi-`@` fan-out (#1512, `fan-out.ts` + ChatSession `fansRef`)**: 2+ live recipients = one row
  (`source: "typed"`, `targets`), one leg per agent through `sendToAgent(…, fanRow)` (open session /
  reopen / fresh start, each on its own remembered picks), ask + `(Also sent to … — each replies
  separately.)`. Pre-flight is synchronous and all-or-nothing (`fanBlocker`: bare, disabled, an
  incompatible `/skill` (#1513), a pathless PDF beside Bean, stopping, `ASK_LIMIT`) and returns `held`
  with an inline `hint` before any thread exists; a single live send runs the same stopping/length
  checks (`liveBlocker`) on the composed ask (`composedAsk`: /skill prompt, pending-PDF path, quote,
  image paths) before the addressee switches; the multi image check reads the quote too. A leg is accepted on admission (fresh), on the send ack (open) or ack + `session`
  receipt in either order (reopen); `consumed` never accepts. Every answer is checked against the leg's
  `attempt` (a Retry is a new one) and its session `key`; settled legs never move (`settleLeg`).
  `shared()`/`unconfirmed()` project a fan row to its accepted agents (none = absent). A refused leg leaves
  `targets` with a session-only `deliveryRetry` status row (stripped on save; its sibling-reply warning
  is derived at render, `retryWarning`; Retry only into the project the row was sent to); every leg refused = row
  out, draft back once (`refilledRef`); a lost `liveSend` answer is `unknown` — said so, never retried or
  refilled. Fan rows hold no `unacceptedRef` entry, so `handBackRows` never refills per leg.
- **`@bean` beside agents (#1513)**: the shared row is also Bean's turn — `roomSend` with `clientMsgId` = the row's id and
  `coRecipients`, whichever leg reaches the core first. `reservedRef` holds the row from
  enqueue/dispatch until Bean's turn settles (or its queue entry is given up / dropped on close): Bean's
  `modelHistory` (every reserved row, any turn) and Home's `pendingTurns()` skip it, so `desktop:<rowId>` reaches the main log once, as
  Bean's own turn. Bean busy = the agents go at once, Bean's leg waits in the core's queue with
  `coRecipients` (no queued bubble; `beanQueued` = `Bean ⏳` on the row); a failed/stopped turn before it
  strands it there (a line saying so, with Try again once; never back to the composer). A shared row's Try again
  retries only Bean on that row; Edit & resend prefills `beanOnlyDraft` (mentions escaped in the final
  context, so the result routes to Bean only) and refuses beside a non-empty draft (a merge could re-route).
  A held fan-out names no thread (`startThread` runs once it is prepared). A pending PDF beside Bean is
  pinned as sent at dispatch (chip on the row), so a later send can't take it; Bean's leg carries that file
  as its own (`SharedRow.pdf`, also on the queue entry) and attaches it as a first attachment (a Stop or
  failure unpins it only if it is still the pinned one). `fan.bean` keeps the row
  when every agent refuses. `/skill` composes once (Bean: chat skills only; opencode: no `browser`); Bean
  chips stage once (Bean keeps bytes, agents get labels — `legText` expands, per receiving agent, only the
  user's own labels that agent owns or that this send staged); a pending PDF: Bean gets the file, agents
  its path (a skill's as its parameter; live-only: taken once). `fanOut` returns a promised `SendVerdict`:
  ChatPanel keeps the draft read-only until staging and the post-staging `ASK_LIMIT` check settle — held =
  the draft stays, sent = cleared.
- Two spawns (`liveSpawnFn`): claude stdin `pipe` (stream-json turns), codex/opencode stdin
  `ignore`; both get the login-shell PATH, `PWD=cwd`, `spawnEnv`. Don't reuse delegate-tasks'
  `resolvedPathSpawnFn` for claude — its stdin is `ignore`.
- IPC `bean:live-start|send|stop` + push `bean:live-event` (`started`/`output`/`turn`/`ended`,
  each with `sessionId`, `agent`, per-session `seq`). Main checks the sender is the chat window,
  the CLI is enabled, the project is configured or `scratchDir`, and sizes (`ASK_LIMIT` 32000 —
  fits a renderer-composed `/skill` prompt; optional `label` ≤2000 is the run-log instruction).
- Handoff (core `handoff.ts`, node-free `@bean/core/handoff`, #1450): `buildHandoff` and `buildDelta`
  (what an agent missed) take ≤20 items / 64k / 32k per item (#1625, start and end kept) and
  fence the items with `quoteFence` as data, then the ask. The char cap covers the whole block
  (header, fences, separators, `… [N chars omitted] …` and `[earlier messages omitted]` markers); the ask
  is bounded separately (`ASK_LIMIT`, rejected, never cut). The whole prompt also stays within
  `PROMPT_BYTES` (120k UTF-8 bytes, CJK is 3 per char): per-turn CLIs get it as one argv string, which
  Linux caps at 128KB, CLI rules included — raise the char caps freely, never that one. The renderer's "Handed over N" row runs
  the same function on the same items and shows its `lines` — never re-derive the preview. A user
  item's `to` labels it `User → Codex`. Memories/persona never go in.
- **Catch-up delta wire (#1451)**: `liveSend(…, delta?)` / `liveResume(…, delta?)` take the items the
  agent missed. Host-framed **at dispatch**, never at send: the engine calls `req.frameTurn` when a
  sent turn goes out (claude on write; per-turn CLIs when the possibly merged queued turn spawns), so a
  delta never counts against the 4k `TURN_QUEUE_LIMIT` (only the raw ask does). A resume stages its
  delta on the session until the first accepted send; each send `mergeDelta`s into the staged items
  (the overlap the renderer repeats — its cursor moves only on a completed turn — goes in once), and a
  refused send restores them. `liveSend` answers `{ caughtUp, truncated } | { error }`. Optional trailing
  args are omitted (preload), never sent as `undefined` — JSON makes that `null`, which the guards refuse.
- `liveStart`'s optional `requestId` is echoed on `started`; a remote shell recovers a start whose
  reply a drop lost only by it (convention-remote-core-shell).
- Lifecycle: chat window `closed` → `stopOwner`; the host's quit hook (`before-quit` on desktop) →
  `forceKillAll()` (SIGKILL trees + `killPendingGroups`) beside `killAllDelegates()`, and the update
  install's `relaunch` too via `main.ts`'s `stopCore` (`app.exit()` skips before-quit; source tests in
  host `live-tasks.test.ts` and app `live-teardown.test.ts` guard both). No outbox notice: records stay for the next
  boot's silent `sweepDeadRuns`. Record pid moves to the child for claude only (chatops rule).
- Pet badge: desktop sessions are `TaskJob` `kind: "live"` + `agent`; `liveBadgeAgent` picks the
  newest running one and avatar.ts renders a 16px `AgentAvatar` in the orb slot's corner (visible in
  menu/drag modes). Chatops sessions stay `kind: "delegate"` (`chatops-activity.ts`) → no badge.
  The `.bean-agent-avatar--*` fill mappings live in `orb.css` because the avatar window doesn't
  load `shared.css`.
- Agent mode in the chat window (#477): `ChatSession` holds `mode` (who answers) + a CLI-keyed pool
  of `LiveState`s (#1452); pure pieces in `components/chat/agent-mode.ts`. Load-bearing rules:
  - **Routing by construction**: only `onComposerSend` (typed composer text) reaches
    `liveStart`/`liveSend`; loopbacks, skill prompts and Save to notes call `sendBean`
    directly, so they stay Bean turns in agent mode. Don't route `sendBean` by mode.
  - `chatTurns` is the one mapper for Bean's `history` and `closeTranscript`: agent finals are
    `[Claude Code] <result>` (≤16k, 60/40 head+tail past it — core `headTail`) for Bean; with
    `memory: true` typed live steering is citable (`typed`; a composed `/skill` prompt is `skill`), agent
    finals are ≤1k context and delegate loopbacks ≤4k (`memoryLoopback`; the host's idle transcript too).
  - Delegate finals (#1507): past 20k the host sends a failed/cancelled `final` as its raw 60/40
    head+tail (no marker) with `originalLength`; the renderer's loopback trims once to 16k
    (`DESKTOP_DELEGATE_FINAL_MAX`, the *fenced* body included) so the omitted count is exact and markers
    never nest. A restored chat's loopback has no `source` — `isOutcomeTurn` (its display label) finds
    it. ChatOps
    judges the same 16k (#1625, the turn is never saved); its history record and posted failure keep the 4k
    head-only default.
  - The renderer adopts a session id from the `started` event (or liveStart's result) only for
    that CLI's current start; events for any other id are ignored. A start ended before its id arrived
    is stopped once the id lands. `start()` ignores a *stopping* session in the one-per-CLI
    check, so an End + restart doesn't wait for the old process to exit.
  - Project: `""` = scratch (the host maps it via `scratchPath`); the window's last used project
    (chip pick, confirmed delegate/terminal run) — never `projects[0]`. While any session is open the
    project is **pinned** (a switch never restores another agent's remembered one; an offer starts in
    it); the pill's project segment is **locked** while any session is open ("End all to change
    project", #1453 — `pickProject` refuses too). Model/effort stay per agent, locked only while that
    agent's own session is open.
- **Several agents in one chat (#1452)**: `@agent`/the pill only changes the addressee — siblings stay
  open; an idle timeout or crash never changes it (no "back to Bean"). The pill is the addressed
  agent's. **Roster (#1453)**: one open session = the compact `.bean-agent-banner` (shown even while
  Bean is addressed); two or more = `.bean-agent-roster` chips (state, Stop while busy, `×` End, plus
  End all). Stop / Esc Esc target (`stopWho`): the addressee's running turn, else the sole working
  agent (the hint names it), else Bean's turn; several working elsewhere = no Esc target (chips stop
  them). The `@` menu badges each agent working/open/resumable/new (`agentStates`). close/tuck/hidden retention/`tasks().live` (an array) count every session. A send to a
  CLI with no open session **auto-resumes** the newest session of that CLI the chat records
  (`resumableReceipt`: an ended one's status-row receipt, a user row's `live: {session, project}` —
  stamped on every row of a session as soon as its `session` event arrives, so it survives a reload even
  if no turn completed — or a reply's `cursor.session`; never a delegate card's receipt — that's Continue
  live only; still `exiting` = "still stopping", draft kept), else starts fresh with the handoff. Stamps
  and `LiveState.projectPath` are in **chat terms** (a configured path, or "" = scratch — the renderer
  never learns the host's scratch dir). A recorded project other than the chat's starts fresh in the
  chat's project with an info row; a receipt with no recorded project in a scratch chat starts fresh too
  (Continue live on its row still reopens it); otherwise the `liveResume` answer's project is checked
  against the chat's **before anything is sent** (the resume is lazy) — a mismatch stops it, says so,
  hands the draft back, and the next send starts fresh. An explicit model/effort pick also starts fresh.
  **Unaccepted rows** (`unacceptedRef`: a start awaiting admission, a send awaiting its answer, anything
  sent to a reopen before its `session` event) stay out of every shared read (`shared()`: the saved
  snapshot, Bean history, Home log, handoffs, deltas, Discord carry); any refusal or abandonment (reply
  error, `RESUME_REJECTED`, a refused send, End/project change/`ended` with sends still unaccepted)
  removes them **by id** (a per-turn CLI's `consumed` clears `pending` first) and refills text + quote. A
  refused reopen marks its receipt rejected — never a silent fallback, never an older receipt. The chat's
  project, once a session ran or you picked one, no longer follows an agent switch (`projectSetRef`); a
  restore takes it from the newest stamped row. Sibling starts take
  the open session's project, never the chip's later value; a delegate confirmed meanwhile doesn't move
  the chip; an offer's Start resolves its project (pinned if any session is open) before ending anything.
- **"Let them talk" (`relay.ts`)**: the roster's switch, per chat and never saved; only open sessions
  the user messaged (by session, not CLI name: a plan's adopted one isn't). Once every agent is quiet, the newest completed
  reply goes to the agent quiet the longest through `deliver(…, relayed)`: **no user row** (it would read as the
  user's words in history, memory and the others' catch-up), only an "A → B" status row holding the catch-up.
  `Talk` (a ref) records it explicitly — never infer it from the transcript, where a bubble sits where it
  *started*: replies in completion order, `due` (one-shot, so a refused send can't loop), and `paused`, latched by
  a Stop or a stopped/failed/empty turn even if a sibling finishes later. A new round (marks and count cleared)
  starts when a user message goes **out** (never on its late ack, which could undo a Stop), or on the switch. A passed-on send is a `rowless` batch:
  its pickup clears no user row. Ends once every other agent's last line is just 🤝, or after `RELAY_MAX` in a
  row (the sessions bypass permissions).
- **Catch-up cursors (#1452)**: per CLI session, a cursor `{session, anchor, seen}` (session = the CLI
  receipt id; anchor/seen = item ids) lives on that agent's newest completed reply of that session
  (`cursorOf(items, agent, session)` — another receipt of the same CLI never reads it) — saved with the
  thread, remapped in `restoreItems` (a trimmed anchor → `""` = lost). `agentDelta` = completed handoff items past the anchor that aren't its own
  (message to it / its reply), not `seen`, not in flight; posts, DM rows, summaries, status rows and
  cards never count. Completion order: the anchor stops at another speaker's **streaming** bubble and
  later seen ids stay in `seen`, so a bubble finishing above still reaches the agent. Each `deliver`
  (and a start's handoff) is one in-flight **batch**; `consumed(n)` marks the oldest n batches picked up
  (every engine reports it per send: claude's replay echo, per-turn CLIs at spawn); **only a successful
  `turn`** commits the picked-up batches (`commitTurn`), an interrupted/failed one drops them, batches
  still waiting stay for their own turn, `ended` drops all, a refused send drops its own (cursor
  unchanged). A lost anchor, or a session with no cursor of its own though it should have one (reopened,
  or turns completed and the reply trimmed), = a disclosed recap row; the caught-up row shows `buildDelta` lines. `boundLive`
  keeps rows still `pending` and Home's unacked turns.
- Continue in Discord with several sessions (#1587): the chat links in place — no session waits, moves or
  ends; only Bean's own turn blocks it. `threadAgent` = the addressed agent, and the excerpt (`linkExcerpt`) is
  its last ask and finished reply (Bean's when Bean is addressed) — none while a plan runs, whose steps stay off the thread.
  The host reads all of it from the chat's room (#1944); the window sends `{channelId, title, threadAgent?}` only, so Continue is off on a core without `roomLive`.
- Hand-off offer (#478): desktop passes `liveSessionAvailable` per request **by sender + mount**
  (chat window, a live CLI enabled, `liveTasks.canStart(owner)`) plus `liveSessionHost: "desktop"`,
  which swaps in `proposeDesktopLiveSessionTool` (offer wording, no cli/model, project optional =
  `scratchPath`). The chatops channel tool and its tests are untouched. The renderer shows an
  `offer` item (`LiveOfferCard`); Start = `startOffer` → the same `startSession` handoff as
  `@claude <ask>` with the model's instruction as the ask, engine = `offerAgent(clis)` (claude
  first), claimed once via `claimCard`; an unknown project path (core's scratch) maps to
  `""`. Wording edits: re-run `converse-live-offer.live.test.ts`.
- Continue live (#479): a desktop `DelegateReceipt` carries `sessionId` + `agent` only when the CLI
  is live-capable with its id shape (`isLiveSessionId`). The card's button (`canContinueLive`:
  receipt + CLI enabled + no open session of that CLI in the chat) sends **only the id** over
  `bean:live-resume`; `liveTasks.resume` reads CLI + project from the newest row via
  `findDelegateRun(…, "desktop")` (desktop rows only; chatops' default still refuses them), opens
  lazily on the first send (no opening turn, no handoff), and refuses an id already live in any window (claim lasts
  while the session lives). The CLI is frozen; a rejected id ends `RESUME_REJECTED`, never fresh.
- Live sessions resume too (#503): `LiveSessionCallbacks.onSessionId` (optional, errors swallowed;
  chatops ignores it) fires once per engine — claude on `system/init`, per-turn CLIs on the first
  accepted session event — and never on a rejected or mismatched resume. `live-tasks` checks
  `isLiveSessionId`, records a desktop `delegate_runs` row (fresh only), claims the CLI id like
  `resumeId` (`cliId`, so a still-stopping child can't get a second writer), and emits `session`
  (`LiveReceipt`, kept on `LiveState`). The ended/failed row, and End/switch/close's row, carry it as
  a `status` receipt → Continue live; End's row is `exiting` (button disabled) until that session's
  `ended` event. `LiveEvent.sessionId` stays Bean's own id.
- **Binding-owned sessions (#1582)**: a linked chat's (`conversation_bindings`) sessions outlive its window. No
  separate owner type: `LiveOwner` stays the *holder* mount. Whether a session is bound is decided when its chat
  lets go of it (`stopMount` / `stopClient` → `letGo`, reading `boundOf(chatId)` = the chat's active, same-owner
  binding — so a chat linked mid-session is promoted in place and an unlinked one simply keeps its sessions):
  bound → **detached** (`mountId: ""`, `bound` = desktopId + generation; events still go to task status and the chat's room but are
  pushed to no window); else stopped. `chat-sessions` release calls `stopMount` **before**
  `threads.release` (the binding is read through the thread pin). `liveBoundAttach(mountId)` (new op, advertised
  in `ops`) re-points matching detached sessions to the returning mount and answers the chat's open sessions; the renderer calls it after a bound restore and on `reattached`.
  A remote shell back after its grace expired holds mount ids the core released for good (`buildChatMounts`
  never re-attaches one): the bound chat's `reattached` sees `unknown chat session` and reopens its thread in
  a fresh mount — at once only when it's on screen with nothing unsent; otherwise (a draft, a queued message,
  hidden or under a synced view) it stays with a Reopen banner, never evicted, so nothing is lost. The restore
  then attaches. `sweepBound()` stops detached
  sessions whose binding is no longer active — host calls it on `/new` (`onBindingEnded`), Unlink, sidebar
  delete and the list's retention prune. Cap, idle timeout, before-quit kill and the
  boot sweep are unchanged. Renderer: a linked chat's sessions aren't close/evict work (`heldLives`) and
  Stop & close skips `endAll`. Output while detached isn't replayed — its finals reach the desk through the log (#1583, below).
- **Bound session history + thread agent (#1583)**: live-tasks' `logBound` dep (host → `threads.appendLive`, re-checked
  generation + owner) appends a bound session's every non-blank final as `[Claude Code] …` (core `liveFinalTurn`) under
  `live:<Bean session id>:<n>` (`n` = its `turn` count) and its ended/failed end under `live:<id>:end` — held or
  detached; a stop (End, switch, close) logs nothing. The `turn`/`ended` events carry the same `key`; the renderer keeps it
  as the reply's / end row's `turnKey`, so `keyedTurns(…, bound)` never sends those finals and a pulled `live:` row it
  holds is dropped. A renderer turn keyed `live:` is stored under that raw key (appendDelta), so a re-send adds nothing.
  Thread agent = the session `roomLive {do: "steerDiscord"}` (→ `liveBoundSelect`: Steer from Discord, generation- and owner-checked) picked, else the
  chat's oldest open one — in memory, derived on read; `liveBoundAttach` answers `{ sessions, threadAgent }` and the
  renderer re-asks on every `started`/`ended` in a linked chat, after each accepted Continue live (its `started` beat the
  reply and was dropped) and after a link (steering the focused session). Discord
  steers it since #1585 (below). Pills: "on this Mac", "Not in #title" + Steer from Discord on the others.
  A reopened linked chat groups its first pulls' rows under "While you were away · N" (`awayBatch`).
- **Discord steers/stops the host-held thread agent (#1585)**: live-tasks publishes each linked chat's thread
  agent through `onThreadAgent` on every change (start, running↔idle, a new pick, attach, unlink sweep, end —
  diffed, never per output line); the host maps it to `bound-live {conversationId, generation, sessionId,
  state, cli}` (only while the binding's generation matches) and resends all on the bot's `bound-ready`
  (`republishBound`). The bot keeps `hostLive`, trusted only while the thread's active binding still has that
  generation (`hostRoute` drops it otherwise — an unlink removes the binding before the host's `ended` could name
  it); in a thread with no bot-held session, an owner line (the
  configured owner = catalog `owner_id` = binding owner, checked on both sides — an owner change steers nothing;
  no co-drivers — `+driver`/`drivers` refused) is appended with `appendReturningSeq`, images staged
  under core `liveImagesDirFor(conv)`, and sent as id-only `bound-steer {seq, images?}`; `stop` → `bound-stop`.
  Host (`bound-steer.ts`): active binding + generation, the row must be a Discord-written user row (speaker line
  and `[image attached]` stripped), images must realpath into that conversation's staging dir (others dropped),
  the target must be the current thread agent (`boundCheck`), then the chat's running plan pauses ("Plan paused
  — you sent a message from Discord.") before `boundSend`. Stop ends a running plan ("Stopped from Discord.")
  and the `ended` event carries `by: "discord"` (desk row "… Stopped from Discord."). Each session keeps an
  `origins` FIFO: `consumed` reaches the desk only for desk sends, so a phone steer can't clear "Not read yet";
  claude's `unread` counts it like a desk send. Refusals (`no-session`/`stopping`/`queue-full`/`stale-generation`,
  plus bot-local `unreachable`) post fixed copy and **never** run a Bean turn; the line stays in the log. An
  `ended` bound-live is kept once: the owner's next line that isn't an actual command (`isCommandLine`:
  "stop changing that file" is a sentence, not `stop`) gets "The session just ended — say
  `continue`…" (`HOSTED_ENDED`), after that the thread is Bean's. Duplicate request ids: the host drops a
  repeated `bound-steer`/`bound-stop` id (500 per bot process), the bot ignores a repeated ack. Slash commands
  (`bot.onCommand`) route the same way (`/stop` → host stop; `/live-session`, `/continue`, `/drivers` refused),
  `proposeLiveSessionFrom` and a card Start refuse while `hostHeld`, and any bot-held session in a bound
  conversation is restricted (no war-room, no `+driver`). Origins are queued **before** `handle.send()` / the
  engine call (a per-turn CLI consumes an idle send synchronously inside it) and popped on a refusal.
- **Discord renders and starts the host-held session (#1586)**: live-tasks' `onBoundEvent` → host
  `bound-live-event {conversationId, generation, sessionId, n, event}` (text allowed host → bot): `started{cli,
  project}` is sent by `publish()` whenever a linked chat gets a **new** thread agent (a start, a re-pick, and every
  one again on `republishBound` — that's the bot-ready "fresh card"), never from the session's own `started`;
  `emit` forwards `turn-start`/`text`/`turn`/`ended` after `publish()`, so the thread hears its agent before that
  agent's output. Never `output` (tool lines); file:// links stripped to their label (`stripFileLinks`); a plan
  step's turn (`planTurn`: a plan's `start`, or `send(…, plan=true)`) stays off the thread. A down bot drops them.
  Bot (`onBoundLiveEvent`): renders only events of `hostRoute`'s current session + generation (`n` ≤ last dropped)
  with one `createLiveRenderer` per thread (`hostCards`; `dropHost` closes it); no card yet (it started before the
  bot was ready) = dropped. Ended/failed post "… on the Mac — say `continue`"; a stop posts nothing more.
  Starts: the bot **never spawns in a linked thread** — `startLiveSessionAction` (card Start, Continue live card)
  and `resumeBoundLive`/`/continue`/typed `continue` (never a plain Bean turn in a linked thread) send `bound-start
  {action, selection?: {cli, model?, project?, skill?}, seq?}`; the card's prompt goes in the log first and only its
  `seq` crosses. Host (`answerBoundStart` → `liveTasks.boundStart`) re-validates CLI enabled, model offered,
  project allowed, skill exists (browser skill ≠ opencode) → `invalid-selection`; one per CLI / one project / cap /
  → `busy`; in the mount holding the desk chat, else detached under the binding (an open desk
  chat adopts an unrequested `started` through `attachBound`). A resume reopens the binding's last ended session
  (`lastEnded`, **in memory** — a host restart forgets it → `no-record`), lazily; a Continue live card's resume
  carries its `sessionId` and reopens exactly that run (`findRun`: desktop row, else a bot-recorded one), never the
  last ended one. Live content goes out only while the binding's owner is still the configured + catalog owner
  (host `boundBinding`, same check as a steer) — a detached session runs on silently after an owner change. A
  `turn` whose result isn't the last agent message shown since the last turn (a result-only CLI, progress prose
  before a distinct answer, or the stream missed while the bot was down) is rendered from its result (`said`).
  Both resumes go through one lookup (`findRun ?? findResumable`): a card-reopened bot-recorded run keeps its
  row's surface, so `/continue` after it must find it the same way. A new thread agent still launching (no
  handle) gets no synthetic `turn-start` — a lazy start would type forever.
- **Agent-mode Continue links (#1587)**: an agent chat's Continue in Discord takes the link path too
  (`deskContinueLink` + `threadAgent`, the addressed CLI; the host adds that session's CLI id via `liveTasks.cliIdOf`
  once reported) — nothing stops, the chat stays writable, the bot catalogs the thread `live_cli` (+ id) and the
  renderer's post-link Steer from Discord publishes the `started` card. Only Bean's own turn blocks it; agent busy /
  unread / starting and a running plan don't (the plan stays off the thread). `liveTasks.handover`, `HANDOVER_FREEZE`
  and the bot's `moveDeskSession` are deleted; an older shell's agent `deskContinue` is refused ("Update this Bean
  app…"), its plain one still moves. **Unlink receipt:** `chat.unbind` (own Unlink, current generation, not
  owner-changed) → `liveTasks.unlinkedReceipt` = the binding's `lastEnded` CLI id only while none of the chat's
  sessions runs (held or detached) → `unlinkReceipt` appends a `discord` `delegate_runs` row + `setLiveSession`, so
  the thread's `/continue` resumes it in the bot. The desk's own receipt for that session refuses from then (newest
  row owns it). In memory like `lastEnded`: after a host restart there's no receipt.
- **Desk Continue live (#532)**: app→bot `desk-resume {requestId, conversationId}` only (same
  `desk-ack` contract as a desk turn). `bot.onDeskResume` re-derives everything: the catalog row's
  `live_cli`/`live_session_id` and `findDelegateRun` must agree on surface (`catalog.surface`), CLI and
  session, else `no-record` — a row with no recorded id never starts fresh. Then owner-now
  (`not-eligible`), `channel-busy` (a running session, or another desk resume for the conversation
  mid-await — a phone-side reopen racing it gets the registry's one-per-channel `"channel"` →
  `channel-busy` too), `cli-missing`. It runs the same `startLiveSessionAction` as a card Start
  (shared `resumeRefusal`), with no card, `quiet` (refusals are only acked, never posted), restricted,
  `starterId` = the catalog's `owner_id`; the mode line still posts so the phone sees it reopen. The
  synced chat's button (`listing.resumable` = an id is recorded; the id never crosses IPC) shows
  "Opening…" until the bot's `live start` makes the row live (hidden while live) or a refusal row.
- Desk turns (#528) into a conversation with a running live session are plain steers (same
  `steerLive` path as typed text, starter/co-driver check against the catalog's owner id) —
  never keyword commands like `stop`/`+driver`; see project-teams-bot.md → Desk ingress.
- **Discord and Teams are prose-only (#619)**: engines report each completed agent message's prose via
  `onText` (claude `claudeText`, codex/opencode their result; gated like `tail`) beside the
  `onOutput` tail. `proseOnly` on `LiveSessionRegistry`/`RunRegistry` (both bots' `server.ts`)
  renders `onText` instead of `onOutput`, so no `▸ tool` line reaches either chat (the Teams
  running card's tail is plain text, not monospace). Don't strip `▸` from tail strings instead — claude's tail joins prose and tools in one line.
  The desktop forwards `onText` as a `text` LiveEvent into the reply's `display` and keeps only the
  `▸` parts of each tail line for the collapsed steps. `text` stays the turn's final result — don't
  merge progress prose into it, or chatTurns/save caps truncate the answer away.
- **One bubble per agent message (#620, proseOnly only)**: each `onText` first seals the current
  segment iff one is unsealed (`buf.length > last seal`), so the previous message is final and the
  newest stays the unsealed tail that `onTurnComplete`'s footer joins. Never push a seal equal to
  the last one. `s.sent` (text last delivered to `msgId`) lets the seal/rollover branches skip an
  edit whose text is unchanged. The 1900-char rollover is still the only split; stream mode
  (unset `proseOnly`) never seals on text.
- **Chatops opening prompt**: the proposal card is the only place a live prompt is
  shown (a Discord `/live-session` prompt is never its own message), and Start/Cancel replace that
  card. So `liveSessionResultCard` carries `prompt` (fresh sessions; `shownPrompt` in `bot.ts`), and
  `startLiveSessionAction` appends the prompt to history as a `speakerLine` user turn before the
  first `[live session]` result — like `steerLive`. Resumes have no prompt and save none.
