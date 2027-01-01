import CryptoKit
import Foundation
import XCTest
@testable import BeanLink

/// What `ios/dev-core.sh --stub` promises the app's tests: its data, its answers, its faults and its other device.
final class StubCoreTests: XCTestCase {
    private let home = UUID(uuidString: "4b33a5fb-dfbf-241c-ba3c-4b234da5abbf")! // HOME_THREAD_ID
    private var core: DevCore!
    private var control: StubControl!
    private var fingerprint = ""

    override func setUp() async throws {
        core = try DevCore.fromEnvironment(stub: true)
        control = core.control!
        try await control("reset")
        fingerprint = try await control("status")["fingerprint"]?.text ?? ""
    }

    override func tearDown() async throws { try await control?("reset") }

    /// The app tells the person what to do by these words of the core (`PushTrouble`).
    func testATokenThatAnotherKeyHasIsRefused() async throws {
        let token = Data(UUID().uuidString.replacing("-", with: "").utf8), it = attachment(link())
        try await control("takeToken", ["push": .string(token.map { String(format: "%02x", $0) }.joined())])
        _ = try await it.attach()
        addTeardownBlock { await it.detach() }
        do {
            try await it.pushRegister(token: token, mac: UUID())
            XCTFail("not refused")
        } catch let no as Attachment.CallFailed { XCTAssertTrue(no.message.contains("Another device key"), no.message) }
        try await it.pushRegister(token: Data(UUID().uuidString.replacing("-", with: "").utf8), mac: UUID())
        try await it.pushUnregister()
    }

    private struct Chat {
        let it: Attachment, id: UUID, mount: UUID

        func tail(_ limit: Int = 20) async throws -> RoomSnapshot {
            guard case .snapshot(let room) = try await it.roomSubscribe(chatId: id, mountId: mount, tailLimit: limit) else { throw LinkEnd(.lost("no snapshot")) }
            return room
        }

        func say(_ text: String, create: RoomCreate? = nil) async throws {
            let reply = try await it.roomSend(RoomSend(chatId: id, mountId: mount, clientMsgId: UUID(), message: text, create: create))
            if case .refused(let why, _) = reply { throw Attachment.CallFailed(message: why) }
        }

        /// The newest row that is `right`, once there is one.
        func row(_ what: String, seconds: Int = 10, _ right: (WireRow) -> Bool) async throws -> WireRow {
            for _ in 0..<(seconds * 20) {
                if let row = try await tail().items.last(where: right) { return row }
                try await Task.sleep(for: .milliseconds(50))
            }
            let tail = try await tail().items.suffix(3).map { "\($0.kind): \($0.fields["text"]?.text ?? $0.fallbackText ?? "")" }
            throw Attachment.CallFailed(message: "never: \(what); the chat ends with \(tail)")
        }

        func reply(_ text: String) async throws -> WireRow { try await row(text) { $0.kind == "reply" && $0.fields["text"]?.text?.contains(text) == true } }
    }

    private func link(_ fingerprint: String? = nil) -> SSHLink { SSHLink(target: core.target(fingerprint: fingerprint ?? self.fingerprint), key: core.key) }
    private func attachment(_ link: SSHLink, shellId: UUID = UUID(), onEnd: @escaping @Sendable (LinkEnd) async -> Void = { _ in }) -> Attachment {
        Attachment(link: link, shellId: shellId, device: core.device, features: ["routineDrafts", "noteLink", "coordinationCards", "sproutRunOnce"], onFrame: { _ in }, onEnd: onEnd)
    }
    private func end(_ fingerprint: String? = nil) async -> LinkEnd.Reason? {
        do { _ = try await attachment(link(fingerprint)).attach(); return nil } catch { return (error as? LinkEnd)?.reason }
    }

    /// `id` = a chat there is; nil = a new one, which `first` starts. `on` = the connection it is on: a key has one at a time.
    private func chat(_ id: UUID? = nil, first: String = "hello", on: Attachment? = nil, onEnd: @escaping @Sendable (LinkEnd) async -> Void = { _ in }) async throws -> Chat {
        let it: Attachment
        if let on { it = on } else {
            it = attachment(link(), onEnd: onEnd)
            _ = try await it.attach()
            addTeardownBlock { await it.detach() }
        }
        let chat = Chat(it: it, id: id ?? UUID(), mount: UUID())
        try await it.chatAttach(mountId: chat.mount)
        if id == nil {
            try await chat.say(first, create: RoomCreate())
            _ = try await chat.row("an answer") { $0.kind == "reply" }
        }
        return chat
    }

