import Foundation
import XCTest
@testable import BeanLink

/// A room's values as the wire brings them.
enum Wire {
    static func row(_ id: String, kind: String = "user", _ more: [String: JSON] = [:]) -> JSON {
        .object(["id": .string(id), "kind": .string(kind), "text": .string(id)].merging(more) { _, new in new })
    }
    static func at(_ cursor: RoomCursor, _ more: [String: JSON]) -> JSON {
        .object(["chatId": .string(cursor.chatId), "incarnation": .string(cursor.incarnation), "rev": .int(cursor.rev)].merging(more) { _, new in new })
    }
    static func put(_ row: JSON, after: String?) -> JSON { .object(["op": .string("put"), "row": row, "afterId": after.map(JSON.string) ?? .null]) }
    static func put(_ row: JSON) -> JSON { .object(["op": .string("put"), "row": row]) }
    static func remove(_ id: String) -> JSON { .object(["op": .string("remove"), "id": .string(id)]) }
    static func meta(_ meta: JSON) -> JSON { .object(["op": .string("meta"), "meta": meta]) }
    static func push(_ cursor: RoomCursor, _ ops: [JSON]) -> Frame { .room(try! at(cursor, ["ops": .array(ops)]).decode(RoomPush.self)) }
    static func reset(_ cursor: RoomCursor) -> Frame { .room(.reset(cursor)) }
    static func snapshot(_ cursor: RoomCursor, _ rows: [JSON], meta: JSON = .object([:]), more: Bool = false, newest: String? = nil, total: Int? = nil) -> RoomSubscribed {
        try! at(cursor, ["mode": .string("snapshot"), "meta": meta, "items": .array(rows), "hasMoreBefore": .bool(more), "totalCount": .int(total ?? rows.count)]
            .merging(newest.map { ["newestAtBefore": .string($0)] } ?? [:]) { $1 }).decode(RoomSubscribed.self)
    }
    static func delta(_ cursor: RoomCursor, _ deltas: [(Int, [JSON])]) -> RoomSubscribed {
        try! at(cursor, ["mode": .string("delta"), "deltas": .array(deltas.map { rev, ops in
            at(RoomCursor(chatId: cursor.chatId, incarnation: cursor.incarnation, rev: rev), ["ops": .array(ops)])
        })]).decode(RoomSubscribed.self)
    }
    static func page(_ cursor: RoomCursor, _ rows: [JSON], more: Bool) -> RoomPage {
        .page(cursor, items: rows.map { try! $0.decode(WireRow.self) }, hasMoreBefore: more, newestAtBefore: nil)
    }
}

final class RoomReplicaTests: XCTestCase {
    private let chat = UUID(), first = Connection(macId: UUID(), generation: 1)
    private var second: Connection { Connection(macId: first.macId, generation: 2) }
    private func at(_ rev: Int, _ opening: String = "i") -> RoomCursor { RoomCursor(chatId: chat.wire, incarnation: opening, rev: rev) }

    /// Shows `rows` at rev 1.
    private func shown(_ rows: [String], tail: Int? = 80, more: Bool = false, bounds: RoomReplica.Bounds = .init()) throws -> RoomReplica {
        var it = RoomReplica(chatId: chat, tailLimit: tail, bounds: bounds)
        let ask = try XCTUnwrap(it.connected(first).first)
        XCTAssertEqual(it.subscribed(Wire.snapshot(at(1), rows.map { Wire.row($0) }, more: more, total: rows.count + (more ? 10 : 0)), for: ask.ticket), [])
        return it
    }
    private func ids(_ it: RoomReplica) -> [String]? { it.view?.rows.map(\.id) }
    private func since(_ asks: [RoomReplica.Request]) -> RoomCursor?? {
        guard asks.count == 1, case .subscribe(_, let since, _) = asks[0] else { return nil }
        return .some(since)
    }

