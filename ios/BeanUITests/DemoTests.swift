import XCTest

/// The native screens on canned chats (Demo.swift): no Mac, no network.
final class DemoTests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(_ more: String...) {
        app = XCUIApplication()
        app.launchArguments = ["-demo", "YES"] + more
        app.launch()
        XCTAssertTrue(app.textViews["composer"].waitForExistence(timeout: 10) || app.textFields["composer"].exists)
    }
    @MainActor private var composer: XCUIElement { app.descendants(matching: .any)["composer"].firstMatch }
    @MainActor private func text(_ t: String) -> XCUIElement { app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", t)).firstMatch }

    @MainActor func testOpensAtTheEndAndHoldsStillOnceScrolledUp() {
        launch("-demoRows", "200")
        XCTAssertTrue(text("Editing invoices.ts").isHittable, "didn't open at the end")
        XCTAssertFalse(app.buttons["jump"].exists)
        shot("end")
        composer.tap()
        composer.typeText("hello")
        XCTAssertTrue(text("Editing invoices.ts").isHittable, "the keyboard covered the end")
        XCTAssertLessThanOrEqual(composer.frame.maxY, app.keyboards.firstMatch.frame.minY + 1)
        shot("keyboard")
        app.buttons["send"].tap()
        app.scrollViews["transcript"].swipeDown(velocity: .slow)
        XCTAssertTrue(app.buttons["jump"].waitForExistence(timeout: 3))
        let mark = ["Check the date format", "Watch the build", "Fix the login test"].map(text).first { $0.exists && $0.isHittable }!
        let before = mark.frame.minY
        sleep(3) // the answer streams below
        XCTAssertEqual(mark.frame.minY, before, accuracy: 1, "jumped while reading")
        shot("scrolled-up")
        app.buttons["jump"].tap()
        XCTAssertTrue(text("End of answer.").waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(text("End of answer.").frame.maxY, composer.frame.minY)
        shot("answered")
        for _ in 0..<12 { app.scrollViews["transcript"].swipeDown(velocity: .fast) }
        shot("far-up")
    }

    @MainActor func testStreamingStaysPinned() {
        launch("-demoRows", "200")
        composer.tap()
        composer.typeText("go")
        app.buttons["send"].tap()
        XCTAssertTrue(text("End of answer.").waitForExistence(timeout: 10))
        XCTAssertLessThanOrEqual(text("End of answer.").frame.maxY, composer.frame.minY)
        XCTAssertFalse(app.buttons["jump"].exists)
    }

    /// Pinyin still being composed must neither be sent early nor be lost.
    @MainActor func testSendsWhileComposingPinyin() throws {
        launch()
        composer.tap()
        let next = app.buttons["Next keyboard"].firstMatch
        if (next.value as? String)?.contains("拼音") == true { next.tap() }
        shot("ime-before")
        guard app.keyboards.keys["n"].waitForExistence(timeout: 2) else { throw XCTSkip("no pinyin keyboard here") }
        for key in ["n", "i", "h", "a", "o"] { app.keyboards.keys[key].tap() }
        shot("ime-composing")
        app.buttons["send"].tap()
        sleep(1)
        shot("ime-sent")
        XCTAssertTrue(text("End of answer.").waitForExistence(timeout: 10))
        XCTAssertFalse((composer.value as? String ?? "").contains("hao"), "still in the composer")
    }

    @MainActor func testARefusedMessageComesBack() {
        launch()
        composer.tap()
        composer.typeText("refuse")
        app.buttons["send"].tap()
        XCTAssertTrue(text("still finishing").waitForExistence(timeout: 3))
        XCTAssertEqual(composer.value as? String, "refuse")
        shot("refused")
        // Kept while another chat is open.
        openChatList()
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Weekend trip'")).firstMatch.tap()
        XCTAssertTrue(text("Shall I ask both agents?").waitForExistence(timeout: 3))
        XCTAssertNotEqual(composer.value as? String, "refuse")
        shot("agents")
        openChatList()
        app.buttons["home"].tap()
        XCTAssertTrue(text("Not read yet").waitForExistence(timeout: 3))
        XCTAssertEqual(composer.value as? String, "refuse")
    }

    @MainActor func testAChatThatWentToTheMacComesBackAsItWas() {
        launch("-demoRows", "60")
        composer.tap()
        composer.typeText("to the mac")
        app.buttons["send"].tap()
        XCTAssertTrue(app.buttons["Take back"].waitForExistence(timeout: 3))
        XCTAssertFalse(composer.exists)
        app.scrollViews["transcript"].swipeDown()
        sleep(2)
        let row = app.buttons["card-c2"]
        let before = row.frame.minY
        shot("away")
        app.buttons["Take back"].tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 3))
        sleep(1)
        XCTAssertEqual(composer.value as? String, "to the mac")
        XCTAssertEqual(row.frame.minY, before, accuracy: 1, "the rows moved")
        shot("back")
    }

    @MainActor func testCards() {
        launch()
        app.buttons["Review"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Start"].waitForExistence(timeout: 3))
        shot("sheet")
        app.swipeUp()
        shot("sheet-large")
        app.buttons["field-cli"].tap()
        sleep(1)
        shot("sheet-pick")
        app.buttons["Codex"].firstMatch.tap()
        app.buttons["Start"].tap()
        XCTAssertTrue(app.buttons["Start"].waitForNonExistence(timeout: 3), "the sheet stayed open")
        XCTAssertTrue(text("Running").waitForExistence(timeout: 3))
        app.buttons["card-c6"].tap()
        XCTAssertTrue(app.buttons["Save"].waitForExistence(timeout: 3))
        shot("sheet-note")
        app.buttons["action-dismiss"].tap()
        shot("sheet-danger")
    }

    @MainActor func testRunningCard() {
        launch()
        app.scrollViews["transcript"].swipeDown(velocity: .slow)
        app.buttons["card-c1"].tap()
        XCTAssertTrue(app.buttons["Stop"].waitForExistence(timeout: 3))
        shot("running")
    }

    @MainActor func testLongPress() {
        launch()
        openChatList()
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Weekend trip'")).firstMatch.tap()
        XCTAssertTrue(text("The page. The first").waitForExistence(timeout: 3))
        text("The page. The first").press(forDuration: 1)
        XCTAssertTrue(app.buttons["Translate"].waitForExistence(timeout: 3))
        shot("hold")
        app.buttons["Translate"].tap()
        XCTAssertTrue(text("它单独运行能通过").waitForExistence(timeout: 4))
        text("The page. The first").press(forDuration: 1)
        app.buttons["Reply"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))
        shot("reply")
    }

    @MainActor func testMenusAndList() {
        launch()
        app.buttons["plus"].tap()
        sleep(1)
        shot("plus")
        app.buttons["Talk to an agent"].tap()
        sleep(1)
        shot("plus-agents")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Codex'")).firstMatch.tap()
        sleep(1)
        composer.tap()
        composer.typeText("try it")
        shot("codex")
        app.buttons["send"].tap()
        XCTAssertTrue(app.buttons["my-app"].waitForExistence(timeout: 3))
        shot("project")
        app.buttons["my-app"].tap()
        XCTAssertTrue(text("End of answer.").waitForExistence(timeout: 10))
        app.buttons["macs"].tap()
        sleep(1)
        shot("macs")
        app.buttons["Add a Mac"].tap()
        sleep(1)
        shot("add-mac")
        app.buttons["Cancel"].tap()
        openChatList()
        sleep(1)
        shot("chats")
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Weekend trip'")).firstMatch.swipeRight(velocity: .slow)
        shot("chats-star")
    }

    @MainActor func testScrollsThroughEverything() {
        launch()
        for i in 0..<5 {
            app.scrollViews["transcript"].swipeDown(velocity: .slow)
            shot("up-\(i)")
        }
        app.buttons["Photo 1 of 1"].firstMatch.tap()
        sleep(1)
        shot("photo")
    }

    @MainActor func testDarkAndLargeText() {
        XCUIDevice.shared.appearance = .dark
        defer { XCUIDevice.shared.appearance = .light }
        launch("-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL")
        shot("large-dark")
        app.buttons["Review"].firstMatch.tap()
        sleep(1)
        shot("large-dark-sheet")
        app.buttons["Close"].tap()
        app.scrollViews["transcript"].swipeDown(velocity: .slow)
        shot("large-dark-up")
    }

    @MainActor func testTrouble() {
        launch("-demoState", "busy")
        shot("busy")
        app.buttons["Take over"].tap()
        XCTAssertTrue(app.buttons["Take over"].waitForNonExistence(timeout: 3))
    }

    @MainActor func testOtherChats() {
        launch("-demoState", "newPosts")
        XCTAssertTrue(app.buttons["jump"].exists)
        shot("new-posts")
        app.buttons["jump"].tap()
        XCTAssertTrue(app.buttons["jump"].waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["attach-time"].exists)
        for (title, name) in [("iPhone app", "off-record"), ("general", "read-only")] {
            openChatList()
            app.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch.tap()
            sleep(1)
            shot(name)
        }
        openChatList()
        app.searchFields.firstMatch.tap()
        app.searchFields.firstMatch.typeText("a")
        XCTAssertTrue(text("Database move").waitForExistence(timeout: 3))
        shot("search")
    }

    /// An iPad shows the list beside the chat.
    @MainActor private func openChatList() {
        if app.buttons["chat-list"].exists { app.buttons["chat-list"].tap() }
    }

    @MainActor private func shot(_ name: String) {
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }
}
