import CryptoKit
import Foundation
import XCTest
@testable import BeanLink

/// Everything up to the end.
private func drain(_ link: SSHLink) async -> (frames: [Frame], end: LinkEnd) {
    var frames: [Frame] = []
    while true { do { frames.append(try await link.next()) } catch { return (frames, error) } }
}

final class SSHLinkTests: XCTestCase {
    private let key = DeviceKey(Curve25519.Signing.PrivateKey())

    private func server(started: @escaping @Sendable (FakeServer.Command) -> Void = { _ in }, got: @escaping @Sendable (FakeServer.Command, Frame) -> Void = { _, _ in }) async throws -> FakeServer {
        let server = try await FakeServer(accepts: [key], started: started, got: got)
        addTeardownBlock { server.stop() }
        return server
    }

    private func link(_ server: FakeServer, key: DeviceKey? = nil, patience: Duration = .seconds(10)) -> SSHLink {
        let link = SSHLink(target: server.target(fingerprint: server.fingerprint), key: key ?? self.key, patience: patience)
        link.open()
        return link
    }

    private func until(_ what: String, _ met: () -> Bool) async throws {
        for _ in 0..<500 where !met() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(met(), what)
    }

    func testAHostNeverSeenIsReportedAndSentNothing() async throws {
        let server = try await server()
        let link = SSHLink(target: server.target(fingerprint: nil), key: key)
        link.open()
        let end = await drain(link).end
        XCTAssertEqual(end, LinkEnd(.unknownHost(fingerprint: server.fingerprint)))
        XCTAssertFalse(end.mayRetry)
        try await until("hung up") { server.seen.gone == 1 }
        XCTAssertEqual(server.seen.users, [])
    }

    func testAnotherHostKeyIsRefusedBeforeTheUserIsNamed() async throws {
        let server = try await server()
        let link = SSHLink(target: server.target(fingerprint: "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU"), key: key)
        link.open()
        let end = await drain(link).end
        XCTAssertEqual(end, LinkEnd(.hostChanged(fingerprint: server.fingerprint)))
        XCTAssertFalse(end.mayRetry)
        try await until("hung up") { server.seen.gone == 1 }
        XCTAssertEqual(server.seen.users, [])
        XCTAssertEqual(server.seen.commands, [])
    }

