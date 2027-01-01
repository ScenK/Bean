import CryptoKit
import Foundation
import XCTest
@testable import BeanLink

/// The typed ops, over a real link: each sends the golden call the core's wire-golden.test.ts takes, and reads the golden answer.
final class OpsTests: XCTestCase {
    private let key = DeviceKey(Curve25519.Signing.PrivateKey())
    private let chat = UUID(uuidString: "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b")!
    private let mount = UUID(uuidString: "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c")!
    private let msg = UUID(uuidString: "8b9c0d1e-2f3a-4b4c-8d5e-6f7a8b9c0d1e")!
    private let opening = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d"
    private let png = Data(base64Encoded: "iVBORw0KGgo=")!
    private var cursor: RoomCursor { RoomCursor(chatId: chat.wire, incarnation: opening, rev: 42) }
    private func at(_ rev: Int) -> RoomCursor { RoomCursor(chatId: chat.wire, incarnation: opening, rev: rev) }

    /// `call-…` and `result-…` by the rest of their names.
    static func golden(_ type: String) throws -> [String: Frame] {
        Dictionary(uniqueKeysWithValues: try FrameCodecTests.golden().filter { $0.name.hasPrefix(type + "-") }.map {
            (String($0.name.dropFirst(type.count + 1)), try JSONDecoder().decode(Frame.self, from: $0.body))
        })
    }

    private func attached(ops: [String]?, features: [String]? = nil, _ got: @escaping @Sendable (FakeServer.Command, Int, String, [JSON]) -> Void) async throws -> (Attachment, FakeServer) {
        let server = try await FakeServer(accepts: [key], got: { command, frame in
            switch frame {
            case .attach: command.send(.attached(handshake: Handshake(contract: 11, core: "3", platform: "darwin", capabilities: [], ops: ops), generation: 1, clientId: -2))
            case .call(let id, let op, let args): got(command, id, op, args)
            case .detach: command.exit(79)
            default: break
            }
        })
        let link = SSHLink(target: server.target(fingerprint: server.fingerprint), key: key, patience: .seconds(10))
        addTeardownBlock {
            link.close()
            server.stop()
        }
        let it = Attachment(link: link, shellId: UUID(), device: .ios, features: features, onFrame: { _ in }, onEnd: { _ in })
        _ = try await it.attach()
        return (it, server)
    }

