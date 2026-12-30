# Core-owned chat rooms (epic #1871)

`ChatRoomStore` (`packages/host/src/chat-rooms.ts`, #1884) holds one live transcript per open chat and is the only writer
of its `desktop_chats` row. **Off in production** until the cutover (#1891): no shell sets `HostDeps.chatRooms`, so the
renderer's `chatThreadSave` stays the single writer. Never run both on one chat.

- **Saves never insert twice.** `createDesktopChat` for a new chat's first save, then `updateDesktopChat` only: 0 rows = the
  chat was deleted or went off the record, so the room closes. Don't use the `saveDesktopChat` upsert here.
- **Opening isn't a change.** `hydrateTranscript` recovers cards like `restoreItems` (both run `normalizeForSave`) but keeps
  ids and `source`; the recovered form is the save baseline. A corrupt row opens `unreadable` and is never written.
- **The lease check ignores expiry** (`withSchedulerLease`, unlike coordination-store's `holdsLease`): it runs in the write's
  own transaction, and a Mac waking from sleep has a lapsed lease that is still its own. Checking expiry
  would turn its rooms read-only for good. So the row alone can't show a loss after failed renewals: `leaseLost()` latches the
  whole store read-only (open and new rooms) until relaunch.
- **Quit order:** the host's `schedulerLease.stop()` closes the rooms first; their last saves need the lease.
- A failed save isn't retried on a timer: the next change, `flush` or eviction tries again (`saveError` says why).
- `apply` is synchronous and host-internal: never give it an IPC channel or a remote op.

**Clients read a room (#1885)** through `buildRoomHandlers` (`subscribe` / `loadOlder` / `unsubscribe`); wire types and guards are in
`contract.ts`, rows / diffs / pages in `room-wire.ts`. The channels and remote ops are #1890's.

- **A rev is what clients were told**, not one `apply`: `publish()` diffs the rows and meta against the last told state, so streamed output
  shares one rev per `ROOM_PUSH_MS`. Any new room state a client can see must end in `publish()` (or `flush()`).
- **Rows go out by an allowlist per kind** (`WIRE_FIELDS`): a new `ChatItem` field is invisible until listed there. Never list bytes.
- **The ring** holds 256 revs and at most a frame's worth of bytes: what it lost is a snapshot (subscribe) or `reset: true` (push).
  Room pushes aren't in the attachment's replay buffer; a client that sees a gap subscribes again.
- **`rowChanges` puts before it removes**: a reply goes after the working line it replaces, or a client holding only the tail would drop it.
- A `summary` row is on the wire (the renderer still builds model history until #1873) but uncounted, never drawn, no `fallbackText`.
- `evict` refuses while work, a pending card, a viewer or unsaved text holds a room. A room goes at its last viewer's leave, or (#1886) when the
  work of a released window ends.

**The executors move the room (#1886)** through `room-adapters.ts`, the only caller of `room.apply` besides the store. Built only with
`chatRooms`; `chat-sessions.ts` and `host.ts` wrap their handlers in it, and every host push goes through `observe` before it goes out.

- **Which room:** a request names its `chatId` (minted by the client), or the mount views / already works in one. Neither = the legacy path.
  A new chat's row is saved with its first message, before anything runs; if that save fails, or the only agent refuses, `discard` undoes the chat.
- **The room's items replace** the client's `history`, `summary`, `delta`, `gap` and live hand-off. The mappers are core's
  `chat-transcript-history.ts`, shared with the renderer: never fork them.
- **Bean's reply row is `<turnId>:reply`**, the key the host logged it by; any other id would put it on the main log a second time.
- **Loopbacks are claimed once per `chatId:taskId|jobId`** for the host's lifetime (last 1000), not per room: eviction or a reload must not free one.
- **A run can beat its own start's answer:** early delegate events and sprout ends are kept until the card knows its id.

**What comes from outside a chat (#1887)** goes in through `room-ingest.ts`: sprout posts, check-ins, reminders and the owner's DMs into Home, a linked
Discord thread's rows into its chat.

- **`room.commit(actions, also)`** saves the rows and takes them from their source (`home_posts`, a cursor, the binding) in one transaction; on failure
  the room goes back to what it was, and the next event brings them again. Never drain or move a cursor outside `also`.
- **Home fills with nobody viewing it**, on every bubble refresh (a post's insert, boot, the 60 s poll) and on the bot's ping, mid-turn too. So "drained" no
  longer means "seen": the badge counts `memory_meta.homeUnseenPosts` plus what is undrained, and `homeMarkSeen(upToPostId)` clears up to a known id.
- **A save drops the oldest rows of a too-big transcript**, so Home takes only the posts that fit without dropping an unseen one; the rest stay
  pending until those are seen. Never drain a post by what was fetched, only by what `normalizeForSave` keeps.
- **A linked chat pulls only while its room is open**, and catches up when it opens ("While you were away"). The pull re-checks the generation inside the
  transaction; a changed owner reads nothing. A `/new` tombstone's context and the binding's removal are one commit.
- **The main cutover waits only for a Home mid-turn**, so it can land under an open Home: it records the folded items' keys as compacted, or the next
  delta would log them again.
- **For #1891:** chats saved before the cutover have re-minted item ids, so Home's first room delta would log its old agent and card rows
  again. Count what is saved at the cutover as logged already.

**A room's chat is remembered from its saved row (#1888)** by `memory-episodes.ts`, open or not: after 10 quiet minutes, when the core quits (5 s at
most, `host.rememberOnQuit`), and at boot. The mount-keyed path in `memory.ts` skips a chat that is in a room.

- **`desktop_chats.remembered_through`** = the last item reviewed. `''` = none yet (every chat a room creates); `NULL` = a chat from before rooms, never
  backfilled. The save that lands a NULL chat's first new typed message sets it to the item before (`cursorForSave`), so a crash loses no episode.
  The legacy `saveDesktopChat` leaves it NULL on purpose.
- **Never hold a transaction over the model call.** `commitEpisode` moves the cursor by compare-and-set and inserts the memories in one transaction; a
  lost race, a deleted chat or words typed meanwhile write nothing. The compare is the fence: it needs no scheduler lease, which is gone by quit time.
- **A trimmed cursor item means all that is left is new**; a *removed* one (Edit & resend) doesn't, so `cursorForSave` moves the cursor to the item before.
- With `autoMemory` off an episode still moves the cursor, so switching it on later doesn't review what was said meanwhile.
- Lost against the legacy path: the "[reminder set …]" / "[seed planted …]" lines aren't in the room, so only the prompt rule keeps those out.

**Off the record (#1889).** `room.owner` = the shell a private chat belongs to (`LOCAL_SHELL`, or the attachment's shell id); set once, never unset,
so `meta.notSaved` stays after 🕶 goes off (`meta.incognito`). Such a room is in memory only, and `rooms.allows(room, mount)` hides it from every other shell.

- **Any new way into a room by chat id must check `allows`**, or `allowsShell` for a call that names no mount (note, skill, Check now, Schedule: the
  IPC and remote layers pass their client). A shell that lost the chat still knows its card ids.
- **One mount, one chat:** a mount that views or works in a room can't subscribe to, or send to, another (`OTHER_CHAT`); its private mode would hit the wrong one.
- **Whatever makes a mount part of a private room must sync its own 🕶** (`syncPrivate`: subscribe, bind, a card's tap): staging, runs and Continue read the
  mount's state, not the room's.
- **Converting a saved chat has one order** (`ChatRoomStore.goPrivate`): owner latch, the mounts' own latches and `episodes.forget`, row delete, `roomDeleted`,
  answer. A failed delete keeps the latch, sets `saveError` and cuts other shells off; asking again retries. After a crash before that retry the row is an ordinary chat again.
- **A private room goes with its last viewer**, whatever it still holds; a dropped remote shell's mounts stay attached for `DISCONNECT_GRACE_MS`, which is
  its whole grace. Its id, like a deleted chat's, can't be used again (`gone`), or a late message would save it.
- **`roomIntent`** (`room-intents.ts`) is the only door for user changes no executor covers. Refusals are `accepted: false` with a sentence for the user; only a
  malformed request throws. Answers are kept per room, client and `clientMsgId` (256).
- **`chatThreadDelete`** asks `blocksDelete` when rooms are on; without them it still throws for an open chat.
- A reload that unsubscribes a private chat discards it. Shells tell no name yet, so `openOn` says "another computer".
- **For #1891:** `chatIncognito` is what makes a chat private before its first message when that goes to an agent (`chat` has its own flag): give
  `liveStart` and `delegateStart` one before retiring it.

**The desktop chat on a room (#1890)** runs only while `window.bean.roomBacked` is set; no preload sets it, tests do. `room-view.ts` holds the view,
`ChatSession.tsx` branches on `roomOn`.

- **The renderer never changes `items` itself:** `stepTranscript` moves only its own queue, turns a user's action into a `roomIntent`, and keeps a run's
  outcome turn (`delegateLoopback` / `sproutLoopback`), which it still sends until #1872. Everything else is the host's.
- **What only this window shows** (`addLocalStatus`, a `/skill` card, a continued plan) lives in `local-rows.ts`, in both modes: never in `items`, a save or
  Bean's history. A local card becomes the chat's when its start names it (`cardId`).
- **A reload keeps the mount** (`chat.reloadClient`): the page's room views go, turns, runs and cards stay, and the page asks for the same mount again
  (`mountOfRoom`, session storage). A mount without a room is released, as before ([safety-chat-reload-release](safety-chat-reload-release.md)).
- **A `room` push can overtake the subscribe answer**, so early ones are kept and applied after it; a gap or `reset` subscribes again.
  A room that closes resets at its current rev, so `reset` is checked before "I have that rev".
- **A refused first message leaves no chat**: the window drops its thread id (the draft parks behind + New task chat) and retries with the same id,
  since the host still has the mount in that chat.
- **Only a request that makes the room names the chat** (`roomChat`). A bare `@agent` or a card this window offers doesn't, so such a chat still parks in
  the draft slot; what is handed back after you left goes there too (`park`), or into the draft that already holds it.
- Image bytes never come over the wire: a window shows the ones it sent (`picture`), another or a reloaded one shows a count.
- **To try it in the real app before the cutover:** set `chatRooms: roomPush(push)` in `main.ts`'s `createHost` and `roomBacked: true` in the preload, then
  run the chat e2e specs. As of #1890 all of them pass but two, both listed below.
- **For #1891:** a room never runs the reducer's `trim`, so a Home left open grows past the live bound (the "full Home" spec); the save is bounded. The
  main cutover folds Home's posts with a model call at boot, which "Home drains pending sprout posts" counts as unexpected. The sidebar's dots come from
  pushes only (`room-list.ts`): put `newestConversationalId` in the listing if one missed while the window is closed matters.
- **For #1872:** a run that ends between a reload and the next view, or while its chat isn't open, gets no outcome turn from the renderer.
