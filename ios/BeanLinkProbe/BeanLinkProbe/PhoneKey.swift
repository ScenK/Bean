import BeanLink
import CryptoKit
import Foundation
import Security

/// This phone's SSH key: made in the Secure Enclave, so the Keychain only holds a handle to it.
enum PhoneKey {
    struct Unavailable: LocalizedError {
        let status: OSStatus
        var errorDescription: String? { "The Keychain refused this phone's key (\(status))." }
    }

    static func load() throws -> DeviceKey {
        #if targetEnvironment(simulator)
        if let saved = try read() { return DeviceKey(try P256.Signing.PrivateKey(rawRepresentation: saved)) }
        let key = P256.Signing.PrivateKey()
        try write(key.rawRepresentation)
        return DeviceKey(key)
        #else
        if let saved = try read() { return DeviceKey(try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: saved)) }
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil) else {
            throw Unavailable(status: errSecParam)
        }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        try write(key.dataRepresentation)
        return DeviceKey(key)
        #endif
    }

    // An account of its own: the real app has the same bundle id.
    private static let query: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.scenk.bean.ios", kSecAttrAccount: "probe-key",
    ]

    private static func read() throws -> Data? {
        var out: CFTypeRef?
        let status = SecItemCopyMatching(query.merging([kSecReturnData: true]) { $1 } as CFDictionary, &out)
        // Any other failure must not look like "no key yet": a new key would lock this phone out.
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Unavailable(status: status) }
        return out as? Data
    }

    private static func write(_ data: Data) throws {
        let item = query.merging([kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 }
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw Unavailable(status: status) }
    }
}
