# Bean for iPhone and iPad

- `Bean/`: the app (`Bean.xcodeproj`). It pairs with Macs and has their chats, sprouts and notes, and gets their notifications.
- `BeanLink/`: the connection to a Mac's Bean, as a Swift package.
- `dev-core.sh`: a throwaway Bean to connect to. `ui-test.sh`: the app's tests, on simulators.

## Run it

Open `Bean.xcodeproj` in Xcode 27 and run it. For a real device, first put `DEVELOPMENT_TEAM = <your team id>` in `ios/Local.xcconfig` (gitignored).

Tests: `pnpm build && ios/ui-test.sh`. How they work: [`.memory/convention-ios-app.md`](../.memory/convention-ios-app.md).

On a real device: [the checklist](../.memory/convention-phone-push.md#to-check-on-a-real-iphone).

## "Notifications from … are off"

The Mac still has this phone from an earlier setup: under BeanLinkProbe's key, or from before it was set up there again. Clear it once:

- **Bean.app:** Settings → Other devices, off and on again. This forgets the notifications of **every** phone and iPad paired with this Mac, and ends their private chats; each registers
  again the next time it connects.
- **`bean-core`:** take the old entry out of `~/.bean/phones.json`. No restart needed.
