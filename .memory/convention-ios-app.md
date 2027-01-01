# The iPhone and iPad app (`ios/Bean`)

SwiftUI over `ios/BeanLink` ([convention-ios-link.md](convention-ios-link.md)). Setup: `ios/README.md`.

- **Settings live in `ios/Config.xcconfig`:** Swift 6.0, MainActor by default, iOS 27.0, iPhone and iPad, `dev.scenk.bean.ios` (the push topic). The two test
  targets are `nonisolated` by default, as XCTest's own overrides are; mark a test class `@MainActor` when it needs it.
- **`KeyStore` fails closed:** only `errSecItemNotFound` makes a key. Any other Keychain error, or a saved key it can't read, is an error on the screen, and
  what is saved stays: a new key would lock the device out of every Mac that knows the old one. A real device's key is in the Secure Enclave, with no
  fallback. `UserDefaults` keys must not be `host`, `port`, `user`, `fingerprint` or `wanted`: an earlier test app had the same bundle id, so on a phone that ran it its values are still there.
- **Test hooks are `#if DEBUG && targetEnvironment(simulator)`** and named `BEAN_TEST_…`: `BEAN_TEST_DEVICE_KEY` (a PEM) is the key a stub core lets in. CI looks for
  that prefix in the Release binary, so keep the name over 15 letters: Swift puts shorter strings in the code, where a search misses them.
- **A Mac's state goes by its own UUID, never its address** (`MacStore`, #2000): two may share one. Its files go in `folder(of:)`, which `library(of:)` keeps, the thing
  `remove` and `pairAgain` drop, and what is in memory in `Shell.Session`. There is no Mac without a pin; `edit` keeps the pin, only `pairAgain` changes it. A `macs.json` that can't be
  read is never written over, and it isn't in backups (`shellId` is one install's).
