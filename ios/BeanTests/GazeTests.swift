import XCTest
@testable import Bean
@testable import BeanLink

final class GazeTests: XCTestCase {
    func testIdleTimeCountsFromWhatThePersonDid() {
        let now = ContinuousClock.now, chat = UUID()
        var gaze = Gaze(chat: chat, inFront: true)
        XCTAssertGreaterThanOrEqual(gaze.attention(at: now).idleS, 120, "nobody has touched it yet")
        gaze.input = now
        XCTAssertEqual(gaze.attention(at: now), Attention(foreground: true, idleS: 0, activeChatId: chat.wire))
        XCTAssertEqual(gaze.attention(at: now + .seconds(130)).idleS, 130)
        XCTAssertEqual(gaze.attention(at: now + .seconds(200_000)).idleS, 86_400) // the core refuses more
        // A touch after a while is told at once, also right after a connection that came back told the old one; those that follow aren't each.
        let back = now + .seconds(130)
        gaze.told = gaze.input
        XCTAssertTrue(gaze.touched(at: back + .seconds(1)))
        gaze.told = gaze.input
        XCTAssertFalse(gaze.touched(at: back + .seconds(3)))
        XCTAssertTrue(gaze.touched(at: back + .seconds(7)))
        gaze.input = now
        let report = UUID()
        gaze.report = report
        XCTAssertNil(gaze.attention(at: now).activeReportId, "the core refuses both at once")
        gaze.chat = nil
        XCTAssertNil(gaze.attention(at: now).activeChatId)
        XCTAssertEqual(gaze.attention(at: now).activeReportId, report.wire)
    }
}

@MainActor
final class LookTests: XCTestCase {
    /// Only a touch says that somebody is there: a chat that opens or a connection that comes back says how long ago the last one was.
    func testOnlyATouchMakesThePersonLookBusy() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString), store = MacStore(root: root), wire = FakeWire()
        defer { try? FileManager.default.removeItem(at: root) }
        try store.add(Mac(name: "One", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:one"))
        let shell = Shell(store: store, dial: { _ in Shell.Dialed(wire: wire) {} }, clear: { _ in }), chat = UUID()
        func looks(_ count: Int) async throws -> [Attention] {
            for _ in 0..<500 { if await wire.looks.count >= count { return await wire.looks }; try await Task.sleep(for: .milliseconds(10)) }
            XCTFail("never told"); return await wire.looks
        }
        shell.resume()
        shell.look(at: chat, inFront: true)
        let first = try await looks(1).last
        XCTAssertEqual(first?.activeChatId, chat.wire)
        try await Task.sleep(for: .milliseconds(1100))
        let before = await wire.looks.count
        shell.look(at: chat, inFront: true) // nothing new
        shell.look(at: nil, inFront: true)
        let left = try await looks(before + 1)
        XCTAssertEqual(left.count, before + 1)
        XCTAssertNil(left.last?.activeChatId)
        XCTAssertGreaterThanOrEqual(left.last?.idleS ?? 0, 1)
        shell.connect()
        let again = try await looks(before + 2)
        XCTAssertGreaterThanOrEqual(again.last?.idleS ?? 0, 1)
        shell.touched() // told a moment ago
        try await Task.sleep(for: .milliseconds(50))
        let quiet = await wire.looks.count
        XCTAssertEqual(quiet, again.count)
    }
}
