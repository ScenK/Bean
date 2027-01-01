# The iPhone's side of the attach (`ios/BeanLink`)

`SSHLink` is one SSH connection with frames in and out; `Attachment` is the v11 attach contract over it (#1981). One of each per
connection, never reused: that is what keeps a late frame of an old connection away from the new one.

- **Nothing before the pin.** The host key is checked in `validateHostKey`; an unknown or changed one ends the link before the user
  name or a key is sent. A first contact only reports the fingerprint: ask the person, then connect again with it.
- **Why it ended is `LinkEnd`**, decided once in `SSHLink.finish`: what this side saw (pin, key, bad frame), then the core's `error` frame, then the exit
  status, then the last stderr line. 79 loses to the core's words, since the bridge exits 79 whenever the core hangs up; 77, 78, 126 and 127 win.
  Keep it in step with `remote-core.ts` `exitCopy`.
- **NIOSSH:** the exec channel needs `allowRemoteHalfClosure`, else it closes on the output's EOF and the exit status, which comes after, is lost.
  A refused user key leaves the connection open, so `KeyAuth` ends it itself.
- **Never await a `call` in `onFrame`:** answers come through the same loop, which waits for `onFrame`; that wait is the backpressure.
  Room frames can reach `onFrame` before the caller has `roomSubscribe`'s answer: hold them until then.
- **One mount, one chat:** the core refuses a second chat on a mount. Keep a chat's mount across reconnects (a new one each time leaves the old
  ones subscribed for the grace); after a `detach` or the grace the core refuses it, so make a new one.
  `openRoom` does that one rotation: the core says "unknown chat session" only at the call after `chatAttach`.
- **Backgrounding = `close()`** (the core keeps the chats for its grace), leaving for good = `detach()`.
- **An app that starts without its mounts calls `Attachment.detachLeftovers`** on a link of its own, before any `attach`. Only the core's hang-up is
  success (bridge exit 79 from the Mac app, 0 from `bean-core attach`); if it throws, the old mounts may be there still: try again, open nothing.
- **Typed ops (`Ops.swift`, `RoomRequests.swift`):** the core's guards are `exact`, so an unset field is left out, never `null`, and UUIDs go in lower case.
  `ops` missing from the handshake = ask the core; `[]` = it has none (`Unsupported`, nothing sent). Raw `call` isn't checked. A new op = the helper, a
  `call-<op>` and a `result-<op>` line in `frames.txt`, and its answer in `wire-golden.test.ts` `answers`.

## Whoever holds the connection (the app's coordinator, #1997)

- **`shellId` is the install's**, made once and kept; one `Attachment` at a time per Mac, each with the next `Connection.generation`. Hand every frame
  and answer over with the generation it came on: `RoomReplica` drops those of an older one.
- **Before replacing an attachment**, take the `acks` of what was handled of it and give them to the next (the app's `Shell` counts them itself; the attachment's own are right only once it is over and all its frames were taken). Same `shellId` + `acks` + mounts = the same client goes on.
- **To the foreground:** new link, `attach`, `replica.connected`, then `openRoom`. **To the background:** `link.close()`, `replica.disconnected()`, `outbox.disconnected()`.
- **`RoomReplica` is pure** and hands back requests; run them outside `onFrame`, and give each answer back under its ticket. It follows `room-view.ts`: a gap →
  subscribe with what is held; a reset, another incarnation, or a change it can't place → afresh. `rowChanges` only ever moves a row up,
  so a row new to a tail is new to the room: keep that true, `totalCount` rests on it.
- **`OutboxReconciler` sends again only what the core surely still knows:** a `roomSend` or a `roomCard`, with the same `clientId`, same incarnation, under 256 revs (`SENDS_KEPT`) since it went out.
  The same incarnation alone proves nothing: after a `detach` or the grace this device is another client, and the repeat would run twice.
  Agents' sends never repeat: all chats share the core's memory of them (`room-agent-send.ts` `asked`), so this room's revs don't count them; nor do images (`invalidate` forgets).
  An agent's leg that is `sent` with a `reason` is "Delivery unknown": "Checking…", with no Retry. A lost agents' answer stays that too, as the chat only shows who surely didn't get it. Everything else stays
  "Checking…", never "Not sent". Plans, and a message that makes its chat (`create`), never go out again by themselves. A leg that failed is a new request with its own id;
  its `deliveryRetry` goes as any device's retry starts, so a mark that went is no proof: only a clean answer to the retry settles the message.
