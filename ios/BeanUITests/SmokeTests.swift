import Network
import XCTest
@testable import BeanLink

/// Runs on an iPhone and on an iPad. A new UI test also goes in the lists in `ios/ui-test.sh`.
@MainActor
final class SmokeTests: XCTestCase {
    override func setUp() async throws { continueAfterFailure = false }

    func testTheKeyOutlivesTheAppAndTheStubCoresAnswer() async throws {
        let environment = ProcessInfo.processInfo.environment
        #if DEBUG
        if environment["BEAN_FORCE_UI_TEST_FAILURE"] == "1" { XCTFail("failed on purpose: BEAN_FORCE_UI_TEST_FAILURE") }
        #endif

        let core = try DevCore.fromEnvironment(stub: true)
        let app = XCUIApplication()
        app.launchEnvironment["BEAN_TEST_FORGET_MACS"] = "1"
        let before = try publicKey(launching: app, on: core.device == .ipad ? "iPad" : "iPhone")
        XCTAssertTrue(before.hasPrefix("ecdsa-sha2-nistp256 "), before)
        app.terminate()
        XCTAssertEqual(try publicKey(launching: app, on: core.device == .ipad ? "iPad" : "iPhone"), before)

        let second = StubControl(port: try XCTUnwrap(environment["BEAN_DEV2_CONTROL_PORT"].flatMap(NWEndpoint.Port.init)),
                                 token: try XCTUnwrap(environment["BEAN_DEV2_CONTROL_TOKEN"]))
        for control in [try XCTUnwrap(core.control), second] {
            let status = try await control("status")
            XCTAssertEqual(status["reachable"], .bool(true))
        }
    }

    private func publicKey(launching app: XCUIApplication, on device: String) throws -> String {
        app.launch()
        let kind = app.staticTexts["device-kind"]
        XCTAssertTrue(kind.waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertEqual(kind.label, device)
        app.buttons["add-mac"].tap()
        let key = app.staticTexts["public-key"]
        XCTAssertTrue(key.waitForExistence(timeout: 30), app.debugDescription)
        return key.label
    }
}
