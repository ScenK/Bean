import Foundation
import XCTest
@testable import BeanLink

/// The same files the core's wire-golden.test.ts reads: both sides must agree on every byte.
final class FrameCodecTests: XCTestCase {
    struct Golden { let name: String, header: Data, body: Data }
    private struct Stream: Decodable { let name: String, chunks: [String], frames: [String], error: String? }

    static let wire = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../../packages/host/__test__/fixtures/wire").standardizedFileURL

    static func golden() throws -> [Golden] {
        let text = try String(contentsOf: wire.appendingPathComponent("frames.txt"), encoding: .utf8)
        let all = text.split(separator: "\n").filter { !$0.hasPrefix("#") }.map { line in
            let part = line.split(separator: " ", maxSplits: 2)
            return Golden(name: String(part[0]), header: Data(hex: part[1]), body: Data(part[2].utf8))
        }
        XCTAssertGreaterThan(all.count, 30)
        return all
    }

    private func frame(_ name: String) throws -> Frame {
        let g = try XCTUnwrap(Self.golden().first { $0.name == name }, name)
        return try XCTUnwrap(read([g.header + g.body]).frames.first)
    }

    private func read(_ chunks: [Data]) -> (frames: [Frame], error: FrameCodec.Failure?) {
        var codec = FrameCodec()
        var frames: [Frame] = []
        do {
            for chunk in chunks {
                codec.append(chunk)
                while let frame = try codec.next() { frames.append(frame) }
            }
            try codec.finish()
            return (frames, nil)
        } catch {
            XCTAssertThrowsError(try codec.next()) // over for good
            return (frames, error as? FrameCodec.Failure)
        }
    }

    private func json(_ data: Data) throws -> JSON { try JSONDecoder().decode(JSON.self, from: data) }

    func testWhatAnEventSaysOfTheList() throws {
        XCTAssertEqual(try frame("event-threads").listChange, .delete(id: "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b"))
        guard case .upsert(let row)? = try frame("event-threads.upsert").listChange else { return XCTFail("no row") }
        XCTAssertEqual([row.title, row.updatedAt], ["周末计划 🗓️", "2026-12-30T10:00:00.000Z"])
        XCTAssertEqual(row.activity, ChatActivity(working: false, live: true, awaiting: true))
        XCTAssertNil(try frame("event-chatops").listChange)
        // One that makes no sense here: the whole list says what it was.
        XCTAssertEqual(Frame.event(kind: "threads", payload: .object(["kind": .string("upsert")])).listChange, .refresh)
    }

    func testEveryGoldenFrame() throws {
        for g in try Self.golden() {
            let got = read([g.header + g.body])
            XCTAssertNil(got.error, g.name)
            XCTAssertEqual(got.frames.count, 1, g.name)
            let frame = try XCTUnwrap(got.frames.first, g.name)
            let isUnknown = if case .unknown = frame { true } else { false }
            XCTAssertEqual(isUnknown, ["legacy-busy", "legacy-revoked", "newer-type"].contains(g.name), g.name)
            // Written again it says the same (the order of its keys may differ), and its header counts its bytes.
            let bytes = try FrameCodec.encode(frame)
            XCTAssertEqual(bytes.prefix(4).reduce(0) { $0 << 8 | Int($1) }, bytes.count - 4, g.name)
            XCTAssertEqual(read([bytes]).frames, [frame], g.name)
            // What a newer peer added is left out.
            if !g.name.hasPrefix("newer-") { XCTAssertEqual(try json(bytes.dropFirst(4)), try json(g.body), g.name) }
        }
    }

    func testEveryGoldenStream() throws {
        let streams = try JSONDecoder().decode([Stream].self, from: Data(contentsOf: Self.wire.appendingPathComponent("streams.json")))
        XCTAssertGreaterThan(streams.count, 10)
        for s in streams {
            let got = read(s.chunks.map { Data(hex: $0[...]) })
            XCTAssertEqual(got.frames, try s.frames.map { try JSONDecoder().decode(Frame.self, from: Data($0.utf8)) }, s.name)
            let error: String? = switch got.error {
            case nil: nil
            case .empty: "empty"
            case .oversized: "oversized"
            case .malformed: "malformed"
            case .truncated: "truncated"
            }
            XCTAssertEqual(error, s.error, s.name)
        }
    }

    func testAttach() throws {
        XCTAssertEqual(try frame("attach"), .attach(Attach(
            shellId: "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b", contract: 11, minContract: 11, maxContract: 11, ifFree: true, features: ["noteLink"], device: Device(kind: "ios"))))
        guard case .attached(let old, _, _) = try frame("legacy-attached") else { return XCTFail() }
        XCTAssertNil(old.minContract)
        XCTAssertNil(old.ops)
        guard case .error(let full) = try frame("error-shell-limit") else { return XCTFail() }
        XCTAssertEqual(full.code, "shell_limit")
        guard case .error(let refused) = try frame("error-contract") else { return XCTFail() }
        XCTAssertEqual(refused.handshake?.minContract, 12)
    }

    func testAnAnswerWithNoValueIsNotNull() throws {
        XCTAssertEqual(try frame("result-no-value"), .result(id: 4, value: nil))
        XCTAssertEqual(try frame("result-null"), .result(id: 5, value: .null))
    }

    func testRoomChangesKeepTheirPlaceAndAnUnknownRowItsText() throws {
        guard case .room(.delta(let delta)) = try frame("room-delta") else { return XCTFail() }
        XCTAssertEqual(delta.cursor.rev, 42)
        XCTAssertEqual(delta.ops.count, 5)
        guard case .put(_, .same) = delta.ops[0], case .put(_, .first) = delta.ops[1], case .put(let row, .after("u1")) = delta.ops[2],
              case .remove("w1") = delta.ops[3], case .meta = delta.ops[4] else { return XCTFail("\(delta.ops)") }
        XCTAssertEqual(row.kind, "hologram")
        XCTAssertEqual(row.fallbackText, "A hologram: 山 🏔️")
        XCTAssertEqual(row.fields["depth"], .number(3))
        guard case .room(.reset(let cursor)) = try frame("room-reset") else { return XCTFail() }
        XCTAssertEqual(cursor.rev, 43)
    }

    func testRoomSubscribeAnswers() throws {
        func answer(_ name: String) throws -> RoomSubscribed {
            guard case .result(_, let value?) = try frame(name) else { throw FrameCodec.Failure.malformed }
            return try value.decode(RoomSubscribed.self)
        }
        guard case .snapshot(let whole) = try answer("result-snapshot"), case .snapshot(let tail) = try answer("result-snapshot-tail"),
              case .delta(let cursor, let deltas) = try answer("result-delta") else { return XCTFail() }
        XCTAssertEqual(whole.items.map(\.kind), ["user", "reply", "hologram"])
        XCTAssertEqual(whole.items.last?.fallbackText, "A hologram: 山 🏔️")
        XCTAssertFalse(whole.hasMoreBefore)
        XCTAssertEqual(tail.newestAtBefore, "2026-12-29T22:10:00.000Z")
        XCTAssertEqual(deltas.map(\.cursor), [cursor])
    }

    func testAFrameOverTheCapIsNotWritten() {
        XCTAssertThrowsError(try FrameCodec.encode(.failed(id: 1, error: String(repeating: "x", count: FrameCodec.maxBytes))))
    }
}

private extension Data {
    init(hex: Substring) {
        let digits = Array(hex)
        self.init(stride(from: 0, to: digits.count, by: 2).map { UInt8(String(digits[$0...($0 + 1)]), radix: 16)! })
    }
}
