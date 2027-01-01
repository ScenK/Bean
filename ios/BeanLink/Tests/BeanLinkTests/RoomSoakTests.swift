import Foundation
import XCTest
@testable import BeanLink

/// Two devices in one chat over wires that lose, delay and swap, on a core that restarts, forgets and refuses. Whatever happens, each ends with
/// exactly the transcript the person would expect, nothing ran twice, and no device says something it can't know.
final class RoomSoakTests: XCTestCase {
    private struct Dice {
        var s: UInt64
        mutating func callAsFunction(_ n: Int) -> Int {
            s = s &* 6364136223846793005 &+ 1442695040888963407
            return Int((s >> 33) % UInt64(n))
        }
    }

    private enum Ask {
        case room(RoomReplica.Request)
        case turn(UUID), agents(UUID), leg(UUID, RoomLegRetry), card(UUID, String)
        var id: UUID? { switch self { case .room: nil; case .turn(let id), .agents(let id), .leg(let id, _), .card(let id, _): id } }
    }
    private enum Down {
        case push(Frame)
        case answer(RoomReplica.Ticket, RoomSubscribed), page(RoomReplica.Ticket, RoomPage), sent(UUID, OutboxReconciler.Answer)
    }

    /// The room as the core keeps it. `truth` is what people did to it, written down apart from the revs, tails and pages made of it.
    private final class Core {
        let chat = UUID()
        var truth: [(id: String, row: JSON)] = []
        /// What was run, by its id or `row/agent`: never more than once.
        var ran: [String: Int] = [:]
        var refused: Set<UUID> = [], cancelled: Set<UUID> = []
        var openings = 1, rev = 1
        private var rows: [(id: String, row: JSON)] = [], ring: [(rev: Int, ops: [JSON])] = []
        private var queue: [UUID] = [], turn: UUID?, rowIds = 0
        private var known: [(key: String, answer: OutboxReconciler.Answer)] = []
        private var viewers: [Int: Int] = [:]
        var push: (Int, Frame) -> Void = { _, _ in }
        static let ringSize = 12

        var cursor: RoomCursor { at(rev) }
        private func at(_ rev: Int) -> RoomCursor { RoomCursor(chatId: chat.wire, incarnation: "o\(openings)", rev: rev) }
        private var meta: JSON {
            .fields(["queue": .array(queue.map { .object(["id": .id($0), "text": .string("t")]) }), "turn": turn.map { .object(["id": .id($0), "rowId": .id($0)]) }])
        }

        /// One rev: rows change as a client's do, by an op at a time.
        private func change(_ ops: [JSON] = []) {
            for op in ops {
                let id = op["id"]?.text ?? op["row"]!["id"]!.text!, old = rows.firstIndex { $0.id == id }
                if op["op"]?.text == "remove" { rows.remove(at: old!); continue }
                guard let after = op["afterId"] else { rows[old!].row = op["row"]!; continue }
                if let old { rows.remove(at: old) }
                rows.insert((id, op["row"]!), at: after == .null ? 0 : rows.firstIndex { $0.id == after.text }! + 1)
            }
            rev += 1
            ring = (ring + [(rev, ops + [Wire.meta(meta)])]).suffix(Self.ringSize)
            for (viewer, seen) in viewers.sorted(by: { $0.key < $1.key }) { // the same run for the same seed
                if let missed = since(seen) { for r in missed { push(viewer, Wire.push(at(r.rev), r.ops)) } } else { push(viewer, Wire.reset(cursor)) }
                viewers[viewer] = rev
            }
        }
        private func since(_ seen: Int) -> [(rev: Int, ops: [JSON])]? { rev - seen > ring.count ? nil : Array(ring.suffix(rev - seen)) }

