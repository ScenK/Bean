import BeanLink
import Security
import XCTest
@testable import Bean

/// Against the real Keychain, under an account of its own.
@MainActor
final class KeyStoreTests: XCTestCase {
    private let store = KeyStore(account: "test-key")
    private let item: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.scenk.bean.ios", kSecAttrAccount: "test-key",
    ]

    override func setUp() async throws { SecItemDelete(item as CFDictionary) }
    override func tearDown() async throws { SecItemDelete(item as CFDictionary) }

    private func saved() -> [CFString: Any]? {
        var out: CFTypeRef?
        SecItemCopyMatching(item.merging([kSecReturnData: true, kSecReturnAttributes: true]) { $1 } as CFDictionary, &out)
        return out as? [CFString: Any]
    }

    func testMakesOneKeyAndKeepsIt() throws {
        let first = try store.load().publicKey
        XCTAssertTrue(first.hasPrefix("ecdsa-sha2-nistp256 "), first)
        XCTAssertEqual(try store.load().publicKey, first)
        XCTAssertEqual(saved()?[kSecAttrAccessible] as? String, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
    }

    func testAKeychainErrorNeverMakesAKey() {
        for status in [errSecInteractionNotAllowed, errSecMissingEntitlement, errSecNotAvailable] {
            var refused = store
            refused.find = { _, _ in status }
            XCTAssertThrowsError(try refused.load()) { XCTAssertEqual(($0 as? KeyStore.Unavailable)?.status, status) }
            XCTAssertNil(saved())
        }
    }

    func testAnAnswerThatIsNotDataNeverMakesAKey() {
        var odd = store
        odd.find = { _, out in
            out?.pointee = "not data" as CFString
            return errSecSuccess
        }
        XCTAssertThrowsError(try odd.load()) { XCTAssertTrue($0 is KeyStore.Unreadable) }
        XCTAssertNil(saved())
    }

    func testACorruptedKeyIsLeftAlone() {
        let junk = Data("junk".utf8)
        XCTAssertEqual(SecItemAdd(item.merging([kSecValueData: junk]) { $1 } as CFDictionary, nil), errSecSuccess)
        XCTAssertThrowsError(try store.load()) { XCTAssertTrue($0 is KeyStore.Unreadable) }
        XCTAssertEqual(saved()?[kSecValueData] as? Data, junk)
    }
}
