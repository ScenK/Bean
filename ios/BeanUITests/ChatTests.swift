import XCTest
@testable import BeanLink

/// Home on the stub core: 400 long messages and two posts, a little under 2 MB (`ios/stub/seed.mjs`).
@MainActor
final class ChatTests: XCTestCase {
    private var core: DevCore!
    private var control: StubControl!
    private var app: XCUIApplication!

    override func setUp() async throws {
        core = try DevCore.fromEnvironment(stub: true)
        control = try XCTUnwrap(core.control)
        app = XCUIApplication()
        app.launchEnvironment["BEAN_TEST_DEVICE_KEY"] = try String(contentsOfFile: XCTUnwrap(ProcessInfo.processInfo.environment["BEAN_DEV_KEY"]), encoding: .utf8)
        try await control("reset")
    }

    override func tearDown() async throws { try await control?("reset") }

    func testHomeFromItsEndToItsStart() async throws {
        try await control.set(["rich": .bool(true)])
        try await pair()
        let steps = app.buttons["5 steps"]
        try reach(steps, .up)
        try expect(steps.value as? String == "Collapsed")
        try expect(!text("read_file: README.md").exists)
        steps.tap()
        try expect(text("… 3 earlier steps").waitForExistence(timeout: 5))
        try expect(text("read_file: README.md").exists)

        try reach(app.images["agent-image"], .down)
        try reach(text("This image is no longer on One."), .down)
        try reach(text("Too large to show here (9 MB). It's on One."), .down)
        try reach(app.buttons["Handed over 2 messages"], .down)
        try expect(!text("The first detail").exists)
        for line in ["Remembered: Tea, not coffee", "Forgot — The old address", "Bean noticed", "via Discord", "Moved to a task chat · A short task chat", "Continued in Discord · Lunch on Friday"] { try reach(text(line), .down) }
        try audit(.all.subtracting(.dynamicType)) // larger, these rows leave the screen, which counts as not growing; the rows of the next test stay

        // The thread it went on in, which had no agent: only to read.
        try reach(app.buttons["Open thread"], .down)
        app.buttons["Open thread"].tap()
        try expect(text("The noodle place has a table.").waitForExistence(timeout: 10))
        for line in ["Read only here. Answer in Discord.", "Ann", "Where do we eat?"] { try expect(text(line).exists) }
        try audit(.all.subtracting(.dynamicType))
        app.navigationBars["Lunch on Friday"].buttons.firstMatch.tap()
        try expect(app.navigationBars["Lunch on Friday"].waitForNonExistence(timeout: 5))

        // A pull on the status bar goes to the top of what is there, and the page above comes.
        let start = app.staticTexts["start-of-chat"]
        for _ in 0..<30 where !start.exists {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.12, dy: 0.02)).tap()
            _ = start.waitForExistence(timeout: 2)
        }
        try expect(start.exists)
        try expect(text("Question 1 of 400").waitForExistence(timeout: 5))
    }

    func testRowsOfANewerBean() async throws {
        try await control.set(["unknown": .bool(true)])
        try await pair()
        for largest in [false, true] {
            if largest { launch(largest: true) }
            for line in ["A settled card from a newer Bean.", "Answer it on One.", "A card from a newer Bean.", "Update Bean on this iPhone", "A row from a newer Bean."] { try reach(text(line), .up) }
            try expect(app.staticTexts.matching(NSPredicate(format: "label == 'Answer it on One.'")).count == 1)
            try expect(app.staticTexts.matching(NSPredicate(format: "label == 'Update Bean on this iPhone'")).count == 1)
            try expect(pill.label == "One, connected")
            try audit()
        }
    }

    func testHomeWithoutAConnection() async throws {
        try await pair()
        try expect(text("The demo couldn't be read.").waitForExistence(timeout: 20))
        try await Task.sleep(for: .seconds(2)) // it is kept once a second
        app.terminate()
        try await control("unreachable")
        launch()
        try expect(text("The demo couldn't be read.").waitForExistence(timeout: 5))
        try expect(self.pill.label != "One, connected")
        try expect(app.staticTexts["trouble"].waitForExistence(timeout: 30))
        try expect(text("The demo couldn't be read.").exists)
        try await control("reset")
        try expect(self.pill.wait(for: \.label, toEqual: "One, connected", timeout: 60))

        // What comes in below while the person reads further up moves nothing.
        try await Task.sleep(for: .seconds(2))
        app.swipeDown(velocity: .slow)
        let divider = app.staticTexts["time-divider"].firstMatch
        try expect(divider.waitForExistence(timeout: 5))
        try await Task.sleep(for: .seconds(2)) // it comes to rest
        let there = divider.frame
        try await control("say", ["chatId": .string("4b33a5fb-dfbf-241c-ba3c-4b234da5abbf"), "message": .string("from the other one")])
        let pill = app.buttons["new-messages"]
        try expect(pill.waitForExistence(timeout: 20))
        XCTAssertEqual(divider.frame.minY, there.minY, accuracy: 2)
        pill.tap()
        try expect(text("Stub reply: from the other one").waitForExistence(timeout: 10))
        try expect(pill.waitForNonExistence(timeout: 5))
        // And the end is followed again.
        try await control("say", ["chatId": .string("4b33a5fb-dfbf-241c-ba3c-4b234da5abbf"), "message": .string("once more")])
        try expect(text("Stub reply: once more").waitForExistence(timeout: 20))
        try expect(text("Stub reply: once more").isHittable)
    }

    // MARK: -

    private var pill: XCUIElement { app.descendants(matching: .any)["mac-pill"].firstMatch }
    private func text(_ words: String) -> XCUIElement { app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", words)).firstMatch }

    private func launch(largest: Bool = false) {
        app.launchEnvironment["BEAN_TEST_FORGET_MACS"] = nil
        app.launchArguments = largest ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] : []
        app.launch()
    }

    /// To Home, from an app that knows no Mac.
    private func pair() async throws {
        app.launchEnvironment["BEAN_TEST_FORGET_MACS"] = "1"
        app.launch()
        app.launchEnvironment["BEAN_TEST_FORGET_MACS"] = nil
        try expect(app.buttons["add-mac"].waitForExistence(timeout: 30))
        app.buttons["add-mac"].tap()
        try expect(app.navigationBars["Add a Mac"].waitForExistence(timeout: 10))
        let user = try XCTUnwrap(ProcessInfo.processInfo.environment["BEAN_DEV_USER"])
        for (name, value) in [("address", "127.0.0.1"), ("user", user), ("port", String(core.port)), ("name", "One\n")] {
            let field = app.textFields[name]
            _ = field.waitForExistence(timeout: 10)
            for _ in 0..<5 where !field.exists || !field.isHittable { app.swipeUp() }
            field.tap()
            if !app.keyboards.firstMatch.waitForExistence(timeout: 5) { field.tap() } // the first may come before the page is at rest
            if let there = field.value as? String, !there.isEmpty { field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: there.count)) }
            field.typeText(value)
        }
        try expect(app.buttons["trust"].waitForExistence(timeout: 30))
        app.buttons["trust"].tap()
        try expect(pill.wait(for: \.label, toEqual: "One, connected", timeout: 30))
        try expect(app.descendants(matching: .any)["transcript"].firstMatch.waitForExistence(timeout: 20))
    }

    private enum Way { case up, down }
    private func reach(_ element: XCUIElement, _ way: Way, line: Int = #line) throws {
        _ = element.waitForExistence(timeout: 3)
        for _ in 0..<12 {
            if element.exists, element.isHittable { return }
            if way == .up { app.swipeDown() } else { app.swipeUp() }
        }
        try expect(false, line: line)
    }

    /// Throws, as in `MacsTests`.
    private func expect(_ ok: Bool, line: Int = #line) throws {
        if !ok { throw StubControl.Refused(message: "line \(line): \(app.debugDescription)") }
    }

    private func audit(_ what: XCUIAccessibilityAuditType = .all, line: Int = #line) throws {
        try app.performAccessibilityAudit(for: what) { issue in
            // Without one there is nothing to look at; and a row half under the top is judged by the half that isn't seen.
            guard let element = issue.element, element.frame.minY >= self.pill.frame.maxY || element == self.pill else { return true }
            XCTFail("line \(line): \(issue.compactDescription): \(issue.element?.debugDescription.prefix(300) ?? "no element"). \(issue.detailedDescription)")
            return true
        }
    }
}