        func append(_ id: String, _ kind: String = "user", _ more: [String: JSON] = [:]) {
            let row = Wire.row(id, kind: kind, more), last = rows.last?.id
            truth.append((id, row))
            change([Wire.put(row, after: last)])
        }
        func edit(_ dice: inout Dice) {
            let i = max(0, truth.count - 1 - dice(25)) // about where a page is being loaded
            guard case .object(var fields) = truth[i].row else { return }
            fields["text"] = .string("edit \(rev)")
            truth[i].row = .object(fields)
            change([Wire.put(.object(fields))])
        }
        func add() {
            rowIds += 1
            append("r\(rowIds)", "reply")
        }
        /// A card moves to the end: to clients, each row below it moves up (room-wire.ts's `rowChanges`).
        func moveToEnd(_ dice: inout Dice) {
            let i = max(0, truth.count - 1 - dice(12))
            guard ["r", "c"].contains(truth[i].id.prefix(1)), truth[i].row["kind"]?.text != "user" else { return } // a message stays where it was said
            truth.append(truth.remove(at: i))
            change((i..<truth.count - 1).map { Wire.put(truth[$0].row, after: $0 == 0 ? nil : truth[$0 - 1].id) })
        }
        func removeReply(_ dice: inout Dice) {
            let replies = truth.suffix(25).filter { $0.id.hasPrefix("r") }
            guard replies.count > 3 else { return }
            let id = replies[dice(replies.count)].id
            truth.removeAll { $0.id == id }
            change([Wire.remove(id)])
        }
        /// Its answer comes, then the next one waiting starts: out of the queue in one rev, in the chat in the next.
        func endTurn() {
            guard turn != nil else { return }
            turn = nil
            add()
            guard !queue.isEmpty else { return }
            let next = queue.removeFirst()
            change()
            turn = next
            append(next.wire)
        }
        func cancel(_ dice: inout Dice) {
            guard !queue.isEmpty else { return }
            cancelled.insert(queue.remove(at: dice(queue.count)))
            change()
        }
        /// So much from others that it remembers none of ours.
        func busy() {
            for n in 0..<OutboxReconciler.kept { known.append(("other-\(rev)-\(n)", .card(.accepted(cursor)))) }
            known = known.suffix(OutboxReconciler.kept)
            for _ in 0..<OutboxReconciler.kept { change() }
        }
        /// What waited, and all it remembered of what it was asked, is gone with it. The rows were saved.
        func restart() {
            openings += 1
            (rev, ring, queue, turn, known, viewers) = (1, [], [], nil, [], [:])
            // Nobody can retry a leg of the room before.
            for i in truth.indices { truth[i].row = Self.settled(truth[i].row) }
            for i in rows.indices { rows[i].row = Self.settled(rows[i].row) }
        }
        private static func settled(_ row: JSON) -> JSON {
            guard case .object(var o) = row else { return row }
            o["deliveryRetry"] = nil
            return .object(o)
        }
        func forget(_ viewer: Int) { viewers[viewer] = nil }

        func subscribe(_ viewer: Int, since held: RoomCursor?, tail: Int?) -> RoomSubscribed {
            viewers[viewer] = rev
            if let held, held.incarnation == cursor.incarnation, let missed = since(held.rev) { return Wire.delta(cursor, missed.map { ($0.rev, $0.ops) }) }
            let shown = rows.suffix(tail ?? rows.count)
            return Wire.snapshot(cursor, shown.map(\.row), meta: meta, more: shown.count < rows.count, total: rows.count)
        }
        func page(_ held: RoomCursor, before: String, limit: Int) -> RoomPage {
            guard held.incarnation == cursor.incarnation, since(held.rev) != nil, let end = rows.firstIndex(where: { $0.id == before }) else { return .snapshotRequired(cursor) }
            let start = max(0, end - limit)
            return Wire.page(cursor, rows[start..<end].map(\.row), more: start > 0)
        }

