# Phone push goes from the core straight to Apple

`host/src/phones.ts` + `apns.ts`. The phone says where to push and whether it is off screen in its heartbeat
(`phone`, kept in `~/.bean/phones.json`); the core signs with the owner's key, `~/.bean/apns.json`
(`{ keyId, teamId, topic, key }`, 0600, written by hand, never committed). No key = no push, silently.

- Owner-wide news comes from one place each, so nothing is told twice: Home posts (reminders, check-ins,
  notices) through `homePosted`, sprout digests through core's `onDigest`, watch alarms. A new
  `deps.notification.send` that has no Home post doesn't reach the phone by itself.
- A chat's news (`notices.ts`) goes only to the phone that holds the chat and isn't on screen. Unlike the Mac's
  notifications it quotes the answer, so it passes Apple; an off-the-record chat never quotes.
- "Allow my phone to connect" off = nothing is pushed and every phone is forgotten: that is how a lost phone is cut off.
- Only Apple's sandbox is wired (apps installed from Xcode); TestFlight tokens need the production host.
- A different signing team is a different app to iOS: it can't install over the old one, and the phone gets a new SSH key.
- `PUSH=<apns.json> ios/ui-test.sh <udid> -only-testing:BeanUITests/ChatTests/testPush` runs it through Apple for real.
