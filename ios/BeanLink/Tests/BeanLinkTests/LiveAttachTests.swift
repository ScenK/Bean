import CryptoKit
import Foundation
import XCTest
@testable import BeanLink

/// The whole attach contract: against a scripted core, and, with one of its env files read, against ios/dev-core.sh (`DevCore`).
final class LiveAttachTests: XCTestCase {
    private let home = UUID(uuidString: "4b33a5fb-dfbf-241c-ba3c-4b234da5abbf")! // HOME_THREAD_ID
    private let key = DeviceKey(Curve25519.Signing.PrivateKey())

    /// What came in, and the end.
    private actor Heard {
        var frames: [Frame] = [], ends: [LinkEnd] = []
        func add(_ frame: Frame) { frames.append(frame) }
        func add(_ end: LinkEnd) { ends.append(end) }
    }

    private func attachment(_ link: SSHLink, _ heard: Heard, shellId: UUID = UUID(), device: DeviceKind = .ios, acks: [String: Int] = [:]) -> Attachment {
        Attachment(link: link, shellId: shellId, device: device, acks: acks, onFrame: { await heard.add($0) }, onEnd: { await heard.add($0) })
    }

    private func until(_ what: String, seconds: Int = 5, _ met: () async -> Bool) async throws {
        for _ in 0..<(seconds * 100) { if await met() { return } else { try await Task.sleep(for: .milliseconds(10)) } }
        XCTFail("never: \(what)")
    }

    private static func handshake(_ contract: Int = 11) -> Handshake {
        Handshake(contract: contract, core: "3.261230.1", platform: "darwin", capabilities: [], ops: ["chatAttach", "roomSubscribe", "roomSend"])
    }

    /// Answers as the core does.
    private func core(contract: Int = 11) async throws -> FakeServer {
        let server = try await FakeServer(accepts: [key], got: { command, frame in
            switch frame {
            case .attach: command.send(.attached(handshake: Self.handshake(contract), generation: 4, clientId: -2))
            case .resume: command.send(.push(mountId: "m", seq: 8, kind: "delegate", payload: nil))
            case .call(let id, "roomSubscribe", let args):
                command.send(.result(id: id, value: .object([
                    "mode": .string("snapshot"), "chatId": args[0], "incarnation": .string("i"), "rev": .number(1), "meta": .null,
                    "totalCount": .number(0), "items": .array([]), "hasMoreBefore": .bool(false),
                ])))
            case .call(let id, "roomSend", let args):
                guard case .object(let o) = args[0], o["message"] != .string("no") else {
                    return command.send(.result(id: id, value: .object(["refused": .string("Not now.")])))
                }
                command.send(.event(kind: "threads", payload: nil))
                command.send(.result(id: id, value: .object(["chatId": o["chatId"]!, "incarnation": .string("i"), "rev": .number(2), "state": .string("running")])))
            case .call(_, "slow", _): break
            case .call(let id, "bad", _): command.send(.failed(id: id, error: "bad is not allowed over a remote attach."))
            case .call(let id, _, _): command.send(.result(id: id, value: nil))
            case .detach: command.exit(79)
            default: break
            }
        })
        addTeardownBlock { server.stop() }
        return server
    }

    private func link(_ server: FakeServer) -> SSHLink {
        SSHLink(target: server.target(fingerprint: server.fingerprint), key: key, patience: .seconds(10))
    }