        /// The same request from the same client gets the same answer, for as long as it is remembered.
        func take(_ ask: Ask, from client: Int, _ dice: inout Dice) -> OutboxReconciler.Answer {
            let id = ask.id!, key = "\(client) \(id)"
            if let was = known.first(where: { $0.key == key }) { return was.answer }
            let answer = run(ask, id, &dice)
            switch answer { // a no isn't kept: nothing ran
            case .turn(.refused), .card(.refused): break
            case .agents: break // other chats' sends push these out, and this room never tells
            default: known = (known + [(key, answer)]).suffix(OutboxReconciler.kept)
            }
            return answer
        }
        private func run(_ ask: Ask, _ id: UUID, _ dice: inout Dice) -> OutboxReconciler.Answer {
            switch ask {
            case .room: fatalError()
            case .turn:
                if turn == id || queue.contains(id) || truth.contains(where: { $0.id == id.wire }) { return .turn(.refused(OutboxReconciler.alreadySent, actedBy: nil)) }
                if dice(12) == 0 {
                    refused.insert(id)
                    return .turn(.refused("Not now.", actedBy: nil))
                }
                ran[id.wire, default: 0] += 1
                if turn != nil {
                    queue.append(id)
                    change()
                    return .turn(.admitted(cursor, .queued))
                }
                turn = id
                append(id.wire)
                return .turn(.admitted(cursor, .running))
            case .agents:
                if truth.contains(where: { $0.id == id.wire }) { return .agents(.refused(OutboxReconciler.alreadySent, code: nil, actedBy: nil)) }
                ran[id.wire, default: 0] += 1
                append(id.wire)
                let legs = ["claude", "codex", "bean"].map { agent in
                    if dice(2) == 0 {
                        append("s-\(id.wire)-\(agent)", "status", ["deliveryRetry": .object(["rowId": .id(id), "agent": .string(agent)])])
                        return RoomLeg(agent: agent, state: "refused", reason: "no")
                    }
                    if dice(6) == 0 { // it may have it
                        if dice(2) == 0 { ran["\(id.wire)/\(agent)", default: 0] += 1 }
                        return RoomLeg(agent: agent, state: "sent", reason: "Delivery unknown")
                    }
                    ran["\(id.wire)/\(agent)", default: 0] += 1
                    return RoomLeg(agent: agent, state: "sent")
                }
                return .agents(.sent(cursor, legs: legs))
            case .leg(_, let retry):
                let status = "s-\(retry.rowId)-\(retry.agent)"
                guard retry.incarnation == cursor.incarnation, let i = truth.firstIndex(where: { $0.id == status && $0.row["deliveryRetry"] != nil }) else {
                    return .agents(.refused("That isn't here any more.", code: nil, actedBy: nil))
                }
                if dice(3) == 0 {
                    change()
                    return .agents(.sent(cursor, legs: [RoomLeg(agent: retry.agent, state: "refused", reason: "no")]))
                }
                let unknown = dice(3) == 0 // it may have it; the mark goes either way
                if !unknown || dice(2) == 0 { ran["\(retry.rowId)/\(retry.agent)", default: 0] += 1 }
                truth[i].row = Self.settled(truth[i].row)
                change([Wire.put(truth[i].row)])
                return .agents(.sent(cursor, legs: [RoomLeg(agent: retry.agent, state: "sent", reason: unknown ? "Delivery unknown" : nil)]))
            case .card(_, let card):
                let i = truth.firstIndex { $0.id == card }!
                guard truth[i].row["state"]?.text == "pending" else {
                    return .card(.refused("Already done.", actedBy: "ipad"))
                }
                ran[card, default: 0] += 1
                truth[i].row = Wire.row(card, kind: "note", ["state": .string("saved")])
                change([Wire.put(truth[i].row)])
                return .card(.accepted(cursor))
            }
        }
    }

    private final class Phone {
        let n: Int, core: Core
        var replica: RoomReplica, outbox = OutboxReconciler()
        var client: Int, generation = 0, isUp = false
        var up: [Ask] = [], down: [Down] = []
        /// Everything it asked, as it keeps it to ask again.
        var asked: [UUID: Ask] = [:]
        var again = 0, wrong = 0, overtaken = 0

        init(_ n: Int, _ core: Core, tail: Int?) {
            (self.n, self.core, client) = (n, core, -n - 1)
            replica = RoomReplica(chatId: core.chat, tailLimit: tail, bounds: .init(frames: 6))
        }
        private var connection: Connection { Connection(macId: core.chat, generation: generation) }

