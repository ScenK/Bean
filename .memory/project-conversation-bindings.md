# Conversation bindings (desk chat ↔ Discord thread)

Epic #1573 (story #1574). `bean.db` `conversation_bindings` links one desktop chat (`desktop_id`, PK)
to one owner Discord thread (`surface`, `conversation_id`); API in `core/src/conversation-bindings.ts`.

- **Ownership:** `owner_id` is always host/bot-resolved (config or catalog row), never taken from a
  request. `adoptBinding` re-checks the catalog row (owner, `kind = 'thread'`, `live_cli` set, not
  archived) inside `BEGIN IMMEDIATE` before creating the empty desktop chat + binding — and before
  returning an existing one, which goes only to the owner it was bound for (a rotation returns
  undefined to both the old and the new owner).
- **Generations:** each bind gets a fresh UUID `generation`; `setCursor` (monotonic) and
  `removeBinding` name it, so a writer holding a stale bind is a no-op.
- **Tombstones:** `endBinding` sets `ended` (`reset`/`unlinked`, + optional `archive_id`) instead of
  deleting; the row stays until the desk materializes it. Only rows with `ended IS NULL` are unique per
  conversation (partial index `conversation_bindings_active`), so a tombstone never blocks a new bind.
  `insertBinding` replaces this desktop's own tombstone and throws on any other conflict.
- **Lifecycle:** `deleteDesktopChat` and the `listDesktopChats` retention prune delete the binding
  row with its chat in one `BEGIN IMMEDIATE` (so neither may be called inside another transaction);
  the sidebar confirms a linked row's delete (listing `linkedTo`), the prune is silent. The thread stays.
- **Leaving a link (#1580):** Unlink (`chatUnbind`, generation-checked `unlinkBinding`) and a thread
  `/new` (`clear` → `reset` tombstone + id-only `binding-ended` → host pings the holder mount) both end
  in the host's `claimEnded`: `materializeBinding` (the log's — or the reset's archive's — latest summary
  + a tail, ≤ the desk's 8000-char summary cap, **raw**: `compactHistory` wraps it) then `removeBinding`,
  so it's handed out once — only under the owner it was bound for (an owner change leaves a tombstone unread;
  Unlink under an owner change ends and deletes the binding without reading the thread, #1581). The desk stores it as its latest `summary` item (pulled `dm` rows are inert —
  without it the Discord side of the context is gone). The room takes it in `room-ingest.ts`
  (#1891), in one commit with the binding's removal: on Unlink, on the thread's `/new` ping, or when the chat next opens. Live sessions
  aren't touched on unlink: a chat holding them keeps them (#1582, see project-live-sessions.md). With none running,
  Unlink hands the chat's last session to the thread's Continue live (a `discord` receipt row, #1587).
- **Scope:** `chatops_conversations.scope_id` = a Discord thread's parent channel (`scopeOf`), the
  recall/permission scope. Every Discord catalog upsert passes it; an upsert without one keeps the
  stored value (`coalesce`). DMs store none.
- **Delivery (#1581):** `BoundView.delivery` / every bound pull's `delivery`: `owner-changed` (the chat keeps the
  chip, read-only, no bound ops, until Unlink; the pull answers it with no rows, not `unbound`) > `unreachable`
  (the bot's in-memory mirror report) > `offline` + `waiting` (bot not running; `countOutbox` of the thread's
  queued mirrors) > `ok`. A Discord bot start/stop pings every bound mount (`boundMounts`) to pull again.
- **Reconnect here (#1581):** a chat an older Continue left read-only (`continued` pointer) restores with
  `reconnectable` when the catalog row is the current owner's thread, not archived (an agent-mode one with `live_cli`
  too since #1589 — it lands bot-held or ended, below).
  `chatReconnect` re-reads the stored pointer (must name the same conversation), then core `reconnectBinding`
  binds with the cursor at the thread's `CARRIED_LEAD` row (0 if compaction folded it); the renderer acks every
  held turn and drops the pointer.
- **Bot-held session (#1589):** an adopted/reconnected thread whose session the Discord bot still runs (`liveIds`).
  Desk messages to that agent (and Stop / Esc Esc = `stop`) go through `roomLive {do: "botSteer"}` (with the link's `generation`, #1944) → `chat-sessions.liveBotSteer` → the bot's `desk-turn` with the
  binding's `generation` (re-checked after each await): refused `stale-generation` / `no-session`, never a Bean
  turn. Only the owner's plain typed words go — a `/skill` body, a note, a quote, images or a pending PDF's local
  path would be echoed in the thread, so they're refused (the PDF isn't taken; a generated body never refills). The desk shows them via the bound pull (no local row). Reconnect of an agent-mode pointer
  returns the thread's catalogued `session` (a Continue live row) and re-reads the synced listing. **Hand-over** (desk Continue live / Continue live here, or the owner's `/continue` in the
  thread → `bound-start` resume): host `release-live` → the bot refuses `busy` (a turn runs; `LiveSessionRegistry.busy`)
  / `resuming` / `no-record` / `stale-generation`, else `release()`s (stop + await exit) and only then copies the
  newest `delegate_runs` row as `desktop` (via its per-surface `recordDelegateRun`), so the host's strict resume
  accepts it and the bot's never does again. Host `bot-held.ts`: one in-flight hand-over per thread (concurrent asks
  share it); a lost ack re-reads the newest row (desktop = it went through). Bot exited/ended → no release: the
  #1588 `boundRun` resume, pill "<CLI> · ended · Continue live".
