# Notes — persist a talk, pick it back up

Notes are the deliberate counterpart to memory: **explicit, visible, inert**. Memory is
extracted automatically and silently injected into every prompt; a note is only created via
a user-confirmed card and does nothing until the user clicks "Continue in chat". Keep that
split — never auto-save notes, never inject unlinked notes into prompts.

Mechanics (v1, mockup `Notes.dc.html` in the Claude Design project):

- Storage: `~/.bean/bean.db` (SQLite, `core/src/db.ts` + `core/src/note-store.ts`) — a `notes`
  table (slug/title/body/project/updated/version/source) plus `notes_search` (FTS5 over
  CJK-bigrammed text, maintained by note-store — not triggers; backs `searchNotes()`/`retrieve_note`;
  see safety-notes-fts-dropped.md) and `notes_history` (prior versions, replacing the old
  `notes/.history/<slug>.v<n>.md` files). Migrated once from the legacy `notes/*.md` +
  `.history/*.md` files on first `openDb()` call (see project-bean-memory.md). "Open questions"
  count = unchecked `- [ ]` boxes in the body, computed at read time — a convention prompted via
  the `propose_note` tool description, not a schema.
- Search: `retrieveNoteTool` takes a `searchNotes(query)` fn (not a `loadNotesFn`) — an FTS5
  `MATCH` over title+body built by `ftsMatchQuery()` (`fts-text.ts`) as an OR of per-term prefix
  queries (`"word"*`, CJK runs as bigrams), ranked by `bm25()`. Preserves the old JS word-match's "any shared word surfaces the note, not a
  whole-phrase match" contract; the one behavior narrowing is prefix-only matching (old
  `.includes()` could match mid-word, e.g. "map" inside "roadmap" — FTS5 prefix can't).
- List and open by asking (#1659): `list_notes` (`listNotesTool`) lists live notes newest-updated first (its own order;
  `loadNotes` puts stars first), 15 by default and 25 at most, "Showing N of M", titles without text. Offered only where
  `search_chats` is (see convention-action-tools.md). `retrieve_note({ title })` opens a note by exact title wherever
  `retrieve_note` is offered. Titles aren't unique: when several match it opens none, returns their updated dates (with
  times if the dates tie) and takes the chosen one back as `updated`. It never falls back to another note.
- Created date (#1659): no column. `loadNotes` derives `Note.created` = version 1's `updated` (the row itself at v1,
  else its v1 `notes_history` row); missing history or an undated import leaves it out, and so does the Notes panel header.
- Chat → note: `propose_note` is a **confirm-first** proposal tool (like `propose_run`, not
  an action tool) — `ConverseResult.proposedNote` → `NoteCard` in chat → `bean:save-note`.
  The composer's 📝 button just sends an explicit "save this as a note" message.
- Note → chat: "Continue in chat" reuses the chatPrompt store with a `noteSlug`; the chat
  window then holds a `LinkedNote` (header chip). A linked chat's `propose_note` carries the
  slug, so Save **updates in place** (version bump; prior row copied into `notes_history` —
  updates are never destructive, `saveNote`'s `BEGIN IMMEDIATE` transaction makes the read-then-
  write atomic against a concurrent save of the same slug). "Save as new" / chip ✕ opt out.
- Where a pushed prompt lands (`ChatWindow.runPushedPrompt`): "Continue in chat" (and every
  other `runInChat` — Plan, a run's Ask Bean) never joins the conversation on screen — a used chat leaves
  for a new one; only an empty one takes it. "Add to current chat" (`here`) uses the chat on screen
  and goes to **whoever it's talking to**: the live agent in agent mode (the note body appended to
  the ask, framed by `linkedNoteData` — agents never see `linkedNote`), else Bean. Non-`here`
  prompts were confirmed for Bean, so they always go to Bean. A synced (Discord/Teams) view or a
  chat continued in Discord (read-only) isn't "current": `here` falls back to the new-chat rule. A
  staged PDF makes a chat non-empty (it would ride along). main both stores and pushes the payload;
  the renderer runs only what `getPendingChatPrompt` (consume-on-get) hands it, on pull and on push
  alike — running the pushed copy directly replayed it at the window's next open.
- Update a note Bean read (#1427, epic #1426): behind `converse()`'s `noteUpdateAvailable` (off =
  retrieve_note output and propose_note spec unchanged), retrieve_note appends an `updateRef` for its
  top match, issued through the ActionTool `ctx.noteRef` and held in a per-`converse()`-call map
  (random, never the slug — another turn's ref is unknown). `propose_note({ updateRef })` →
  `ProposedNote` with `slug`, `baseVersion`, `originalTitle`, `added`/`removed` (`noteLineDiff`, blank lines dropped first, LCS capped at 4M cells then line counts,
  pure `note-diff.ts`, subpath `@bean/core/note-diff` for the renderer). Save with
  `expectedVersion: baseVersion` → `saveNote` throws `NoteChangedError` on a stale version; linked-note
  and manual saves send none and stay last-writer-wins (#303).
  Desktop (#1428): host chat turns opt in for local windows only (`clientId >= 0`; a remote shell has
  no saveNote). The host notes handler copies `expectedVersion` explicitly (it copies known fields
  only). Saving an update refreshes the linked chip only when the chat was already linked to that
  note — never links Home or an unlinked task chat; a stale refusal shows a redraft hint, no link change.
  Chatops (#1429): turns with the `notes` capability (owner only) opt in. The card gets
  `change` (target, versions, `noteChangeRows` in `cards-api.ts`) and shows only the diff, never the
  body, saying when rows were cut; Teams renders rows as RichTextBlock (no markdown, so "- x" isn't a
  bullet). Save sends `expectedVersion`; `NoteChangedError` → reply + "stale" result card.
- Images (#182): bytes live in `bean.db`'s `note_images` table as raw BLOBs (`core/note-images.ts`);
  a body references one as `![alt](bean-image:<uuid>)`, and the renderer swaps refs for `data:`
  URLs (`renderer/shared/note-images.ts`) *before* Markdown — DOMPurify is never loosened.
  `saveNoteImage` sniffs magic bytes (png/jpeg/webp only, 10 MB) and is the one ingest gate
  (editor paste/drop via byte-only `bean:save-note-image`, desktop/chatops chat images on note
  Save, `generate_image`'s embed hint). Refs from chat are appended by code, never model-written.
  Chatops holds a per-conversation recent-images slot + pending-note images in
  `NoteProposalStore` (10 min, 64 MB global, oldest evicted). Rows are never auto-deleted
  (history may reference them) — ceiling: orphans from cancelled drafts/unused generations.
- Deliberately cut: "source conversation" link (no transcript persistence exists), history
  browser UI (files are kept, no viewer), open-question badge on the avatar tile.