    func testTheWholeRoundTrip() async throws {
        let server = try await core(), heard = Heard(), shellId = UUID(), mount = UUID(), message = UUID()
        let it = attachment(link(server), heard, shellId: shellId, acks: ["m": 7])
        let handshake = try await it.attach()
        XCTAssertEqual(handshake.contract, 11)
        try await it.chatAttach(mountId: mount)
        guard case .snapshot(let room) = try await it.roomSubscribe(chatId: home, mountId: mount, tailLimit: 80) else { return XCTFail() }
        XCTAssertEqual(room.cursor.chatId, home.wire)
        try await it.roomSend(chatId: home, mountId: mount, clientMsgId: message, message: "周六去哪儿？")
        await it.look(at: Attention(foreground: true, idleS: 0, activeChatId: home.wire))
        await it.detach()
        try await until("over") { await heard.ends.count == 1 }

        let ends = await heard.ends, frames = await heard.frames
        XCTAssertEqual(ends, [LinkEnd(.closed, exitStatus: 79)])
        XCTAssertEqual(frames, [.push(mountId: "m", seq: 8, kind: "delegate", payload: nil), .event(kind: "threads", payload: nil)])
        // The beat on attaching comes whenever its task gets to it.
        let sent = server.seen.frames.filter { if case .heartbeat(_, nil) = $0 { false } else { true } }
        XCTAssertEqual(sent, [
            .attach(Attach(shellId: shellId.wire, contract: 11, minContract: 11, maxContract: 11, ifFree: true, device: Device(kind: "ios"))),
            .resume(acks: ["m": 7]),
            .call(id: 1, op: "chatAttach", args: [.string(mount.wire)]),
            .call(id: 2, op: "roomSubscribe", args: [.string(home.wire), .object(["mountId": .string(mount.wire), "tailLimit": .number(80)])]),
            .call(id: 3, op: "roomSend", args: [.object([
                "chatId": .string(home.wire), "mountId": .string(mount.wire), "clientMsgId": .string(message.wire), "message": .string("周六去哪儿？"), "source": .string("typed"),
            ])]),
            .heartbeat(acks: ["m": 8], attention: Attention(foreground: true, idleS: 0, activeChatId: home.wire)),
            .detach,
        ])
    }

    /// The core can hang up before `detach` gets any further: that is still this side's wish.
    func testACoreThatHangsUpAtOnceOnADetach() async throws {
        let link = link(try await core())
        link.open()
        link.leaving()
        try await link.send(.detach)
        do {
            _ = try await link.next()
            XCTFail("a frame")
        } catch { XCTAssertEqual(error, LinkEnd(.closed, exitStatus: 79)) }
    }

    func testCallsFailInTheCoresWordsAndEndWithTheConnection() async throws {
        let server = try await core(), heard = Heard(), link = link(server)
        let it = attachment(link, heard)
        _ = try await it.attach()
        func failure(_ call: () async throws -> Void) async -> Error? { do { try await call(); return nil } catch { return error } }
        let bad = await failure { try await it.call("bad") }
        XCTAssertEqual(bad as? Attachment.CallFailed, .init(message: "bad is not allowed over a remote attach."))
        let refused = await failure { try await it.roomSend(chatId: self.home, mountId: UUID(), clientMsgId: UUID(), message: "no") }
        XCTAssertEqual(refused as? Attachment.CallFailed, .init(message: "Not now."))

        let givenUp = Task { try await it.call("slow") }
        try await Task.sleep(for: .milliseconds(50))
        givenUp.cancel()
        let cancelled = await failure { _ = try await givenUp.value }
        XCTAssertTrue(cancelled is CancellationError)

        let waiting = Task { try await it.call("slow") }
        try await until("asked") { server.seen.frames.contains { if case .call(_, "slow", _) = $0 { true } else { false } } }
        link.close()
        let cut = await failure { _ = try await waiting.value }
        XCTAssertEqual(cut as? LinkEnd, LinkEnd(.closed))
        let late = await failure { try await it.call("slow") }
        XCTAssertEqual(late as? LinkEnd, LinkEnd(.closed))
        try await until("told") { await heard.ends == [LinkEnd(.closed)] }
    }

    func testACoreOfAnotherVersionIsLeftAlone() async throws {
        let server = try await core(contract: 10)
        do {
            _ = try await attachment(link(server), Heard()).attach()
            XCTFail("attached")
        } catch { XCTAssertEqual(error as? LinkEnd, LinkEnd(.contractMismatch(coreIsOlder: true))) }
        XCTAssertEqual(server.seen.frames.count, 1)
    }