    func testAShorterTailCountsWhatItLetsGo() throws {
        func time(_ n: Int) -> String { "2026-12-30T10:0\(n):00.000Z" }
        func view(_ rows: [JSON], newest: String? = nil) throws -> RoomReplica.View {
            var it = RoomReplica(chatId: chat)
            _ = it.subscribed(Wire.snapshot(at(3), rows, more: newest != nil, newest: newest, total: 9), for: try XCTUnwrap(it.connected(first).first).ticket)
            return try XCTUnwrap(it.view)
        }
        // The newest time isn't the last one's, and a status has none that counts.
        let rows = [Wire.row("a", ["at": .string(time(2))]), Wire.row("b", ["at": .string(time(1))]), Wire.row("c", kind: "status", ["at": .string(time(5))]), Wire.row("d", ["at": .string(time(6))])]
        let whole = try view(rows), tail = whole.tail(1)
        XCTAssertEqual(whole.tail(4), whole)
        XCTAssertEqual(tail.rows.map(\.id), ["d"])
        XCTAssertEqual(tail.newestAtBefore, time(2))
        XCTAssertTrue(tail.hasMoreBefore)
        XCTAssertEqual(tail.totalCount, 9)
        XCTAssertEqual(tail.cursor, whole.cursor)
        XCTAssertEqual(try view(rows, newest: time(4)).tail(1).newestAtBefore, time(4))

        // Kept and read again, it goes on from there.
        var again = RoomReplica(chatId: chat, held: try JSONDecoder().decode(RoomReplica.View.self, from: JSONEncoder().encode(tail)))
        XCTAssertEqual(again.view, tail)
        XCTAssertNil(again.current)
        XCTAssertEqual(since(again.connected(first)), at(3))
    }

    func testOffTheRecordUnlessItSaysOtherwise() throws {
        func isPrivate(_ meta: [String: JSON]) throws -> Bool {
            var it = RoomReplica(chatId: chat)
            _ = it.subscribed(Wire.snapshot(at(1), [], meta: .object(meta)), for: try XCTUnwrap(it.connected(first).first).ticket)
            return try XCTUnwrap(it.view).isPrivate
        }
        XCTAssertFalse(try isPrivate(["incognito": .bool(false), "notSaved": .bool(false)]))
        XCTAssertTrue(try isPrivate(["incognito": .bool(true), "notSaved": .bool(false)]))
        XCTAssertTrue(try isPrivate(["incognito": .bool(false), "notSaved": .bool(true)]))
        XCTAssertTrue(try isPrivate([:]))
    }

    func testWhichFramesLoseAChat() {
        func event(_ kind: String, _ change: String) -> Frame { .event(kind: kind, payload: .object(["kind": .string(change), "id": .string(chat.wire)])) }
        XCTAssertEqual(event("threads", "delete").lostChat, chat)
        XCTAssertNil(event("threads", "upsert").lostChat)
        XCTAssertNil(event("synced", "delete").lostChat)
        XCTAssertEqual(Frame.roomDeleted(RoomDeleted(chatId: chat.wire, incarnation: "i", reason: "private")).lostChat, chat)
    }

    /// The core's room-replay.test.ts recorded what a real room sent and what a client had to ask.
    func testTheRecordedDecisions() throws {
        let seeds = try XCTUnwrap(JSONDecoder().decode(JSON.self, from: Data(contentsOf: FrameCodecTests.wire.appendingPathComponent("room-replay.json"))).list)
        XCTAssertEqual(seeds.count, 3)
        for seed in seeds {
            let name = "seed \(seed["seed"]!.number!)", mount = seed["mountId"]!
            var it = RoomReplica(chatId: UUID(uuidString: seed["chatId"]!.text!)!, tailLimit: seed["tailLimit"]!.number.map { Int($0) })
            var asks: [RoomReplica.Request] = [], tickets: [Double: RoomReplica.Ticket] = [:], generation = 0
            for (i, step) in seed["steps"]!.list!.enumerated() {
                let what = step["do"]!.text!, place = "\(name), step \(i): \(what)"
                if what != "ask" { XCTAssertEqual(asks, [], "\(place): asked for what isn't recorded") }
                let connection = Connection(macId: first.macId, generation: generation)
                switch what {
                case "connect":
                    generation += 1
                    asks = it.connected(Connection(macId: first.macId, generation: generation))
                case "disconnect": it.disconnected()
                case "older": asks = it.loadOlder(limit: Int(step["limit"]!.number!))
                case "push": asks = it.receive(try step["frame"]!.decode(Frame.self), on: connection)
                case "dropped": break
                case "ask":
                    guard !asks.isEmpty else { return XCTFail("\(place): didn't ask") }
                    let ask = asks.removeFirst(), op: String, args: [JSON]
                    switch ask {
                    case .subscribe(_, let since, let tail):
                        op = "roomSubscribe"
                        args = [seed["chatId"]!, .fields(["mountId": mount, "sinceIncarnation": since.map { .string($0.incarnation) }, "sinceRev": since.map { .int($0.rev) }, "tailLimit": tail.map(JSON.int)])]
                    case .loadOlder(_, let cursor, let before, let limit):
                        op = "roomLoadOlder"
                        args = [Wire.at(cursor, [:]), .string(before), .int(limit)]
                    }
                    XCTAssertEqual(op, step["op"]!.text, place)
                    XCTAssertEqual(args, step["args"]!.list, place)
                    tickets[step["n"]!.number!] = ask.ticket
                case "answer":
                    let ticket = try XCTUnwrap(tickets[step["n"]!.number!], place), value = step["value"]!
                    asks = value["cursor"] != nil ? it.paged(try value.decode(RoomPage.self), for: ticket) : it.subscribed(try value.decode(RoomSubscribed.self), for: ticket)
                default: XCTFail(place)
                }
            }
            XCTAssertEqual(asks, [], name)
            XCTAssertEqual(it.outstanding, [], name)
            let view = try XCTUnwrap(it.current, name), end = seed["view"]!
            XCTAssertEqual(view.cursor, try end["cursor"]!.decode(RoomCursor.self), name)
            XCTAssertEqual(view.rows, try end["rows"]!.decode([WireRow].self), name)
            XCTAssertEqual(view.meta, end["meta"], name)
            XCTAssertEqual(.bool(view.hasMoreBefore), end["hasMoreBefore"], name)
            XCTAssertEqual(view.totalCount, view.rows.count, name)
        }
    }