    func testTheFingerprintIsWhatSshKeygenPrints() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        for key in [key, DeviceKey(P256.Signing.PrivateKey())] {
            let file = folder.appending(path: "key.pub")
            try key.publicKey.write(to: file, atomically: true, encoding: .utf8)
            let run = Process(), out = Pipe()
            run.executableURL = URL(fileURLWithPath: "/usr/bin/ssh-keygen")
            run.arguments = ["-l", "-f", file.path]
            run.standardOutput = out
            try run.run()
            let said = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            XCTAssertEqual(said.split(separator: " ")[1], Substring(SSHLink.fingerprint(key.key.publicKey)))
        }
    }

    func testBothKindsOfKeyRunTheCommandWithNoPty() async throws {
        let p256 = DeviceKey(P256.Signing.PrivateKey())
        let server = try await FakeServer(accepts: [key, p256], got: { command, frame in command.send(frame) })
        addTeardownBlock { server.stop() }
        for key in [key, p256] {
            let link = link(server, key: key)
            try await link.send(.detach)
            let back = try await link.next()
            XCTAssertEqual(back, .detach)
            link.close()
        }
        XCTAssertEqual(server.seen.commands, Array(repeating: "/usr/local/bin/bean-core attach", count: 2))
        XCTAssertEqual(server.seen.users, ["me", "me"])
        XCTAssertEqual(server.seen.ptys, 0)
    }

    func testAKeyTheServerDoesNotKnow() async throws {
        let server = try await server()
        let end = await drain(link(server, key: DeviceKey(P256.Signing.PrivateKey()))).end
        XCTAssertEqual(end, LinkEnd(.keyRefused))
        XCTAssertFalse(end.mayRetry)
    }

    func testStderrIsNeverAFrame() async throws {
        let server = try await server(started: { command in
            let frame = try! FrameCodec.encode(.bridgeAck(role: "one"))
            command.raw(frame.prefix(9))
            command.complain("a warning\n")
            command.raw(frame.dropFirst(9))
            command.send(.bridgeAck(role: "two"))
            command.complain("zsh: no such thing\n")
            command.exit(1)
        })
        let got = await drain(link(server))
        XCTAssertEqual(got.frames, [.bridgeAck(role: "one"), .bridgeAck(role: "two")])
        XCTAssertEqual(got.end, LinkEnd(.lost("zsh: no such thing"), exitStatus: 1))
    }

    func testExitCodes() async throws {
        for (code, reason) in [(77, LinkEnd.Reason.bridgeFailed), (78, .accessOff), (79, .beanAway), (126, .appMoved), (127, .appMoved)] {
            let server = try await server(started: { command in
                command.complain("some words\n")
                command.exit(code)
            })
            let end = await drain(link(server)).end
            XCTAssertEqual(end, LinkEnd(reason, exitStatus: code))
            XCTAssertTrue(end.mayRetry)
        }
    }

    func testWhatTheCoreSaidBeatsTheBridgesExit() async throws {
        func end(_ said: Frame, _ code: Int) async throws -> LinkEnd {
            let server = try await server(started: { command in
                command.send(said)
                command.exit(code)
            })
            let got = await drain(link(server))
            XCTAssertEqual(got.frames, [])
            return got.end
        }
        let full = Frame.error(Refusal(message: "10 devices are already connected.", code: "shell_limit"))
        func core(_ version: Int) -> Frame {
            .error(Refusal(message: "Contract version mismatch", handshake: Handshake(contract: version, core: "3", platform: "darwin", capabilities: [])))
        }
        var got = try await end(full, 79)
        XCTAssertEqual(got, LinkEnd(.shellLimit, exitStatus: 79))
        got = try await end(core(12), 79)
        XCTAssertEqual(got, LinkEnd(.contractMismatch(coreIsOlder: false), exitStatus: 79))
        got = try await end(core(10), 0)
        XCTAssertEqual(got, LinkEnd(.contractMismatch(coreIsOlder: true), exitStatus: 0))
        got = try await end(.error(Refusal(message: "malformed device")), 79)
        XCTAssertEqual(got, LinkEnd(.refused("malformed device"), exitStatus: 79))
        got = try await end(.unknown(.object(["type": .string("busy"), "generation": .number(3)])), 0)
        XCTAssertEqual(got, LinkEnd(.inUse, exitStatus: 0))
        // Switched off is why the core hung up, whatever it said last.
        got = try await end(.error(Refusal(message: "closing")), 78)
        XCTAssertEqual(got, LinkEnd(.accessOff, exitStatus: 78))
    }

    func testBytesThatAreNoFrameEndIt() async throws {
        var got = await drain(link(try await server(started: { $0.raw(Data([0xFF, 0, 0, 0])) })))
        XCTAssertEqual(got.end.reason, .wire(.oversized(0xFF00_0000)))
        got = await drain(link(try await server(started: { command in
            command.raw(Data([0, 0, 0, 9, 1]))
            command.exit(0)
        })))
        XCTAssertEqual(got.end.reason, .wire(.truncated))
    }

    func testNobodyThereAndNobodyAnswering() async throws {
        let gone = try await server()
        let target = gone.target(fingerprint: gone.fingerprint)
        gone.stop()
        try await Task.sleep(for: .milliseconds(100))
        let refused = SSHLink(target: target, key: key)
        refused.open()
        guard case .unreachable = await drain(refused).end.reason else { return XCTFail() }
        let silent = await drain(link(try await server(), patience: .milliseconds(500))).end
        XCTAssertEqual(silent, LinkEnd(.noAnswer))
    }

    /// What the log says of a connection that hangs: where it stopped.
    func testItKnowsHowFarItGot() async throws {
        let way: [SSHLink.Step] = [.tcp, .hostKey, .keyOffered, .signedIn, .channel, .sent]
        func steps(_ link: SSHLink) async throws -> [SSHLink.Step] {
            try await link.send(.detach)
            do { _ = try await link.next() } catch {}
            return await link.stepsSoFar()
        }
        let silent = try await steps(link(try await server(), patience: .seconds(1)))
        XCTAssertEqual(silent, way)
        let answering = try await steps(link(try await server(got: { command, _ in command.exit(0) })))
        XCTAssertEqual(answering, way + [.outputEnd])
        let server = try await server()
        let stranger = SSHLink(target: server.target(fingerprint: nil), key: key)
        stranger.open()
        _ = await drain(stranger)
        let unpinned = await stranger.stepsSoFar()
        XCTAssertEqual(unpinned, [.tcp])
    }

    func testCancellingTheReaderHangsUp() async throws {
        let server = try await server()
        let link = link(server)
        let reader = Task<LinkEnd, Never> { // spelled out: Xcode 26.5 refused the one-line form
            let got = await drain(link)
            return got.end
        }
        try await until("running") { server.seen.commands.count == 1 }
        reader.cancel()
        let end = await reader.value
        XCTAssertEqual(end, LinkEnd(.closed))
        XCTAssertFalse(end.mayRetry)
        try await until("hung up") { server.seen.gone == 1 }
        do {
            try await link.send(.detach)
            XCTFail("sent on a closed link")
        } catch { XCTAssertEqual(error as? LinkEnd, LinkEnd(.closed)) }
    }

    func testClosingWhileItConnects() async throws {
        let server = try await server()
        let link = link(server)
        async let sent: Void = link.send(.detach)
        link.close()
        let end = await drain(link).end
        XCTAssertEqual(end, LinkEnd(.closed))
        do {
            try await sent
            XCTFail("sent on a closed link")
        } catch { XCTAssertEqual(error as? LinkEnd, LinkEnd(.closed)) }
        try await until("hung up") { server.seen.gone == server.seen.connections }
        XCTAssertEqual(server.seen.commands, [])
    }

    func testAReaderThatIsBehindHoldsTheCoreBack() async throws {
        let count = 256, sent = Counter()
        let words = String(repeating: "x", count: 64 * 1024)
        let server = try await server(started: { command in
            for i in 0..<count { command.send(.failed(id: i, error: words)) { sent.add() } }
        })
        let link = link(server)
        try await until("some came") { sent.value > 0 }
        try await Task.sleep(for: .milliseconds(500))
        let held = sent.value
        XCTAssertLessThan(held, count / 2) // of 16 MiB
        for i in 0..<count {
            guard case .failed(let id, _) = try await link.next() else { return XCTFail() }
            XCTAssertEqual(id, i)
        }
        try await until("all sent") { sent.value == count }
        link.close()
    }

    func testACoreThatIsBehindHoldsTheSenderBack() async throws {
        let (commands, started) = AsyncStream.makeStream(of: FakeServer.Command.self)
        let server = try await server(started: { command in
            command.read(false)
            started.yield(command)
        })
        let link = link(server)
        var running = commands.makeAsyncIterator()
        let first = await running.next()
        let command = try XCTUnwrap(first)
        let count = 12, words = String(repeating: "x", count: 4 * 1024 * 1024), sent = Counter(), full = Counter()
        let senders = (0..<count).map { i in // 48 MiB
            Task {
                do {
                    try await link.send(.failed(id: i, error: words))
                    sent.add()
                } catch is SSHLink.OutboxFull { full.add() }
            }
        }
        try await until("full") { full.value > 0 }
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertLessThan(sent.value, 3) // what fits in SSH's window
        command.readAgain()
        for sender in senders { try await sender.value }
        XCTAssertEqual(sent.value + full.value, count)
        try await until("all there") { server.seen.frames.count == sent.value }
        link.close()
    }
}

final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var n = 0
    var value: Int { lock.withLock { n } }
    func add() { lock.withLock { n += 1 } }
}