    /// A real sshd, bridge and core. The message's answer needs no model: that it is in the chat is enough.
    func testAgainstTheDevCore() async throws {
        let core = try DevCore.fromEnvironment(), key = core.key
        var target = core.target(fingerprint: nil)
        func attachment(_ link: SSHLink, _ heard: Heard, shellId: UUID = UUID()) -> Attachment {
            self.attachment(link, heard, shellId: shellId, device: core.device)
        }

        func refused(_ target: Target, _ key: DeviceKey) async -> LinkEnd.Reason? {
            do { _ = try await attachment(SSHLink(target: target, key: key), Heard()).attach(); return nil } catch { return (error as? LinkEnd)?.reason }
        }
        guard case .unknownHost(let fingerprint)? = await refused(target, key) else { return XCTFail() }
        target.fingerprint = "SHA256:other"
        let changed = await refused(target, key)
        XCTAssertEqual(changed, .hostChanged(fingerprint: fingerprint))
        target.fingerprint = fingerprint
        let stranger = await refused(target, self.key)
        XCTAssertEqual(stranger, .keyRefused)

        let heard = Heard(), mount = UUID(), text = "hello \(UUID())"
        let link = SSHLink(target: target, key: key), shellId = UUID()
        let it = attachment(link, heard, shellId: shellId)
        let handshake = try await it.attach()
        XCTAssertEqual(handshake.ops?.contains("pushRegister"), true)
        try await it.chatAttach(mountId: mount)
        guard case .snapshot(let room) = try await it.roomSubscribe(chatId: home, mountId: mount, tailLimit: 80) else { return XCTFail() }
        await it.look(at: Attention(foreground: true, idleS: 0, activeChatId: home.wire))
        try await it.pushRegister(token: Data(repeating: 0xAB, count: 32), mac: UUID())
        try await it.call("pushUnregister")
        let clientMsgId = UUID()
        for _ in 0..<2 { try await it.roomSend(chatId: home, mountId: mount, clientMsgId: clientMsgId, message: text) } // taken once
        try await until("the message is in the chat", seconds: 20) {
            await heard.frames.contains { frame in
                guard case .room(.delta(let delta)) = frame else { return false }
                return delta.ops.contains { if case .put(let row, _) = $0 { row.fields["text"] == .string(text) } else { false } }
            }
        }
        guard case .snapshot(let after) = try await it.roomSubscribe(chatId: home, mountId: mount) else { return XCTFail() }
        XCTAssertEqual(after.items.filter { $0.fields["text"] == .string(text) }.count, 1)
        XCTAssertEqual(after.cursor.incarnation, room.cursor.incarnation)

        // Home's mount can't start another chat; one of its own can.
        do {
            try await it.roomSend(chatId: UUID(), mountId: mount, clientMsgId: UUID(), message: "psst", startPrivate: true)
            XCTFail("two chats on one mount")
        } catch { XCTAssertTrue(error is Attachment.CallFailed, "\(error)") }
        let own = UUID()
        try await it.chatAttach(mountId: own)
        try await it.roomSend(chatId: UUID(), mountId: own, clientMsgId: UUID(), message: "psst", startPrivate: true)

        // The next connection goes on with the same mount, from where this one was; a detach ends the mount.
        link.close()
        try await until("over") { await heard.ends.count == 1 }
        for left in [false, true] {
            let next = attachment(SSHLink(target: target, key: key), Heard(), shellId: shellId)
            _ = try await next.attach()
            try await next.chatAttach(mountId: mount)
            do {
                guard case .delta = try await next.roomSubscribe(chatId: home, mountId: mount, since: after.cursor) else { return XCTFail() }
                XCTAssertFalse(left)
            } catch { XCTAssertTrue(left && error is Attachment.CallFailed, "\(error)") }
            await next.detach()
        }

        // An app that knows only its old mount gets another, and one that knows none lets go of what it left.
        let again = SSHLink(target: target, key: key), back = attachment(again, Heard(), shellId: shellId)
        _ = try await back.attach()
        let (rotated, _) = try await back.openRoom(chatId: home, mountId: mount, tailLimit: 5)
        XCTAssertNotEqual(rotated, mount)
        again.close()
        try await Attachment.detachLeftovers(over: SSHLink(target: target, key: key), shellId: shellId, device: core.device)
        let fresh = attachment(SSHLink(target: target, key: key), Heard(), shellId: shellId)
        _ = try await fresh.attach()
        let (another, _) = try await fresh.openRoom(chatId: home, mountId: rotated, tailLimit: 5)
        XCTAssertNotEqual(another, rotated)
        await fresh.detach()
    }
}
