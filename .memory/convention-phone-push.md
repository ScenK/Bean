# Phone push goes from the core straight to Apple

`@bean/host` `apns.ts` (the sender), `phones.ts` (who registered, health, test) (#1978). No server of Bean's in between.

- **`~/.bean/apns.json`** `{ teamId, keyId, topic, key }` (`key` = the `.p8` text) is the owner's, written by hand, 0600, never committed.
  Read on every status and send, so adding or changing it needs no restart. No key = no push, but phones may register before there is one.
- **`~/.bean/phones.json`** is Bean's: at most 10 registrations, each with an `ownerRole` (`desktop` = the Mac app, `headless` = `bean-core`). A process
  counts, tests and tells only its own role's. Turning the Mac's switch off (or finding it saved as off at boot) wipes **only** `desktop`; quit, update
  and lease loss wipe nothing. A failed wipe is said in Settings, and that process forgets the phones anyway.
- Both are opened with `readPrivateFile`: no links, this user's, exactly 0600, bounded. What it throws reaches Settings, so it never quotes the file.
  Both are in `secretPaths`; the chat preview also refuses a secret's `<path>.….tmp`.
- **Register is one synchronous step** from the call to the rename. Don't add an `await` between `allowed()` and the write: a switch turned off
  meanwhile would be followed by a new `phones.json`.
- **Who a phone is comes from its attachment** (`key:<uuid>` and the device its SSH key pins), never from the request. `PHONE_OPS`
  (`pushRegister`, `pushUnregister`) are left out of every other attachment's handshake `ops` and refused there at dispatch (`remote.ts` `offers`), and by the
  desktop's IPC and SSH proxy. `pushStatus` / `pushTest` are every shell's. `pushStatus` never carries a token or anything of the key.
- **Every registration has a new `version`.** Apple's "gone" (410, `Unregistered`, `BadDeviceToken`) drops that version only, and not when it was registered after
  Apple's `timestamp`. Only an answer that parses says so: node ends a reset stream like a whole one, so a cut-off 410 must not count.
- **One token belongs to one device key, across both roles.** The same key may register it with each.
- `stop()` aborts what is out and moves the epoch: a late answer changes neither the health nor the file.
- One try per push, no retry. People see only `PushFailure`'s fixed words; never log a token, the key or a payload. "Sent" means Apple took it, so never write "Delivered".
- Only Apple's sandbox is wired (apps installed from Xcode). TestFlight and App Store tokens need `api.push.apple.com`, told apart per phone.

## What is pushed (#1979)

`notices.ts` decides; `phones.ts` only sends. Nothing else calls `tell`.

- **Hook the event, not what shows it.** Home posts (`homePosted`, after the insert), `onDigest` (a `sinks.notify` run's report, never a quiet or stopped one),
  a Bean turn once its reply **and** cards are in the room, a live agent's turn once nothing goes on without the user, plan moves by the system.
  Never from a transcript, a sidebar row or a replay.
- **Told once per phone**: `claim` takes the keys before anything is awaited, and before looking at screens, so what was on screen is not told later.
  A run is `run:<runId>` wherever it is told from (report, one-time run's post, cut-off notice, the chat that asked); else `post:`, `alarm:<sprout>:<hour>`,
  `missed:<batch>`, `todo:<id>` (with its run: one drain's report and each asker's chat are told apart), `cut:<sprout>` (a dispatch Bean's stop left open
  has no run), `turn:`, `card:`, `live:`, `plan:`. In memory only: a restart never tells old news again, because only new events get here.
- **Quiet stays quiet in the chat that asked**: its outcome turn answers there, but `jobNews` finds the run's `quiet` (as this process saw it, `notices.quiet`; the saved history keeps only 20) or the todo's `NOTHING_NEW` summary and pushes nothing.
- **Who is left out**: Home news and reports, per phone (that phone shows Home / that report; the Mac never counts). A chat: everyone, when any device shows that
  very chat. `skip` is asked right before the request goes out, with the epoch, `allowed()` (switch or lease), the phone's `version`, the chat, its privacy and the card.
- **Off the record**: only the phone that owns the chat, only `loc-key` `BEAN_PRIVATE_NEED_YOU` / `BEAN_PRIVATE_FINISHED` and `open: {kind: "chat"}`. No title, body,
  `loc-args` or id. The iPhone app holds the words.
- **Never an agent's words**: how a run ended and plans have fixed wording. A reply with a waiting card says the card only.
- `open.itemId` is the Home post's id, or the row of the reply or card. `open.id` is the chat or the run record.
- The Mac app holds what its start has to tell (missed, cut off) until `openRemote`: before it no phone counts as reachable.
- `sinks.notify` on `bean-core` is the phones: `NOTIFY_SKIPPED` only with no phone reachable. The bots learn the kind from `BEAN_NOTIFY` (`desktop` / `phone`).

## On the iPhone (#2009)

- What a tap opens, and the app's side of registering: [convention-ios-app.md](convention-ios-app.md#notifications-pushswift-2009).
- **A refused token** ("Another device key already registered…") is a phone that the core has from an earlier setup: under the key of the probe app (gone since #2009, same bundle id), or under the id of an earlier pairing. The app says on that Mac's row what to do. Mac app: Other devices off and on, which forgets
  **every** `desktop` phone, each of which registers again as it connects. `bean-core`: take the old entry out of `phones.json` (stays 0600); it is read each time, so no restart.

### To check on a real iPhone

No simulator shows these. `DEVELOPMENT_TEAM` in `ios/Local.xcconfig`, `apns.json` with the topic `dev.scenk.bean.ios`, the packaged `Bean.app` with Other devices on, Remote Login on.

- [ ] **First contact:** the fingerprint it asks about is the one `ssh-keygen -lf` prints on the Mac. The question about notifications comes after that, not before.
- [ ] **Cellular:** Wi-Fi off, the Mac's Tailscale or VPN address: it connects.
- [ ] **Home:** a message appears on both, the reply grows as it comes, and the copy in Discord or Teams says "on iPhone".
- [ ] **Background:** away for more than 30 s and back: it reconnects, and no message is there twice.
- [ ] **Handoff:** Wi-Fi on and off while connected: it reconnects by itself within half a minute.
- [ ] **Switched off:** device access off on the Mac: it says so. On again: it comes back.
- [ ] **Bean quit on the Mac:** it says so. Opened again: it comes back.
- [ ] **Test push** from the Mac's Settings with the phone locked: it arrives, and a tap opens Home.
- [ ] **Chat push:** ask something, lock the phone: the tap opens that chat at the reply.
- [ ] **Private push:** ask something off the record and leave at once: it says only that a private chat has news, and a tap opens that chat. Killed first: the tap says that it has ended.
