# project — Home's and the owner DMs' model history on the main log (#997, #998)

Part of the one-conversation epic (#995). **Dark until the cutover marker** (`memory_meta` key
`mainConversationCutoverAt`, `mainCutover()`; written by #999 with the fold of the old histories — see Cutover below).
Without it every path below is skipped and Home runs on its transcript (#975).

> **Since #1891 the core does all of this.** Home's and a linked chat's rows are a core-owned room's ([project-chat-rooms](project-chat-rooms.md)):
> the shell sends no delta, saves no turns, pulls no rows and holds no cursor. `chatThreadSave`, `chatMainSince` and
> `chatBoundSince` are gone; `room-ingest.ts` pulls and `room-adapters.ts` builds the delta. The keys and rules below still hold.

- **Log:** `chatops_turns` under `MAIN_CONVERSATION_ID` ("main"), the same `ConversationStore` the
  bots use (cross-process safe since #996). Bounded **before** each desktop turn with the desktop budget
  (`compactHistory`: >60 turns or >200 KB → summary + 20-turn tail), the summary swapped into the log
  by `replaceOldest` (CAS) — a turn-count-only pass after the reply let large posts overflow the
  model's context. The log's leading summary row (`formatSummaryBlock` prefix) rides as the
  *previous* summary and is replaced with the turns — as a turn it was clipped to 2,000 chars. No renderer `summary` item for Home on the log.
- **Who is "main":** the host decides — the chat (mount) pinned to `HOME_THREAD_ID` while the marker
  exists (`threads.isMain`).
- **Keys = dedupe:** every desktop turn rides with a `turn_key` (`desktop:<key>`): a user turn or reply
  by its item id, a card by `id:<record line>` (each state one more line). The host appends Bean's
  own turn (`desktop:<turnId>`) and reply (`desktop:<turnId>:reply`) after `converse()`; the room's
  reply row has that id, so naming it again adds nothing.
- **Failed turns (#1421):** a turn with `error` (not `stopped`) logs no reply and mirrors none. A clean
  failure (no `ConverseResult.actionsRan`) logs nothing of the turn — not its user line, not its
  `<turnId>:quote` (held out of `appendDelta`, added to this turn's in-memory history only) — so a retry
  with a fresh turn id logs the question once. With `actionsRan` the user line stays (the side effect's
  cause). A `:quote` delta entry never mirrors alone.
  The shell (#1422) shows it as an error row (status `retry`, never history or saved): Try again drops
  the failed user item and resends under a fresh turn id; Edit & resend (action ran / IPC failed) only refills.
  Wire: `CONTRACT_VERSION` 8 — a v7 core never says `actionsRan`, so Try again could repeat an action.
- **Flush:** the core logs what the saved row gained once the chat is quiet (`room-ingest.ts` `log`), so card outcomes and live
  finals land without a next model turn. Posts never ride: the drain (`drainHomePosts(…, { mainLog })`) appends each in the save's
  transaction as `post:<id>` — only posts that save takes, so a replay after compaction can't re-add one.
- **Gap marker:** host-side from the log's newest `created_at`, read before the delta lands;
  `req.gap` is ignored on the log.
- **Item ids** (`newId`) carry a per-load random segment: keys live in the log for good, so a reopened
  chat's ids must never repeat an earlier load's.
- **Continue in Discord** is refused for the main conversation (ipc.ts; the button is disabled) — use a
  task chat. A pre-cutover `continued` pointer is dropped when Home restores on the log.

## Owner DMs (#998)

- **Gate:** `historyId()` in `chatops/bot.ts` — marker present (`deps.mainLog.cutover()`, wired in
  `sharedBotDeps`) **and** the conversation's catalog row is a `dm` whose owner `roleOf` still calls the
  owner (Teams `29:`/AAD aliases through roleOf). In `onMessage` the speaker must also be the owner in a
  `direct` message, checked before the history read. Fail closed: no catalog/row/marker, a member's DM, a
  channel, a changed owner → the real id. Only history maps; cards, runs, reminders, live bindings and
  catalog rows keep the real DM id. Appends carry `surface` (discord/teams).
- **Bounded before each turn** with the desktop budget (core `boundMainLog`, shared with the host) —
  never `maybeCompact`, which clips the log's summary row like a turn.
- **No implicit delegate resume:** owner-DM delegates neither read nor write `thread_sessions`; a
  card always starts fresh. The resumes are the task grant's cardless continuation (#1114, keyed
  by the real DM id, never `main` — [convention-delegate-task-grant](convention-delegate-task-grant.md))
  and the finished card's Continue live (`delegate_runs`). A bound live session doesn't
  reopen from text either: bare `continue` is a Bean turn, `/continue` posts the resume confirm card
  (`proposeResumeLive`) for the session last bound there — Start is the tap.
- `/new` in the owner DM answers a fixed line naming the persona, no reset. Desk sends to a `dm` row
  are refused `main-conversation`.
- **Outbox:** `appendDelivery` (core) maps a delivery only when it provably went to the owner's 1:1
  (Discord: no `userId` or the owner's, or a named destination that is the owner's DM channel; Teams: `ownerDmRefs` on the ref), under the existing
  `context` rule, keyed `delivery:<outbox id>` so a Teams fan-out to several owner DMs appends once. A Home post's phone copy
  (#1067, `OutboxMessage.mainTurnKey`) is keyed `post:<id>` instead, so it and the drain dedupe.

- **Cross-DM mirror (#1188):** the owner's exchange in one DM is copied into the other bot's owner DM
  via the bot dep `onOwnerExchange(said, reply)` — fired only for an owner `direct` turn whose `hid` is
  `main` (so every `historyId` fail-closed case mirrors nothing), paired from the invocation's own
  `msg.text` / `reply`, never re-read from the shared log. `sharedBotDeps` enqueues it to the *other*
  transport only when `sinkRecipients` reaches it: `quoteBlock("📱 You, on Discord|Teams", said)` + reply,
  `mirror: true`, no `channel` (that bot resolves its own owner) and no `context` (the log already
  holds the turn). The receiving bot never takes a turn on it: Discord ignores its own messages, a
  Teams proactive send has no inbound activity. Not mirrored: ambient / replied-to blocks, the away
  reminder, live-session output, the `/new` line; images → "🖼 image (in Discord|Teams)". A delegate's
  settled message on its end (`outcomeTurn`'s final post, done or failed) goes over too, as
  `onOwnerExchange("", text)` → `> 📱 **Task result, on …**` + the text. **Known v1 misses:** cards
  themselves (a bare `CARD_LEAD` lead-in sends only the owner's words; the model's own lead-in goes
  over as the reply) and a chat-target run's follow-up reply. A failed enqueue is logged, never retried (no spool, like the Home mirror).

## Cutover (#999)

- **Who/when:** core `runMainCutover`, called by the host each time it takes the scheduler lease
  (`startScheduler`) — the holder has the API key in remote setups. Marker present → no-op.
- **Fold:** Home's latest renderer `summary` (as the previous summary) + its user/reply/post items and
  card records (`cardRecord`, a loose copy of the renderer's `cardItemRecord`) after it, and every live owner `dm` catalog row's turns (configured owner, `owner_alt_id`
  too), interleaved by time — undated Home items first in saved order. Summarized in ≤ 200 KB calls.
- **Commit:** one `BEGIN IMMEDIATE`: re-read the sources, and only if byte-identical to the fold's read,
  archive each owner DM's turns (`archiveTurns`, the `/new` archive form, dated at the cutover so a
  long-quiet DM's archive isn't pruned on the next listing), write the summary as the
  log's first turn and the marker. A source written mid-fold → `changed`, nothing written; a failed
  summary call throws. Either way the **next boot** retries — no in-process retry.
- **Home mid-turn = defer:** the commit is skipped (`changed`) while Home has a turn in flight; under an open, quiet Home it
  lands and counts the folded rows as logged. The next boot retries. Known gap: an owner-DM
  turn in flight at the commit appends to its legacy id (deferred P2).
- **Status entry:** the marker's value is the cutover time; #1000 renders it once.
- **Sidebar:** after the marker `listChatopsConversations` leaves out live owner-`dm` rows; their
  pre-cutover history lists as an archive (pruned like `/new` archives, 90 days).

## Desktop shows the owner's DM exchanges (#1000)

- **Read:** core `mainSince(file, cursor)` — `discord`/`teams` entries past the cursor only (never
  `desktop`, posts or summaries: no surface), mapped by the shared `mapSyncedTurn` (moved from the app to
  core `chatops/transcript.ts`). Seqs only grow, so `newest - cursor > rows past it` = compaction took
  some → `trimmed` → the shell's existing trim notice. Capped at 200 rows per pull.
- **Host:** Home's room pulls (`room-ingest.ts`), open or not. The cutover line (persona's name) rides the
  first pull with a DM or summary past the cursor and no DM at or before it — desktop turns moving the
  cursor first don't cost it; a fresh install gets none until its first DM. The room dedupes it by text.
  Rows are counted in SQL and only the newest 200 DM bodies read.
- **Cursor:** `memory_meta` (`mainConversationHomeCursor`), moved in the same transaction that saves the rows. `dm` items dedupe by `seq`.
- **Ping:** a bot's `saved` for `MAIN_CONVERSATION_ID` is swallowed by the host (not a sidebar row) and makes Home's room pull,
  with nobody viewing it too. A shell sees the rows as an ordinary room delta, over SSH as well.
- `dm` items are inert (Reply, and reactions on Bean's rows — #1309), labelled "via Discord/Teams", never in `chatTurns`/`keyedTurns`
  (so not in the delta or memory), no unread mark.

## Bound logs (#1575)

A Discord thread bound to a desktop chat ([project-conversation-bindings](project-conversation-bindings.md))
shares these functions under its own id instead of `main`:

- **Pull:** `mainSince(file, cursor, ref)` (`BoundRef`): ascending pages of ≤200 scanned rows, `cursor` = the
  last scanned, `hasMore`. Leaves out `desktop:`/`post:` keyed rows and summaries; `live:` rows are agent rows
  with their `turnKey` (the room dedupes them); anything else — NULL-surface legacy rows too — is Discord's,
  through `mapSyncedTurn` (`ref.ownerName`/`liveCli`). No cutover line. A cursor past the newest seq
  (`/new` restarted `seq`) → `reset: true`; the caller resets its dedupe and moves to a new binding
  generation — `setCursor` never goes back.
- **One compactor:** `boundMainLog(…, conversationId)` before every bot turn on a bound conversation
  (`isBound` in `bot.ts`) and after a delivery (`appendDelivery`'s `bound`) — never `maybeCompact` too,
  which clips the summary row like a turn.
- **Surface:** the Discord server's store tags its rows `discord` (`defaultSurface`); summaries stay NULL.
- **`/new`:** `clear` tombstones the binding (`endBinding(…, "reset", archiveId)`) in its transaction and
  returns `{ archivedId?, unbound? }`.
- **Compacted keys (#1590):** `replaceOldest` copies the summarized rows' `turn_key`s into
  `chatops_compacted_keys`; `insertTurn`/`hasTurn` count them as present (so a re-sent delta after a lost
  ack doesn't append again — Home too); `clear` drops them.

### Host side of bound logs (#1576)

- **`threads.logOf(mountKey)`** → `{ kind: "home" }` | `{ kind: "bound", binding, ref, scopeId?, ownerChanged? }` | undefined.
  `isMain` stays the gate for Home-only behavior (posts, cutover, DM mirror, reply reactions). Every bound op
  and pull re-reads the binding and re-checks the catalog row's and the binding's owner against the configured Discord
  owner (`chatopsOwnerSync`); a mismatch = `ownerChanged`: the op behaves as unbound, `chatThreadGet` reports
  `delivery.state: "owner-changed"`.
- **Turns:** a bound chat resolves the log before recall and loads `loadMemories(db, null, { source: "discord:<scopeId>" })`
  (shared only without a scope), `pinOwnerMemories: false`. Only `req.bindingGeneration` = the current one runs on
  the thread's log (same keyed flow as Home under the thread's id: delta, `boundMainLog`, `desktop:` keys,
  #1421 failed-turn rules); stale/missing → the chat's own history, `result.unbound`. No DM mirror. A generation
  with no active binding behind it (`/new` tombstoned it) is stale too and keeps the channel-safe recall. The
  binding is re-read right before each synchronous log write — after the loaders (else the turn runs unbound, no
  delta) and after every post-model await (else the exchange stays out): a `/new` mid-turn never lands in the reset log.
- **Pull and cursor (#1891):** the chat's room pulls `boundSince` pages while it is open and commits rows and cursor (`setCursor`, forward
  only) together; the generation is re-checked in that transaction, and a changed owner reads nothing.
- **Ping:** `routeSynced` — a bot's `saved` for a Discord conversation still emits the sidebar `synced` event and
  has the room bound to it pull.
- `delivery` is `ok`/`owner-changed`, or `unreachable` after a bot reports a failed thread mirror (#1578, see
  [convention-mirror-quote-block](convention-mirror-quote-block.md)); `offline`/`waiting` arrive with later stories.
- Wire: `CONTRACT_VERSION` 10 — the epic's only bump; later stories add ops or optional fields only.

### Rows of bound logs (#1577)

- Rows are `dm` items with `gen` (dedupe = `gen` + `seq`; a `reset` shows the trim notice and switches `dedupe`
  to `<generation>~<token>`), `name` for a non-owner speaker, `turnKey` for `live:` rows (deduped against held
  keys — a dm row's, or a reply / end row's own `turnKey`, #1583). A desk session's `live:` row maps to its CLI from the
  `[Name] ` prefix; a `live:*:end` row is a status row. Bound `dm` rows (with `gen`, not status) are agent catch-up
  material: `agentDelta`/`handoffItems` include them, bar that agent's own finals. They take no reactions — `main:<seq>` names Home's log.

