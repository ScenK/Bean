import SwiftUI
import XCTest
@testable import Bean
@testable import BeanLink

/// What VoiceOver finds and says.
@MainActor
final class SpokenTests: XCTestCase {
    private func row(_ id: String, _ kind: String, _ more: [String: JSON] = [:]) -> WireRow { WireRow(id: id, kind: kind, more) }

    func testAReplyIsSaidOnceItIsNewAndFinished() {
        func replies(_ rows: [WireRow], isCurrent: Bool = true) -> Spoken.Replies { Spoken.Replies(rows, isCurrent: isCurrent) }
        let asked = row("u", "user"), one = row("r1", "reply"), working = row("r2", "reply", ["streaming": .bool(true)]), two = row("r2", "reply")
        XCTAssertEqual(replies([asked, one, two]).new(since: replies([asked, one, working])), "r2")
        XCTAssertEqual(replies([asked, one, two]).new(since: replies([asked, one])), "r2", "it came all at once")
        XCTAssertEqual(replies([asked, one]).new(since: replies([asked])), "r1", "the first of a chat")
        XCTAssertNil(replies([asked, one, working]).new(since: replies([asked, one])))
        XCTAssertNil(replies([one, asked]).new(since: replies([asked])), "a page above")
        XCTAssertNil(replies([row("r0", "reply"), one]).new(since: replies([one])), "a page above")
        XCTAssertNil(replies([one]).new(since: replies([one, two])), "one went")
        XCTAssertNil(replies([asked, one]).new(since: replies([asked], isCurrent: false)), "it was there before the connection")
    }

    func testWhichMessagesAreReadAsOne() {
        func isWhole(_ kind: String, _ text: String, _ more: [String: JSON] = [:]) -> Bool { Said.isWhole(row("r", kind, more.merging(["text": .string(text)]) { a, _ in a })) }
        XCTAssertTrue(isWhole("reply", "All **good**.\n\n- one\n- two"))
        for text in ["See https://example.com", "# Title\n\nWords", "| a | b |\n|---|---|\n| 1 | 2 |"] { XCTAssertFalse(isWhole("reply", text), text) }
        XCTAssertFalse(isWhole("reply", "Done", ["tail": .array([.string("bash: ls")])]))
        XCTAssertTrue(isWhole("user", "See https://example.com"), "the person's own words have no links")
        XCTAssertEqual(Markdown("**Buy** [milk](https://example.com)").words, "Buy milk")
    }

    /// SwiftUI makes its elements only once somebody asks for them, as VoiceOver or a UI test does.
    private func automation(_ isOn: Bool) throws {
        let library = dlopen((ProcessInfo.processInfo.environment["IPHONE_SIMULATOR_ROOT"] ?? "") + "/usr/lib/libAccessibility.dylib", RTLD_LOCAL)
        let set = try XCTUnwrap(dlsym(library, "_AXSSetAutomationEnabled"))
        unsafeBitCast(set, to: (@convention(c) (Int32) -> Void).self)(isOn ? 1 : 0)
    }

    func testAMessageIsOneElementWithItsActions() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let shell = Shell(store: MacStore(root: root)), acts = RowActs(shell: shell, chat: homeChat)
        let context = RowContext(names: Names(bean: "Mocha"), mac: UUID(), chat: homeChat, incarnation: "i", isLive: true, pictures: Pictures(shell: shell), folds: Folds(), openChat: { _ in }, openThread: { _ in }, acts: acts)
        let rows = [
            row("a", "reply", ["text": .string("All good."), "footer": .string("3 s")]),
            row("b", "reply", ["text": .string("With steps."), "tail": .array([.string("bash: ls")])]),
            row("c", "memory", ["saved": .array([.object(["text": .string("tea")])])]),
            row("d", "task-link", ["title": .string("T"), "threadId": .string(UUID().wire)]),
        ]
        try automation(true)
        defer { try? automation(false) }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first), window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: VStack {
            ForEach(Line.all(rows, newestAtBefore: nil)) { LineView(line: $0, context: context) }
            // As the lists do it: a swipe is an action too, by itself.
            List { Button {} label: { Words(title: "Pack", isUnread: false) }.buttonStyle(.plain).swipeActions(edge: .leading) { Button("Star") {} }.swipeActions(edge: .trailing) { Button("Delete") {} } }
        })
        window.isHidden = false
        defer { window.isHidden = true }
        try await Task.sleep(for: .seconds(1))
        func all(_ one: NSObject) -> [NSObject] {
            let inside = (one.accessibilityElements as? [NSObject]) ?? (one.accessibilityElementCount() > 0 && one.accessibilityElementCount() != NSNotFound ? (0..<one.accessibilityElementCount()).compactMap { one.accessibilityElement(at: $0) as? NSObject } : [])
            return [one] + (inside.isEmpty ? (one as? UIView)?.subviews ?? [] : inside).flatMap(all)
        }
        var found: [String: Set<String>] = [:]
        for one in all(window) where one.isAccessibilityElement { found[one.accessibilityLabel ?? ""] = Set((one.accessibilityCustomActions ?? []).map(\.name)) }
        XCTAssertEqual(found, [
            "All good., 3 s": ["Copy", "Reply"], "With steps.": ["Copy", "Reply"], "1 step": ["Copy", "Reply"],
            "Remembered: tea": ["Undo"], "Undo": [], "Moved to a task chat · T": ["Open"], "Open": [],
            "Pack": ["Star", "Delete"],
        ])
    }

    /// Words of each color on whatever they stand on, in both palettes: 4.5 to 1.
    func testThePalettesAreReadable() {
        let pairs: [(Color, [Color])] = [
            (.surface, [.ink, .dim, .accentInk, .problem]), (.ground, [.ink, .dim, .accentInk, .problem, .good]), (.cell, [.ink, .dim, .accentInk, .problem, .good]),
            (.quiet, [.ink, .dim]), (.mine, [.ink]), (.theirs, [.ink, .dim, .accentInk]), (.tint, [.ink, .dim]), (.accentInk, [.onAccent]), (.alarm, [.white]),
        ]
        func light(_ color: Color, _ style: UIUserInterfaceStyle) -> Double {
            var (r, g, b, a) = (CGFloat(0), CGFloat(0), CGFloat(0), CGFloat(0))
            UIColor(color).resolvedColor(with: UITraitCollection(userInterfaceStyle: style)).getRed(&r, green: &g, blue: &b, alpha: &a)
            func linear(_ value: CGFloat) -> Double { value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4) }
            return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
        }
        for (at, (under, words)) in pairs.enumerated() {
            for (number, word) in words.enumerated() {
                for style in [UIUserInterfaceStyle.light, .dark] {
                    let both = [light(under, style), light(word, style)].sorted()
                    XCTAssertGreaterThanOrEqual((both[1] + 0.05) / (both[0] + 0.05), 4.5, "pair \(at).\(number), \(style == .dark ? "dark" : "light")")
                }
            }
        }
    }
}
