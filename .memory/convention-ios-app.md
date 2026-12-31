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
- **Nothing from the web:** `BeanTests/SourceTests` fails on `WKWebView`, `WebShell`, `AsyncImage`, `URLSession` or `LPMetadataProvider` anywhere in `ios/Bean`, comments too.

## Tests (`ios/ui-test.sh`, CI's `ios-ui`)

- It starts two stub cores and the newest iOS 27 iPhone and iPad simulators, builds once, and runs `BeanTests` and all UI tests on the iPhone, the iPad's list on the iPad. Both run even when the first fails.
- **A new UI test goes in its lists** (`iphone_tests`, and `ipad_tests` if the iPad runs it). What the `.xcresult` says ran must be exactly that and passed, since
  xcodebuild is content with a skipped test or none. **At most 20 on the iPhone and 8 on the iPad**; prefer `BeanTests` or `BeanLinkTests`.
- **Ad-hoc signing (`CODE_SIGN_IDENTITY=-`, no team), never `CODE_SIGNING_ALLOWED=NO`:** an unsigned app has no Keychain. `-parallel-testing-enabled NO`: clones would share the stub cores.
- **What a test gets:** the first core's `BEAN_DEV_…`, the second's `BEAN_DEV2_…`. `DevCore.swift` (with `StubControl`) is `BeanLinkTests`' own file, compiled into `BeanUITests` too.
- **`BEAN_FORCE_UI_TEST_FAILURE=1`** makes the smoke test fail; CI checks each time that the script then fails as well. No `|| true` in it.
