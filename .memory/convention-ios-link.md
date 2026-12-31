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
- **Backgrounding = `close()`** (the core keeps the chats for its grace), leaving for good = `detach()`.
- **Tests:** `FakeServer` is an in-process SSH server. `ios/dev-core.sh` runs a real sshd and `bean-core` on a data dir of its own; with it up,
  `BEAN_DEV="$PWD/ios/.dev" swift test --package-path ios/BeanLink` runs the live test too.
- **`ios/BeanLinkProbe`** has the real app's bundle id (`dev.scenk.bean.ios`), because that is the push topic: installing one replaces the other.
  Its README is the real-iPhone checklist.
- **iOS CI runs on `xcode-27`, not `macos-latest`**: GitHub puts one Xcode major on each macOS image, and `macos-latest` is still macOS 26 with Xcode 26 (no iOS 27 SDK). `ios.yml` runs `swift test` and builds the probe unsigned.