        func connect() {
            guard !isUp else { return }
            (isUp, generation) = (true, generation + 1)
            up += replica.connected(connection).map(Ask.room)
        }
        /// What is on its way up gets there or not; no answer does.
        func cut(_ dice: inout Dice) {
            guard isUp else { return }
            for _ in 0..<dice(up.count + 1) { serve(&dice) }
            (isUp, up, down) = (false, [], [])
            replica.disconnected()
            outbox.disconnected()
        }
        func detach(_ dice: inout Dice) {
            cut(&dice)
            core.forget(n)
            client -= 10
        }
        func send(_ ask: Ask, _ op: OutboxReconciler.Op) {
            guard isUp, let view = replica.view else { return }
            asked[ask.id!] = ask
            outbox.sending(ask.id!, op, client: client, at: view.cursor)
            up.append(ask)
        }
        func serve(_ dice: inout Dice) {
            guard !up.isEmpty else { return }
            let ask = up.removeFirst()
            let answer: Down = switch ask {
            case .room(.subscribe(let ticket, let since, let tail)): .answer(ticket, core.subscribe(n, since: since, tail: tail))
            case .room(.loadOlder(let ticket, let cursor, let before, let limit)): .page(ticket, core.page(cursor, before: before, limit: limit))
            default: .sent(ask.id!, core.take(ask, from: client, &dice))
            }
            down.append(answer)
            // Changes sent later get there first.
            let isPage = if case .page = answer { true } else { false }
            if dice(isPage ? 2 : 6) == 0 { late.append(down.removeLast()) }
        }
        var late: [Down] = []
        func hear() {
            guard isUp, !down.isEmpty else { return }
            switch down.removeFirst() {
            case .push(let frame): up += replica.receive(frame, on: connection).map(Ask.room)
            case .answer(let ticket, let answer): up += replica.subscribed(answer, for: ticket).map(Ask.room)
            case .page(let ticket, let page):
                if case .page(let at, _, _, _) = page, replica.outstanding.contains(ticket), at != replica.view?.cursor { overtaken += 1 }
                up += replica.paged(page, for: ticket).map(Ask.room)
            case .sent(let id, let answer): outbox.answered(id, answer)
            }
            check()
        }
        func check() {
            guard isUp else { return }
            // Whenever it says it has the core's last word, it has: the newest rows, as they are.
            if let view = replica.current, view.cursor == core.cursor, !zip(view.rows.reversed(), core.truth.reversed()).allSatisfy({ .object($0.fields) == $1.row }) { wrong += 1 }
            for id in outbox.reconcile(with: replica, client: client) {
                again += 1
                up.append(asked[id]!)
            }
        }
        func retryLegs() {
            guard let partly = outbox.items.last(where: { if case .partly = $0.status, $0.op == .agents { true } else { false } }) else { return }
            for retry in outbox.legRetries(of: partly.id, in: replica, mountId: core.chat) {
                // One that is still on its way is not asked for twice.
                let open = outbox.items.contains { $0.op == .legRetry(rowId: retry.rowId, agent: retry.agent) && [.sending, .checking].contains($0.status) }
                if !open { send(.leg(retry.clientMsgId, retry), .legRetry(rowId: retry.rowId, agent: retry.agent)) }
            }
        }
    }

