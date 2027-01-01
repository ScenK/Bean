import SwiftUI
import XCTest
@testable import Bean
@testable import BeanLink

final class TranscriptTests: XCTestCase {
    private let names = Names(bean: "Mocha", mac: "Studio", device: "iPhone")

    private func row(_ id: String, _ kind: String, _ more: [String: JSON] = [:]) -> WireRow {
        try! JSON.object(more.merging(["id": .string(id), "kind": .string(kind)]) { a, _ in a }).decode(WireRow.self)
    }
    private func at(_ minutes: Int) -> JSON { .string(Sample.time(minutes)) }
    private func ids(_ rows: [WireRow], before: Int? = nil) -> [String] { Line.all(rows, newestAtBefore: before.map(Sample.time)).map(\.id) }

    func testATimeComesAfterThreeQuietHours() {
        let rows = [row("a", "user", ["at": at(0)]), row("b", "reply", ["at": at(179)]), row("s", "status"), row("c", "user", ["at": at(359)]), row("late", "post", ["at": at(200)]), row("d", "reply", ["at": at(538)])]
        XCTAssertEqual(ids(rows), ["a", "b", "s", "time:c", "c", "late", "d"])
        XCTAssertEqual(ids(rows, before: -180).first, "time:a")
        XCTAssertEqual(ids(rows, before: -179).first, "a")
    }

    func testPostsOfOneBatchFoldTogether() {
        let rows = [row("a", "user", ["at": at(0)])] + (1...3).map { row("p\($0)", "post", ["at": at($0 * 200), "batch": .string("x")]) } + [row("p4", "post", ["at": at(601), "batch": .string("y")])]
        let lines = Line.all(rows, newestAtBefore: nil)
        XCTAssertEqual(lines.map(\.id), ["a", "time:p1", "batch:x", "p4"])
        guard case .batch(_, let count, let inside) = lines[2] else { return XCTFail() }
        XCTAssertEqual(count, 3)
        XCTAssertEqual(inside.map(\.id), ["p1", "time:p2", "p2", "time:p3", "p3"])
    }

    func testBeansOwnTurnAboutARunIsNotShownButItsTimeIs() {
        XCTAssertEqual(ids([row("a", "user", ["at": at(0)]), row("o", "user", ["at": at(300), "display": .string("📦 Delegate finished")]), row("r", "reply", ["at": at(301)])]), ["a", "time:o", "r"])
    }

    func testEveryKindOfTheDesktopsIsDrawn() {
        func look(_ kind: String, _ more: [String: JSON] = [:]) -> Look { Look(row("x", kind, more.merging(["fallbackText": .string("fallback")]) { a, _ in a }), names) }
        for (kind, right) in [("user", Look.user), ("reply", .reply), ("working", .working), ("post", .post), ("dm", .dm)] { XCTAssertEqual(look(kind), right) }
        let saved = JSON.array([.object(["text": .string("tea")]), .object(["text": .string("Ann"), "category": .string("people")])])
        XCTAssertEqual(look("memory", ["saved": saved, "state": .string("kept")]), .line("Remembered: tea; Ann (people)", .done, details: []))
        XCTAssertEqual(look("memory", ["saved": saved, "state": .string("undone")]), .line("Forgot: tea; Ann (people)", .info, details: []))
        XCTAssertEqual(look("forgot", ["text": .string("tea"), "state": .string("saved")]), .line("Forgot — tea", .done, details: []))
        XCTAssertEqual(look("dm", ["role": .string("status"), "text": .string("Muted"), "via": .string("teams")]), .line("Muted · via Teams", .info, details: []))
        XCTAssertEqual(look("status", ["text": .string("No"), "tone": .string("error"), "details": .array([.string("why")])]), .line("No", .error, details: ["why"]))
        XCTAssertEqual(look("status", ["text": .string("Older messages aren't kept here — Bean remembers what mattered.")]), .line("Older messages aren't kept here — Mocha remembers what mattered.", .info, details: []))
        XCTAssertEqual(look("task-link", ["title": .string("T"), "threadId": .string(homeChat.wire)]), .taskLink("Moved to a task chat · T", chat: homeChat))
        XCTAssertEqual(look("continued", ["title": .string("T"), "conversationId": .string("1")]), .continued("Continued in Discord · T", conversation: "1"))
    }