    func testAGapAsksForWhatIsMissingAndAResetForAllOfIt() throws {
        var it = try shown(["a"])
        XCTAssertEqual(it.receive(Wire.push(at(2), [Wire.put(Wire.row("b"), after: "a")]), on: first), [])
        XCTAssertEqual(ids(it), ["a", "b"])
        XCTAssertEqual(it.receive(Wire.push(at(2), [Wire.remove("a")]), on: first), []) // has it
        XCTAssertEqual(ids(it), ["a", "b"])
        var gap = it
        XCTAssertEqual(since(gap.receive(Wire.push(at(4), []), on: first)), .some(at(2)))
        XCTAssertNil(gap.current)
        var reset = it
        XCTAssertEqual(since(reset.receive(Wire.reset(at(2)), on: first)), .some(nil)) // though it is at the rev held
        XCTAssertEqual(since(it.receive(Wire.push(at(3, "other"), []), on: first)), .some(nil))
        XCTAssertEqual(ids(it), ["a", "b"]) // shown meanwhile
    }

    func testAChangeThisBuildCannotPlaceIsNotAppliedByHalves() throws {
        for ops in [[Wire.remove("a"), .object(["op": .string("shuffle")])], [Wire.remove("a"), Wire.put(Wire.row("c"), after: "nobody")], [Wire.remove("a"), Wire.remove("nobody")]] {
            var it = try shown(["a", "b"])
            XCTAssertEqual(since(it.receive(Wire.push(at(2), ops), on: first)), .some(nil))
            XCTAssertEqual(ids(it), ["a", "b"])
            XCTAssertEqual(it.view?.cursor, at(1))
        }
    }

    func testWhatCameBeforeTheAnswerIsAppliedAfterIt() throws {
        var it = RoomReplica(chatId: chat)
        let ask = it.connected(first)[0]
        XCTAssertEqual(it.receive(Wire.push(at(5), [Wire.put(Wire.row("b"), after: "a")]), on: first), [])
        XCTAssertEqual(it.receive(Wire.push(at(6), [Wire.put(Wire.row("c"), after: "b")]), on: first), [])
        XCTAssertNil(it.view)
        XCTAssertEqual(it.subscribed(Wire.snapshot(at(5), [Wire.row("a"), Wire.row("b")]), for: ask.ticket), [])
        XCTAssertEqual(ids(it), ["a", "b", "c"])
        XCTAssertEqual(it.current?.cursor, at(6))
    }