    func testWhateverHappensNothingIsLostOrDoneTwice() {
        var seen: [String: Int] = [:]
        for seed in 1...40 {
            var dice = Dice(s: UInt64(seed) &* 0x9E3779B97F4A7C15)
            var wire = Dice(s: UInt64(seed)) // its own: the core sends while it throws the other
            let core = Core(), phones = [Phone(0, core, tail: seed % 4 == 0 ? nil : 8), Phone(1, core, tail: 3)]
            var losing = true, cards = 0
            core.push = { n, frame in
                let phone = phones[n]
                guard phone.isUp else { return }
                if losing, wire(40) == 0 { seen["dropped", default: 0] += 1; return }
                phone.down.append(.push(frame))
                if losing, phone.down.count > 1, wire(40) == 0, case .push = phone.down[phone.down.count - 2] {
                    phone.down.swapAt(phone.down.count - 1, phone.down.count - 2)
                    seen["swapped", default: 0] += 1
                }
            }
            for _ in 0..<20 { core.add() }
            for phone in phones { phone.connect() }

            for _ in 0..<500 {
                let phone = phones[dice(2)]
                switch dice(35) {
                case 0...7: for _ in 0...dice(10) { phone.hear() }
                case 8...12: for _ in 0...dice(6) { phone.serve(&dice) }
                case 13, 25: phone.down += phone.late; phone.late = []
                case 15: core.add()
                case 14, 16, 32: core.edit(&dice)
                case 17: core.moveToEnd(&dice)
                case 18: core.removeReply(&dice)
                case 19, 20: phone.send(.turn(UUID()), .turn)
                case 21: phone.send(.agents(UUID()), .agents)
                case 22: phone.retryLegs()
                case 23: core.endTurn()
                case 24: core.cancel(&dice)
                case 33: // both tap the same card
                    cards += 1
                    core.append("c\(cards)", "note", ["state": .string("pending")])
                    for phone in phones { phone.send(.card(UUID(), "c\(cards)"), .card(id: "c\(cards)")) }
                case 27 where dice(3) == 0:
                    phone.cut(&dice)
                    phone.late = []
                case 26...29: phone.connect()
                case 30, 31: phone.up += phone.replica.loadOlder(limit: 20).map(Ask.room)
                default:
                    switch dice(8) {
                    case 0:
                        phone.detach(&dice)
                        phone.late = []
                        seen["detached", default: 0] += 1
                    case 1 where seed % 3 == 0: // the connections go with it
                        for phone in phones {
                            phone.cut(&dice)
                            phone.late = []
                        }
                        core.restart()
                        seen["restarted", default: 0] += 1
                    case 2: // while nobody is there: 256 other requests in the time one takes is no real network
                        for phone in phones {
                            phone.cut(&dice)
                            phone.late = []
                        }
                        core.busy()
                        seen["busy", default: 0] += 1
                    default: for _ in 0..<15 { core.add() }
                    }
                }
                for phone in phones where phone.replica.view != nil && !phone.replica.outstanding.isEmpty { seen["raced", default: 0] += 1 }
            }

            // All goes well from here on.
            losing = false
            func drain() {
                for _ in 0..<10_000 {
                    if phones.allSatisfy({ $0.up.isEmpty && $0.down.isEmpty && $0.late.isEmpty }) { return }
                    for phone in phones {
                        phone.serve(&dice)
                        phone.down += phone.late
                        phone.late = []
                        phone.hear()
                    }
                }
                XCTFail("seed \(seed): never quiet")
            }
            for phone in phones { phone.connect() }
            drain()
            core.add() // shows whoever lost the last change that it did
            drain()
            for phone in phones {
                phone.check()
                drain()
                for _ in 0..<200 where phone.replica.view?.hasMoreBefore == true {
                    phone.up += phone.replica.loadOlder(limit: 50).map(Ask.room)
                    drain()
                }
                phone.check()
                drain()
            }

            let expected = core.truth.map { try! $0.row.decode(WireRow.self) }
            XCTAssertEqual(core.ran.filter { $0.value > 1 }, [:], "seed \(seed): done twice")
            for phone in phones {
                let who = "seed \(seed), device \(phone.n)"
                XCTAssertEqual(phone.wrong, 0, who)
                XCTAssertEqual(phone.replica.outstanding, [], who)
                XCTAssertEqual(phone.replica.current?.cursor, core.cursor, who)
                XCTAssertEqual(phone.replica.view?.rows.map(\.id), expected.map(\.id), who)
                XCTAssertEqual(phone.replica.view?.rows, expected, who)
                XCTAssertEqual(phone.replica.view?.totalCount, expected.count, who)
                for item in phone.outbox.items {
                    let id = item.id, ran = core.ran[id.wire] != nil, what = "\(who): \(item.op) \(item.status), ran: \(ran)"
                    seen["\(item.status)".prefix { $0 != "(" }.description, default: 0] += 1
                    switch (item.op, item.status) {
                    case (_, .sending), (_, .notStaged), (_, .unsent): XCTFail(what)
                    case (_, .checking): break // it says it doesn't know
                    case (.turn, .refused): XCTAssertTrue(core.refused.contains(id), what)
                    case (.turn, .withdrawn): XCTAssertTrue(core.cancelled.contains(id), what)
                    case (.agents, .taken):
                        for agent in ["claude", "codex", "bean"] { XCTAssertEqual(core.ran["\(id.wire)/\(agent)"], 1, "\(what) for \(agent)") }
                    case (.agents, .partly(let failed, false)):
                        for agent in ["claude", "codex", "bean"] where !failed.contains(agent) { XCTAssertEqual(core.ran["\(id.wire)/\(agent)"], 1, "\(what) for \(agent)") }
                    case (.turn, _), (.agents, _): XCTAssertTrue(ran, what)
                    case (.card(let card, _), _): XCTAssertEqual(core.ran[card], 1, what)
                    case (.legRetry(let row, let agent), .taken): XCTAssertEqual(core.ran["\(row)/\(agent)"], 1, what)
                    default: break
                    }
                }
                seen["again", default: 0] += phone.again
                seen["overtaken", default: 0] += phone.overtaken
            }
        }
        // The runs had all of it in them.
        for what in ["dropped", "swapped", "detached", "restarted", "busy", "raced", "overtaken", "again", "checking", "queued", "taken", "partly", "withdrawn", "refused"] { XCTAssertGreaterThan(seen[what] ?? 0, 5, "\(what): \(seen)") }
    }
}
