# Bean for iPhone and iPad

- `Bean/`: the app (`Bean.xcodeproj`). For now it pairs with Macs, switches between them and shows their chats: a list to search, star, rename and delete in, and the chats themselves to read only.
- `BeanLink/`: the connection to a Mac's Bean, as a Swift package.
- `BeanLinkProbe/`: the bare app that came before, until #2009.
- `dev-core.sh`: a throwaway Bean to connect to. `ui-test.sh`: the app's tests, on simulators.

## Run it

Open `Bean.xcodeproj` in Xcode 27 and run it. For a real device, first put `DEVELOPMENT_TEAM = <your team id>` in `ios/Local.xcconfig` (gitignored).

Tests: `pnpm build && ios/ui-test.sh`. How they work: [`.memory/convention-ios-app.md`](../.memory/convention-ios-app.md).

## Coming from BeanLinkProbe

Both apps are `dev.scenk.bean.ios`, so installing Bean replaces the probe, but Bean makes a key of its own. The Mac still has the probe's notification
registration, and refuses the same phone under another key. Clear it once:

- **Bean.app:** Settings → Other devices, off and on again. This forgets the notifications of **every** phone and iPad paired with this Mac, not only the
  probe's; each registers again the next time it connects.
- **`bean-core`:** stop it, take the probe's entry out of `~/.bean/phones.json`, start it.