    func testTooMuchBeforeTheAnswerIsLetGoAndTheRoomAskedAfresh() throws {
        for bounds in [RoomReplica.Bounds(frames: 2, bytes: .max), .init(frames: 99, bytes: 300)] {
            var it = RoomReplica(chatId: chat, tailLimit: nil, bounds: bounds)
            let ask = it.connected(first)[0]
            for rev in 2...5 { XCTAssertEqual(it.receive(Wire.push(at(rev), [Wire.put(Wire.row("r\(rev)"), after: rev == 2 ? "a" : "r\(rev - 1)")]), on: first), []) }
            let again = it.subscribed(Wire.snapshot(at(1), [Wire.row("a")]), for: ask.ticket)
            XCTAssertEqual(since(again), .some(nil))
            XCTAssertEqual(ids(it), ["a"])
            XCTAssertNil(it.current)
            XCTAssertEqual(it.subscribed(Wire.snapshot(at(5), [Wire.row("a"), Wire.row("r5")]), for: again[0].ticket), [])
            XCTAssertEqual(it.current?.rows.count, 2)
        }
    }

    func testWhatAnOldConnectionStillBringsIsNothing() throws {
        var it = try shown(["a"], more: true)
        let old = it.loadOlder()[0]
        it.disconnected()
        XCTAssertNil(it.current)
        XCTAssertEqual(it.loadOlder(), [])
        let ask = it.connected(second)
        XCTAssertEqual(since(ask), .some(at(1)))
        XCTAssertEqual(it.outstanding, [ask[0].ticket])
        XCTAssertEqual(it.receive(Wire.push(at(2), [Wire.remove("a")]), on: first), [])
        XCTAssertEqual(it.paged(Wire.page(at(1), [Wire.row("z")], more: false), for: old.ticket), [])
        XCTAssertEqual(it.subscribed(Wire.delta(at(1), []), for: ask[0].ticket), [])
        XCTAssertEqual(ids(it), ["a"])
        XCTAssertEqual(it.current?.cursor, at(1))
        XCTAssertEqual(it.subscribed(Wire.snapshot(at(9), []), for: ask[0].ticket), []) // answered already
        XCTAssertEqual(it.view?.cursor, at(1))
    }

    func testADeltaThatDoesNotFollowIsNotTaken() throws {
        for answer in [Wire.delta(at(4), [(3, []), (4, [])]), Wire.delta(at(4), [(2, []), (3, [])]), Wire.delta(at(3, "other"), [])] {
            var it = try shown(["a"])
            let ask = it.receive(Wire.push(at(3), []), on: first)
            XCTAssertEqual(since(it.subscribed(answer, for: ask[0].ticket)), .some(nil))
            XCTAssertEqual(it.view?.cursor, at(1))
        }
    }

    func testAPageGoesOnTopAndItsNoticeGoesWithTheNext() throws {
        var it = try shown(["c", "d"], more: true)
        let page = it.loadOlder(limit: 9999)
        guard case .loadOlder(_, at(1), "c", RoomReplica.pageMax)? = page.first else { return XCTFail("\(page)") }
        XCTAssertEqual(it.loadOlder(), []) // one at a time
        XCTAssertEqual(it.paged(Wire.page(at(1), [Wire.row("trim:b", kind: "status"), Wire.row("b")], more: true), for: page[0].ticket), [])
        XCTAssertEqual(ids(it), ["trim:b", "b", "c", "d"])
        let next = it.loadOlder()
        guard case .loadOlder(_, _, "b", _)? = next.first else { return XCTFail("\(next)") }
        XCTAssertEqual(it.paged(Wire.page(at(1), [Wire.row("a")], more: false), for: next[0].ticket), [])
        XCTAssertEqual(ids(it), ["a", "b", "c", "d"])
        XCTAssertEqual(it.loadOlder(), [])
    }

    func testAPageOvertakenByChangesIsAskedAgainAFewTimes() throws {
        var it = try shown(["c"], more: true)
        var ask = it.loadOlder()
        for rev in 2...4 {
            XCTAssertEqual(it.receive(Wire.push(at(rev), [Wire.put(Wire.row("n\(rev)"), after: rev == 2 ? "c" : "n\(rev - 1)")]), on: first), [])
            ask = it.paged(Wire.page(at(rev - 1), [Wire.row("b")], more: false), for: ask[0].ticket)
            XCTAssertEqual(ask.count, rev == 4 ? 0 : 1)
        }
        XCTAssertFalse(it.isPaging)
        XCTAssertEqual(ids(it), ["c", "n2", "n3", "n4"])
        // One from ahead of the view = changes that never came.
        ask = it.loadOlder()
        XCTAssertEqual(since(it.paged(Wire.page(at(7), [], more: false), for: ask[0].ticket)), .some(nil))
        // An empty one that says there is more would never get further.
        var stuck = try shown(["c"], more: true)
        ask = stuck.loadOlder()
        XCTAssertEqual(stuck.paged(Wire.page(at(1), [], more: true), for: ask[0].ticket), [])
        XCTAssertFalse(stuck.isPaging)
    }

