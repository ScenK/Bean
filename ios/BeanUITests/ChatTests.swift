import XCTest

/// Drives the real app against `ios/dev-core.sh --stub`. Env (via TEST_RUNNER_): BEAN_USER, BEAN_HOST_KEY.
final class ChatTests: XCTestCase {
    private var app: XCUIApplication!

    @MainActor private func launch(push: Bool = false) throws {
        continueAfterFailure = false
        let env = ProcessInfo.processInfo.environment
        guard let user = env["BEAN_USER"], let hostKey = env["BEAN_HOST_KEY"] else { throw XCTSkip("no dev core") }
        addTeardownBlock { @MainActor in self.shot("last \(self.name.split(separator: " ").last?.dropLast() ?? "")") }
        app = XCUIApplication()
        app.launchArguments = ["-host", "127.0.0.1", "-port", "2222", "-user", user, "-hostKey", hostKey, "-push", push ? "YES" : "NO"]
        app.launch()
    }

    @MainActor func testSendsAndReceives() throws {
        try launch()
        XCTAssertTrue(composer.waitForExistence(timeout: 20), "the chat never loaded")
        attached(1)
        shot("1-home")
        composer.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        composer.typeText("hello from iOS 你好")
        // The composer must sit right above the keyboard, not under it.
        XCTAssertLessThanOrEqual(composer.frame.maxY, keyboard.frame.minY + 1)
        shot("2-typing")
        app.buttons["send"].tap()
        XCTAssertTrue(end.waitForExistence(timeout: 20), "no reply")
        sleep(1) // the scroll that follows the last words
        XCTAssertLessThanOrEqual(end.frame.maxY, composer.frame.minY, "the reply's end is under the composer")
        shot("3-reply")
        app.scrollViews["transcript"].swipeDown()
        shot("4-scrolled")

        // A short while away the connection holds; long enough for iOS to freeze the app, it is made anew.
        XCUIDevice.shared.press(.home)
        sleep(7)
        app.activate()
        attached(1)
        XCUIDevice.shared.press(.home)
        sleep(30)
        app.activate()
        attached(2)
        XCTAssertTrue(end.exists)
        shot("5-back")

        // Killed, as iOS does to background apps: Home opens again, with what was said.
        app.terminate()
        app.launch()
        attached(1)
        XCTAssertTrue(end.waitForExistence(timeout: 10), "Home came back empty")
        shot("6-relaunched")
        sleep(1)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'End of echo.'")).allElementsBoundByIndex.last!.isHittable, "didn't open at the end")
        XCTAssertFalse(text("open that chat").exists)
    }

