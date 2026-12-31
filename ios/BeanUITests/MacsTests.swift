import Network
import XCTest
@testable import BeanLink

/// Pairing, against the two stub cores: both are 127.0.0.1, and one device key gets into both (`ios/ui-test.sh`).
@MainActor
final class MacsTests: XCTestCase {
    private struct Core {
        let name: String, port: Int, control: StubControl
    }

    private var one: Core!
    private var two: Core!
    private var device = "", user = ""
    private let app = XCUIApplication()

    override func setUp() async throws {
        let core = try DevCore.fromEnvironment(stub: true), environment = ProcessInfo.processInfo.environment
        func value(_ name: String) throws -> String { try XCTUnwrap(environment[name], name) }
        one = Core(name: "One", port: core.port, control: try XCTUnwrap(core.control))
        two = Core(name: "Two", port: try XCTUnwrap(Int(value("BEAN_DEV2_PORT"))),
                   control: StubControl(port: try XCTUnwrap(NWEndpoint.Port(value("BEAN_DEV2_CONTROL_PORT"))), token: try value("BEAN_DEV2_CONTROL_TOKEN")))
        user = try value("BEAN_DEV_USER")
        device = core.device == .ipad ? "iPad" : "iPhone"
        app.launchEnvironment["BEAN_TEST_DEVICE_KEY"] = try String(contentsOfFile: value("BEAN_DEV_KEY"), encoding: .utf8)
        for core in [one!, two!] { try await core.control("reset") }
    }

    override func tearDown() async throws {
        for core in [one, two] { try await core?.control("reset") }
    }

    func testTwoMacsAtOneAddress() async throws {
        launch(fresh: true)
        try expect(app.staticTexts["Bean runs on your Mac. Add it to use it from this \(device)."].waitForExistence(timeout: 30))
        try audit()
        let first = try await pair(one)
        try press(element("mac-pill"))
        try press(app.buttons["Macs…"])
        let second = try await pair(two)
        XCTAssertNotEqual(first, second)

        // Slow enough to see that the page is covered until the other Mac is there.
        try await one.control.set(["delayMs": .number(6000)])
        try press(element("mac-pill"))
        try press(app.buttons["One"])
        try expect(element("switching").waitForExistence(timeout: 5))
        try expect(element("switching").label.contains("Switching to One…"))
        try expect(!element("mac-pill").label.hasSuffix(", connected"))
        try expect(element("switching").exists)
        try connected(one)
        try expect(element("switching").waitForNonExistence(timeout: 5))
        try await one.control("reset")

        // Everything at the largest text, from what was saved.
        launch(largest: true)
        try connected(one)
        try press(element("mac-pill"))
        try press(app.buttons["Macs…"])
        try expect(element("mac-Two").waitForExistence(timeout: 5))
        try audit()
        try press(element("add-mac"))
        try expect(app.navigationBars["Add a Mac"].waitForExistence(timeout: 5))
        if device == "iPhone" { try audit() } // in the iPad's small sheet its edge cuts a line, which counts as poor contrast

        // One is told, the other can't be.
        launch()
        try connected(one)
        try await two.control("unreachable")
        try remove("Two")
        try expect(app.alerts["Two wasn't told"].waitForExistence(timeout: 30))
        try expect(app.alerts.staticTexts.containing(NSPredicate(format: "label CONTAINS 'nothing is cleaned up there'")).firstMatch.exists)
        try press(app.alerts.buttons["Remove Anyway"])
        try expect(element("mac-Two").waitForNonExistence(timeout: 10))
        try expect(element("mac-One").waitForExistence(timeout: 5))
        try remove("One", open: false)
        try expect(app.staticTexts["Bean runs on your Mac. Add it to use it from this \(device)."].waitForExistence(timeout: 30))
        try expect(!app.alerts.firstMatch.exists)
    }

