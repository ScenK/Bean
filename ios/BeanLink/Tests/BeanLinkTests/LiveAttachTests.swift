import Crypto
import NIOSSH
import XCTest
@testable import BeanLink

/// Against ios/dev-core.sh's sshd and bean-core. Skipped unless BEAN_DEV points at its folder.
final class LiveAttachTests: XCTestCase {
    private func dev() throws -> URL {
        guard let dir = ProcessInfo.processInfo.environment["BEAN_DEV"] else { throw XCTSkip("BEAN_DEV is not set") }
        return URL(fileURLWithPath: dir)
    }

    private func key(_ dir: URL) throws -> NIOSSHPrivateKey {
        NIOSSHPrivateKey(p256Key: try .init(pemRepresentation: String(contentsOf: dir.appending(path: "test-key.pem"), encoding: .utf8)))
    }

    private func hostKey(_ dir: URL) throws -> String {
        try String(contentsOf: dir.appending(path: "host_key.pub"), encoding: .utf8).split(separator: " ").prefix(2).joined(separator: " ")
    }

    private func run(_ target: Target, _ key: NIOSSHPrivateKey, send: [String] = [], until: @escaping (LinkEvent) -> Bool) -> [LinkEvent] {
        let done = expectation(description: "done")
        let lock = NSLock()
        nonisolated(unsafe) var events: [LinkEvent] = []
        nonisolated(unsafe) var finished = false
        let link = SSHLink(target: target, key: key) { e in
            lock.withLock {
                events.append(e)
                if !finished, until(e) { finished = true; done.fulfill() }
            }
        }
        link.open()
        send.forEach(link.send)
        wait(for: [done], timeout: 15)
        link.close()
        return lock.withLock { events }
    }

    private func target(_ hostKey: String?) -> Target {
        Target(host: "127.0.0.1", port: 2222, user: NSUserName(), hostKey: hostKey)
    }

    func testAttaches() throws {
        let dir = try dev()
        // An old contract is refused with the core's handshake: proof of a round trip that takes no one's place.
        let events = run(target(try hostKey(dir)), try key(dir), send: [#"{"type":"attach","contract":0}"#]) { if case .closed = $0 { true } else { false } }
        guard case .frame(let body)? = events.first else { return XCTFail("no frame: \(events)") }
        XCTAssertTrue(body.contains("Contract version mismatch"), body)
    }

    func testUnknownAndChangedHostsAreRefused() throws {
        let dir = try dev(), real = try hostKey(dir)
        let first = run(target(nil), try key(dir)) { if case .closed = $0 { true } else { false } }
        guard case .unknownHost(let seen)? = first.first else { return XCTFail("\(first)") }
        XCTAssertEqual(seen, real)
        let other = String(openSSHPublicKey: NIOSSHPrivateKey(p256Key: .init()).publicKey)
        let changed = run(target(other), try key(dir)) { if case .closed = $0 { true } else { false } }
        guard case .closed(let why)? = changed.last else { return XCTFail("\(changed)") }
        XCTAssertTrue(why?.contains("identity changed") == true, why ?? "nil")
    }

    func testAnUnknownKeySaysSo() throws {
        let dir = try dev()
        let events = run(target(try hostKey(dir)), NIOSSHPrivateKey(p256Key: .init())) { if case .closed = $0 { true } else { false } }
        guard case .closed(let why)? = events.last else { return XCTFail("\(events)") }
        XCTAssertTrue(why?.contains("doesn't accept this device's key") == true, why ?? "nil")
    }
}
