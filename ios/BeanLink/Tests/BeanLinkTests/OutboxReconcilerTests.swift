import Foundation
import XCTest
@testable import BeanLink

final class OutboxReconcilerTests: XCTestCase {
    private let chat = UUID(), connection = Connection(macId: UUID(), generation: 1), me = -2
    private let id = UUID()
    private func at(_ rev: Int, _ opening: String = "i") -> RoomCursor { RoomCursor(chatId: chat.wire, incarnation: opening, rev: rev) }

    private func room(_ cursor: RoomCursor, _ rows: [JSON] = [], meta: [String: JSON] = [:], more: Bool = false) -> RoomReplica {
        var it = RoomReplica(chatId: chat)
        let ask = it.connected(connection)[0]
        XCTAssertEqual(it.subscribed(Wire.snapshot(cursor, rows, meta: .object(meta), more: more), for: ask.ticket), [])
        return it
    }
    private func queue(_ id: UUID, unsent: Bool = false) -> [String: JSON] {
        ["queue": .array([.fields(["id": .id(id), "text": .string("x"), "unsent": unsent ? .bool(true) : nil])])]
    }
    /// Went out at rev 5, and the connection broke before the answer.
    private func lost(_ op: OutboxReconciler.Op, at cursor: RoomCursor? = nil, first: Bool = false) -> OutboxReconciler {
        var it = OutboxReconciler()
        it.sending(id, op, client: me, at: first ? nil : cursor ?? at(5))
        it.disconnected()
        XCTAssertEqual(it.status(of: id), .checking)
        return it
    }

    func testALostAnswerIsCheckedAndTheSameRequestGoesOutAgain() {
        var it = lost(.turn)
        // A view left from before says nothing.
        var stale = room(at(5))
        stale.disconnected()
        XCTAssertEqual(it.reconcile(with: stale, client: me), [])
        XCTAssertEqual(it.status(of: id), .checking)
        XCTAssertEqual(it.reconcile(with: room(at(6)), client: me), [id])
        XCTAssertEqual(it.status(of: id), .sending)
        XCTAssertEqual(it.reconcile(with: room(at(6)), client: me), []) // once a connection
        it.answered(id, .turn(.admitted(at(7), .running)))
        XCTAssertEqual(it.status(of: id), .taken)
    }

    func testTheChatItselfSettlesATurn() {
        let turn: JSON = .object(["id": .id(id), "rowId": .string("u1")])
        for (replica, status) in [
            (room(at(6), [Wire.row(id.wire)]), .taken), (room(at(6), [Wire.row("u1")], meta: ["turn": turn]), .taken),
            (room(at(6), meta: queue(id)), .queued), (room(at(1, "other"), meta: queue(id, unsent: true)), .unsent),
        ] as [(RoomReplica, OutboxReconciler.Status)] {
            var it = lost(.turn)
            XCTAssertEqual(it.reconcile(with: replica, client: me), [])
            XCTAssertEqual(it.status(of: id), status)
        }
    }

    /// The core restarted, or let this device go, or has taken too much since: a repeat could run it twice.
    func testWhatTheCoreMayHaveForgottenIsNeverSentAgain() {
        for (replica, client) in [(room(at(1, "other")), me), (room(at(6)), -3), (room(at(5 + OutboxReconciler.kept)), me)] {
            for op in [OutboxReconciler.Op.turn, .agents, .legRetry(rowId: "u1", agent: "claude"), .card(id: "c1"), .plan(id: "p1", generation: 2)] {
                var it = lost(op)
                // The card still waits and the plan is where it was: that proves nothing either.
                var held = replica
                let more = [Wire.put(Wire.row("c1", kind: "note", ["state": .string("pending")]), after: nil), Wire.meta(.object(["plan": .object(["planId": .string("p1"), "generation": .int(2)])]))]
                let next = RoomCursor(chatId: chat.wire, incarnation: held.view!.cursor.incarnation, rev: held.view!.cursor.rev + 1)
                XCTAssertEqual(held.receive(Wire.push(next, more), on: connection), [])
                XCTAssertEqual(it.reconcile(with: held, client: client), [], "\(op)")
                XCTAssertEqual(it.status(of: id), .checking, "\(op)")
            }
        }
        var just = lost(.turn)
        XCTAssertEqual(just.reconcile(with: room(at(4 + OutboxReconciler.kept)), client: me), [id])
    }

    func testTheFirstMessageOfAPrivateChatIsNeverStartedAgain() {
        var it = lost(.turn, first: true)
        XCTAssertEqual(it.reconcile(with: room(at(1)), client: me), [])
        XCTAssertEqual(it.status(of: id), .checking)
        XCTAssertEqual(it.reconcile(with: room(at(2), [Wire.row(id.wire)]), client: me), [])
        XCTAssertEqual(it.status(of: id), .taken)
    }

