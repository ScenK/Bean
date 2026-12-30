# Desktop chat history (save + restore)

Every non-incognito desktop chat is written through to `bean.db`'s `desktop_chats` (core
`desktop-chats.ts`, 90-day prune inside `listDesktopChats`). Epic #501; this entry covers the save/restore
slice.

**Starred threads (#752).** `desktop_chats.starred` exempts a thread from the prune (so does being Home, #976). `starDesktopChat` never
inserts and leaves `updated_at` alone — except unstarring a *starred* thread already past the cutoff resets
`updated_at` to `now` (same `<` and `now` as the prune), else the next listing would delete it on the spot.
The save upsert never lists `starred`, so saves keep it; `withSaveAck` carries it over from the old row.
**Sidebar (#753):** starred desktop rows are pulled out before `groupThreads` into a never-folded
"Starred" group on top (`sidebarGroups`; synced rows never), so they don't use date-group day slots. A
starred row has no ✕ (renderer only — no main-side delete guard). ★ is `chatThreadStar` (chat window
only, UUID id, real boolean; no holder check — the open chat may star its own thread); the renderer
patches only the existing entry with the returned `updatedAt` (undefined = gone → drop the row). Group
fragments are keyed, but a row changing group still remounts, so the sidebar refocuses the row's ★
(or the Earlier fold) after each toggle.

**Titles are insert-only (#761).** The save upsert never updates `title` (the open chat re-sends its
in-memory title on every save) and returns the stored one, which the save ack carries — so `withSaveAck`
shows a rename, not the renderer's stale copy. `renameDesktopChat` (`chatThreadRename`, chat window only,
UUID id, no holder check — like ★) is the only later writer: one line, trimmed, capped, never empty,
never inserts, leaves `updated_at`/`starred` alone. If an auto-titler is ever added it needs a real lock
flag, not this convention.
**Sidebar rename (#762):** ✎ / F2 on a desktop row (never synced) swaps the open button for an input;
drafts live in sidebar state keyed by thread id (a save ack mid-edit keeps them). Enter/blur save
(empty or unchanged = cancel; a ref stops Enter's later blur saving twice; a detached input's blur is
ignored), Escape cancels **and `preventDefault()`s** so the overlay sidebar stays open. `renameThread`
(ChatWindow) patches the row like ★ and calls the holding mount's `renamed()` — `threadRef.title` is
what Continue in Discord proposes, and nothing else refreshes it until a restore.

**Groups of starred chats (#763).** `desktop_chats.group_name` (NULL = ungrouped) — only starred rows
have one. `groupDesktopChats(ids, name)` is one `UPDATE`: a name stars **and** groups (so grouping an
unstarred row stars it), `null` ungroups and keeps the star; missing ids are skipped, never inserts,
`updated_at` untouched. Unstarring (`starDesktopChat`) clears the group, so re-starring lands ungrouped.
`renameDesktopChatGroup(from, to)` moves every member; onto an existing name they merge (no separate
merge op). Group and title names share `desktopChatName` (one line, trimmed, capped at
`DESKTOP_CHAT_TITLE_MAX`, never empty); identity is the exact, case-sensitive cleaned string — there's
no groups table, a group exists while a row names it. The save upsert never lists `group_name`, and
`withSaveAck` spreads the old row under the ack so any listing field survives a save. IPC:
`chatThreadGroup` (1–100 unique UUIDs, name or `null`) / `chatThreadGroupRename`, chat window only,
no holder check (like ★/rename).
**Sidebar groups (#764).** `sidebarGroups` returns typed sections (`kind` starred/group/date/earlier,
`key` kind-prefixed — `group:<name>`, `date:<label>` — so a group named "Earlier"/"Today"/"Starred" is
just a group; never special-case by label). Starred = ungrouped starred rows, then groups A→Z until hand-ordered (header
count = all starred). A starred row's Group control is a transparent native `<select>` over a ⋯ glyph
(keyboard/VoiceOver for free; the `"\n"` value = New group…, can't be a cleaned name). Group fold state
is `localStorage` `bean.chat.foldedGroups` (names); a rename moves the entry **before** the IPC call
(the prune effect, which runs on every list change once loaded, would drop `from` first), onto an
existing group the target's state wins (`foldedAfterRename`); fold writes are updaters so a stale
effect closure can't undo them. The renderer patches rows with `cleanGroupName` (a copy of core's
cleaning; `GROUP_NAME_MAX` is pinned to `DESKTOP_CHAT_TITLE_MAX` by a test) since group IPC returns
ids only; an asked-for id not returned is dropped. Inline edits share one draft map keyed
`title:<id>` / `group:<id>` / `header:<name>`; focus after a move goes to the row's Group control or,
folded away, its section header (`data-section`).

**Group colours (#765).** Each named group renders inside a `.bean-chat-sidebar-set` wrapper (header +
visible rows) whose `--bean-group-color` (inline style → `var(--bean-group-N)`) fills the header and
draws the wrapper's left border as the line; the wrapper is unpositioned on purpose so rows' `offsetTop`
(the FLIP animation) keeps the same reference across sections. `groupColors` is a pure name hash, bumped
when it equals the group above — nothing stored, so a rename can change a colour.

**Drag between groups (#766).** Starred rows are `draggable` (not mid-edit) with only
`application/x-bean-chat` set — no `text/plain`, so the composer's default drop pastes nothing. The
Starred header (ungroup), group headers (move) and starred rows (that place in the row's section) accept
it, via the existing `chatThreadGroup`. The highlight (header outline or insertion line) is the only drag state and never commits anything; it clears on drop, dragleave, the
row's dragend, document-level capture `dragend`/`drop` (a save ack can remount the source row and lose
its dragend), and an 800ms no-dragover watchdog ([[safety-drag-mode-needs-watchdog]]).

**Hand-dragged order.** Starred only, renderer only, per machine: `localStorage` `bean.chat.starredOrder`,
one flat list of `placeKey`s — `<thread id> <group>` for a chat in its section, ` <group>` for the group
itself (group headers drag with `application/x-bean-chat-group`). The section is in the key on purpose: a
chat that moves by any path (menu, unstar, merge, another shell) just stops matching, with nothing to
clean up. A drop pins the whole list it lands in (`reorder`); lists never dragged stay newest first / A→Z,
and keys not in the order sort **above** the pinned ones, so a newcomer shows on top. Stale keys are kept:
the list also changes with the selected core, so pruning against it would lose the other core's order.
Known limits: group names (order and folds) aren't scoped per core, so two cores with a same-named group
share them; a drop into another group whose reply lands after the sidebar was closed keeps the move, not
the place.

**Multi-select into a group (#767).** The head's Select toggles select mode: each desktop row becomes one
native `<label>` (checkbox + title, no row controls, not draggable, no F2), synced rows unchanged, and a
form bar (count, name input with a `<datalist>` of groups, Group, Cancel) replaces New chat. The
selection is a `Set` of thread ids; only ids still in `threads` count, so deleted/pruned rows drop out
on their own. A selection started by ⌘-clicking another row includes the open chat (its row already looks
selected); ⌘-click it to drop it. Group sends one `chatThreadGroup(ids, name)` (stars too); over `GROUP_SELECT_MAX` (100,
the host's cap) is refused in the bar. `onGroup` settles with the error message (else undefined), so a
failure keeps the mode, selection and name. Escape: the name input's moves focus to Cancel, then the
nav's leaves the mode — both default-prevented so the overlay stays.

**Normalizer — core `chat-transcript.ts` (`@bean/core/chat-transcript`), node-free, runs on every save and again on
restore.** Never mutates. Drops `working` items, `reply.session`/`tail`/`streaming` (a streaming reply
gets the "— turn interrupted" footer), delegate `taskId`/`tail`, status `exiting`, and every image data
URL (user/reply images → `[image attached]` appended to the text once; note-card images dropped). Pending
proposal/delegate/note/skill/todo/offer cards become `expired`, starting/running delegates
`interrupted`, memory rows `kept` (no Undo); a running sprout card with a `jobId` stays running and settles
from the thread's dispatch rows at restore (#921, [project-sprout-dispatches](project-sprout-dispatches.md)). Delegate and live-status **receipts are kept** — Continue
live resumes through the host's `findDelegateRun(…, "desktop")`, never through restored JSON. Each text is
capped at 20k chars, the list at 500 items (oldest dropped — except the latest rolling `summary` item, see
[project-desktop-chat-compaction](project-desktop-chat-compaction.md)), the JSON at 2 MB
(`DESKTOP_CHAT_MAX_BYTES`). User/reply items carry `at` (ISO, #977; kept only when it parses) and a user
item the core's gap `marker` it went out under. **Time dividers** (`timeDividers`): above an item `at`
3 h+ past the **newest** earlier `at` (a post lands later than its `at`), labelled with its absolute
local time; no calendar-day rule, untimed (older) items never fire one; each post in a batch counts
(later ones draw theirs inside the fold); `at` must be an ISO instant with a zone. A queued Bean turn
(loopbacks) starts from an effect after the previous turn settled — draining in `finally`
sent history without that turn's reply/marker; the chat stays busy until that hand-off,
so a new send can't overtake it. ChatPanel wraps each row (+ divider) in a `Fragment` keyed by item id —
unkeyed wrappers remount every kept row when a trim drops older ones. `restoreItems` remaps every id with the caller's `nextId` (`newId` in the window; a restored `item-3` would
collide with the new load's counter) and drops `source` from user turns, so restored turns are context
only for memory extraction. A restored done delegate has no `taskId`, so no event can loop it back.

**Types and limits live in core (#1877):** `@bean/core/chat-transcript` (node-free) owns `ChatItem` and its parts, the
routing helpers and the limits; host and app types extend its DTOs (`PlanStateEvent` = `PlanRunState` + ids), never the
reverse. `shared/chat-types.ts` re-exports it and keeps the browser-only helpers. No local file path goes in it (`QueuedMessage.pdf`
is name + size; the shell's `PinnedPdf` holds the path).

**Pure steps live there too (#1878):** the normalizer, restore and trim, `chat-transcript-validators.ts` (quotes, reactions,
image paths, report names) and `chat-transcript-cards.ts` (card, plan and delegate steps; `DelegateUpdate`/`PlanUpdate` are the
host pushes without the chat). Core never mints an item id: every helper that needs one takes a required `nextId`. The app's
`chat-thread.ts` and `chat-cards.ts` only default it to `newId` — import from them in the window, not from `chat-types.ts`'s re-export.
The barrel's `threadTitle` is chatops' async one; the transcript's is on the subpath only.

**One reducer (#1879):** `chat-transcript-reducer.ts`'s `reduceTranscript(state, action)` is pure: the caller mints ids and
times (an action adding several rows derives `id.1`, `id.2`, …), a duplicate or stale action returns the same state, IO comes
back as effects. `ChatSession`'s `dispatch` is its only caller and the only writer of the transcript (#1882;
`chat-session-cap.test.ts` fails on any other `setItems` or `itemsRef.current =`): it moves `itemsRef` at once, publishes that
same array and runs the effects once. `itemsRef` is therefore the truth, `items` its last render. New changes are actions.
**Live and plan steps (#1882):** `live` / `plan` actions; the pure pieces are core's `chat-transcript-live.ts` (`LiveUpdate` =
the host's `LiveEvent` without the chat). A live turn is two actions: `turnCommit` lands the reply (deduped by its `turnKey`),
then `cursor`, only for a completed turn. Leg phases, drafts and sessions stay in the window's refs,
and `shared()` reads them: a leg's acceptance changes the save without changing an item, so it calls `flushSoon()` (a no-op
action renders nothing). A plan push older than its
card (generation, or a plan id it moved on from) changes nothing.
**The ref moves at once:** read what must not see a change (a Bean turn's history, its gap, Home's delta) *before* dispatching it —
`sendMessage` dispatches `working` only after building the history, or the message would go out twice.
**Run results loop back as effects (#1881):** `delegate` / `sprout` steps return `delegateLoopback` / `sproutLoopback` only on the
move into a terminal state, so a replayed end sends nothing. The result turn's history therefore already shows its card settled.
A restore holds them (`dispatch`'s second argument) until its baseline is taken and its late rows are in.

**Guards while this moves to core (#1870, #1876).** Core's `__test__/chat-transcript.test.ts` golden freezes what the
save/restore functions make of every item kind and state: a refactor leaves the golden alone; only a deliberate
behavior change runs `-u`. A new kind or state goes in `fixtures/chat-transcript-items.ts` too.
`chat-session-cap.test.ts` caps `ChatSession.tsx`'s lines: lower it, never raise it. Status rows: `addStatus` = a
chat fact; `addLocalStatus` = a hint only this window needs (a refused tap or send), renderer-only from #1890.
`pdfAskAgain` must stay a chat fact: `restoredPdf` reads it back from the transcript.

**Chat mounts (#515) — `buildChatMounts` / `createChatSessions` (`@bean/host`, #804).** The host keys per-chat state by a **mount id** (a
renderer-made UUID per chat session, `chatAttach`/`chatRelease`), not by webContents id, so one window
can hold several chats. Every per-chat request (chat, thread save/get/pending, incognito, remember on
close, delegate start) carries the mount id as its trailing arg and is refused unless it's the chat
window and that mount is attached to it; the memory receipt and image progress pushes carry it back
(the renderer drops other mounts'). Release (or the window's `closed` → `releaseChatSender`) drops
the mount's thread pin/latch and memory state and cancels its delegates (`cancelMount`); a released
id is never re-attachable (release also `stopMount`s its live session). Live sessions are per chat (#517). A late memory receipt for a
released mount never lands in the chat now shown: the shell maps evicted mount → thread and holds it
until that thread is restored (then it's a live row with Undo, saved), or shows it at once if that
thread is already back on screen. Held per window lifetime only.

**Host — `buildChatThreadHandlers` (`host/src/chat.ts`).** Sender must be the chat window (`isChatSender`), the id
a UUID, the payload ≤ 2 MB, and one chat (mount) writes one thread (pinned by its first save or its
restore) that no other open chat may save, restore (`chatThreadGet`) or delete.
The **sticky unsavable latch** is per mount: incognito toggle-on sets it *before* deleting the row, every
write (the final close write too) re-checks it, and toggling incognito off never clears it. A fetched
thread that's gone (deleted/pruned) restores as `{ missing: true }` → empty chat + status row.

**Renderer — `ChatSession.tsx`.** Thread id on the first composer input (agent mode included). Saves at
most 1 s after a change (`THREAD_SAVE_MS`, max-wait, not reset), immediately on a Bean reply, a live
`turn`/`ended`, and a delegate's terminal event; writes are serialized and skipped when the normalized
snapshot is unchanged. **The restored snapshot is the baseline** — viewing a chat never writes, so it
never bumps `updated_at` or resets its prune clock. A save sends `touch` only when it adds conversation
(`conversationKeys`: a sent message or a finished, non-interrupted reply) over the last *landed* save —
computed inside the serialized chain; End/Stop rows and card states save with `touch: false` and keep
the row's sidebar spot (and prune clock). Absent `touch` = bump, for older shells. `closeNow` awaits a final save before
`allowChatClose`, and sends `rememberOnClose` only when something was typed since load. `saveThread`
resolves to whether the snapshot landed (never rejects) — the switch-away save needs the answer. The linked-note
chip returns only if the slug still exists; a restored chat opens in Bean mode.

**History sidebar + in-place switch (#505, #516, #517) — `ChatWindow.tsx` (shell), `ChatSidebar.tsx`.** The
shell owns the sidebar, CLI availability, the dropped URL, the window-close card, and every
`window.bean.on*` listener — the preload bridges can't unsubscribe, so they're registered once and
routed through the `sessions` registry (mount id → `ChatSessionApi`, set each render, deleted at
unmount): delegate/live events and memory/image pushes by their `mountId` tag (untagged = the shown
chat), Plan-popup prompts and notices to the shown chat. A pick or New chat never closes the window.
The chat left behind **stays mounted, hidden** (`ChatPanel hidden` → `[hidden]` CSS) while it has work
(`hasWork`: a Bean request in flight or queued, a delegate starting/running, a live session, or unsent
unsent draft — composer text, staged/reading images, an unsent PDF — in a saved, still-savable thread, or in the
one threadless chat holding the window's **draft slot** (#1197): an unsaved new chat's draft parks there on any
leave, `+ New task chat` shows a `Draft` badge + preview and goes back to it (target `draft`), and the slot frees
once its first save lands a sidebar row (or the mount goes). A second unsaved draft, or an off-the-record /
unsavable chat's, gets the Keep working / Leave & discard card — never an error row; a latest card still
`pending` is held only once its thread has a row (restored or a save landed; a failed first save keeps it
shown), #1402, and marks its sidebar row with the hollow "Awaiting your OK"
ring — eviction would expire it), so its
loopback runs there at once; otherwise it **evicts** — final save (a failed save keeps it mounted with
an error row), `rememberOnClose`, then the shell drops it and its unmount `chatRelease`s it (same IPC
pipe, so main sees remember first). A pick another mount already holds is just shown; otherwise it
mounts fresh and restores via `chatThreadGet`. Every switch `sweep`s the other hidden chats: an idle
one evicts itself (a failed save silently stays for the next switch; re-shown meanwhile = stays).
**Off-the-record** chats are discarded on leave (`rememberOnClose` with incognito, then release); with
a running task the Keep/Stop card asks first ("Leaving discards this chat and stops its task.").
**Window close** = one shell card over every chat's `tasks()` (`closeCard`: single-chat wording, else
"Closing stops N tasks in M chats."); Stop & close `stopTasks` everywhere, then every chat `closeOut`s
(save + remember) before `allowChatClose`; main's `closed` stops everything anyway. Sidebar: a spinner
while a chat has work (`onWorking`, per mount → its thread; a live session counts only mid-turn), a
glowing green left bar while an agent session is open (`onLive`, `.bean-chat-sidebar-row--live`) — bar
without spinner = waiting for you; an unread dot when a reply or live turn
lands while hidden (`onUnread`), cleared when shown — held in the shell by thread, so it outlives
eviction. During an eviction save the composer is blocked (ChatPanel `busy`); work that began some
other way meanwhile keeps the chat mounted instead. New chat on an untouched empty chat does nothing;
an unused new chat never saves, so never gets a row. `busy` (sidebar disabled) = the shown chat's
eviction save only. Tests and e2e must scope queries to `.bean-chat:not([hidden])` — hidden chats are
in the DOM. The list loads on mount
and the active row follows the save ack (`withSaveAck`) — no push channel; listing's per-thread agents
come from SQL (`json_each`) so transcripts never cross IPC for the picker. Delete refuses a thread any
open chat holds, in the host (`chat.ts`). Inline at ≥640px (collapse remembered in `localStorage`), overlay below
(always opens collapsed; Escape closes it via a layout effect — a passive effect missed a quick Escape
in e2e). e2e: match the chat window by `endsWith("/chat.html")`, not `includes("chat")` — a worktree
path like `.worktrees/516-chat-…` matches every window. `BEAN_E2E_EXECUTABLE` runs the specs against a
packaged `Bean.app` binary.

**Synced chats (#530) — `host/src/synced-chats.ts` (behind `host.chat.synced*` and the `syncedChat*`
remote ops since #1331), `SyncedChat.tsx`.** The owner's Discord/Teams
conversations (`chatops_conversations`, see `project-chatops-conversation-catalog.md`) merge into the
same Today/Earlier list (`mergeRows`, keyed `<surface>:<conversationId>` so they never collide with a
thread UUID) with a surface badge and kind chip, no ✕. A synced chat is a **view**, not a thread:
it never writes `desktop_chats`, has no incognito, no memory extraction, and its own attached mount.
Every list/get/send in the host — a local window and a remote shell alike — goes through the current owner's listing (`loadChatopsOwners` reads
`discord.json`/`teams.json` per call), so the renderer can only name a row the sidebar shows; get
and send also need an attached mount. Transcript mapping happens in main: the owner's `[Name]:`
prefix is dropped (a DM: always; elsewhere: the configured `ownerName`, which desk turns use —
the owner's own platform display name in a thread still shows), `[live session]` finals are the
last bound CLI's, the compaction summary is a status row, and stored context blocks (ambient,
replied-to) are left out. The view sits **over** the current desktop chat, which stays mounted
hidden — opening it goes through that chat's `open()` first (#1197: an off-the-record draft or a second
unsaved draft asks; discarded, a fresh chat mounts underneath), and so does picking a desktop row/New
chat from it; an unsent reply is kept per synced key in window memory, pruned on a loaded listing; a dropped URL or
Plan-popup prompt shows it again. Main tracks running live sessions from the bots' `live`
activity (id = conversation id, cleared when a bot stops) and pushes `syncedChatEvent` (ids only)
on that and on `saved` (to a remote shell as an attachment `event` frame, kind `synced`); the shell re-lists, re-reads the shown one, and dots the others. A desk
turn shows as a pending bubble until a matching owner line lands; a refusal or a missing ack is an
error row (never resent). Composer: bot down → read-only, live → steer, after a session the
"Session ended — Continue live, or message Bean" placeholder (the Continue live button: see
project-live-sessions.md → Desk Continue live); 4,000-char counter (renderer copy of
`MAX_DESK_TEXT`, a test pins them equal).

**Synced chats: adoption (#1588).** A synced row is `adoptable` when it's the current owner's Discord **thread**
with `live_cli`, not archived; `boundDesktopId` = the desk chat bound to it under that owner (any Discord row,
adoptable or not — a plain Continue in Discord's thread too). Clicking an
adoptable row restores a fresh mount on the target `adopt:<conversationId>` (ChatSession `ADOPT_PREFIX`), whose
restore calls core op `chatAdopt` instead of `chatThreadGet`: core `adoptBinding` (owner from config, never the
request) creates or returns the bound desk chat, pinned to the mount; the first pull is from cursor 0. A new
adoption also returns `adopted.session`: the thread's catalogued session (a status row with its receipt → Continue
live). Every bound view carries `project` = that session's `delegate_runs` project: the project gate accepts it
though projects.json may not list it (pill: "<basename> (not in your projects)"), and the chat's terminal opens
there in Bean mode (main's terminal start allows it for that mount only, `host.boundProject`). Host `liveTasks.resume`
reopens that non-desktop run only for the mount bound to it, and only while the bot isn't running it
(`boundRun`). The sidebar hides a bound synced row (the desk row carries ⇄, from `linkedTo`); a bubble for a
bound conversation (bot `live`, or a host session under the binding: "<CLI> · #<title> · on this Mac", its
`mountId` dropped so a detached session's click still lands — `applyBoundLiveJob`, at `started` and, for a session
linked after it started, when its chat lets go of it: `liveTasks` `onDetached`) opens the desk chat
(`openSynced` `fromBubble`). A refused adopt shows the read-only view with "Couldn't open #<title> here — showing
it read-only." — composer disabled, no End/Continue live. While the bot still runs the session (listing `live`),
the desk chat shows "<CLI> · running in Discord bot" (Stop, Continue live here) and the desk steers it there; the
host refuses every other live start/resume in that chat (`liveTasks` `botHeld`, an offer card's Start too) — a
resume of that session hands it over first (#1589, project-conversation-bindings.md); Bean turns work. Ordinary Discord rows keep the synced view's desk turns ("as today", per the issue). SyncedChat: "Open here" banner only on a non-adoptable → adoptable
transition; other Discord rows carry the "Read-only here…" footer. Teams rows untouched.
