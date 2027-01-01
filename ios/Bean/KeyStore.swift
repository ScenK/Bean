import BeanLink
import CryptoKit
import Foundation
import Security

/// This device's SSH key: made in the Secure Enclave, so the Keychain only holds a handle to it. A simulator has no Enclave and keeps the key itself.
struct KeyStore {
    struct Unavailable: LocalizedError {
        let status: OSStatus
        var errorDescription: String? { "The Keychain refused this device's key (\(status))." }
    }

    struct Unreadable: LocalizedError {
        let errorDescription: String? = "The key saved on this device can't be read."
    }

    #if targetEnvironment(simulator)
    private typealias Key = P256.Signing.PrivateKey
    #else
    private typealias Key = SecureEnclave.P256.Signing.PrivateKey
    #endif

    var account = "device-key"
    var find = SecItemCopyMatching

    /// The saved key, or a new one only when the Keychain says there is none: a new key locks this device out of every Mac that knows the old one.
    func load() throws -> DeviceKey {
        #if DEBUG && targetEnvironment(simulator)
        // A UI test's own key (PEM), one the stub cores already let in.
        if let pem = ProcessInfo.processInfo.environment["BEAN_TEST_DEVICE_KEY"] { return DeviceKey(try P256.Signing.PrivateKey(pemRepresentation: pem)) }
        #endif
        if let saved = try read() {
            guard let key = try? Self.key(from: saved) else { throw Unreadable() }
            return DeviceKey(key)
        }
        let (key, data) = try Self.make()
        try write(data)
        return DeviceKey(key)
    }

    #if targetEnvironment(simulator)
    private static func key(from data: Data) throws -> Key { try Key(rawRepresentation: data) }

    private static func make() throws -> (Key, Data) {
        let key = Key()
        return (key, key.rawRepresentation)
    }
    #else
    private static func key(from data: Data) throws -> Key { try Key(dataRepresentation: data) }

    private static func make() throws -> (Key, Data) {
        // After first unlock: a reconnect can happen before the owner is back at the lock screen.
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil) else {
            throw Unavailable(status: errSecParam)
        }
        let key = try Key(accessControl: access)
        return (key, key.dataRepresentation)
    }
    #endif

    private var query: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.scenk.bean.ios", kSecAttrAccount: account]
    }

    private func read() throws -> Data? {
        var out: CFTypeRef?
        let status = find(query.merging([kSecReturnData: true]) { $1 } as CFDictionary, &out)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw Unavailable(status: status) }
        guard let data = out as? Data else { throw Unreadable() }
        return data
    }

    private func write(_ data: Data) throws {
        let item = query.merging([kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 }
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw Unavailable(status: status) }
    }
}