- **`Shell` is the one coordinator** (#2001), on the MainActor: the selected Mac's link and its chats' `RoomReplica`s. The transport (`Attachment`) and the disk (`Library`) are actors of their own.
  Each connection and each end of one raises `attempt`; after every `await` check `isCurrent`, and drop what came for another. `acks` are the Shell's own count of the pushes it took, not the attachment's, which also
  counts those that came too late. A chat keeps its one mount across connections. `Wire` is where a test puts its own core.
  The first connection to a Mac in a run of the app comes after `Attachment.detachLeftovers`: the last run's mounts aren't known any more. When that fails nothing is attached.
- **Switching Macs closes the link** (`close`, no `detach`: the other Mac keeps this device's notifications). Only `leave`, before a removal, does `pushUnregister` + `detach`,
  and what it can't confirm the person is told. An end that `mayRetry` is tried again after 1 to 15 s while the app is in front; the page stays `ended` meanwhile, so it doesn't flicker.
  `Trouble` shows `LinkEnd.message(host:)` as it is; its own hints go below.
- **What the accessibility audit wants:** no words in a toolbar (their size is capped; an X or a chevron is fine), keys and fingerprints with a zero-width space between
  characters and the plain text as the label, and in a `List` row with two things to tap a style on each (`.plain`, `.borderless`), never a `NavigationLink` beside a button.
- **Nothing from the web, and nothing for the system to keep:** `BeanTests/SourceTests` has the list of names that may not be anywhere in `ios/Bean`, comments too. CI's `beanlink` job fails when a file of what this app replaced is back in the repo.

## VoiceOver and large text (#2010)

- **A message is one element** when nothing in it has to be reached on its own (`Said.isWhole`: no link, heading, table, steps or picture), else its parts, each with the message's actions. Copy and Reply are named actions (`.accessibilityActions`):
  a `.contextMenu` gives VoiceOver none, it only opens by a double tap and hold. The `swipeActions` of a list are actions by themselves.
- **What comes by itself is said with `Spoken.say`**, after what is being read: a reply that is finished, a card answered on another device, the end of a switch between Macs. Never post an announcement directly.
- **At the accessibility sizes** two things side by side go below each other: `ViewThatFits`, or `dynamicTypeSize.isAccessibilitySize` where one of them wraps. `.frame(minHeight: 44)` *around* a `Button` doesn't make it easier to hit: use `LinkButton`.
- **`SpokenTests` reads the elements SwiftUI made** and their actions. It makes none until accessibility is on, hence `automation(true)`. It also holds the palettes to 4.5 : 1: a new color under words goes in its list.
  The audit's "Contrast failed" on words that pass there is the audit's: it measures pixels, also of rows that move.

## What is kept on the device (`Library`, `Drafts.swift`, #2001)

- **Nothing of a chat that is `incognito` or `meta.notSaved` is ever written:** no rows, thumbnail, draft, outbox entry, mark or temporary file. `View.isPrivate` is true when the core doesn't say.
  A chat that starts so needs `Shell.keepNothing(of:)` before anything else.
- **All there is of a chat is in its own folder** (`chats/<id>/`), so one removal forgets it, also on a locked device. Anything new for one chat (its listing, search text, translations) goes in there or
  stays in memory: a file for several chats can't be purged while locked.
- **`forget` comes before any `await`** when a chat is deleted or goes off the record (`Frame.lostChat`). It voids each `Pass`; a write or a clear needs one, which also names the chat and the library it goes to, taken together with what it writes, and runs under the same lock, so it is
  over before the removal or refused. It never touches the replica: the owner of a chat that went off the record goes on seeing it, also with `saveError`.
- **A purge that fails is marked** by an empty folder, `forgotten/<id>` (a locked device can't make a protected file, but should a folder), and is done before that chat is read or written again, after a restart too.
- **A failed read is never corruption:** only bytes that were read and don't decode are removed. A locked device's `NSFileReadNoPermissionError` throws, and the file stays.
- **Missing from `chatThreadList` = gone, only when the whole list came**, and only for chats `known` before it was asked. Kept: Home, which isn't listed until something in it is saved, chats open and confirmed on this
  connection, and a new chat's draft (no `known` file yet).
- **Two budgets of 32 MiB a Mac,** oldest use first: rows with the Sprouts and Notes shelves, and thumbnails, never the full picture. Drafts, outbox and read marks are never dropped to make room.
- Rows are the last 80 with their cursor in one file; `View.tail` works out `newestAtBefore` for what it cuts. An `Unsent` has only words: with pictures it can't be made.
- A simulator doesn't report a file's protection: the tests check what `Disk` is asked for. Every file gets `.completeFileProtection` and is kept out of backups before its rename.

## A chat's rows (`ios/Bean/Chat`, #2002)

- **The rows are a `UITableView` of SwiftUI cells** (`Rows` in `Transcript.swift`), not a `LazyVStack`: with rows many screens tall that one now and then opened on an
  empty page, at an end it had only guessed. The table holds the first row on the screen in place while rows come in above or below, and follows the end until a person scrolls away.
  Cells are reused, so a row's `@State` is lost: what a person opened is in `Folds`, by row id.
- **`Line` and `Look` are pure** and say what a row is and how it is drawn, by the rules of the desktop's `ChatPanel.tsx` and `RoomNotices.tsx`: change both sides together. A kind `Look` doesn't know shows its
  `fallbackText`; one with a `state` is a card, which says where to answer it while `pending`.
- **`tailLimit` is 80 and `newestAtBefore` only ever comes from the core.** Older pages are asked for one at a time, near the top; one that failed waits for a tap.
- **An agent's pictures (`Pictures`) are asked for one at a time**, only while on the screen, and only a thumbnail is kept. Each is known by Mac, chat, incarnation, row and path, and dropped when one of them
  changed. The paths come from the core, but are checked again (`AgentImages`): absolute, no more than 4, percent-encoded by segment. In Low Data Mode they wait for a tap, and all wait until
  `NWPathMonitor` has reported once (`LowData`): its `currentPath` says "not constrained" before that.
- **"Open thread" reads the Discord thread (`syncedChatGet`, `ThreadScreen`)** and makes nothing. `chatAdopt` links a live thread to a new chat for good and refuses all others: only on a tap on the thread in the list (#2003).
- **Markdown never loads anything:** an image is its words and a link. A `file:` link is a path on the Mac, to copy.
- **What a person looks at is told by `Gaze`** from their last real touch, never by a timer that says "active": the core takes a look for stale after 30 s and a person for away after 120 s.

## Writing, and chats off the record (`Composer`, `Talk`, `BubbleMenu`, #2004)

- **`Talk` is what the person says in one chat**: the composer, and the messages the chat doesn't show yet, by BeanLink's `OutboxReconciler`. It isn't in `Shell.sessions`, or each letter would draw the chat again, and it outlives the chat's `Room`.
  "Checking…" while an answer may have been lost; "Not sent", with everything back in the composer, only when the core surely doesn't have it. Words of a saved chat are kept after 0.3 s (`Shell.keep`), photos never.
- **A new chat has no `Room` until its first message is in** (`create`, on `Talk.mount`). When that answer is lost, the next connection opens the chat: there = taken, "isn't here any more" = not sent. It is never sent again by itself:
  one off the record may have run and ended with the core.
- **Photos become JPEGs of at most 2048 px** (`Photos`) before the core's 10 MiB each is checked, and a message is measured whole, as the JSON of its frame (`RoomSend.fits`), against the wire's 16 MiB: four pictures within their own limit can be over it, and
  a frame that is too large fails like a lost connection.
- **A `/skill` message is made here**, as on the desktop: the skill's body without its front matter, then `## Task`. One for a coding agent becomes a delegate card on this device (`Talk.card`), which the core first hears of at Start (`roomCard` with `local`).
- **A translation is only in `RowActs`**, which goes with the page: never in `Library`.
- **The app that starts detaches on a connection of its own first** (`Attachment.detachLeftovers`, once per Mac and run) and opens no mount until the core confirmed it by hanging up; when that fails the connection has failed and it is tried again.
  So no chat off the record outlives the app. A push for a mount nobody knows here isn't taken or acknowledged to the next connection. "Ended" is said only when the core says the chat is gone; its rows stay in `Room.ended` until it is closed.
- **`PrivacyCover` is a window over all others**, sheets and alerts too, while `scenePhase` isn't active and the open chat `isPrivate` (`incognito`, or `notSaved` for good): the system keeps its picture for the app switcher on the disk. Nothing in `@SceneStorage`, `NSUserActivity` or a temporary file.
- **One private chat per Mac** (`Shell.privateChat`): "new" opens the one there is, and another chat can't be taken off the record beside it. One the core ended doesn't count.
- **Once a chat has rows, only the core's `meta` says what is pinned** (`Shell.document`); `Talk.document` is for a chat without a room. A stale id is refused with every message.
- **What an accessibility audit can't see:** its Dynamic Type and clipped-text parts change the text size, which closes an open menu, and it calls the words of every system alert "partially unsupported". Audit a menu without those two, then compare heights at both text sizes; for an alert leave out only its own words.
- **What takes a while must come back to the chat it was for:** Home has the same id on every Mac. Hand the `Talk` on, as `Shell.pin` does, and not the chat's id.
- **An audit that never returns, with the app idle,** was a simulator that had been up for hours of runs: `xcrun simctl shutdown` it and run again before looking for a cause in the app.
- **Colors are asked for off the main thread too** (`Theme.swift`): a closure given to UIKit from a MainActor type crashes there; make it `nonisolated` and `@Sendable`.

## Cards (`Cards.swift`, `CardSheet`, `LinkedNote`, #2005)

- **`Card` is pure**: words, buttons and the request of each kind, by the desktop's cards (`NoteCard.tsx` and those beside it): change both sides together. `CardActs` holds what was typed, in memory, by card.
- **A confirm sends the words on the screen** (`edits`), so what is saved is what the person read. The sheet's words go onto the card (`cardEdit`) when it closes; when that fails they stay here and go with the confirm.
- **A press never goes through the outbox.** The core's card is the record and can be used once. After a lost connection nothing is said or sent again: the card comes back as the core has it, waiting or answered.
- **Who answered comes from `actedBy` only** ("another device" without it); the core sets it on a dismissal too. A refusal with `actedBy`, or on a card that is settled meanwhile, is a lost race: a light haptic, no error.
  So is a waiting card that is answered elsewhere while the chat is open (`CardActs.settle`). `told` keeps it to one haptic a card, and none for an answer from here: the change can come before the reply, and `actedBy` names a kind of device, not this one.
- **The card's `updating` is of the name Bean gave it**; another device may have renamed it since. A confirm of "Save skill" asks for the skills first, and sends nothing when it would replace one: the button then says "Update skill".
  `listSkills` leaves out hidden skills, so "Save skill" always comes with a line that it may replace one. Names are compared without their capitals: a Mac's disk takes them for one file.
- **`Card.usesBrowser` must read front matter as core's `parseFrontmatter` does**: what it misses, the person allows without being told.
- **A note card in a linked chat changes that note without naming it** (no `originalTitle` or `baseVersion`): `NoteChip` gets the note and `CardActs.linked` puts its name on the card. Don't let one say only "Update note".
- **What `Shell.features` lists the app must draw**: the core keeps a feature's cards from a shell that doesn't name it.
- **At the normal text size `.dynamicType` and `.textClipped` are audited on their own**: both change the size while contrast is measured, and rows that moved fail it.

## Agents (`Agents.swift`, `AgentsView.swift`, #2006)

- **`Agents`, `Mentions`, `ImageLabels` and `BotHeld` are pure**, and `Mentions` is a port of the desktop's `mentions.ts` with its test cases: change both sides together.
- **Nothing for an agent is ever sent again by itself**, and it isn't in the outbox file. A leg that was refused is asked for again by a tap (`retry: {rowId, agent}`, a new `clientMsgId`), never the whole message.
- **Images for agents are staged when the message goes out**, one after another, with a lowercase `chatId` (the core makes a folder of it), and get their `[Image #N]` then. A late answer counts only while `Shell.isWaiting` says the
  same message, `Talk` and connection still wait for it. Never in a chat off the record: the core writes them to its disk.
- **The project is asked for at the first message** and goes with it as `projectPath`; there is no request that sets it. Once an agent is open the core's choice holds.
- **Who a chat talks to (`Talk.to`) is in memory only**, and the strip says so. As on the desktop, Continue live and a started offer move it to that agent, and End gives it back to Bean, once the core took it: never on a refusal, nor over a later pick.

## The list of chats (`ChatListScreen`, `ChatList`, `Navigator`, #2003)

- **The list is in memory only**, by Mac (`Shell.Session.list`): a title kept on the disk would outlive a chat deleted elsewhere. Without a connection it is the last one, or a line that says to connect.
- **An answer to `chatThreadList` can be older than an event that came before it.** `ChatList` replays what came while it asked. A `threads` event it can't read = ask again.
  The core tells of stars, names and deletions to all devices, this one too, but **not of a chat made by `chatAdopt`**: ask for the list after it.
- **Unread is this device's own:** the core's `updatedAt` against what was last shown here (`Library`'s read mark), or `Mac.added` for a chat never opened here. Never the device's clock.
  Home's dot is the core's pending posts instead; `homeMarkSeen` goes out only with Home in front and touched within 120 s, for the newest post whose end is on the
  screen (`Reading.post`), never just because the chat is at its end: a long reply may have pushed the post out of sight.
- **A chat that is left gives up its mount** (`Shell.leave`), or it would count as open here and hold up deletion elsewhere. Home and chats off the record keep theirs; a release that couldn't be sent is `owed` to the next connection.
- **Deleting:** its own `chatRelease` first, then `chatThreadDelete`; `openOn` is asked about and sent again with `force`; `running` only says why. What is kept goes when the core says it is gone, not before.
  The core never says which device deleted a chat, only which one took it off the record. Deleting a linked chat frees its Discord thread, so the synced chats are asked for again.
- **One `NavigationSplitView` for both devices, its bars hidden** (their words don't grow). That turns off the system's swipe back: `EdgeSwipe` does it from the left edge, before text selection and wide tables.
  A sidebar's `horizontalSizeClass` is always compact: `isAlone` comes from the window's.
- **No `ProgressView` in a `List` row:** the cell of a row that went is kept, hidden, and its spinner turns for good: XCTest then waits 60 s before each step ("App animations complete notification not received").

## Sprouts and Notes (`Desk`, `Tabs`, `ios/Bean/Sprouts`, `ios/Bean/Notes`, #2008)

- **The tabs change the list and the page of the one split view** (`Navigator.tab`), no `TabView`. The chat stays open behind the others, but the core is told of it only on its own tab.
- **`Desk` is one Mac's sprouts and notes.** The core sends no event for either, so `DeskWatch` asks while the tab is shown, live and in front: sprouts every 30 s, 5 s while one runs; notes when the tab opens or the connection comes back.
  An answer asked for before a change made here is dropped (`asked`). Every call checks that its Mac is still the selected one.
- **A report is a run that isn't `quiet`, or that failed** (the desktop's rule, `Sprouts.reports`). `activeReportId` is the run's id when it is a UUID, never beside `activeChatId`: the core refuses both at once. "Discuss" pins the digest to a new chat
  under the desktop's file name (`report-file.ts`), by which the core knows a report.
- **Every change to a note carries `expectedVersion`.** The core has no codes for its refusals, so `NoteConflict` reads their words (`note-store.ts`): change both sides together. After a lost answer the same words can mean that this very save arrived: compare before you call it a conflict.
  A lost answer to a *new* note is never sent again by itself.
- **A tick changes one line by its number** and nothing else; lines are split at the byte 10, as Swift takes "\r\n" for one character.
- **A note's pictures** go up on their own, and the text only names them (`bean-image:`). What fails waits in `NoteEdit.unsent`. Thumbnails are in `notes/<hash of the slug>/`, in the same 32 MiB as the chats', and go when the note is archived or gone. Archived notes are never on the shelf.

## Notifications (`Push.swift`, #2009)

- **The system's question comes after the first connection** (`Shell.onAttached`), never before there is a Mac. Each connection registers the token under that Mac's UUID and says so when it is refused, and
  tells the Macs that aren't selected on a short connection of their own (`Shell.tell`), once per token and run, or again with the next connection when one was away. A key has one connection at a time: `stopTelling` before anything else connects there. Switching never unregisters, `Shell.leave` does, before the person is told to take the key off the Mac.
- **`PushTrouble` reads the core's words** ("Another device key", `phones.ts`), as there are no codes: change both sides together. It is in memory, by Mac, and comes back with each connection.
- **`Tapped` is made where the notification comes in**, and only it goes on to the MainActor. The delegate uses the handler forms: after an `async` one the system's handler may run off the main thread.
- **`Arrivals` takes a tap along as far as connection and rows allow** (`watch` → `advance`) and gives up once `Navigator.steps` says that the person opened something else. The page scrolls by itself to `Navigator.aim`.
  Home's `itemId` is a post's `postId` first, a row's id second; elsewhere only a row's id.
- **A tap on a private chat's notification:** the one in memory; none, and the tap started the app (the first scene's `notificationResponse`, in `SceneDelegate`: `configurationForConnecting` is skipped for a scene that the system restores after it killed the app) = "has ended" once that Mac's leftovers are cleared, else "ends within 30 minutes"; none in an app that was running = "unavailable".
- **Test hook:** `BEAN_TEST_PUSH_TOKEN` is the token, and lets the system's question through; with `BEAN_TEST_DEVICE_KEY` alone it is never asked, or it would be in the way of every UI test.
  An app that a tapped notification starts has none of the test's environment, so its key is not the stub's: that is the "can't be reopened" case.

## Tests (`ios/ui-test.sh`, CI's `ios-ui`)

- **What runs where** (#2017): `beanlink` and `dev-core` on pull requests and `main`; `ios-ui` on `main` only, since GitHub's runner takes 35 to 65 minutes for it. So before a pull request
  that touches `ios/`, run `pnpm build && ios/ui-test.sh` on a Mac (about 14 minutes; the sprout's `e2e` step does).
- **One run at a time on a machine:** the script waits for `/tmp/bean-ios-ui-test.lock` (`lockf` on a descriptor), as all checkouts share the simulators and the ports. The lock goes with the
  script, however it ends, as long as every child that could outlive it is started without descriptor 9. bash 3.2 leaves a copy open on 10 after `{ … } 9>&-` and `exec cmd 9>&-`: look with `lsof` on the lock when you change this. `stub/smoke.sh` and a `dev-core.sh` by hand take no lock: beside them it fails with "port in use".
- It starts two stub cores and the newest iOS 27 iPhone and iPad simulators, builds once, and runs `BeanTests` and all UI tests on the iPhone, the iPad's list on the iPad. Both run even when the first fails.
- **A new UI test goes in its lists** (`iphone_tests`, and `ipad_tests` if the iPad runs it). What the `.xcresult` says ran must be exactly that and passed, since
  xcodebuild is content with a skipped test or none. **At most 20 on the iPhone and 8 on the iPad**; prefer `BeanTests` or `BeanLinkTests`.
- **`FakeWire` conforms to `Wire` in an extension:** on the actor's own line, Swift 6.0 mode refuses it, depending on which test files the compiler takes together.
- **Ad-hoc signing (`CODE_SIGN_IDENTITY=-`, no team), never `CODE_SIGNING_ALLOWED=NO`:** an unsigned app has no Keychain. `-parallel-testing-enabled NO`: clones would share the stub cores.
- **What a test gets:** the first core's `BEAN_DEV_…`, the second's `BEAN_DEV2_…`; the first one's device keys get into both. `BEAN_TEST_FORGET_MACS` starts with no Macs, as they outlive a test. `NSUserName()` is empty in a simulator: `BEAN_DEV_USER`. `DevCore.swift` (with `StubControl`) is `BeanLinkTests`' own file, compiled into `BeanUITests` too.
- **In an async test throw, don't stop by `continueAfterFailure = false`:** that leaves the test and all after it hanging. A failed `tap()` can too, hence `press` in `MacsTests`, `takesKeys()` before every `typeText`, and the 10-minute allowance in `ui-test.sh`.
- **A UI test knows it is connected by the `mac-pill`'s label** ("<name>, connected"). `isFree` of the stub's control server says whether the core let go of the last private chat. The system's alerts stop growing before the largest text size: their audit leaves out `.dynamicType`. Put VoiceOver's extra words in a hint: a label longer than what is shown is "Text clipped" to the audit.
  The audit of the chat with every kind of row leaves out `.dynamicType`: rows leave the screen while it makes the text grow. That test runs again at the largest size instead. For the same reason the list's audit leaves it out for rows in the lower half.
- **`BEAN_FORCE_UI_TEST_FAILURE=1`** makes the smoke test fail; CI checks each time that the script then fails as well. No `|| true` in it.

## Plans (`PlanCard`, `PlanBar`, #2007)

- **`Plan` is the card, `PlanAt` where the core says the plan is (`RoomMeta.plan`)**, both pure and by the rules of the desktop's `PlanCard.tsx` and core's `chat-transcript-cards.ts`: change all sides together. A press takes its
  generation, state and step from `PlanAt`. What a paused step's press repeats is only on the card, so while that isn't among the rows held the bar has Stop alone and pages up for it.
- **"Retry", "Run again" and "Resume" all send `resume`**, as on the desktop. `status` goes out after a control was refused: the core then tells everybody again where the plan is.
- **There are two ways on from a plan that was cut off, never both on one card.** While the core holds it (`run.continuable`): `continueExpired`, back to its question. Else `Plan.again`, core's `planAgain`, which needs the chat's work
  (`planProgress`, op `workGet`): a card only this device has (`Talk.card` with `fromCardId`) until Start confirms it with `local`. A refusal drops that card; a lost connection keeps it, as its id never runs twice.
