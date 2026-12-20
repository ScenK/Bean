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
  row with its chat in one `BEGIN IMMEDIATE` (so neither may be called inside another transaction).
- **Scope:** `chatops_conversations.scope_id` = a Discord thread's parent channel (`scopeOf`), the
  recall/permission scope. Every Discord catalog upsert passes it; an upsert without one keeps the
  stored value (`coalesce`). DMs store none.
