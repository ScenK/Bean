import BeanLink
import UIKit
import XCTest
@testable import Bean

@MainActor
final class TroubleTests: XCTestCase {
    /// What `Trouble` shows as it is.
    func testWhyAConnectionEnded() {
        let words: [(LinkEnd.Reason, String)] = [
            (.accessOff, "Device access is off on Box. Turn it on there in Settings → Other devices."),
            (.beanAway, "Bean isn't available on Box. Open it there, and check that it's using its own core."),
            (.bridgeFailed, "Bean on Box can't take connections right now. Check Settings → Other devices there."),
            (.appMoved, "Bean isn't where this device expects it. On that Mac, open Settings → Other devices and set this device up again."),
            (.shellLimit, "Too many devices are already connected to Box. Disconnect one to continue."),
            (.noAnswer, "Box didn't answer."),
            (.unreachable("no computer has that name here."), "Can't reach Box: no computer has that name here."),
            (.unreachable("nothing answers on port 22. Is Remote Login on?"), "Can't reach Box: nothing answers on port 22. Is Remote Login on?"),
            (.keyRefused, "Box doesn't accept this device's key."),
            (.hostChanged(fingerprint: "SHA256:x"), "Box isn't the computer this device was set up with: its fingerprint changed. Nothing was sent. If you reinstalled it, set it up again here."),
        ]
        for (reason, text) in words { XCTAssertEqual(LinkEnd(reason).message(host: "Box"), text) }
    }

    func testTheAgentsHaveTheirPictures() throws {
        for agent in ["claude", "codex", "opencode", "agy"] {
            let image = try XCTUnwrap(UIImage(named: "agent-\(agent)"), agent)
            XCTAssertEqual(image.size, CGSize(width: 24, height: 24), agent)
        }
    }

    func testTheLocalNetworkQuestionSaysWhy() {
        XCTAssertNotNil(Bundle.main.object(forInfoDictionaryKey: "NSLocalNetworkUsageDescription"))
    }
}