    func testItsDataIsThere() async throws {
        let chat = try await chat(home)
        guard case .snapshot(let all) = try await chat.it.roomSubscribe(chatId: home, mountId: chat.mount) else { return XCTFail() }
        XCTAssertGreaterThan(try JSONEncoder().encode(all.items).count, 1_900_000)
        XCTAssertEqual(all.items.filter { $0.kind == "post" && $0.fields["sprout"]?.text == "nightly" }.count, 2)

        let titles = try await chat.it.chatThreadList().map(\.title)
        XCTAssertTrue(Set(["A long task chat", "A short task chat"]).isSubset(of: titles), "\(titles)")
        let projects = try await chat.it.listProjects()
        XCTAssertEqual(projects.map(\.name), ["demo"])
        let synced = try await chat.it.syncedChatList()
        XCTAssertEqual(synced.map(\.adoptable).sorted { $0 && !$1 }, [true, false])
        // Reading one, live before or not, links it to no chat.
        for one in synced {
            let said = try await chat.it.syncedChatGet(surface: one.surface, conversationId: one.conversationId, mountId: chat.mount)
            XCTAssertEqual(said.map(\.role).first, "user", "\(said)")
            XCTAssertEqual(said.count, 2)
        }
        let after = try await chat.it.syncedChatList()
        XCTAssertEqual(after, synced)
        let chats = try await chat.it.chatThreadList().map(\.title)
        XCTAssertEqual(chats, titles)
        let skills = try await chat.it.listSkills()
        XCTAssertEqual(skills.first { $0.name == "draft-reply" }?.target, "chat")
        XCTAssertNotEqual(skills.first { $0.name == "review-pr" }?.target, "chat")
        let clis = try await chat.it.availableClis()
        XCTAssertEqual(clis, ["claude"])

        let notes = try await chat.it.listNotes()
        let body = try XCTUnwrap(notes.first { $0.title == "Demo ideas" }?.body)
        let image = try XCTUnwrap(body.firstMatch(of: /bean-image:([0-9a-f-]{36})/)?.1)
        let picture = try await chat.it.noteImage(id: String(image))
        XCTAssertEqual(picture?.hasPrefix("data:image/png;base64,"), true)

        // Nothing that would start by itself is on.
        let sprouts = try await chat.it.routinesList(), states = try await chat.it.routinesState()
        XCTAssertEqual(sprouts.filter { $0.enabled && ($0.cron != nil || $0.watch != nil) }, [])
        XCTAssertEqual(states["nightly"]?.history.compactMap(\.quiet), ["Nothing changed."])
    }

    func testEveryCardAndReplyComesByItsWord() async throws {
        let chat = try await chat(first: "good morning")
        _ = try await chat.reply("Stub reply: good morning")
        for (word, kind) in [
            ("run", "proposal"), ("note", "note"), ("skill", "skill"), ("send", "send"), ("routine", "routine"), ("signal", "coordination"), ("group", "coordination"),
            ("delegate", "delegate"), ("sprout", "sprout"), ("todo", "todo"), ("offer", "offer"), ("plan", "plan"),
        ] {
            try await chat.say("stub:\(word)")
            _ = try await chat.reply("Here is a \(word) card.")
            let card = try await chat.row("a \(word) card") { $0.kind == kind && $0.fields["state"] == .string("pending") }
            if kind == "routine" { XCTAssertNil(card.fields["card"]?["problem"]) }
        }
        try await chat.say("stub:flaky")
        _ = try await chat.reply("after a retry")
        try await chat.say("stub:error")
        _ = try await chat.row("an error to try again") { $0.fields["retry"] != nil }
        try await chat.say("stub:cut")
        _ = try await chat.reply("cut off")

        // Two chats at once: each gets its own answer, whichever is first.
        let slow = try await self.chat(on: chat.it), quick = try await self.chat(on: chat.it)
        try await slow.say("stub:slow")
        try await quick.say("quick one")
        _ = try await quick.reply("Stub reply: quick one")
        let early = try await slow.tail().items
        XCTAssertFalse(early.contains { $0.fields["text"]?.text?.contains("slowly") == true })
        _ = try await slow.reply("Stub reply, slowly.")

        try await chat.say("stub:hang")
        for _ in 0..<100 where try await chat.tail().meta["turn"]?["id"] == nil { try await Task.sleep(for: .milliseconds(20)) }
        let running = try await chat.tail().meta["turn"]?["id"]?.text, turn = try XCTUnwrap(running)
        let stopped = try await chat.it.roomStop(chatId: chat.id, .turn(turn))
        XCTAssertEqual(stopped, .done)
    }

