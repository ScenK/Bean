import XCTest

/// Drives the real app against `ios/dev-core.sh --stub`. Env (via TEST_RUNNER_): BEAN_USER, BEAN_HOST_KEY.
final class ChatTests: XCTestCase {
    @MainActor func testSendsAndReceives() throws {
        let env = ProcessInfo.processInfo.environment
        guard let user = env["BEAN_USER"], let hostKey = env["BEAN_HOST_KEY"] else { throw XCTSkip("no dev core") }
        let app = XCUIApplication()
        app.launchArguments = ["-host", "127.0.0.1", "-port", "2222", "-user", user, "-hostKey", hostKey]
        app.launch()

        let composer = app.webViews.textViews.firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 20), "the chat never loaded")
        attached(app, 1)
        shot("1-home")
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        composer.typeText("hello from iOS 你好")
        // The composer must sit right above the keyboard, not under it.
        XCTAssertLessThanOrEqual(composer.frame.maxY, app.keyboards.firstMatch.frame.minY + 1)
        shot("2-typing")
        app.webViews.buttons["Send"].firstMatch.tap()
        let end = app.webViews.staticTexts["End of echo."].firstMatch
        XCTAssertTrue(end.waitForExistence(timeout: 20), "no reply")
        sleep(1) // the scroll that follows the last words
        XCTAssertLessThanOrEqual(end.frame.maxY, app.webViews.textViews.firstMatch.frame.minY, "the reply's end is under the composer")
        shot("3-reply")
        app.webViews.firstMatch.swipeDown()
        shot("4-scrolled")

        // Away long enough for the app to drop its connection, then back.
        XCUIDevice.shared.press(.home)
        sleep(7)
        app.activate()
        attached(app, 2)
        XCTAssertTrue(app.webViews.staticTexts["End of echo."].firstMatch.exists)
        shot("5-back")

        // Killed, as iOS does to background apps: Home opens again, with what was said.
        app.terminate()
        app.launch()
        attached(app, 1)
        XCTAssertTrue(app.webViews.staticTexts["End of echo."].firstMatch.waitForExistence(timeout: 10), "Home came back empty")
        shot("6-relaunched")
        XCTAssertFalse(app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS 'open that chat'")).firstMatch.exists)
    }

    /// Waits for this run's nth attach; the screenshots show how long it took.
    @MainActor private func attached(_ app: XCUIApplication, _ n: Int) {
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
