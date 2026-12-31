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
        let before = try publicKey(launching: app)
        XCTAssertTrue(before.hasPrefix("ecdsa-sha2-nistp256 "), before)
        XCTAssertEqual(app.staticTexts["device-kind"].label, core.device == .ipad ? "iPad" : "iPhone")
        app.terminate()
        XCTAssertEqual(try publicKey(launching: app), before)

        let second = StubControl(port: try XCTUnwrap(environment["BEAN_DEV2_CONTROL_PORT"].flatMap(NWEndpoint.Port.init)),
                                 token: try XCTUnwrap(environment["BEAN_DEV2_CONTROL_TOKEN"]))
        for control in [try XCTUnwrap(core.control), second] {
            let status = try await control("status")
            XCTAssertEqual(status["reachable"], .bool(true))
        }
    }

    private func publicKey(launching app: XCUIApplication) throws -> String {
        app.launch()
        let key = app.staticTexts["public-key"]
        XCTAssertTrue(key.waitForExistence(timeout: 30), app.debugDescription)
        return key.label
    }
}