    /// The core answered after the row it was asked from had gone and come back lower down.
    func testAPageOnTopOfAnotherFirstRowIsNotTaken() throws {
        var it = try shown(["a", "b", "c"], more: true)
        let ask = it.loadOlder()
        XCTAssertEqual(it.receive(Wire.push(at(2), [Wire.remove("a")]), on: first), [])
        XCTAssertEqual(it.receive(Wire.push(at(3), [Wire.put(Wire.row("a"), after: "b")]), on: first), [])
        let again = it.paged(Wire.page(at(3), [Wire.row("z"), Wire.row("b")], more: false), for: ask[0].ticket)
        guard case .loadOlder(_, at(3), "b", _)? = again.first else { return XCTFail("\(again)") }
        XCTAssertEqual(ids(it), ["b", "a", "c"])
        XCTAssertEqual(it.paged(Wire.page(at(3), [Wire.row("z")], more: false), for: again[0].ticket), [])
        XCTAssertEqual(ids(it), ["z", "b", "a", "c"])
    }

    func testAViewThatFellBehindIsNoWordOfTheCoresWhenAskingFails() throws {
        for frame in [Wire.reset(at(1)), Wire.push(at(3), [])] {
            var it = try shown(["a"])
            let ask = it.receive(frame, on: first)
            it.subscribeFailed(SSHLink.OutboxFull(), for: ask[0].ticket)
            XCTAssertNil(it.current)
            XCTAssertEqual(ids(it), ["a"]) // still shown
            let again = it.resubscribe()
            XCTAssertNil(it.current)
            XCTAssertEqual(it.subscribed(Wire.snapshot(at(3), [Wire.row("a")]), for: again[0].ticket), [])
            XCTAssertEqual(it.current?.cursor, at(3))
        }
    }

    func testARowAboveTheTailOnlyMovesItsTime() throws {
        var it = RoomReplica(chatId: chat, tailLimit: 1)
        let ask = it.connected(first)[0]
        XCTAssertEqual(it.subscribed(Wire.snapshot(at(1), [Wire.row("b")], more: true, newest: "2026-12-01T10:00:00.000Z", total: 5), for: ask.ticket), [])
        XCTAssertEqual(it.receive(Wire.push(at(2), [Wire.put(Wire.row("a", kind: "reply", ["at": .string("2026-12-01T11:00:00.000Z")]))]), on: first), [])
        XCTAssertEqual(it.view?.newestAtBefore, "2026-12-01T11:00:00.000Z")
        XCTAssertEqual(ids(it), ["b"])
        // The last row held goes: there is nothing to page from.
        XCTAssertEqual(since(it.receive(Wire.push(at(3), [Wire.remove("b")]), on: first)), .some(nil))
    }

    func testAChatThatIsGone() throws {
        let deleted = Frame.roomDeleted(try Wire.at(at(1), ["reason": .string("deleted"), "device": .string("mac")]).decode(RoomDeleted.self))
        var it = try shown(["a"])
        XCTAssertEqual(it.receive(deleted, on: first), [])
        XCTAssertEqual(it.gone, .init(reason: "deleted", device: "mac"))
        XCTAssertNil(it.view)
        XCTAssertEqual(it.connected(second), [])

        var other = RoomReplica(chatId: chat)
        var ask = other.connected(first)
        XCTAssertEqual(other.subscribed(Wire.snapshot(at(1, "newer"), []), for: ask[0].ticket), [])
        ask = other.receive(deleted, on: first) // of the opening before
        XCTAssertEqual(since(ask), .some(nil))
        other.subscribeFailed(SSHLink.OutboxFull(), for: ask[0].ticket)
        XCTAssertNil(other.gone)
        ask = other.resubscribe()
        other.subscribeFailed(Attachment.CallFailed(message: "That chat isn't here any more."), for: ask[0].ticket)
        XCTAssertNotNil(other.gone)
    }
}
