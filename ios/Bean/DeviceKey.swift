import CryptoKit
import Foundation
import NIOSSH
import Security

/// This device's SSH key: made in the Secure Enclave, so the Keychain only holds a handle to it.
enum DeviceKey {
    struct Unavailable: LocalizedError {
        let status: OSStatus
        var errorDescription: String? { "The Keychain refused this device's key (\(status))." }
    }

    static func load() throws -> NIOSSHPrivateKey {
        #if targetEnvironment(simulator)
        if let saved = try read() { return NIOSSHPrivateKey(p256Key: try .init(rawRepresentation: saved)) }
        let key = P256.Signing.PrivateKey()
        try write(key.rawRepresentation)
        return NIOSSHPrivateKey(p256Key: key)
        #else
        if let saved = try read() { return NIOSSHPrivateKey(secureEnclaveP256Key: try .init(dataRepresentation: saved)) }
        // After first unlock: a reconnect can happen before the owner is back at the lock screen.
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil) else {
            throw Unavailable(status: errSecParam)
        }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        try write(key.dataRepresentation)
        return NIOSSHPrivateKey(secureEnclaveP256Key: key)
        #endif
    }

    private static let query: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.scenk.bean.ios", kSecAttrAccount: "device-key",
    ]

    private static func read() throws -> Data? {
        var out: CFTypeRef?
        let status = SecItemCopyMatching(query.merging([kSecReturnData: true]) { $1 } as CFDictionary, &out)
        // Any other failure must not look like "no key yet": a new key would lock this device out.
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Unavailable(status: status) }
        return out as? Data
    }

    private static func write(_ data: Data) throws {
        let item = query.merging([kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 }
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw Unavailable(status: status) }
    }
}