    func testEveryOpSendsItsGoldenCallAndReadsItsAnswer() async throws {
        let calls = try Self.golden("call"), results = try Self.golden("result")
        let (it, server) = try await attached(ops: nil) { command, id, op, args in
            let known = calls.first { if case .call(_, op, args) = $0.value { true } else { false } }
            guard let known, case .result(_, let value)? = results[known.key] else { return command.send(.failed(id: id, error: "not golden: \(op) \(args)")) }
            command.send(.result(id: id, value: value))
        }
        func same<T: Equatable>(_ got: T, _ expected: T, line: UInt = #line) { XCTAssertEqual(got, expected, line: line) }
        let done = RoomDone.done, picture = ImageData(data: png, mimeType: "image/png")

        try await it.chatAttach(mountId: mount)
        same(try await it.roomSubscribe(chatId: chat, mountId: mount, since: cursor, tailLimit: 80), .delta(cursor, []))
        same(try await it.roomSend(RoomSend(chatId: chat, mountId: mount, clientMsgId: msg, message: "周六去哪儿？")), .admitted(cursor, .running))
        same(try await it.roomSend(RoomSend(
            chatId: chat, mountId: mount, clientMsgId: msg, message: "/plan 周末", source: .skill, display: "周末 🗓️", quote: RoomQuote(id: "r1", from: "Bean", text: "去海边", excerpt: "海"),
            images: [picture], effort: "high", bindingGeneration: "g1", cardId: "c1", retryRowId: "u1", documentId: "d1")), .admitted(cursor, .queued))
        same(try await it.roomSend(RoomSend(chatId: chat, mountId: mount, clientMsgId: msg, message: "psst", create: RoomCreate(
            incognito: true, notSaved: true, noteSlug: "trip", spinOff: .init(title: "Trip", brief: "Where to")))), .admitted(at(1), .running))
        guard case .page(cursor, let rows, true, "2026-12-29T22:10:00.000Z") = try await it.roomLoadOlder(cursor, before: "u1", limit: 80) else { return XCTFail() }
        same(rows.map(\.id), ["u0"])
        try await it.roomUnsubscribe(chatId: chat, incarnation: opening, mountId: mount)

        func card(_ id: String, _ tap: RoomCard.Tap = .confirm, _ change: (inout RoomCard) -> Void = { _ in }, line: UInt = #line) async throws {
            var card = RoomCard(chatId: chat, mountId: mount, clientMsgId: msg, cardId: id, tap: tap)
            change(&card)
            same(try await it.roomCard(card), .accepted(cursor), line: line)
        }
        try await card("c1")
        try await card("c2", .queue) {
            $0.incarnation = opening
            $0.edits = .delegate(prompt: "Fix it", projectPath: "/p", cli: "claude", model: "claude-opus-5-6", effort: "high")
            $0.asNew = true
            $0.includeImages = false
        }
        try await card("c3", .force) {
            $0.local = .skill(name: "plan", rest: "周末")
            $0.create = RoomCreate(incognito: false)
        }
        try await card("c4") { $0.local = .restOfPlan(cardId: "c1") }
        for edit in [CardEdit.note(title: "Trip", body: "Pack"), .skill(name: "trip", body: "Pack"), .send(pick: "p1"), .offer(cli: "codex", projectPath: "/p")] {
            try await card("c5") { $0.edits = edit }
        }

        let intents: [RoomIntent] = [
            .react(target: "r1", reaction: "heart", removed: true), .setNote(slug: nil), .setIncognito(true), .cardDismiss(cardId: "c1"), .cardEdit(cardId: "c1", .send(pick: "p1")),
            .planCancel(cardId: "c1"), .retryDismiss(rowId: "u1"), .delegateRetry(cardId: "c1", newCardId: "c9"), .retrySave, .memoryUndo(rowId: "m1"), .forgotUndo(rowId: "m2"),
            .continuedPointer(conversationId: "123", title: "周末", partial: false),
        ]
        for intent in intents {
            let reply = try await it.roomIntent(intent, at: cursor, clientMsgId: msg)
            XCTAssertTrue(reply.accepted)
            same(reply.cursor, at(43))
        }

        same(try await it.roomAgentSend(RoomAgentSend(chatId: chat, mountId: mount, clientMsgId: msg, message: "@claude look", to: ["claude"], incarnation: opening)),
             .sent(cursor, legs: [RoomLeg(agent: "claude", state: "starting")]))
        var mixed = RoomAgentSend(chatId: chat, mountId: mount, clientMsgId: msg, message: "look", to: ["claude", "codex"], incarnation: opening, bean: true, create: RoomCreate(incognito: false))
        mixed.display = "@bean @claude @codex look"
        mixed.projectPath = "/p"
        mixed.picks = ["claude": .init(model: "claude-opus-5-6", effort: "high", fresh: true), "codex": .init()]
        mixed.quote = RoomQuote(id: "r1", from: "Bean", text: "去海边")
        mixed.skill = .init(name: "plan", rest: "周末")
        mixed.noteSlug = "trip"
        mixed.images = [picture]
        mixed.staged = [.init(id: msg.wire, label: 1, agent: "claude"), .init(id: mount.wire, label: 2)]
        mixed.documentId = "d1"
        mixed.agentText = "look here"
        mixed.effort = "high"
        mixed.bindingGeneration = "g1"
        same(try await it.roomAgentSend(mixed), .sent(cursor, legs: [
            RoomLeg(agent: "claude", state: "sent"), RoomLeg(agent: "codex", state: "refused", reason: "It isn't signed in."), RoomLeg(agent: "bean", state: "queued"),
        ]))
        same(try await it.roomAgentSend(retry: RoomLegRetry(chatId: chat, mountId: mount, clientMsgId: msg, incarnation: opening, rowId: "u1", agent: "bean")),
             .sent(cursor, legs: [RoomLeg(agent: "bean", state: "sent")]))

        for what in [RoomLiveDo.end(sessionIds: ["s1", "s2"]), .interrupt(sessionId: "s1", turns: 3), .resume(rowId: "e1"), .steerDiscord(sessionId: "s1", generation: "g1"),
                     .botSteer(text: "stop there", generation: "g1")] {
            same(try await it.roomLive(what, chatId: chat, incarnation: opening, mountId: mount, clientMsgId: msg), done)
        }
        let plans: [RoomPlanDo] = [
            .stop(planId: "p1"), .stopCard(cardId: "c1"), .pause(planId: "p1", generation: 2, state: "running", stepId: nil), .approve(planId: "p1", stepId: "s1", generation: 2),
            .reassign(planId: "p1", stepId: "s1", cli: "codex", generation: 2), .graduate(planId: "p1", name: "trip"), .undoNote(planId: "p1", version: 4), .status(planId: "p1"),
        ] + [.resume, .retry, .skip, .oneMore, .continueExpired].map { .go($0, planId: "p1", generation: 2) }
        for what in plans { same(try await it.roomPlan(what, chatId: chat, incarnation: opening, mountId: mount, clientMsgId: msg), done) }

        func image(_ incarnation: String?, _ what: RoomStageImage.What) -> RoomStageImage { RoomStageImage(chatId: chat, mountId: mount, clientMsgId: msg, incarnation: incarnation, what) }
        same(try await it.roomStageImage(image(opening, .stage(picture, minLabel: 2))), .staged(id: msg.wire, label: 2))
        same(try await it.roomStageImage(image(nil, .stage(picture, create: RoomCreate(notSaved: true)))), .staged(id: msg.wire, label: 1))
        same(try await it.roomStageImage(image(opening, .invalidate(stickyPrivate: true))), .dropped)
        same(try await it.roomStop(chatId: chat, .turn("u1")), done)
        same(try await it.roomStop(chatId: chat, .task("t1")), .refused("That is over."))
        same(try await it.roomQueue(chatId: chat, id: "u1", .cancel), done)
        same(try await it.roomQueue(chatId: chat, id: "u1", .resend), done)
        same(try await it.roomDocument(chatId: chat, mountId: mount, pin: (Data("%PDF-".utf8), "票 🎫.pdf")), .attached(.init(id: "d1", name: "票 🎫.pdf", size: 5)))
        same(try await it.roomDocument(chatId: chat, mountId: mount, pin: nil), .attached(nil))
        same(try await it.chatPreviewFile("/p/a.ts:3", mountId: mount).lineRange, .init(start: 3, end: 3))
        same(try await it.homeMarkSeen(upTo: "post-1"), 2)
        same(try await it.homePending(), 3)

        try await it.chatRelease(mountId: mount)
        same(try await it.chatAdopt(conversationId: "123", mountId: mount), OpenedChat(id: chat.wire, title: "周末计划 🗓️"))
        same(try await it.chatThreadList().map(\.starred), [true])
        same(try await it.chatThreadSearch("周末"), [ChatHit(id: chat.wire, excerpt: "…周末…")])
        same(try await it.chatThreadStar(id: chat, true), "2026-12-30T10:00:00.000Z")
        same(try await it.chatThreadRename(id: chat, title: "周末"), "周末")
        same(try await it.chatThreadDelete(id: chat), .openOn(["mac"]))
        same(try await it.chatThreadDelete(id: chat, force: true), .deleted)
        same(try await it.syncedChatList().map(\.boundDesktopId), [chat.wire])
        same(try await it.syncedChatGet(surface: "discord", conversationId: "123", mountId: mount).map { [$0.role, $0.name, $0.agent] },
             [["user", "Ann", nil], ["agent", nil, "claude"], ["bean", nil, nil], ["status", nil, nil]])
        try await it.pushRegister(token: Data(repeating: 0xAB, count: 32), mac: mount)
        try await it.pushUnregister()
        same(try await it.listSkills(), [SkillInfo(name: "plan", description: "Plans", enabled: true, target: "chat", body: "Plan it.")])
        same(try await it.listProjects(), [ProjectInfo(name: "Bean", path: "/p", skills: ["plan"])])
        same(try await it.availableClis(), ["claude", "codex"])
        same(try await it.availableModels().first?.effortsByCli?["claude"]?.defaultEffort, "high")
        same(try await it.getPersona(), Persona(name: "Bean", tags: ["Warm"]))
        same(try await it.planProgress(of: chat), PlanProgress(
            planId: "p1", steps: [.init(id: "s1", who: "claude"), .init(id: "s2", who: "command")], statuses: ["passed", "interrupted"], rounds: [1, 0], current: 1, state: "interrupted", expired: true))
        same(try await it.translate("去海边"), "To the sea")

        same(try await it.routinesList().map(\.steps.count), [1])
        let states = try await it.routinesState()
        same(states["mail"]?.queue, .init(pending: 2, running: 1))
        same(states["/r/bad.json"]?.unreadable?.error, "Unexpected end")
        same(try await it.routinesRunNow("mail"), SproutAdmission(started: true))
        same(try await it.routinesRunNow("mail", force: true), SproutAdmission(started: false, reason: "It is running."))
        try await it.routineStop("mail")
        try await it.routineStop("mail", run: "run-1")
        same(try await it.routinesAttempts(runId: "run-1").map(\.verdict), ["done"])
        same(try await it.listNotes().map(\.version), [4])
        same(try await it.listNotes(includeArchived: true), [])
        same(try await it.saveNote(NoteDraft(title: "Trip", body: "Pack 🎒")), "trip")
        same(try await it.saveNote(NoteDraft(title: "Trip", body: "Pack", project: "/p", slug: "trip", expectedVersion: 4)), "trip")
        try await it.archiveNote(slug: "trip")
        try await it.starNote(slug: "trip", true)
        same(try await it.noteImage(id: "a.png"), "data:image/png;base64,iVBORw0KGgo=")
        same(try await it.saveNoteImage(png), "b.png")

        // None of the golden calls was left out.
        let sent = server.seen.frames.compactMap { if case .call(_, let op, let args) = $0 { [.string(op)] + args } else { nil } }
        XCTAssertEqual(calls.filter { if case .call(_, let op, let args) = $0.value { !sent.contains([.string(op)] + args) } else { true } }.map(\.key).sorted(), [])
    }

    func testTheOtherAnswers() throws {
        let results = try Self.golden("result")
        func read<T: Decodable>(_ name: String) throws -> T {
            guard case .result(_, let value)? = results[name] else { throw FrameCodec.Failure.malformed }
            return try value.answer()
        }
        XCTAssertEqual(try read("roomSend.queued"), RoomSendReply.admitted(at(43), .queued))
        XCTAssertEqual(try read("roomSend.refused"), RoomSendReply.refused(OutboxReconciler.alreadySent, actedBy: nil))
        XCTAssertEqual(try read("roomSend.used"), RoomSendReply.refused("Already done on your Mac.", actedBy: "mac"))
        XCTAssertEqual(try read("roomLoadOlder.snapshotRequired"), RoomPage.snapshotRequired(at(900)))
        XCTAssertEqual(try read("roomCard.refused"), RoomCardReply.refused("Already done on your Mac.", actedBy: "mac"))
        let intent: RoomIntentReply = try read("roomIntent.refused")
        XCTAssertEqual(intent.reason, "That message is gone.")
        XCTAssertEqual(try read("roomAgentSend.refused"), RoomAgentSendReply.refused("Pick a project first.", code: "project", actedBy: nil))
        XCTAssertEqual(try read("roomLive.refused"), RoomDone.refused("A bot has it.", code: "botHeld"))
        XCTAssertEqual(try read("roomPlan.refused"), RoomDone.refused("Already done on your Mac.", actedBy: "mac"))
        XCTAssertEqual(try read("roomStageImage.refused"), RoomStageImageReply.refused("That image is too big."))
        XCTAssertEqual(try read("roomDocument.refused"), RoomDocumentReply.refused("That isn't a PDF."))
        let picture: FilePreview = try read("chatPreviewFile.image"), none: FilePreview = try read("chatPreviewFile.error")
        XCTAssertNotNil(picture.dataUrl)
        XCTAssertEqual(none.message, "No such file.")
        let gone: OpenedChat = try read("chatAdopt.missing")
        XCTAssertEqual(gone.missing, true)
        XCTAssertEqual(try read("chatThreadDelete.running"), ChatDeleted.running("Bean is still working in it."))
        XCTAssertNil(try read("chatThreadRename.gone") as String?)
        XCTAssertNil(try read("noteImage.none") as String?)
    }

    func testAnOpTheCoreDoesNotHaveIsNotSent() async throws {
        for (ops, asks) in [([], false), (["getPersona"], false), (["translate"], true), (nil, true)] as [([String]?, Bool)] {
            let (it, server) = try await attached(ops: ops) { command, id, _, _ in command.send(.result(id: id, value: .string("ok"))) }
            do {
                let said = try await it.translate("x")
                XCTAssertTrue(asks)
                XCTAssertEqual(said, "ok")
            } catch { XCTAssertEqual(error as? Attachment.Unsupported, asks ? nil : .init(op: "translate")) }
            let raw = try await it.call("translate") // for whoever asks by name, as before
            XCTAssertEqual(raw, .string("ok"))
            XCTAssertEqual(server.seen.frames.filter { if case .call = $0 { true } else { false } }.count, asks ? 2 : 1)
        }
    }

    func testFeaturesAreSaidOnlyWhenThereAreSome() async throws {
        for (features, said) in [(nil, nil), ([], nil), (["noteLink", "rooms"], ["noteLink", "rooms"])] as [([String]?, [String]?)] {
            let (_, server) = try await attached(ops: [], features: features) { _, _, _, _ in }
            guard case .attach(let hello)? = server.seen.frames.first else { return XCTFail() }
            XCTAssertEqual(hello.features, said)
            let keys = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(hello)) as? [String: Any]).keys
            XCTAssertEqual(keys.contains("features"), said != nil)
        }
    }

    func testAMountTheCoreLetGoOfIsReplacedOnce() async throws {
        for known in [true, false] {
            let mount = mount, value = try XCTUnwrap(Self.golden("result")["roomSubscribe"]), said = known ? "unknown chat session" : "That chat isn't here any more."
            let (it, server) = try await attached(ops: nil) { command, id, op, args in
                guard op == "roomSubscribe", case .result(_, let answer) = value else { return command.send(.result(id: id, value: nil)) }
                command.send(args[1]["mountId"] == .string(mount.wire) ? .failed(id: id, error: said) : .result(id: id, value: answer))
            }
            do {
                let (fresh, answer) = try await it.openRoom(chatId: chat, mountId: mount, since: cursor)
                XCTAssertTrue(known)
                XCTAssertNotEqual(fresh, mount)
                XCTAssertEqual(answer, .delta(cursor, []))
            } catch { XCTAssertEqual(error as? Attachment.CallFailed, known ? nil : .init(message: said)) }
            let ops = server.seen.frames.compactMap { if case .call(_, let op, _) = $0 { op } else { nil } }
            XCTAssertEqual(ops, ["chatAttach", "roomSubscribe"] + (known ? ["chatAttach", "roomSubscribe"] : []))
        }
    }

    /// The core's side of the mounts: they stay when a connection breaks, and go with a `detach` it got.
    private final class Core: @unchecked Sendable {
        private let lock = NSLock()
        private var held: [String: Set<String>] = [:], shells: [ObjectIdentifier: String] = [:], breaks = 0
        var mounts: [String: Set<String>] { lock.withLock { held.filter { !$0.value.isEmpty } } }
        func breakNext(_ n: Int) { lock.withLock { breaks = n } }

        func got(_ command: FakeServer.Command, _ frame: Frame, exit: Int) {
            lock.withLock {
                let me = ObjectIdentifier(command)
                switch frame {
                case .attach(let hello):
                    shells[me] = hello.shellId
                    command.send(.attached(handshake: Handshake(contract: 11, core: "3", platform: "darwin", capabilities: [], ops: nil), generation: 1, clientId: -2))
                case .call(let id, _, let args):
                    held[shells[me]!, default: []].insert(args[0].text!)
                    command.send(.result(id: id, value: nil))
                case .detach:
                    if breaks > 0 { // it never got there
                        breaks -= 1
                        return command.cut()
                    }
                    held[shells[me]!] = nil
                    command.send(.event(kind: "threads", payload: nil)) // on its way already
                    command.exit(exit)
                default: break
                }
            }
        }
    }

    func testLeftoversAreGoneOnlyOnceTheCoreHungUp() async throws {
        for exit in [79, 0] { // the Mac app's bridge, `bean-core`'s
            let core = Core(), mine = UUID(), other = UUID(), old = UUID(), theirs = UUID()
            let server = try await FakeServer(accepts: [key], got: { core.got($0, $1, exit: exit) })
            defer { server.stop() }
            func link() -> SSHLink { SSHLink(target: server.target(fingerprint: server.fingerprint), key: key, patience: .seconds(10)) }
            for (shell, mount) in [(mine, old), (other, theirs)] { // an app that was killed
                let link = link()
                let it = Attachment(link: link, shellId: shell, device: .ios, onFrame: { _ in }, onEnd: { _ in })
                _ = try await it.attach()
                try await it.chatAttach(mountId: mount)
                link.close()
            }
            let before = [mine.wire: Set([old.wire]), other.wire: Set([theirs.wire])]
            XCTAssertEqual(core.mounts, before)

            core.breakNext(1)
            do {
                try await Attachment.detachLeftovers(over: link(), shellId: mine, device: .ios)
                XCTFail("a detach that broke off counted")
            } catch { XCTAssertTrue(error is LinkEnd, "\(error)") }
            XCTAssertEqual(core.mounts, before)

            try await Attachment.detachLeftovers(over: link(), shellId: mine, device: .ios)
            XCTAssertEqual(core.mounts, [other.wire: [theirs.wire]])
        }
    }

    func testACoreThatNeverAnswersTheDetachIsNoSuccess() async throws {
        let server = try await FakeServer(accepts: [key], got: { command, frame in
            if case .attach = frame { command.send(.attached(handshake: Handshake(contract: 11, core: "3", platform: "darwin", capabilities: []), generation: 1, clientId: -2)) }
        })
        defer { server.stop() }
        let link = SSHLink(target: server.target(fingerprint: server.fingerprint), key: key)
        do {
            try await Attachment.detachLeftovers(over: link, shellId: UUID(), device: .ios, patience: .milliseconds(100))
            XCTFail("no answer counted")
        } catch { XCTAssertEqual(error as? LinkEnd, LinkEnd(.closed)) }
    }
}