    func testAChangedHostKeyStopsEverything() async throws {
        launch(fresh: true)
        let old = try await pair(one)
        let rotated = try await one.control("rotateHostKey")
        let new = try XCTUnwrap(rotated["fingerprint"]?.text)
        XCTAssertNotEqual(old, new)

        for largest in [true, false] {
            launch(largest: largest)
            try expect(app.staticTexts["host-changed"].waitForExistence(timeout: 30))
            XCTAssertEqual(app.staticTexts["pinned-fingerprint"].label, old)
            XCTAssertEqual(app.staticTexts["seen-fingerprint"].label, new)
            try audit()
        }
        try press(element("pair-again"))
        try expect(app.staticTexts["fingerprint"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts["fingerprint"].label, new)
        try expect(!app.buttons["trust"].isEnabled)
        try audit()
        // Backing out trusts nothing.
        try press(app.buttons["Cancel"])
        try press(app.buttons["Try Again"])
        try expect(app.staticTexts["host-changed"].waitForExistence(timeout: 30))
        try press(element("pair-again"))
        try press(app.switches["compared"].switches.firstMatch)
        try press(app.buttons["trust"])
        try connected(one)
    }

    func testWhyAMacCannotBeUsed() async throws {
        launch(fresh: true)
        _ = try await pair(one)
        let faults: [([String: JSON], LinkEnd.Reason)] = [
            (["exit": .number(78)], .accessOff), (["exit": .number(79)], .beanAway), (["exit": .number(77)], .bridgeFailed),
            (["exit": .null, "shellLimit": .bool(true)], .shellLimit),
        ]
        for (fault, reason) in faults {
            try await one.control.set(fault)
            launch()
            let trouble = app.staticTexts["trouble"]
            try expect(trouble.waitForExistence(timeout: 30))
            try expect(trouble.wait(for: \.label, toEqual: LinkEnd(reason).message(host: "One"), timeout: 10), trouble.label)
        }
        try audit()
        try expect(element("try-again").exists)
        try await one.control("reset")
        try connected(one) // by itself
    }

    // MARK: -

    private func launch(fresh: Bool = false, largest: Bool = false) {
        app.launchEnvironment["BEAN_TEST_FORGET_MACS"] = fresh ? "1" : nil
        app.launchArguments = largest ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] : []
        app.launch()
    }

    private func element(_ id: String) -> XCUIElement { app.descendants(matching: .any).matching(identifier: id).firstMatch }

    private func press(_ element: XCUIElement, line: Int = #line) throws {
        try expect(element.waitForExistence(timeout: 10), line: line)
        element.tap()
    }

    /// Scrolls to it. Before it is there, a swipe would only close the sheet it is on.
    private func reach(_ element: XCUIElement, line: Int = #line) throws {
        try expect(app.navigationBars.firstMatch.waitForExistence(timeout: 10), line: line)
        _ = element.waitForExistence(timeout: 2)
        for _ in 0..<5 where !element.exists || !element.isHittable { app.swipeUp() }
        try press(element, line: line)
    }

    private func connected(_ core: Core) throws {
        let pill = element("mac-pill")
        try expect(pill.waitForExistence(timeout: 30))
        try expect(pill.wait(for: \.label, toEqual: "\(core.name), connected", timeout: 30), pill.label)
    }

    /// From the list of Macs to a connection; the fingerprint it was asked about, which is the core's.
    private func pair(_ core: Core) async throws -> String {
        try press(element("add-mac"))
        for (field, text) in [("address", "127.0.0.1"), ("user", user), ("port", String(core.port)), ("name", core.name + "\n")] {
            let field = app.textFields[field]
            try reach(field)
            try expect(field.takesKeys(), "no keyboard focus: \(field)")
            if let there = field.value as? String, !there.isEmpty { field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: there.count)) }
            field.typeText(text)
        }
        let shown = app.staticTexts["fingerprint"]
        try expect(shown.waitForExistence(timeout: 30))
        let status = try await core.control("status")
        XCTAssertEqual(shown.label, status["fingerprint"]?.text)
        let fingerprint = shown.label
        try audit()
        try press(app.buttons["trust"])
        try connected(core)
        return fingerprint
    }

    private func remove(_ name: String, open: Bool = true) throws {
        if open {
            try press(element("mac-pill"))
            try press(app.buttons["Macs…"])
        }
        try press(element("edit-\(name)"))
        try reach(app.buttons["remove"])
        try press(app.alerts.buttons["Remove"])
    }

    /// Throws, where XCTAssert with `continueAfterFailure = false` would leave an async test, and all after it, hanging for good.
    private func expect(_ ok: Bool, _ why: String = "", line: Int = #line) throws {
        if !ok { throw StubControl.Refused(message: "line \(line): \(why.isEmpty ? app.debugDescription : why)") }
    }

    private func audit(line: Int = #line) throws {
        try app.performAccessibilityAudit { issue in
            // Without one it is what a sheet on the iPad covers and dims. One that begins over the screen is a row of the chat, judged by the half that isn't seen.
            guard let element = issue.element, element.frame.minY >= 0 else { return true }
            XCTFail("line \(line): \(issue.compactDescription): \(issue.element?.debugDescription.prefix(300) ?? "no element"). \(issue.detailedDescription)")
            return true
        }
    }
}

extension XCUIElement {
    /// Whether what is typed goes into this field, which was just tapped. On a slow machine that takes a while, or the tap came before the page was at rest;
    /// `typeText` without the focus fails, and leaves an async test hanging.
    @MainActor func takesKeys() -> Bool {
        func focused() -> Bool {
            XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: self)], timeout: 10) == .completed
        }
        if focused() { return true }
        tap()
        return focused()
    }
}