- **The same decisions on both sides:** `room-replay.test.ts` records what a real room sent and what a client must ask (`room-replay.json`); `RoomReplicaTests` replays it.
  `RoomSoakTests` has its own small core: when that disagrees with the host, fix the model, and only then the replica.

## Tests

- **Tests:** `FakeServer` is an in-process SSH server. `ios/dev-core.sh` runs a real sshd and `bean-core` on a data dir of its own. While it is up,
  its folder has `ios.env` and `ipad.env`: `(set -a; . ios/.dev/ios.env; swift test --package-path ios/BeanLink)` runs the live tests too, as that kind of device.
- **The live tests' variables:** `BEAN_DEV_PORT`, `BEAN_DEV_DEVICE` (`ios` / `ipad`), `BEAN_DEV_KEY` (the private key's path); a stub's also
  `BEAN_DEV_CONTROL_PORT` and `BEAN_DEV_CONTROL_TOKEN`. None set = skipped, only some = failed. `xcodebuild test` needs `TEST_RUNNER_` before each.
- **`ios/.dev` paths stay short:** macOS takes about 103 bytes for a socket's path, and `home/.bean/core.sock` comes after the folder; the script refuses over 100 (`--dir` moves it).

## The stub core (`ios/dev-core.sh --stub`, #1998)

- **Two at once:** `--stub` is port 2222 in `ios/.dev/1`, `--stub --port 2223` is `ios/.dev/2`; control is the port + 1000, the model + 2000. Each start empties
  the folder and seeds it anew (`ios/stub/seed.mjs`). Nothing starts by itself: no cron or watch that is on, proactivity off. `ios/stub/smoke.sh` runs both with the live tests, as CI's `dev-core` job does.
- **Three keys a core:** `ios`, `ipad`, and `race`, one more iPhone that the control server uses to be first at a card. A key has one connection at a time: a second one with it ends the first.
- **What Bean says is by keyword, never by order** (`model.mjs`): `stub:<word>` in the message, e.g. `stub:note`, `stub:plan` (task chats only), `stub:error`; else "Stub reply: …".
  The fake `claude` (`bin/claude`) takes `agent:hang`, `agent:fail`, `agent:image`. `propose_routine` is only offered to a shell that announces `routineDrafts` in `features`.
- **Control server** (`control.mjs`, JSON lines, one per command, for `NWConnection`; `StubControl` in the tests is the client): faults (`set`: `exit` 77/78/79, `shellLimit`, `app`, `unknown`, `rich`, `delayMs`,
  `drop: <op>`), `cut`, `unreachable`, `rotateHostKey`, the other device's `open` / `claim` / `edit` (without a `cardId`: the newest card that waits) / `say` / `make` (starts a chat and keeps it open) / `remove` (deletes one, whoever has it open), `takeToken` (registers a push token under the other device's key, so the core refuses it to the app's), `push` (`simctl`, which a simulator can't run itself), `reset`. Faults stay until `reset`.
  `unknown` adds rows of kinds no app knows (one plain, a pending and a settled card), `rich` one of each known kind. `demo/large.png` is over the picture limit.
  It never lets a key in: keep it that way. A rotated host key stays rotated, so read the fingerprint from `status`.
- **Faults are `bridge.mjs`'s**, the forced command around the real `bean-core attach`; `packages/host` has no test hook. It reads the state file for every frame, so a fault works on open connections too.
- **A connection that hung ("didn't answer", #2018, cause not found):** `SSHLink` logs one line a connection, how far it got and when (subsystem `dev.scenk.bean.link`), and each stub bridge writes
  `bridge.log` in the core's folder, by the port sshd names. `ios/ui-test.sh` prints both after a failure, and after a passing run in which a connection ended with `noAnswer` (#2033). `sent` without a bridge that started = sshd or the shell; `device's first bytes` without `core's` = `bean-core`; no `signedIn` = the handshake.
  Tried without a hang, on a Mac: some 6000 connections to `FakeServer` and 1000 to a stub core, a fingerprint read before each, also in pieces through a proxy, with the core at background priority, and 8 devices at once. Not tried: a simulator on a slow machine, which is where it was seen.
- **sshd has two processes a connection:** to break one, kill both, or the inner one keeps the socket open.

## CI

- **iOS CI runs on `xcode-27`, not `macos-latest`**: GitHub puts one Xcode major on each macOS image, and `macos-latest` is still macOS 26 with Xcode 26 (no iOS 27 SDK). `ios.yml` runs `swift test`, runs the two stub cores (`dev-core`), and the app's own tests (`ios-ui`, [convention-ios-app.md](convention-ios-app.md)).