    func testItsAgent() async throws {
        let chat = try await chat(), projects = try await chat.it.listProjects()
        func ask(_ text: String) async throws {
            var send = RoomAgentSend(chatId: chat.id, mountId: chat.mount, clientMsgId: UUID(), message: text, to: ["claude"], incarnation: try await chat.tail().cursor.incarnation)
            send.projectPath = projects.first?.path
            guard case .sent(_, let legs) = try await chat.it.roomAgentSend(send) else { return XCTFail("nobody got it") }
            XCTAssertEqual(legs.map(\.reason), [nil])
        }
        try await ask("hello")
        _ = try await chat.row("the agent's answer") { $0.fields["agent"] == .string("claude") && $0.fields["text"]?.text?.contains("Stub agent: done.") == true && $0.fields["footer"] != nil }
        try await ask("agent:image")
        let shown = try await chat.reply("Here is the picture")
        let path = try XCTUnwrap(shown.fields["text"]?.text?.firstMatch(of: /\((file:[^)]+)\)/)?.1)
        let preview = try await chat.it.chatPreviewFile(String(path), mountId: chat.mount)
        XCTAssertEqual(preview.kind, "image")

        try await ask("agent:hang")
        var live: JSON?
        for _ in 0..<200 where live?["state"] != .string("busy") {
            live = try await chat.tail().meta["live"]?.list?.first
            try await Task.sleep(for: .milliseconds(20))
        }
        let session = try XCTUnwrap(live?["sessionId"]?.text), turns = Int(try XCTUnwrap(live?["turns"]?.number))
        let at = try await chat.tail().cursor
        let interrupted = try await chat.it.roomLive(.interrupt(sessionId: session, turns: turns), chatId: chat.id, incarnation: at.incarnation, mountId: chat.mount, clientMsgId: UUID())
        XCTAssertEqual(interrupted, .done)
        _ = try await chat.row("the interrupted turn") { $0.fields["footer"]?.text?.contains("interrupted") == true }
        let ended = try await chat.it.roomLive(.end(sessionIds: [session]), chatId: chat.id, incarnation: at.incarnation, mountId: chat.mount, clientMsgId: UUID())
        XCTAssertEqual(ended, .done)

