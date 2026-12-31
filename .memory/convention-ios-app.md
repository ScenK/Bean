# The iPhone and iPad app (`ios/Bean`)

Pure SwiftUI over `ios/BeanLink` ([convention-ios-link.md](convention-ios-link.md)). Setup and the move from the probe: `ios/README.md`.

- **Settings live in `ios/Config.xcconfig`:** Swift 6.0, MainActor by default, iOS 27.0, iPhone and iPad, `dev.scenk.bean.ios` (the push topic). The two test
  targets are `nonisolated` by default, as XCTest's own overrides are; mark a test class `@MainActor` when it needs it.
- **`KeyStore` fails closed:** only `errSecItemNotFound` makes a key. Any other Keychain error, or a saved key it can't read, is an error on the screen, and
  what is saved stays: a new key would lock the device out of every Mac that knows the old one. A real device's key is in the Secure Enclave, with no
  fallback. The account is `device-key`; the probe's was `probe-key`. `UserDefaults` keys must not be the probe's either (`host`, `port`, `user`,
  `fingerprint`, `wanted`): same bundle id, so its values are still there.
- **Test hooks are `#if DEBUG && targetEnvironment(simulator)`** and named `BEAN_TEST_…`: `BEAN_TEST_DEVICE_KEY` (a PEM) is the key a stub core lets in. CI looks for
  that prefix in the Release binary, so keep the name over 15 letters: Swift puts shorter strings in the code, where a search misses them.
- **A Mac's state goes by its own UUID, never its address** (`MacStore`, #2000): two may share one. Its files go in `folder(of:)` and its views in `mount(of:)`, the two things
  `remove` and `pairAgain` drop, so keep anything new for one Mac there. There is no Mac without a pin; `edit` keeps the pin, only `pairAgain` changes it. A `macs.json` that can't be
  read is never written over, and it isn't in backups (`shellId` is one install's).
- **`Connection` is the one link:** switching closes it (`close`, no `detach`: the other Mac keeps this device's notifications). Only `leave`, before a removal, does `pushUnregister` + `detach`,
  and what it can't confirm the person is told. `Trouble` shows `LinkEnd.message(host:)` as it is; its own hints go below. No tries by itself yet: that is #2001's.
- **What the accessibility audit wants:** no words in a toolbar (their size is capped; an X or a chevron is fine), keys and fingerprints with a zero-width space between
  characters and the plain text as the label, and in a `List` row with two things to tap a style on each (`.plain`, `.borderless`), never a `NavigationLink` beside a button.
- **Nothing from the web:** `BeanTests/SourceTests` fails on `WKWebView`, `WebShell`, `AsyncImage`, `URLSession` or `LPMetadataProvider` anywhere in `ios/Bean`, comments too.

## Tests (`ios/ui-test.sh`, CI's `ios-ui`)

- It starts two stub cores and the newest iOS 27 iPhone and iPad simulators, builds once, and runs `BeanTests` and all UI tests on the iPhone, the iPad's list on the iPad. Both run even when the first fails.
- **A new UI test goes in its lists** (`iphone_tests`, and `ipad_tests` if the iPad runs it). What the `.xcresult` says ran must be exactly that and passed, since
  xcodebuild is content with a skipped test or none. **At most 20 on the iPhone and 8 on the iPad**; prefer `BeanTests` or `BeanLinkTests`.
- **Ad-hoc signing (`CODE_SIGN_IDENTITY=-`, no team), never `CODE_SIGNING_ALLOWED=NO`:** an unsigned app has no Keychain. `-parallel-testing-enabled NO`: clones would share the stub cores.
- **What a test gets:** the first core's `BEAN_DEV_…`, the second's `BEAN_DEV2_…`; the first one's device keys get into both. `BEAN_TEST_FORGET_MACS` starts with no Macs, as they outlive a test. `NSUserName()` is empty in a simulator: `BEAN_DEV_USER`. `DevCore.swift` (with `StubControl`) is `BeanLinkTests`' own file, compiled into `BeanUITests` too.
- **In an async test throw, don't stop by `continueAfterFailure = false`:** that leaves the test and all after it hanging. A failed `tap()` can too, hence `press` in `MacsTests` and the 10-minute allowance in `ui-test.sh`.
- **`BEAN_FORCE_UI_TEST_FAILURE=1`** makes the smoke test fail; CI checks each time that the script then fails as well. No `|| true` in it.
