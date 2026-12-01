# Per-speaker memory: private facts plus a household pool (#281)

`memories.subject_id` (nullable, added via [convention-bean-db-column-additions](convention-bean-db-column-additions.md))
is who a fact is private to; NULL = household-shared (every pre-#281 row, pre-#1215 desktop saves,
Persona adds, "for everyone"). **The owner is `OWNER_SUBJECT = "bean:owner"` (#1215)**: new desktop
saves (auto + explicit) and the owner's DM saves (episodes, private explicit, live steering in a DM)
store it, never a platform id, so no chatops speaker can carry it; legacy owner rows keep their
platform id in place. A member's private row is their authenticated `msg.fromId`. Chatops DM auto-capture (#462)
is always private to the speaker; channel capture (#463) is always shared, written as a sentence
that names who said or agreed to what (legacy rows are `Name: fact`), and recalled only in its own
conversation and on the owner's surfaces ([project-episode-memory](project-episode-memory.md)). The owner's live-session steering follows where it was typed (#861):
DM → private, channel/thread → shared (uncategorized, under that channel's `memory off` and caps),
so a provisional answer typed where everyone reads it is reviewed by dream like any shared row. The platform id gates capture (role); the name is only a label.

- **Recall is filtered in SQL before ranking** — `loadMemories(file, subject, scope)`: absent = all
  rows (Persona's admin list only — its `Others` section), `null` = shared only (channels and
  routine runs, via core's `routine-wiring.ts`), an id = shared + that
  speaker's (their DMs). `scope` decides channel-captured rows (`source_id` set): `{ source }` =
  that conversation's, `{ allSources }` = all (owner DM, routines, dream), neither = none. A scoped
  read also drops expired rows. Never rank first and filter after: the top-K cut would leak or starve.
  Chime-ins (`chatops/chatter.ts`) load `null` too, re-filter `subjectId` defensively, and strip
  `projectPath` — nobody addressed Bean there, so the recall is for whoever reads the channel.
- **The owner is one subject across surfaces** (#647, #1215) — `ownerSubjectIds(dbFile, dir)` (`chatops/catalog.ts`):
  always `OWNER_SUBJECT`, plus each `discord.json`/`teams.json` `ownerId` and the catalog `owner_id` whose `owner_alt_id` is that id
  (Teams: AAD config vs the `29:` id rows carry). The owner's DM recalls and dedupes with
  `loadMemories(file, [fromId, OWNER_SUBJECT, ...ownerIds])`; members keep their own id. **Desktop chat and
  desktop extraction read `loadMemories(file, ownerIds, { allSources: true })`** — a member's private
  DM row never reaches a desktop prompt (it stays in Persona's `Others`). A missing config adds no
  platform id — never fall back to all rows. Desktop passes the same ids as `ownerIds` so owner rows render
  "about the user" and other private rows "a member" (chatops never passes it: there the speaker labels).
  Explicit `remember` dedupes across all of them (`makeMemoryTools` `dedupeSubjectIds`).
- **Write scope** — `saveScope(typed, direct)` in `memory/tools.ts`: DM → private, channel →
  shared; "just for me" / "for everyone" override. The id is `msg.fromId` only (never a name).
- **Delete** — `deleteMemories(file, ids, subject)`: non-owners pass their own id and the SQL
  `AND subject_id = ?` means they can drop only their own private rows (not shared, not another
  member's); the owner passes nothing. Both the `forget_memory` tool and the Forget card go
  through it — keep the check in SQL, not in the caller's id list.
- **Share** (#354) — `shareMemory(file, id, actor)`: `UPDATE … SET subject_id = NULL WHERE id = ?
  AND subject_id IN (actor…)`, so only the row's author can share it — **the owner included** (no bypass
  over a member's row; forgetting is where the owner has power). The bot passes
  `[OWNER_SUBJECT, fromId, fromAltId]` only when `roleOf` says owner, a member just `[fromId]`. Text, project and `created_at` stay, so the recall
  date still reflects when it was said. Once shared, only the owner can forget it.
- **Dream never merges across `Name:` prefixes** (legacy rows) (`planDream`, `speakerPrefix`; capture caps the label to the same 40 chars via `speakerLabel`): a merge's members and its merged
  text must share one prefix (none = the owner's), so one speaker's fact never absorbs another's.
- **Dream never sees a member's private rows** (#1215): `maybeDream` gets `ownerIds` and consolidates
  shared, `OWNER_SUBJECT` and each legacy owner id as **separate pools** (own model calls; `planDream`
  also refuses a cross-subject merge); `countMemoriesSince` counts shared + owner ids. `memories_history.subject_id`
  carries each before/after image so undo restores it private; apply aborts if a touched row's
  `subject_id`/`source_id` changed (a share mid-run). Triggered by desktop saves (`createHost`) and chatops DM episodes (`bot-deps`).
- **Recall is dated** (#352): `memoriesBlock()` suffixes every line with `(saved YYYY-MM-DD HH:MM UTC)`
  from `createdAt` (`(saved unknown)` if it doesn't parse), and both the default header and
  `ROUTINE_MEMORY_HEADER` carry `MEMORY_CONFLICT_CLAUSE` (later-saved wins). It rides its own
  user-role message after history — never in any system message (safety-saved-text-never-system.md).
- **Daily digest** (#859, host `memory-digest.ts`): owner-only DM on every running bot under the
  scheduler lease, rows from `memoriesSavedBetween(…, ownerIds)` (SQL: shared + owner ids, never a
  member's). Not a routine on purpose — never in run records, chat history (`context: false`, no
  `displayBody`) or logs. `lastDigestAt` (memory_meta) advances only after an enqueue, and stays
  put with no bot running so the rows wait for one.