        try await chat.say("stub:delegate")
        let card = try await chat.row("a delegate card") { $0.kind == "delegate" }
        _ = try await chat.it.roomCard(RoomCard(chatId: chat.id, mountId: chat.mount, clientMsgId: UUID(), cardId: card.id, tap: .confirm))
        _ = try await chat.row("the delegate's end") { $0.id == card.id && $0.fields["state"] == .string("done") }
    }

    func testTheOtherDevice() async throws {
        let chat = try await chat(), control = control!
        try await control("open", ["chatId": .id(chat.id)])
        func card() async throws -> WireRow {
            let before = Set(try await chat.tail().items.map(\.id))
            try await chat.say("stub:note")
            return try await chat.row("a note card") { $0.kind == "note" && !before.contains($0.id) }
        }
        // Both at once: one of the two gets it, whichever is first, and the note is saved once.
        let before = try await chat.it.listNotes().filter { $0.title == "Stub note" }.count
        for _ in 0..<5 {
            let id = try await card().id
            async let theirs = control("claim", ["chatId": .id(chat.id), "cardId": .string(id)])
            async let mine = chat.it.roomCard(RoomCard(chatId: chat.id, mountId: chat.mount, clientMsgId: UUID(), cardId: id, tap: .confirm))
            let got = try await (theirs["reply"]?["accepted"] == .bool(true), { if case .accepted = $0 { true } else { false } }(mine))
            XCTAssertNotEqual(got.0, got.1, "one card, one claim")
            _ = try await chat.row("the note is saved") { $0.id == id && $0.fields["state"] == .string("saved") }
        }
        let after = try await chat.it.listNotes().filter { $0.title == "Stub note" }.count
        XCTAssertEqual(after - before, 5)

        // Theirs first, for certain.
        let taken = try await card().id
        try await control("claim", ["chatId": .id(chat.id), "cardId": .string(taken)])
        guard case .refused(_, let by) = try await chat.it.roomCard(RoomCard(chatId: chat.id, mountId: chat.mount, clientMsgId: UUID(), cardId: taken, tap: .confirm)) else { return XCTFail() }
        XCTAssertEqual(by, "ios")

        let edited = try await card().id
        let reply = try await control("edit", ["chatId": .id(chat.id), "cardId": .string(edited), "edits": CardEdit.note(title: "Theirs", body: "Changed there.").json])
        XCTAssertEqual(reply["reply"]?["accepted"], .bool(true))
        let row = try await chat.row("the card as they left it") { $0.id == edited }
        XCTAssertEqual(row.fields["note"]?["title"], .string("Theirs"))
        try await control("edit", ["chatId": .id(chat.id)]) // the newest that waits
        _ = try await chat.row("the card they dismissed") { $0.id == edited && $0.fields["state"] == .string("dismissed") }
    }

    func testEveryFault() async throws {
        for (status, reason) in [(77, LinkEnd.Reason.bridgeFailed), (78, .accessOff), (79, .beanAway)] {
            try await control.set(["exit": .int(status)])
            let end = await end()
            XCTAssertEqual(end, reason)
        }
        try await control("reset")
        try await control.set(["shellLimit": .bool(true)])
        let full = await end()
        XCTAssertEqual(full, .shellLimit)

        try await control("reset")
        try await control.set(["app": .bool(true), "unknown": .bool(true)])
        let handshake = try await attachment(link()).attach()
        XCTAssertEqual(handshake.app, true)
        let newer = try await chat()
        let strange = try await newer.tail()
        XCTAssertEqual(strange.items.suffix(3).map(\.kind), ["stub-hologram", "stub-hologram-card", "stub-hologram-card"])
        XCTAssertFalse(strange.items.suffix(3).contains { $0.fallbackText == nil })
        XCTAssertEqual(strange.totalCount, strange.items.count)

        try await control("reset")
        let late = try await chat()
        try await control.set(["delayMs": .number(400)])
        let asked = ContinuousClock.now
        _ = try await late.it.homePending()
        XCTAssertGreaterThan(ContinuousClock.now - asked, .milliseconds(390))

        // An answer that is lost: it was done all the same.
        try await control("reset")
        let lost = try await chat()
        try await control.set(["drop": .string("chatThreadRename")])
        do {
            try await lost.it.chatThreadRename(id: lost.id, title: "Renamed in the dark")
            XCTFail("it was answered")
        } catch { XCTAssertTrue(error is LinkEnd, "\(error)") }
        try await control("reset")
        let titles = try await chat(lost.id).it.chatThreadList().map(\.title)
        XCTAssertTrue(titles.contains("Renamed in the dark"))

        let cut = expectation(description: "the connection broke")
        _ = try await chat(onEnd: { _ in cut.fulfill() })
        try await control("cut")
        await fulfillment(of: [cut], timeout: 5)

        try await control("unreachable", ["on": .bool(true)])
        guard case .unreachable? = await end() else { return XCTFail("reachable") }
        try await control("unreachable", ["on": .bool(false)])
        let back = await end()
        XCTAssertNil(back)

        let answer = try await control("rotateHostKey"), rotated = try XCTUnwrap(answer["fingerprint"]?.text)
        XCTAssertNotEqual(rotated, fingerprint)
        let changed = await end()
        XCTAssertEqual(changed, .hostChanged(fingerprint: rotated))
        let trusted = await end(rotated)
        XCTAssertNil(trusted)
    }

    func testTheControlServerTakesOnlyItsTokenAndItsCommands() async throws {
        func refusal(_ control: StubControl, _ what: String, _ more: [String: JSON] = [:]) async -> String? {
            do { try await control(what, more); return nil } catch { return (error as? StubControl.Refused)?.message }
        }
        let stranger = await refusal(StubControl(port: control.port, token: String(repeating: "0", count: 64)), "status")
        XCTAssertEqual(stranger, "wrong token")
        for what in ["add", "authorize", "constructor"] {
            let no = await refusal(control, what, ["key": .string(DeviceKey(Curve25519.Signing.PrivateKey()).publicKey)])
            XCTAssertEqual(no, "no such command: \(what)")
        }
        let fault = await refusal(control, "set", ["faults": .object(["exit": .number(1)])])
        XCTAssertEqual(fault, "no such fault: exit = 1")
        let push = await refusal(control, "push", ["device": .string("--help"), "payload": .object([:])])
        XCTAssertEqual(push, "no such simulator or app")
    }
}