    /// Away from the app, a reply and a sprout's report arrive as notifications; a tap opens what they are about.
    @MainActor func testPush() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["BEAN_PUSH"] != nil, "no push key")
        try launch(push: true)
        attached(1)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.alerts.buttons["Allow"]
        if allow.waitForExistence(timeout: 5) { allow.tap() }
        sleep(3) // Apple hands out the token
        send("wait, then tell me")
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 3))
        XCUIDevice.shared.press(.home)
        func banner(_ words: String) -> XCUIElement { springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch }
        XCTAssertTrue(banner("Echo: wait, then tell me").waitForExistence(timeout: 20), "no notification for the reply")
        shot("push-reply")
        banner("Echo: wait, then tell me").tap()
        XCTAssertTrue(end.waitForExistence(timeout: 15), "the tap didn't open the chat")

        XCUIDevice.shared.press(.home)
        XCTAssertTrue(banner("Fresh from the oven").waitForExistence(timeout: 75), "no notification for the report")
        shot("push-report")
        banner("Fresh from the oven").tap()
        XCTAssertTrue(app.buttons["Save to notes"].waitForExistence(timeout: 20), "the tap didn't open the report")
        XCTAssertTrue(text("Fresh from the oven").exists)
        shot("push-opened")
    }

    /// iOS ends a background app without a word: what landed meanwhile is kept, and Home opens as if nothing happened.
    @MainActor func testKilledWhileAReplyIsOnItsWay() throws {
        try launch()
        attached(1)
        send("wait, first")
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 3))
        XCUIDevice.shared.press(.home)
        sleep(8)
        app.terminate()
        app.launch()
        attached(1)
        XCTAssertTrue(text("Echo: wait, first").waitForExistence(timeout: 3), "the reply that landed in the background is gone")

        send("wait, second")
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 3))
        app.terminate()
        app.launch()
        let start = Date.now
        XCTAssertTrue(text("Echo: wait, first").waitForExistence(timeout: 10), "Home came back empty")
        XCTAssertLessThan(Date.now.timeIntervalSince(start), 3, "Home took its time")
        shot("killed")
        XCTAssertFalse(text("open").exists, "Home counts as open elsewhere")
        composer.tap()
        composer.typeText("half a thought")
        app.terminate()
        sleep(5)
        app.launch()
        attached(1)
        sleep(2)
        shot("killed-later")
        send("go on")
        XCTAssertTrue(text("Echo: go on").waitForExistence(timeout: 10))
    }

    /// The page's cards and lists on the native screens, each answer coming back from the core.
    @MainActor func testCardsReachNotes() throws {
        try launch()
        attached(1)
        send("propose a note")
        XCTAssertTrue(app.buttons["Save"].waitForExistence(timeout: 20), "no note card")
        shot("card-note")
        app.buttons["Save"].tap()
        XCTAssertTrue(app.buttons["Save"].waitForNonExistence(timeout: 10), "the note wasn't saved")

        send("propose a run")
        XCTAssertTrue(app.buttons["Review"].waitForExistence(timeout: 20), "no run card")
        app.buttons["Review"].tap()
        XCTAssertTrue(app.buttons["Start"].waitForExistence(timeout: 5))
        shot("card-run")
        app.buttons["action-dismiss"].tap()
        shot("card-dismissed")

        // The keyboard is over the tabs.
        app.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.4)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.98)))
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 3), "a drag down must put the keyboard away")
        tab("Notes")
        XCTAssertTrue(text("Stub note").waitForExistence(timeout: 10))
        shot("notes")
        text("Stub note").tap()
        let first = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'first' AND value == 'Not done'")).firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        first.tap()
        XCTAssertTrue(text("1 open").waitForExistence(timeout: 5))
        sleep(2)
        shot("note")
        XCTAssertTrue(text("1 open").exists, "the tick didn't last")
        let ask = app.descendants(matching: .any).matching(NSPredicate(format: "placeholderValue == 'Ask about or change this note'")).firstMatch
        ask.tap()
        ask.typeText("What is left?")
        app.buttons["Ask Bean"].tap()
        XCTAssertTrue(app.tabBars.buttons["Bean"].waitForExistence(timeout: 10))
        XCTAssertTrue(text("What is left?").waitForExistence(timeout: 10))
        shot("asked")

        tab("Sprouts")
        XCTAssertTrue(text("Two things to read.").waitForExistence(timeout: 10))
        shot("sprouts")
        text("Two things to read.").tap()
        XCTAssertTrue(app.navigationBars.buttons["Save to notes"].waitForExistence(timeout: 5))
        shot("report")
    }

    @MainActor func testBubblesAndChats() throws {
        try launch()
        attached(1)
        app.buttons["new-chat"].tap()
        sleep(1)
        send("a second chat")
        XCTAssertTrue(end.waitForExistence(timeout: 20))
        sleep(1)
        end.press(forDuration: 1)
        XCTAssertTrue(app.buttons["Heart"].waitForExistence(timeout: 5))
        shot("hold")
        app.buttons["Heart"].tap()
        XCTAssertTrue(app.buttons["Heart"].waitForNonExistence(timeout: 3), "a reaction must close the menu")
        XCTAssertTrue(app.descendants(matching: .any)["Reactions: Heart"].firstMatch.waitForExistence(timeout: 10), "the reaction didn't come back")
        end.press(forDuration: 1)
        XCTAssertTrue(app.buttons["Reply"].waitForExistence(timeout: 5))
        app.buttons["Reply"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        composer.typeText("wait for it")
        app.buttons["send"].tap()
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 5))
        shot("stop")
        app.buttons["stop"].tap()
        XCTAssertTrue(app.buttons["stop"].waitForNonExistence(timeout: 5))
        shot("stopped")

        app.buttons["plus"].tap()
        app.buttons["Talk to an agent"].tap()
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Claude Code'")).firstMatch.tap()
        sleep(1)
        composer.tap()
        composer.typeText("hello agent")
        app.buttons["send"].tap()
        XCTAssertTrue(app.buttons["demo"].waitForExistence(timeout: 10), "an agent without a project must ask for one")
        shot("project")
        app.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.2)).tap()
        XCTAssertTrue((composer.value as? String)?.contains("hello agent") == true, "the draft is lost")

        app.buttons["chat-list"].tap()
        let chat = app.buttons.matching(NSPredicate(format: "label CONTAINS 'second chat'")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 10))
        shot("chats")
        chat.press(forDuration: 1)
        app.buttons["Rename"].tap()
        let name = app.alerts.textFields.firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.typeText(" renamed")
        app.alerts.buttons["Rename"].tap()
        let renamed = app.buttons.matching(NSPredicate(format: "label CONTAINS 'renamed'")).firstMatch
        XCTAssertTrue(renamed.waitForExistence(timeout: 10))
        renamed.swipeRight()
        app.buttons["Star"].tap()
        XCTAssertTrue(app.staticTexts["Starred"].waitForExistence(timeout: 10))
        app.buttons["home"].tap()
        sleep(1)
        shot("home-again")
        app.buttons["chat-list"].tap()
        renamed.tap()
        XCTAssertTrue(end.waitForExistence(timeout: 10), "an old chat came back empty")
        XCTAssertTrue((composer.value as? String)?.contains("hello agent") == true, "leaving the chat lost its draft")
        shot("chat-again")
        app.buttons["chat-list"].tap()
        renamed.swipeRight()
        app.buttons["Unstar"].tap()
        XCTAssertTrue(app.staticTexts["Starred"].waitForNonExistence(timeout: 10))
        renamed.swipeLeft()
        app.buttons["Delete"].tap()
        app.alerts.buttons["Delete"].tap()
        XCTAssertTrue(renamed.waitForNonExistence(timeout: 10))
        shot("deleted")
    }

    @MainActor private var composer: XCUIElement { app.descendants(matching: .any)["composer"].firstMatch }
    @MainActor private var end: XCUIElement { text("End of echo.") }
    @MainActor private func text(_ part: String) -> XCUIElement { app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }
    @MainActor private func tab(_ name: String) { app.tabBars.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch.tap() }

    @MainActor private func send(_ words: String) {
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        composer.tap()
        composer.typeText(words)
        app.buttons["send"].tap()
    }

    /// Waits for this run's nth attach; the screenshots show how long it took.
    @MainActor private func attached(_ n: Int) {
        let time = app.staticTexts.matching(NSPredicate(format: "identifier == 'attach-time' AND label BEGINSWITH %@", "#\(n) ")).firstMatch
        XCTAssertTrue(time.waitForExistence(timeout: 15), "attach \(n) never happened")
    }

    @MainActor private func shot(_ name: String) {
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }
}
