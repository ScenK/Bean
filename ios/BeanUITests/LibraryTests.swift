import XCTest

/// The Sprouts and Notes tabs on invented data (`-demo YES`): no Mac needed.
/// TEST_RUNNER_SHOTS = a folder for the screenshots.
final class LibraryTests: XCTestCase {
    @MainActor private func launch(_ extra: String..., tab: String) -> XCUIApplication {
        continueAfterFailure = false
        addTeardownBlock { @MainActor in self.shot("last") }
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "YES", "-host", "demo.invalid", "-port", "22", "-user", "me"] + extra
        app.launch()
        let button = app.tabBars.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", tab)).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        button.tap()
        return app
    }

    @MainActor private func text(_ app: XCUIApplication, _ part: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch
    }

    @MainActor func testReports() {
        let app = launch(tab: "Sprouts")
        let news = app.buttons["News, 1 new"]
        XCTAssertTrue(news.waitForExistence(timeout: 5))
        shot("sprouts")

        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Morning digest'")).firstMatch.tap()
        XCTAssertTrue(app.navigationBars.buttons["Save to notes"].waitForExistence(timeout: 5))
        app.navigationBars.buttons["Save to notes"].tap()
        XCTAssertTrue(app.navigationBars.buttons["Saved to notes"].waitForExistence(timeout: 5))
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.buttons["News"].waitForExistence(timeout: 5), "opening a report must mark it read")

        app.buttons["News"].tap()
        XCTAssertFalse(text(app, "Dependency check").waitForExistence(timeout: 1))
        app.buttons["All"].tap()
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Nightly build'")).firstMatch.tap()
        XCTAssertTrue(text(app, "All green, 412 tests").waitForExistence(timeout: 5), "the report before it is linked")
        shot("report")
        app.navigationBars.buttons.firstMatch.tap()

        app.buttons.matching(NSPredicate(format: "label BEGINSWITH '3 earlier reports'")).firstMatch.tap()
        XCTAssertTrue(text(app, "279, no change").waitForExistence(timeout: 5))
        shot("sprouts-earlier")

        app.buttons["More"].tap()
        app.buttons["Mark all as read"].tap()
        XCTAssertTrue(app.buttons["Code"].waitForExistence(timeout: 5))

        app.buttons["Search reports"].tap()
        app.typeText("invoice.test")
        XCTAssertTrue(text(app, "Nightly build").waitForExistence(timeout: 5))
        XCTAssertFalse(text(app, "Price watch").exists)
        shot("sprouts-search")
        app.navigationBars.buttons.allElementsBoundByIndex.last?.tap()
        XCTAssertTrue(text(app, "Price watch").waitForExistence(timeout: 5), "leaving the search brings every report back")
    }

    @MainActor func testAskMovesToBean() {
        let app = launch(tab: "Sprouts")
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Nightly build'")).firstMatch.tap()
        let bar = app.descendants(matching: .any).matching(NSPredicate(format: "placeholderValue == 'Ask about this report'")).firstMatch
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        bar.tap()
        bar.typeText("Which one first?")
        shot("report-ask")
        app.buttons["Ask Bean"].tap()
        XCTAssertTrue(app.tabBars.buttons["Bean"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.tabBars.buttons["Bean"].isSelected)
    }

    @MainActor func testNotes() {
        let app = launch(tab: "Notes")
        XCTAssertTrue(text(app, "Trip to the coast").waitForExistence(timeout: 5))
        shot("notes")
        text(app, "Trip to the coast").tap()
        let ferry = app.switches["Book the ferry before Thursday"].exists ? app.switches["Book the ferry before Thursday"] : app.buttons["Book the ferry before Thursday"]
        XCTAssertTrue(ferry.waitForExistence(timeout: 5))
        XCTAssertEqual(ferry.value as? String, "Not done")
        shot("note")
        ferry.tap()
        XCTAssertTrue(text(app, "2 open").waitForExistence(timeout: 5))
        app.buttons["Edit"].tap()
        let body = app.textViews["Note text"]
        XCTAssertTrue(body.waitForExistence(timeout: 5))
        XCTAssertTrue((body.value as? String)?.contains("- [x] Book the ferry before Thursday\n- [ ] Ask about parking") == true, "only the tapped line changes")
        shot("note-edit")
        app.buttons["Cancel"].tap()
        app.navigationBars.buttons.firstMatch.tap()

        text(app, "Books to read").swipeLeft()
        app.buttons["Archive"].firstMatch.tap()
        XCTAssertTrue(text(app, "You can restore it").waitForExistence(timeout: 5))
        shot("notes-archive")
        app.buttons.matching(identifier: "Archive").allElementsBoundByIndex.last?.tap()
        XCTAssertTrue(text(app, "Books to read").waitForNonExistence(timeout: 5))
    }

    @MainActor func testNewNote() {
        let app = launch(tab: "Notes")
        app.buttons["New note"].tap()
        XCTAssertTrue(app.textViews["Note text"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Save"].isEnabled)
        app.typeText("Garden\n")
        sleep(1) // Return moves on to the text
        app.typeText("Two rows of beans")
        app.buttons["Save"].tap()
        XCTAssertTrue(app.buttons["Pin"].waitForExistence(timeout: 5), "a new note opens once saved")
        XCTAssertTrue(text(app, "Two rows of beans").exists)
    }

    /// Whatever goes wrong with a save, the text stays.
    @MainActor func testAFailedSaveKeepsTheText() {
        for (mode, told) in [("fail", "Not saved"), ("stale", "Your text is still here")] {
            let app = launch("-demoSave", mode, tab: "Notes")
            text(app, "Things to ask Bean").tap()
            app.buttons["Edit"].tap()
            let body = app.textViews["Note text"]
            XCTAssertTrue(body.waitForExistence(timeout: 5))
            body.typeText("kept ")
            app.buttons["Save"].tap()
            shot("note-\(mode)")
            XCTAssertTrue(text(app, told).waitForExistence(timeout: 5))
            if mode == "stale" { app.buttons["Keep editing"].tap() }
            XCTAssertTrue((body.value as? String)?.contains("kept ") == true)
            app.buttons["Cancel"].tap()
            app.buttons["Discard"].tap()
            XCTAssertTrue(body.waitForNonExistence(timeout: 5))
        }
    }

    @MainActor private func shot(_ name: String) {
        usleep(700_000) // past the transition
        let png = XCUIScreen.main.screenshot().pngRepresentation
        if let folder = ProcessInfo.processInfo.environment["SHOTS"] {
            try? png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("\(name).png"))
        }
        let a = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }
}