    func testQueuedThenTheCoreRestarted() {
        var it = OutboxReconciler()
        it.sending(id, .turn, client: me, at: at(5))
        it.answered(id, .turn(.admitted(at(6), .queued)))
        XCTAssertEqual(it.reconcile(with: room(at(5)), client: me), []) // a view from before the answer
        XCTAssertEqual(it.status(of: id), .queued)
        XCTAssertEqual(it.reconcile(with: room(at(1, "other")), client: me), [])
        XCTAssertEqual(it.status(of: id), .checking) // not "not sent", and nothing by itself
        XCTAssertEqual(it.reconcile(with: room(at(2, "other"), meta: queue(id, unsent: true)), client: me), [])
        XCTAssertEqual(it.status(of: id), .unsent)
    }

    func testCancelledOnAnotherDevice() {
        var it = OutboxReconciler()
        it.sending(id, .turn, client: me, at: at(5))
        it.answered(id, .turn(.admitted(at(6), .queued)))
        XCTAssertEqual(it.reconcile(with: room(at(6), meta: queue(id)), client: me), [])
        XCTAssertEqual(it.status(of: id), .queued)
        XCTAssertEqual(it.reconcile(with: room(at(7), more: true), client: me), [])
        XCTAssertEqual(it.status(of: id), .checking) // its row may be above
        XCTAssertEqual(it.reconcile(with: room(at(7)), client: me), [])
        XCTAssertEqual(it.status(of: id), .withdrawn)
        // It had only left the queue to run.
        XCTAssertEqual(it.reconcile(with: room(at(8), [Wire.row(id.wire)]), client: me), [])
        XCTAssertEqual(it.status(of: id), .taken)
    }

    func testTheCoresNo() {
        func after(_ answer: OutboxReconciler.Answer) -> OutboxReconciler.Status? {
            var it = lost(.turn)
            it.answered(id, answer)
            XCTAssertEqual(it.reconcile(with: room(at(9)), client: me), [])
            return it.status(of: id)
        }
        XCTAssertEqual(after(.turn(.refused("That message was already sent.", actedBy: nil))), .taken)
        XCTAssertEqual(after(.turn(.refused("Not now.", actedBy: nil))), .refused("Not now."))
        XCTAssertEqual(after(.card(.refused("Already done.", actedBy: "mac"))), .refused("Already done.", actedBy: "mac"))
        for (error, status) in [
            (Attachment.CallFailed(message: "Malformed."), .refused("Malformed.")), (Attachment.CallFailed(message: "This shell is no longer attached to the core."), .checking),
            (LinkEnd(.closed), .checking), (CancellationError(), .checking), (FrameCodec.Failure.malformed, .checking),
        ] as [(Error, OutboxReconciler.Status)] {
            var it = OutboxReconciler()
            it.sending(id, .turn, client: me, at: at(5))
            it.failed(id, error)
            XCTAssertEqual(it.status(of: id), status)
        }
        var never = OutboxReconciler()
        never.sending(id, .turn, client: me, at: at(5))
        never.failed(id, Attachment.Unsupported(op: "roomSend"))
        guard case .refused? = never.status(of: id) else { return XCTFail() }
    }

    func testOnlyTheAgentsThatDidNotGetItAreAskedAgain() {
        let mount = UUID(), new = UUID()
        func row(_ agent: String) -> JSON { Wire.row("s-\(agent)", kind: "status", ["deliveryRetry": .object(["rowId": .id(id), "agent": .string(agent)])]) }
        let unknown = Wire.row("s-opencode", kind: "status", ["text": .string("Delivery unknown")])
        var it = OutboxReconciler()
        it.sending(id, .agents, client: me, at: at(5))
        it.answered(id, .agents(.sent(at(6), legs: [.init(agent: "claude", state: "sent"), .init(agent: "codex", state: "refused", reason: "no"), .init(agent: "bean", state: "refused", reason: "no")])))
        XCTAssertEqual(it.status(of: id), .partly(["codex", "bean"]))
        let replica = room(at(6), [Wire.row(id.wire), row("codex"), row("bean"), unknown])
        XCTAssertEqual(it.reconcile(with: replica, client: me), [])
        XCTAssertEqual(it.status(of: id), .partly(["codex", "bean"]))
        let retries = it.legRetries(of: id, in: replica, mountId: mount) { new }
        XCTAssertEqual(retries, ["codex", "bean"].map { RoomLegRetry(chatId: chat, mountId: mount, clientMsgId: new, incarnation: "i", rowId: id.wire, agent: $0) })

        it.sending(new, .legRetry(rowId: id.wire, agent: "codex"), client: me, at: at(6))
        it.disconnected()
        let after = room(at(7), [Wire.row(id.wire), row("bean")])
        XCTAssertEqual(it.reconcile(with: after, client: me), [])
        XCTAssertEqual(it.status(of: new), .checking) // the core took the Retry back as it began, whatever came of it
        XCTAssertEqual(it.status(of: id), .partly(["bean"]))
        XCTAssertEqual(it.legRetries(of: id, in: after, mountId: mount).map(\.agent), ["bean"])
        XCTAssertEqual(it.reconcile(with: room(at(1, "other"), [Wire.row(id.wire)]), client: me), [])
        XCTAssertEqual(it.status(of: id), .partly(["bean"]))
        XCTAssertEqual(it.legRetries(of: id, in: room(at(1, "other"), [Wire.row(id.wire)]), mountId: mount), [])

        // The whole answer lost: the rows tell who didn't get it, not that the others did, and nobody is asked twice.
        var blind = lost(.agents)
        XCTAssertEqual(blind.reconcile(with: replica, client: me), [])
        XCTAssertEqual(blind.status(of: id), .partly(["codex", "bean"], unsure: true))
        XCTAssertEqual(blind.reconcile(with: room(at(7), [Wire.row(id.wire), unknown]), client: me), [])
        XCTAssertEqual(blind.status(of: id), .checking)
    }

