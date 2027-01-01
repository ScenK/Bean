import CryptoKit
import Foundation
import Network
import XCTest
@testable import BeanLink

/// The core `ios/dev-core.sh` runs, as its `ios.env` or `ipad.env` says it: BEAN_DEV_PORT, BEAN_DEV_DEVICE and BEAN_DEV_KEY, and for a stub
/// BEAN_DEV_CONTROL_PORT and BEAN_DEV_CONTROL_TOKEN. For `xcodebuild test`, each with TEST_RUNNER_ before it.
struct DevCore {
    struct Misconfigured: LocalizedError {
        let errorDescription: String?
    }

    let port: Int
    let device: DeviceKind
    let key: DeviceKey
    let control: StubControl?

    /// Skips the test when nothing of it is set, and fails it when only some is. `stub` = the test needs one, and skips on another core.
    static func fromEnvironment(stub: Bool = false) throws -> DevCore {
        let set = ProcessInfo.processInfo.environment.filter { $0.key.hasPrefix("BEAN_DEV") && !$0.value.isEmpty }
        if set.isEmpty { throw XCTSkip("no ios/dev-core.sh: BEAN_DEV_PORT and the others aren't set") }
        let steered = stub || set.keys.contains { $0.hasPrefix("BEAN_DEV_CONTROL") }
        if stub && !set.keys.contains(where: { $0.hasPrefix("BEAN_DEV_CONTROL") }) { throw XCTSkip("not a --stub core") }
        let missing = (["BEAN_DEV_PORT", "BEAN_DEV_DEVICE", "BEAN_DEV_KEY"] + (steered ? ["BEAN_DEV_CONTROL_PORT", "BEAN_DEV_CONTROL_TOKEN"] : [])).filter { set[$0] == nil }
        guard missing.isEmpty else { throw Misconfigured(errorDescription: "\(missing.joined(separator: ", ")) not set: source the core's ios.env or ipad.env") }
        guard let port = Int(set["BEAN_DEV_PORT"]!), let device = DeviceKind(rawValue: set["BEAN_DEV_DEVICE"]!) else {
            throw Misconfigured(errorDescription: "BEAN_DEV_PORT is a port, and BEAN_DEV_DEVICE is ios or ipad")
        }
        var control: StubControl?
        if steered {
            guard let port = set["BEAN_DEV_CONTROL_PORT"].flatMap(NWEndpoint.Port.init) else { throw Misconfigured(errorDescription: "BEAN_DEV_CONTROL_PORT is a port") }
            control = StubControl(port: port, token: set["BEAN_DEV_CONTROL_TOKEN"]!)
        }
        let key = try P256.Signing.PrivateKey(pemRepresentation: String(contentsOfFile: set["BEAN_DEV_KEY"]!, encoding: .utf8))
        return DevCore(port: port, device: device, key: DeviceKey(key), control: control)
    }

    func target(fingerprint: String?) -> Target { Target(host: "127.0.0.1", port: port, user: NSUserName(), fingerprint: fingerprint) }
}

/// The stub core's control server (`ios/stub/control.mjs`): a JSON line there, a JSON line back.
struct StubControl: Sendable {
    struct Refused: LocalizedError, Equatable {
        let message: String
        var errorDescription: String? { message }
    }

    let port: NWEndpoint.Port
    let token: String

    /// Its answer; throws `Refused` when it says no.
    @discardableResult
    func callAsFunction(_ what: String, _ more: [String: JSON] = [:]) async throws -> JSON {
        let ask = JSON.object(more.merging(["token": .string(token), "do": .string(what)]) { _, new in new })
        let connection = NWConnection(host: "127.0.0.1", port: port, using: .tcp)
        connection.start(queue: .global())
        defer { connection.cancel() }
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            connection.send(content: (try? JSONEncoder().encode(ask)).map { $0 + Data("\n".utf8) }, completion: .contentProcessed { error in
                if let error { c.resume(throwing: error) } else { c.resume() }
            })
        }
        var line = Data()
        while line.last != UInt8(ascii: "\n") {
            line += try await withCheckedThrowingContinuation { (c: CheckedContinuation<Data, Error>) in
                connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { data, _, _, error in
                    if let data { c.resume(returning: data) } else { c.resume(throwing: error ?? Refused(message: "the control server hung up")) }
                }
            }
        }
        let answer = try JSONDecoder().decode(JSON.self, from: line)
        guard answer["ok"] == .bool(true) else { throw Refused(message: answer["error"]?.text ?? "no") }
        return answer
    }

    func set(_ faults: [String: JSON]) async throws { try await self("set", ["faults": .object(faults)]) }
}
