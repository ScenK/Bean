# BeanLinkProbe

A bare app to try `ios/BeanLink` on a real iPhone over a real network, before the real app (#1875). One Mac, its Home chat, and
notifications.

## Set up

1. Put `DEVELOPMENT_TEAM = <your team id>` in `ios/BeanLinkProbe/Local.xcconfig` (gitignored).
2. Open `BeanLinkProbe.xcodeproj` in Xcode 27 and run it on the phone. It has the real app's bundle id, `dev.scenk.bean.ios`, since that is
   the push topic, so it replaces that app if it is installed.
3. On the Mac, in the packaged `Bean.app`: Settings → Other devices, turn device access on, set up a device with the key the probe
   shows, and run the command it gives you. Remote Login must be on.
4. For notifications, `~/.bean/apns.json` with `dev.scenk.bean.ios` as its `topic` ([docs/headless.md](../../docs/headless.md#notifications-on-an-iphone-or-ipad)).

Without an iPhone: `ios/dev-core.sh`, then the simulator with address `127.0.0.1` and port `2222` (`--add` lets its key in).

## Check on the iPhone

The Log at the bottom says what happened, newest first.

- [ ] **First contact.** Connect: it asks about the fingerprint, and it is the one `ssh-keygen -lf` prints on the Mac. Trust it.
- [ ] **Changed key.** Disconnect, Pin another one, Connect: refused, and it doesn't try again. Forget it, then trust the Mac again.
- [ ] **Cellular.** Wi-Fi off, the Mac's Tailscale or VPN address: attached, a snapshot of Home, "registered for notifications".
- [ ] **Home.** Send a message: it appears on the phone and on the Mac, the reply comes as deltas, and the mirrored copy in Discord or
      Teams says "on iPhone".
- [ ] **Background.** Leave for more than 30 s and come back: it reconnects and no message is there twice.
- [ ] **Handoff.** Turn Wi-Fi on and off while connected: it reconnects by itself within half a minute.
- [ ] **Switched off.** Turn device access off on the Mac: "exit 78". On again: it comes back.
- [ ] **Mac's Bean quit.** Quit Bean normally: the next try says "exit 79". Open it: it comes back.
- [ ] **Test push.** Send a test, then again from the Mac's Settings with the phone locked: it arrives. Tap it: the payload shows, "this Mac".
- [ ] **Private push.** Ask something off the record and leave the app at once: the push says only "A private chat has news." and
      its payload has no title, text or id.