    func testCardsAndNewKindsAreInert() {
        func look(_ kind: String, _ state: String?) -> Look { Look(row("x", kind, ["fallbackText": .string("said"), "state": state.map(JSON.string) ?? .null].filter { $0.value != .null }), names) }
        for card in Card.Kind.allCases where card != .proposal { XCTAssertEqual(look(card.rawValue, "pending"), .card, card.rawValue) }
        XCTAssertEqual(Look(row("x", "proposal", ["state": .string("pending"), "run": .object(["target": .string("chat")])]), names), .card)
        for card in ["proposal", "delegate", "offer", "plan", "card-of-2030"] { // a proposal without the chat as its target is an older Bean's
            XCTAssertEqual(look(card, "pending"), .inert("said", hint: "Answer it on Studio."), card)
            for settled in ["done", "dismissed", "expired", "running"] { XCTAssertEqual(look(card, settled), .inert("said", hint: nil), card) }
        }
        XCTAssertEqual(look("row-of-2030", nil), .inert("said", hint: "Update Bean on this iPhone"))
        XCTAssertEqual(Look(row("x", "row-of-2030"), Names(device: "iPad")), .inert("", hint: "Update Bean on this iPad"))
    }

    func testStepsSayHowManyThereWere() {
        func steps(_ tail: [String], _ count: Int?) -> Steps? { Steps(row("x", "reply", ["tail": .array(tail.map(JSON.string)), "stepCount": count.map(JSON.int) ?? .null])) }
        XCTAssertNil(steps([], 3))
        XCTAssertEqual(steps(["bash: ls"], nil)?.title, "1 step")
        XCTAssertEqual(steps(["a", "b"], 3)?.title, "3 steps")
        XCTAssertEqual(steps(["a", "b"], 3)?.lines, "… 1 earlier step\na\nb")
        XCTAssertEqual(steps(["a", "b"], 4)?.lines, "… 2 earlier steps\na\nb")
    }

    func testWhoAMessageWentTo() {
        func to(_ more: [String: JSON]) -> String? { Recipients.text(row("x", "user", more), names)?.shown }
        XCTAssertNil(to([:]))
        XCTAssertEqual(to(["beanQueued": .bool(true)]), "Not read yet")
        XCTAssertEqual(to(["to": .string("claude")]), "→ Claude Code ✓")
        XCTAssertEqual(to(["targets": .array([.string("bean"), .string("codex")]), "pending": .object(["codex": .string("k")])]), "→ Mocha, Codex · not read yet")
    }

    @MainActor func testNotices() {
        func texts(_ meta: [String: JSON]) -> [String] { RoomNotices.texts(.object(meta)).map(\.text) }
        XCTAssertEqual(texts(["unreadable": .bool(false), "readOnly": .bool(false)]), [])
        XCTAssertEqual(texts(["unreadable": .bool(true), "readOnly": .bool(true)]), ["This chat couldn't be read"])
        XCTAssertEqual(texts(["readOnly": .bool(true), "saveError": .string("disk full")]),
                       ["Another Bean may still be running this chat's data, so it's read-only for now.", "Couldn't save this chat: disk full"])
    }

    /// A post counts as read where its end is on the screen, not because the end of Home is.
    @MainActor func testAPostAboveTheScreenIsNotRead() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let reading = Reading(), shell = Shell(store: MacStore(root: root))
        let context = RowContext(names: names, mac: UUID(), chat: homeChat, incarnation: "i", isLive: true, pictures: Pictures(shell: shell), folds: Folds(), openChat: { _ in }, openThread: { _ in })
        func post(_ id: String, batch: String? = nil) -> WireRow {
            row(id, "post", ["postId": .string(id), "text": .string("words"), "sprout": .string("s"), "at": at(0)].merging(batch.map { ["batch": .string($0)] } ?? [:]) { a, _ in a })
        }
        func rows(_ all: [WireRow]) -> Rows<Text> { Rows(lines: Line.all(all, newestAtBefore: nil), context: context, reading: reading) { Text("top") } }
        let long = row("r", "reply", ["text": .string(Array(repeating: "A long reply.", count: 150).joined(separator: "\n\n")), "at": at(1)])

        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene), host = UIHostingController(rootView: rows([post("p1"), long]))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        func table(_ view: UIView) -> RowTable? { view as? RowTable ?? view.subviews.lazy.compactMap(table).first }
        func settle() async throws { try await Task.sleep(for: .milliseconds(500)) }
        try await settle()
        let it = try XCTUnwrap(table(host.view))
        XCTAssertGreaterThan(it.contentOffset.y, 500, "it opens at its end")
        XCTAssertNil(reading.post)
        it.contentOffset.y = -it.adjustedContentInset.top
        try await settle()
        XCTAssertEqual(reading.post, "p1")

        it.followsEnd = true
        host.rootView = rows([post("p1"), long, post("p2", batch: "b"), post("p3", batch: "b")])
        try await settle()
        XCTAssertEqual(reading.post, "p3")
        it.frame.size.height = 1 // on its way to its size
        XCTAssertTrue(it.rowsWithTheirEndInSight.isEmpty)
    }
}
