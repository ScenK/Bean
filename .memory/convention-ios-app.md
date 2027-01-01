# The iPhone and iPad app (`ios/Bean`)

SwiftUI over `ios/BeanLink` ([convention-ios-link.md](convention-ios-link.md)). Setup and the move from the probe: `ios/README.md`.

- **Settings live in `ios/Config.xcconfig`:** Swift 6.0, MainActor by default, iOS 27.0, iPhone and iPad, `dev.scenk.bean.ios` (the push topic). The two test
  targets are `nonisolated` by default, as XCTest's own overrides are; mark a test class `@MainActor` when it needs it.
- **`KeyStore` fails closed:** only `errSecItemNotFound` makes a key. Any other Keychain error, or a saved key it can't read, is an error on the screen, and
  what is saved stays: a new key would lock the device out of every Mac that knows the old one. A real device's key is in the Secure Enclave, with no
  fallback. The account is `device-key`; the probe's was `probe-key`. `UserDefaults` keys must not be the probe's either (`host`, `port`, `user`,
  `fingerprint`, `wanted`): same bundle id, so its values are still there.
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
- **Nothing from the web:** `BeanTests/SourceTests` fails on `WKWebView`, `WebShell`, `AsyncImage`, `URLSession` or `LPMetadataProvider` anywhere in `ios/Bean`, comments too.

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
  `fallbackText`; one with a `state` is a card, which says where to answer it while `pending`. Until #2005 to #2007 no card has a button.
- **`tailLimit` is 80 and `newestAtBefore` only ever comes from the core.** Older pages are asked for one at a time, near the top; one that failed waits for a tap.
- **An agent's pictures (`Pictures`) are asked for one at a time**, only while on the screen, and only a thumbnail is kept. Each is known by Mac, chat, incarnation, row and path, and dropped when one of them
  changed. The paths come from the core, but are checked again (`AgentImages`): absolute, no more than 4, percent-encoded by segment. In Low Data Mode they wait for a tap, and all wait until
  `NWPathMonitor` has reported once (`LowData`): its `currentPath` says "not constrained" before that.
- **"Open thread" reads the Discord thread (`syncedChatGet`, `ThreadScreen`)** and makes nothing. `chatAdopt` links a live thread to a new chat for good and refuses all others: only on a tap on the thread in the list (#2003).
- **Markdown never loads anything:** an image is its words and a link. A `file:` link is a path on the Mac, to copy.
- **What a person looks at is told by `Gaze`** from their last real touch, never by a timer that says "active": the core takes a look for stale after 30 s and a person for away after 120 s.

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

## Tests (`ios/ui-test.sh`, CI's `ios-ui`)

- **What runs where** (#2017): `beanlink` and `dev-core` on pull requests and `main`; `ios-ui` on `main` only, since GitHub's runner takes 35 to 65 minutes for it. So before a pull request
  that touches `ios/`, run `pnpm build && ios/ui-test.sh` on a Mac (about 14 minutes; the sprout's `e2e` step does).
- **One run at a time on a machine:** the script waits for `/tmp/bean-ios-ui-test.lock` (`lockf` on a descriptor), as all checkouts share the simulators and the ports. The lock goes with the
  script, however it ends, as long as every child that could outlive it is started without descriptor 9. bash 3.2 leaves a copy open on 10 after `{ … } 9>&-` and `exec cmd 9>&-`: look with `lsof` on the lock when you change this. `stub/smoke.sh` and a `dev-core.sh` by hand take no lock: beside them it fails with "port in use".
- It starts two stub cores and the newest iOS 27 iPhone and iPad simulators, builds once, and runs `BeanTests` and all UI tests on the iPhone, the iPad's list on the iPad. Both run even when the first fails.
- **A new UI test goes in its lists** (`iphone_tests`, and `ipad_tests` if the iPad runs it). What the `.xcresult` says ran must be exactly that and passed, since
  xcodebuild is content with a skipped test or none. **At most 20 on the iPhone and 8 on the iPad**; prefer `BeanTests` or `BeanLinkTests`.
- **Ad-hoc signing (`CODE_SIGN_IDENTITY=-`, no team), never `CODE_SIGNING_ALLOWED=NO`:** an unsigned app has no Keychain. `-parallel-testing-enabled NO`: clones would share the stub cores.
- **What a test gets:** the first core's `BEAN_DEV_…`, the second's `BEAN_DEV2_…`; the first one's device keys get into both. `BEAN_TEST_FORGET_MACS` starts with no Macs, as they outlive a test. `NSUserName()` is empty in a simulator: `BEAN_DEV_USER`. `DevCore.swift` (with `StubControl`) is `BeanLinkTests`' own file, compiled into `BeanUITests` too.
- **In an async test throw, don't stop by `continueAfterFailure = false`:** that leaves the test and all after it hanging. A failed `tap()` can too, hence `press` in `MacsTests`, `takesKeys()` before every `typeText`, and the 10-minute allowance in `ui-test.sh`.
- **A UI test knows it is connected by the `mac-pill`'s label** ("<name>, connected"). Put VoiceOver's extra words in a hint: a label longer than what is shown is "Text clipped" to the audit.
  The audit of the chat with every kind of row leaves out `.dynamicType`: rows leave the screen while it makes the text grow. That test runs again at the largest size instead. For the same reason the list's audit leaves it out for rows in the lower half.
- **`BEAN_FORCE_UI_TEST_FAILURE=1`** makes the smoke test fail; CI checks each time that the script then fails as well. No `|| true` in it.
