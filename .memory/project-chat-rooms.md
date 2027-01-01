# Core-owned chat rooms (epic #1871)

`ChatRoomStore` (`packages/host/src/chat-rooms.ts`, #1884) holds one live transcript per open chat and is the only writer
of its `desktop_chats` row. Since #1891 (contract v11) it is the only transcript there is: the renderer saves, pulls and
remembers nothing. `saveDesktopChat` is left for tests that need a chat from before rooms; the host never calls it.

- **Saves never insert twice.** `createDesktopChat` for a new chat's first save, then `updateDesktopChat` only: 0 rows = the
  chat was deleted or went off the record, so the room closes. Don't use the `saveDesktopChat` upsert here.
- **Opening isn't a change.** `hydrateTranscript` recovers cards like `restoreItems` (both run `normalizeForSave`) but keeps
  ids and `source`; the recovered form is the save baseline. A corrupt row opens `unreadable` and is never written.
- **The lease check ignores expiry** (`withSchedulerLease`, unlike coordination-store's `holdsLease`): it runs in the write's
  own transaction, and a Mac waking from sleep has a lapsed lease that is still its own. Checking expiry
  would turn its rooms read-only for good. So the row alone can't show a loss after failed renewals: `leaseLost()` latches the
  whole store read-only (open and new rooms) until relaunch. `leaseWon()` is its mirror after standby (#1913).
- **Quit order:** the host's `schedulerLease.stop()` closes the rooms first; their last saves need the lease.
- A failed save isn't retried on a timer: the next change, `flush` or eviction tries again (`saveError` says why).
- `apply` is synchronous and host-internal: never give it an IPC channel or a remote op.

**Clients read a room (#1885)** through `buildRoomHandlers` (`subscribe` / `loadOlder` / `unsubscribe`); wire types and guards are in
`contract.ts`, rows / diffs / pages in `room-wire.ts`.

- **A rev is what clients were told**, not one `apply`: `publish()` diffs the rows and meta against the last told state, so streamed output
  shares one rev per `ROOM_PUSH_MS`. Any new room state a client can see must end in `publish()` (or `flush()`).
- **Rows go out by an allowlist per kind** (`WIRE_FIELDS`): a new `ChatItem` field is invisible until listed there. Never list bytes.
- **The ring** holds 256 revs and at most a frame's worth of bytes: what it lost is a snapshot (subscribe) or `reset: true` (push).
  Room pushes aren't in the attachment's replay buffer; a client that sees a gap subscribes again.
- **`rowChanges` puts before it removes**: a reply goes after the working line it replaces, or a client holding only the tail would drop it.
- **A rolling `summary` never goes out (#1953).** It stays in the room for the model history; snapshots, diffs, pages, counts and places are
  all made from `clientItems`, and the `ClientItem` type keeps it so. A room index is therefore not a client's: filter first, then count. The
  renderer still drops one, for a core from before.
- **A tail (`tailLimit`, #1953)**, `createRoomLink`'s third argument: opt-in, and the desktop doesn't use it, as its Find looks through every row.
  A put with a known place is exact, as `rowChanges` only moves rows up; so an id new to the tail is new to the room. What a tail can't place
  (an unknown anchor, null with rows above, a removal above, no row left) = subscribe afresh, keeping the paged-in depth up to 500. Never
  guess a place. A put in place of an unloaded row is ignored but for its time: a card streaming up there must not cause a snapshot per push.
- **A tail's answers are at most 1 MiB as whole frames (#1996)**: `subscribe` with `tailLimit` (snapshot, or changes, which else become a snapshot) and
  `loadOlder`. `framedBytes` / `rowBudget` count `meta`, the envelope, the longest call id and the 4-byte header: count a new answer field there too, by
  passing it in `rest`. Metadata that can't fit throws `ROOM_TOO_BIG`, it is never cut; so what a client can put in `meta` needs a length cap in its guard
  (`noteSlug`: 256). Full views and live pushes have no such limit.
- **A page counts only at the view's own rev** and while its first row is still the one asked from; else it is asked for again. `trim:` notices are
  no rows: never page from one, and drop them once the page before is in.
- **"Not in the view" isn't "not in the chat" for a tail**: ask `room.reach(id)` before calling a message lost. The running plan's card is
  reached by itself, since the plan bar needs it.
- `evict` refuses while work, a pending card, a viewer or unsaved text holds a room. A room goes at its last viewer's leave, or (#1886) when the
  work of a released window ends.

**The executors move the room (#1886)** through `room-adapters.ts`, the only caller of `room.apply` besides the store and
`room-ingest.ts`; `chat-sessions.ts` and `host.ts` wrap their handlers in it, and every host push goes through `observe` (delegate, plan) or `observeLive` before it goes out.

- **Which room:** a request names its `chatId` (minted by the client), or the mount views / already works in one. Neither = it just runs, in no chat.
  A new chat's row is saved with its first message, before anything runs; if that save fails, or the only agent refuses, `discard` undoes the chat.
- **The room's items replace** the client's `history`, `summary`, `delta`, `gap` and live hand-off. The mappers are core's
  `chat-transcript-history.ts`, shared with the renderer: never fork them.
- **Bean's reply row is `<turnId>:reply`**, the key the host logged it by; any other id would put it on the main log a second time.
- **Loopbacks are claimed once per `chatId:taskId|jobId`** for the host's lifetime (last 1000), not per room: eviction or a reload must not free one.
- **A run can beat its own start's answer:** early delegate events are kept until the card knows its id; a sprout end stays owed until then (#1927).

**Bean's turns, run by the core (#1921)** in `room-turns.ts`: `roomSend` / `roomStop` / `roomQueue` / `roomDocument`. The desktop uses them since #1923
(`bean-sends.ts`), and it is the only way in since #1928.

- **Admission is one synchronous step**, card claim, dedupe entry and `AbortController` included. An `await` in `send` before `sent.set` would let a repeat run
  twice, so the linked note is read inside the turn (`beanTurn`'s `own`), from `room.noteSlug`.
- **A message keeps what sent it (#1974):** `rooms.originOf(k)` (`TurnOrigin`: device + shell features) is read once, at admission, and rides the entry to
  `chat.ts`. Mirror labels and feature gates read that, never the mount or client the turn runs with, which may be another viewer's or `HOST_CLIENT`.
  `roomAgentSend` takes it before its checks wait. "Send" on an unsent message keeps the first one; Try again is a new message. An outcome turn has none.
- **The queue is memory only.** Only a turn that went well sends the next one; a failure, Stop or 🕶 switch marks the rest `unsent`; a closed update latch
  only holds them (`resume`, #1922).
  Its messages ride whole in every `meta`, so `send` refuses what would take them over `ROOM_QUEUE_BYTES` as JSON (1 MiB less 192 KiB, each counted as
  `unsent`): two 400 KiB messages fit, and a tail keeps at least 128 KiB for rows (#1996).
  `busy` and `hasInFlightTurn` skip `unsent` ones (else Try again, delete and Home's log wait forever); `held` counts them. Quitting leaves one count row.
- **Bean's leg of a shared row is never `unsent`**: it is stranded, with Bean kept as a recipient, so Try again finds it and can't take the agents' row away.
- **`turn.id` is the `clientMsgId`, `turn.rowId` the user row**; they differ only when Try again runs on a shared row.
- **Only admissions are remembered, as a hash** (never bytes or a refusal). After the room closes, the row's own id refuses a repeat.
- **A document belongs to the message from the moment it is sent.** Unpin and failure go by document id: they reach waiting messages, never a replacement.

**Confirm cards, run by the core (#1924)** in `room-cards.ts`: `roomCard` for every card but a skill run
(`roomSend.cardId`), which has a call of its own. A plan's tap (#1949, [project-interactive-plans](project-interactive-plans.md)) names the room's `incarnation`,
and so does an offer's (#1945, #1946). That one also names, in its `edits`, the agent, project and model the card showed. Sprouts and todos (#1927): [project-sprout-dispatches](project-sprout-dispatches.md). The old per-kind ops are gone (#1928).

- **The claim, edits included, is committed before any IO** (`room.commit`, and `changed` checked): two computers' taps make one side effect, the other hears
  `actedBy`, which a dismissal sets too (#2005). Everything up to the claim is synchronous, the update latch too: an `await` there would let both through.
- **A card is offered again only when surely nothing happened.** A file written in place (a skill, the outbox) or a sprout saved switched off settles
  `unknown`; a note is one transaction, so its failure is always a clean retry.
- **A coordination card that changed gets a new row id**, so a late tap on the version another device still shows confirms nothing.
- **`accepted` means claimed, not done**: the outcome is a room change, so a lost answer needs no handling in the window.
- **A note's images are the room's own bytes**, taken only on `includeImages`; ids stored by a failed try are kept per card in memory, so a retry stores none twice.
- **What is typed into a waiting note or skill card is kept with it** (`cardEdit`, `card-draft.tsx`), and the tap carries the text again. A card started
  elsewhere shows the text that runs, with "Copy my edits" for what was typed here.
- **A delegate's start is checked first (#1925), which waits**: `confirm` then runs again from the top with the answer, so the claim is still one synchronous
  step on what is true by then. Don't claim on the first pass. The run starts only after the claim is saved.
- **A `/skill` card is only its window's until it is accepted** (`local`, with `create` for a new chat): the core composes it from its own copy of the skill,
  makes the chat and claims the card in one commit. A refusal makes no chat and has no cursor, and the card waits on with its edits.
- **After a restart**: a delegate that was `starting` is `interrupted` with `completionUnconfirmed` (it may have run: no Run again). A last Bean turn nothing
  answered gets "Bean didn't finish this" (`withUnfinishedTurn`) as its room opens, only in the process that owns the data dir: to another it may still run.
  A turn that ended well must therefore leave a row: one with no reply, card, notice or receipt gets "Bean finished without writing a reply." (`finishTurn`, #1939).

**Run outcomes, told by the core (#1922)**: `apply`'s `delegateLoopback` / `sproutLoopback` effects, from a run's end or a reopened card
(`opened`), reach one sink (`effects` in `room-adapters.ts`). No window sends one.

- **The sink runs inside `apply`**: it only takes note; the turn starts later.
- **The turn's row is `outcome:<runId>`.** The claim set forgets after 1000, the row in the chat doesn't: both are checked.
- **Outcomes go before typed messages**, and a failed turn doesn't stop them. A read-only chat, one moved to Discord or one whose thread has
  another owner (`ownerChanged`) keeps its outcomes owed until it is viewed, linked back or `unfrozen` (`wake`). Owed is memory only: a restart loses a delegate's, while a sprout's
  comes again from its dispatch row (#1927).
- **With no window the turn runs as `HOST_CLIENT` on the key `roomScope(chatId)`**, `typed` false. Code that maps a mount to a chat must resolve scopes too (`scopedChat`).
- **Only the user's Stop tells Bean**: a cancel from closing, release or quit carries `teardown: true` and gives no outcome turn.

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
- **The model log follows the saved rows** (`changed` → `log`, #1891): what a chat on a log (Home, a linked thread) gained goes on it once the chat is quiet,
  so card outcomes land without another turn. Never mid-turn or over a failed turn's error row: `chat.ts` logs a turn's own words, a failed one's not at all.
- **A chat from before rooms** (`isPreRoomChat`: `remembered_through` NULL) had other item ids when its rows were logged, so opening it counts all it holds as
  logged (`markTurnsLogged`). So does Continue in Discord, whose thread already got what it needs.

**A room's chat is remembered from its saved row (#1888)** by `memory-episodes.ts`, open or not: after 10 quiet minutes, when the core quits (5 s at
most, `host.rememberOnQuit`), and at boot. Closing or leaving a chat isn't a trigger (#1891).

- **`desktop_chats.remembered_through`** = the last item reviewed. `''` = none yet (every chat a room creates); `NULL` = a chat from before rooms, never
  backfilled. The save that lands a NULL chat's first new typed message sets it to the item before (`cursorForSave`), so a crash loses no episode.
- **Never hold a transaction over the model call.** `commitEpisode` moves the cursor by compare-and-set and inserts the memories in one transaction; a
  lost race, a deleted chat or words typed meanwhile write nothing. The compare is the fence: it needs no scheduler lease, which is gone by quit time.
- **A trimmed cursor item means all that is left is new**; a *removed* one (Edit & resend) doesn't, so `cursorForSave` moves the cursor to the item before.
- With `autoMemory` off an episode still moves the cursor, so switching it on later doesn't review what was said meanwhile.
- Lost since #1214: the "[reminder set …]" / "[seed planted …]" lines aren't in the room, so only the prompt rule keeps those out.

**Off the record (#1889).** `room.owner` = the shell a private chat belongs to (`LOCAL_SHELL`, or the attachment's shell id); set once, never unset,
so `meta.notSaved` stays after 🕶 goes off (`meta.incognito`). Such a room is in memory only, and `rooms.allows(room, mount)` hides it from every other shell.

- **Several computers in one chat (#1972):** each subscribes with its own mount and gets the same rows. Two taps on one card, plan step or resume are settled by
  the claim before any `await`; the loser reads `actedBy` or a refusal. A tap checks its attachment again (`freshKey`) before it claims.
- **Any new way into a room by chat id must check `allows`**, or `allowsShell` for a call that names no mount (note, skill, Check now, Schedule: the
  IPC and remote layers pass their client). A shell that lost the chat still knows its card ids.
- **One mount, one chat:** a mount that views or works in a room can't subscribe to, or send to, another (`OTHER_CHAT`); its private mode would hit the wrong one.
- **Whatever makes a mount part of a private room must sync its own 🕶** (`syncPrivate`: subscribe, bind, a card's tap): staging, runs and Continue read the
  mount's state, not the room's.
- **Converting a saved chat has one order** (`ChatRoomStore.goPrivate`): owner latch, the host's `forgetChat` (its bubbles are private before anything below ends a run), the mounts' own latches, row delete, `roomDeleted`,
  answer. A failed delete keeps the latch, sets `saveError` and cuts other shells off; asking again retries, and until then the row is in no list or search (`shutOut` in `host.ts`, #1971). After a crash or restart before that retry the row is an ordinary chat again.
- **A private room goes with its last viewer**, whatever it still holds; a dropped remote shell's mounts stay attached for `DISCONNECT_GRACE_MS`, which is
  its whole grace. Its id, like a deleted chat's, can't be used again (`gone`), or a late message would save it.
- **`roomIntent`** (`room-intents.ts`) is the only door for user changes no executor covers. Refusals are `accepted: false` with a sentence for the user; only a
  malformed request throws. Answers are kept per room, client and `clientMsgId` (256).
- **`chatThreadDelete`** asks `blocksDelete`: a chat with work under way is refused (`running`), one open somewhere asks first (`openOn`; `force` = the user
  said yes).
- A reload that unsubscribes a private chat discards it. `openOn` names a shell by its `attach.device` ("a Mac"); one that sent none is "another device".
- **A new chat's privacy rides its first request** (`incognito`, `notSaved` in `create` of `roomSend` / `roomCard` / `roomAgentSend` / `roomStageImage`), since it has no
  room to tell yet. `notSaved` = 🕶 was on and is off again: still never saved. A room that exists is told by `roomIntent`.

**The desktop chat on a room (#1890; epic #1873 finished it with #1953):** `room-view.ts` holds the view, `ChatSession.tsx` draws it and keeps only what
is this window's: drafts, scroll, Find, Translate, terminals, picks (`agent-picks.ts`), the Discord chip (`discord-link.ts`), the Done button
(`chat-work.ts`). Its line cap (`chat-session-cap.test.ts`) only goes down. App tests get a core from `__test__/room-bean.ts`,
which runs the real reducer; the remote e2e runs the real `ChatRoomStore` behind its fake `ssh`.

- **The renderer never changes `items` itself:** `stepTranscript` only turns a user's action into a `roomIntent`. Everything else is the host's.
- **What only this window shows** (`addLocalStatus`, a `/skill` card, a continued plan) lives in `local-rows.ts`: never in `items`, a save or
  Bean's history. A local card becomes the chat's when its start names it (`cardId`).
- **A reload keeps the mount** (`chat.reloadClient`): the page's room views go, turns, runs and cards stay, and the page asks for the same mount again
  (`mountOfRoom`, session storage). A mount without a room is released, as before ([safety-chat-reload-release](safety-chat-reload-release.md)).
- **A `room` push can overtake the subscribe answer**, so early ones are kept and applied after it; a gap or `reset` subscribes again.
  A room that closes resets at its current rev, so `reset` is checked before "I have that rev".
- **A refused first message leaves no chat**: the window drops its thread id (the draft parks behind + New task chat) and retries with the same id,
  since the host still has the mount in that chat.
- **A send the connection took may have arrived.** It says "Checking…"; a reconnect views the chat again (`rejoin`, also one only asked for,
  never yet seen), and only if it isn't there do the words go back to the composer ([convention-bean-queued-messages](convention-bean-queued-messages.md)).
- **Only a request that makes the room names the chat** (`roomChat`). A bare `@agent` or a card this window offers doesn't, so such a chat still parks in
  the draft slot; what is handed back after you left goes there too (`park`), or into the draft that already holds it.
- Image bytes never come over the wire: a window shows the ones it sent (`picture`), another or a reloaded one shows a count.
- **A room trims itself** (`trimmed`) past `THREAD_ITEMS_MAX + THREAD_LIVE_SLACK`, never a Home post nobody has seen.
- The main cutover (#999) folds Home's posts with a model call at boot: an e2e that counts model calls must allow it. The sidebar's dots come from
  pushes only (`room-list.ts`): put `newestConversationalId` in the listing if one missed while the window is closed matters.
- **Accepted at the cutover:** End while a start is unresolved hands the words back but their row stays in the chat.

**Agent sessions in the room (#1943).** `RoomMeta.live` / `project` / `botHeld` are read from the live registry and the bot's status at each
`publish()`, never stored: whoever changes one calls `livesChanged(chatId)`. `project.path` is the configured path, never the canonical one; `pinned` = a session or an active plan holds it, and the picker is locked. A session's `project` is absent until the project check let it start.

- **A live event reaches its room once**, by `chatId`, before any window (`observeLive`). It is dropped unless the room still has the incarnation the
  session was admitted in: `syncLives` ties each registry session (`openIn`) to the open room as it registers, before the project check, or, started from
  Discord with no room open, to the first room that opens. Never tie one on an event: it could be late. Plans still go by mount: `host.ts` turns the chat into its mounts for `plans.observe` until #1948.
- **`activity` counts registry sessions, and holds the room.** A closed room's row takes them too (`activityOf`). The sidebar marks a chat this window
  has open by the window's own state, any other by its row (`activityMarks`): `activity.working` stays on while a plan waits (#1948).
- `botHeld.ended` stays until a session opens in the chat or the link goes. The synced listing no longer drives the pill.

**A message to agents (#1945)** is `roomAgentSend` (`room-agent-send.ts`): one row, whose id is the `clientMsgId`, and a leg per agent (and Bean).

- **All of it is checked before the chat has anything of it**: skill, note, images, size, project, picks. A refused first message makes no room.
- **The core picks the way per agent**: its open session, else its newest one here (unless the CLI refused it, `rejectedReceipts`, or it ran in another
  project), else a new one. `starting` in the answer = new.
- **A window subscribes to a new chat as it sends the first message**, before the checks are done, so that subscribe waits (`made`). Without it the
  message shows only once the agent has started.
- **One agent alone, refused, leaves nothing in the chat**: the answer says why and the draft goes back. With others on the row it gets a Retry, whose
  input is in room memory only (`RETRIES_KEPT`): it outlives Cmd+R, not the room. The saved line has no Retry and says to send it again, and that
  its images are gone when it had some (`withoutRetry` in core's `chat-transcript.ts`).
  A reopened session holds what it took until it reports itself (`ifNeverOpened`): failing before that, those messages get their Retry too.
- **Delivery unknown is a row and stays one**: never retried by itself.
- **In the window** `agent-sends.ts` sends one at a time, in the order typed, keeps the chat mounted until the answer, and shows an agent only once the
  room lists it (#1947). A message to a reopened session comes back only if the CLI never took the session up. A core without the op gets no message to agents.
- **Several agents, or Bean beside them (#1946), are one `roomAgentSend`.** The draft comes back only when nobody got it; a refused leg is the room's to say. `agentText` = the agents' words where Bean gets a file or a picture instead of its path or label.
- **Bean's leg starts before the agents join the row**, so its turn learns that the row is shared from `coRecipients`, not from the row.
- All sessions a message opens go by its `clientMsgId` while it is unsent: an End of one must not drop the send for the others (`remote-core.ts`).
- **Viewing a linked chat takes back the sessions left running under its link** (`subscribe` in `host.ts`), through `chat-sessions.liveBoundAttach`.
- Who you talk to is per chat and per device (`keepAddressee`, `localStorage`), never for a private chat; a reload restores an agent only while it runs.