    /// The answer the core gives when an agent may have the message (`wire/frames.txt`).
    func testADeliveryNobodyKnowsStaysChecking() throws {
        guard case .result(_, let value)? = try OpsTests.golden("result")["roomAgentSend.unknown"] else { return XCTFail() }
        let reply: RoomAgentSendReply = try value.answer()
        for op in [OutboxReconciler.Op.agents, .legRetry(rowId: "u1", agent: "claude")] {
            var it = OutboxReconciler()
            it.sending(id, op, client: me, at: at(41))
            it.answered(id, .agents(reply))
            XCTAssertEqual(it.status(of: id), .checking)
            let replica = room(at(43), [Wire.row(id.wire), Wire.row("u1")])
            XCTAssertEqual(it.reconcile(with: replica, client: me), [])
            XCTAssertEqual(it.status(of: id), .checking)
            XCTAssertEqual(it.legRetries(of: id, in: replica, mountId: UUID()), [])
        }
        var mixed = OutboxReconciler()
        mixed.sending(id, .agents, client: me, at: at(5))
        mixed.answered(id, .agents(.sent(at(6), legs: [.init(agent: "claude", state: "sent", reason: "Delivery unknown"), .init(agent: "codex", state: "refused", reason: "no")])))
        XCTAssertEqual(mixed.status(of: id), .partly(["codex"], unsure: true))
        XCTAssertEqual(mixed.reconcile(with: room(at(7), [Wire.row(id.wire)]), client: me), [])
        XCTAssertEqual(mixed.status(of: id), .checking) // codex was asked again; claude is as before
    }

    /// Agents' sends of every chat share what the core remembers, and dropping the staged images forgets theirs: this room's revs prove nothing.
    func testOnlyMessagesAndCardsGoOutAgain() {
        for (op, again) in [(.turn, true), (.card(id: "c1"), true), (.agents, false), (.legRetry(rowId: "u1", agent: "claude"), false), (.plan(id: "p1", generation: 2), false), (.image, false)]
            as [(OutboxReconciler.Op, Bool)] {
            var it = lost(op)
            XCTAssertEqual(it.reconcile(with: room(at(5), meta: ["plan": .object(["planId": .string("p1"), "generation": .int(2)])]), client: me), again ? [id] : [], "\(op)")
            XCTAssertEqual(it.status(of: id), again ? .sending : op == .image ? .notStaged : .checking, "\(op)")
        }
    }

    func testCardsPlansAndImagesEachHaveTheirOwnEvidence() {
        func card(_ state: String) -> JSON { Wire.row("c1", kind: "note", ["state": .string(state)]) }
        var it = lost(.card(id: "c1"))
        XCTAssertEqual(it.reconcile(with: room(at(6), [card("saved")]), client: me), [])
        XCTAssertEqual(it.status(of: id), .taken)
        it = lost(.card(id: "c1"))
        XCTAssertEqual(it.reconcile(with: room(at(6), [card("pending")]), client: me), [id])

        func plan(_ generation: Int) -> [String: JSON] { ["plan": .object(["planId": .string("p1"), "generation": .int(generation)])] }
        it = lost(.plan(id: "p1", generation: 2))
        XCTAssertEqual(it.reconcile(with: room(at(6), meta: plan(2)), client: me), []) // provable, and still not
        XCTAssertEqual(it.status(of: id), .checking)
        XCTAssertEqual(it.reconcile(with: room(at(7), meta: plan(3)), client: me), [])
        XCTAssertEqual(it.status(of: id), .taken)

        for (replica, client) in [(room(at(1, "other")), me), (room(at(6)), me)] {
            it = lost(.image)
            XCTAssertEqual(it.reconcile(with: replica, client: client), [])
            XCTAssertEqual(it.status(of: id), .notStaged)
        }
    }
}
