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
            // Over the chat: beside it an iPad has the list, which would scroll instead.
            app.coordinate(withNormalizedOffset: CGVector(dx: isPad ? 0.9 : 0.12, dy: isPad ? 0.008 : 0.02)).tap()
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

    /// On an iPad it is beside the chat.
    func testTheListOfChats() async throws {
        try await pair()
        let list = app.descendants(matching: .any)["chat-list"].firstMatch, one = UUID().uuidString.lowercased(), two = UUID().uuidString.lowercased()
        // The core keeps what a run that failed left.
        let garden = "Plan the garden \(one.prefix(4))", boxes = "Pack the boxes \(two.prefix(4))"
        let cells = ["first", "second", "third", "fourth"].map { "\($0) column is wide" }.joined(separator: " | ")
        try await control("make", ["chatId": .string(one), "message": .string(garden)])
        try await control("make", ["chatId": .string(two), "message": .string("\(boxes)\n\n| \(cells) |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |")])

        if isPad {
            try expect(list.waitForExistence(timeout: 5))
            try expect(app.buttons.matching(identifier: "mac-pill").count == 1)
            try expect(app.buttons["chat-home"].isSelected)
            app.buttons["chats"].tap()
            let home = app.buttons["chat-home"]
            try expect(wait { !home.exists || !home.isHittable })
            fromTheEdge()
            try expect(wait { home.exists && home.isHittable })
            app.typeKey("n", modifierFlags: .command)
            try expect(app.staticTexts["blank-chat"].waitForExistence(timeout: 5))
            app.typeKey("f", modifierFlags: .command)
            try expect(app.textFields["search-chats"].takesKeys())
            app.typeKey("0", modifierFlags: .command)
            try expect(app.descendants(matching: .any)["transcript"].firstMatch.waitForExistence(timeout: 5))
        } else {
            try expect(!list.exists)
            app.buttons["chats"].tap()
            try expect(list.waitForExistence(timeout: 5))
            app.buttons["chat-home"].tap()
            try expect(list.waitForNonExistence(timeout: 5))
            fromTheEdge()
            try expect(list.waitForExistence(timeout: 5))
        }
        try expect(wait { self.value("chat-home")?.contains("Unread") == false })

        // New here until it was opened.
        try expect(wait { self.value("chat-\(garden)")?.contains("Unread") == true })
        try audit(growing: app.frame.midY) // larger, the rows below leave the screen, which counts as not growing
        let other = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "chat-\(boxes)")).firstMatch
        try expect(other.waitForExistence(timeout: 5))
        other.tap()
        // A wide table is moved sideways, and the page isn't.
        let cell = app.scrollViews.staticTexts["second column is wide"]
        try expect(cell.waitForExistence(timeout: 10))
        try await Task.sleep(for: .seconds(1))
        let there = cell.frame.minX
        cell.swipeLeft()
        try expect(wait { cell.frame.minX < there - 20 })
        app.scrollViews.containing(.staticText, identifier: "second column is wide").firstMatch.swipeRight()
        try expect(app.staticTexts["chat-title"].exists)
        if !isPad { try expect(!list.exists) }

        // Another device deletes it while it is open.
        try await control("remove", ["chatId": .string(two)])
        let notice = app.staticTexts["notice"]
        try expect(notice.waitForExistence(timeout: 10))
        try expect(notice.label.hasSuffix("was deleted."))
        try expect(!app.staticTexts["chat-title"].exists)
        try toList()
        try expect(!other.exists)

        let search = app.textFields["search-chats"]
        search.tap()
        try expect(search.takesKeys())
        search.typeText("question 7 of\n")
        let hit = app.buttons["chat-A long task chat"]
        try expect(wait { hit.exists && hit.label.contains("Question 7 of 400") })
        app.buttons["Clear the search"].tap()

        try act("Star", on: "chat-\(garden)")
        try expect(wait { self.value("chat-\(garden)")?.contains("Starred") == true })
        try act("Rename", on: "chat-\(garden)")
        let name = app.alerts.textFields.firstMatch
        try expect(name.waitForExistence(timeout: 5))
        try expect(name.takesKeys())
        name.typeText(" today")
        app.alerts.buttons["Rename"].tap()
        let renamed = app.buttons["chat-\(garden) today"]
        try expect(renamed.waitForExistence(timeout: 10))
        renamed.tap()
        try expect(text("Stub reply: \(garden)").waitForExistence(timeout: 10))
        try toList()
        try expect(wait { self.value("chat-\(garden) today") == "Starred" })

        // The other device has it open still; this one doesn't count.
        try act("Delete", on: "chat-\(garden) today")
        try expect(app.alerts["Delete chat?"].waitForExistence(timeout: 5))
        app.alerts.buttons["Delete"].tap()
        let there2 = app.alerts["Delete it there too?"]
        try expect(there2.waitForExistence(timeout: 10))
        try expect(there2.staticTexts.containing(NSPredicate(format: "label CONTAINS 'is also open on an iPhone.'")).firstMatch.exists)
        app.alerts.buttons["Cancel"].tap()
        try expect(there2.waitForNonExistence(timeout: 5))
        try expect(renamed.exists)
        try act("Delete", on: "chat-\(garden) today")
        try expect(app.alerts["Delete chat?"].waitForExistence(timeout: 5))
        app.alerts.buttons["Delete"].tap()
        try expect(there2.waitForExistence(timeout: 10))
        app.alerts.buttons["Delete"].tap()
        try expect(renamed.waitForNonExistence(timeout: 10))

        // A Discord thread with an agent becomes a chat here. Deleted, it is a thread again, for the next device's turn.
        let thread = app.buttons["thread-Fix the demo"]
        for _ in 0..<4 where !(thread.exists && thread.isHittable) { list.swipeUp() }
        try expect(app.staticTexts["synced-footer"].exists)
        thread.tap()
        try expect(text("Can you fix the demo?").waitForExistence(timeout: 15))
        try expect(app.staticTexts["chat-title"].label == "Fix the demo")
        try toList()
        try expect(app.buttons["chat-Fix the demo"].waitForExistence(timeout: 5))
        for _ in 0..<4 where !app.buttons["chat-home"].exists { list.swipeDown() }
        try expect(wait { self.value("chat-Fix the demo") == "" })
        try expect(!thread.exists)
        try act("Delete", on: "chat-Fix the demo")
        try expect(app.alerts["Delete chat?"].waitForExistence(timeout: 5))
        app.alerts.buttons["Delete"].tap()
        try expect(app.buttons["chat-Fix the demo"].waitForNonExistence(timeout: 10))
        try expect(thread.waitForExistence(timeout: 10))

        // The other two lists, each with its page.
        app.buttons["tab-sprouts"].tap()
        try expect(app.buttons["sprout-check-readme"].waitForExistence(timeout: 10))
        app.buttons["sprout-check-readme"].tap()
        try expect(app.buttons["run-sprout"].waitForExistence(timeout: 5))
        app.buttons["run-sprout"].tap()
        try expect(text("The README is fine.").waitForExistence(timeout: 40))
        if !isPad { app.buttons["chats"].tap() }
        app.buttons["tab-notes"].tap()
        let ideas = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'note-' AND label BEGINSWITH 'Demo ideas'")).firstMatch
        try expect(ideas.waitForExistence(timeout: 10))
        ideas.tap()
        let task = app.buttons["Name it"]
        try expect(task.waitForExistence(timeout: 10))
        let was = task.value as? String
        task.tap()
        try expect(wait { task.value as? String != was && task.isEnabled })

        launch(largest: true)
        try expect(app.buttons["chats"].waitForExistence(timeout: 30))
        if !isPad { app.buttons["chats"].tap() }
        try expect(app.buttons["chat-A short task chat"].waitForExistence(timeout: 20))
        try audit()
    }

    // MARK: writing

    private var composer: XCUIElement { app.textViews["composer"].exists ? app.textViews["composer"] : app.textFields["composer"] }
    private func write(_ words: String, line: Int = #line) throws {
        try expect(wait { self.composer.exists && self.composer.isHittable }, line: line)
        composer.tap()
        try expect(composer.takesKeys(), line: line)
        composer.typeText(words)
    }
    private func send(line: Int = #line) throws {
        try expect(app.buttons["send"].wait(for: \.isEnabled, toEqual: true, timeout: 20), line: line)
        app.buttons["send"].tap()
    }
    private func choose(_ what: String, on message: String, line: Int = #line) throws {
        let bubble = text(message)
        try expect(bubble.waitForExistence(timeout: 20) && wait { bubble.isHittable }, line: line)
        bubble.press(forDuration: 1)
        try expect(app.buttons[what].waitForExistence(timeout: 5), line: line)
        app.buttons[what].tap()
    }

    /// On both devices.
    func testWritingToBean() async throws {
        try await pair()
        let mark = String(UUID().uuidString.prefix(6))
        try write("Look at this \(mark)")
        app.buttons["attach"].tap()
        try expect(app.buttons["Photos"].waitForExistence(timeout: 5))
        app.buttons["Photos"].tap()
        // The system's picker, in a process of its own.
        let photo = app.scrollViews.images.matching(NSPredicate(format: "label BEGINSWITH 'Photo'")).firstMatch
        try expect(photo.waitForExistence(timeout: 30))
        photo.tap()
        app.buttons["Add"].firstMatch.tap()
        try expect(app.buttons["photo"].waitForExistence(timeout: 20))
        try audit(.all.subtracting(.dynamicType))
        try send()
        try expect(text("Stub reply: Look at this \(mark)").waitForExistence(timeout: 30))
        try expect(text("🖼 1 image").exists)
        try expect(app.buttons["photo"].waitForNonExistence(timeout: 5))

        try write("Wait stub:hang")
        try send()
        try expect(app.buttons["stop"].waitForExistence(timeout: 20))
        app.buttons["stop"].tap()
        try expect(app.buttons["stop"].waitForNonExistence(timeout: 20))
        try expect(app.buttons["Edit & resend"].waitForExistence(timeout: 10))
        try write("Not yet \(mark)")
        try await Task.sleep(for: .seconds(2)) // it is kept after a moment
        app.terminate()
        try await control("unreachable")
        launch()
        try expect(wait { self.composer.exists && self.composer.value as? String == "Not yet \(mark)" })
        try expect(app.staticTexts["send-blocked"].waitForExistence(timeout: 30))
        try expect(!app.buttons["send"].isEnabled)
        try write("more")
        let words = try XCTUnwrap(composer.value as? String)
        try await control("reset")
        try expect(self.pill.wait(for: \.label, toEqual: "One, connected", timeout: 60))
        try send()
        try expect(text("Stub reply: \(words)").waitForExistence(timeout: 30))
        launch(largest: true)
        try expect(app.buttons["send"].waitForExistence(timeout: 30))
        try audit()
    }

    func testASkillAndTheMenuOfAMessage() async throws {
        try await pair()
        let mark = String(UUID().uuidString.prefix(6))
        try write("/")
        let skill = app.buttons["skill-draft-reply"]
        try expect(skill.waitForExistence(timeout: 10))
        try expect(skill.label.contains("Runs on One"))
        try expect(app.buttons["skill-review-pr"].label.contains("Background agent on One"))
        try audit(.all.subtracting(.dynamicType))
        skill.tap()
        try write("thank \(mark)")
        try send()
        try expect(text("▶ draft-reply — thank \(mark)").waitForExistence(timeout: 20))

        try write("Hello \(mark)")
        try send()
        let reply = "Stub reply: Hello \(mark)"
        try choose("React", on: reply)
        try expect(app.buttons["❤️ Love"].waitForExistence(timeout: 5))
        app.buttons["❤️ Love"].tap()
        try expect(app.staticTexts["reactions"].firstMatch.waitForExistence(timeout: 10))
        try choose("Translate", on: reply)
        try expect(app.staticTexts["translation"].waitForExistence(timeout: 20))
        try expect(app.staticTexts["translation"].label == "Stub reply.")
        try audit(.all.subtracting(.dynamicType))
        try choose("Reply", on: reply)
        try expect(text("Replying to Bean: \(reply)").waitForExistence(timeout: 5))
        try write("Yes \(mark)")
        try send()
        let quoted = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Replying to Bean: \(reply)")).firstMatch
        try expect(text("Stub reply: Yes \(mark)").waitForExistence(timeout: 20))
        try expect(quoted.exists)
        launch()
        try expect(text("Stub reply: Yes \(mark)").waitForExistence(timeout: 30))
        try expect(!app.staticTexts["translation"].exists)
        let small = try auditMenu(of: "Stub reply: Yes \(mark)")
        launch(largest: true)
        let large = try auditMenu(of: "Stub reply: Yes \(mark)")
        XCTAssertGreaterThan(large, small * 1.5)
    }

    /// The menu of a message, and the one in it. Returns how tall a line of it is: the audits of Dynamic Type and of clipped text change the text size, at which the
    /// system closes the menu, so those two never see it.
    // MARK: cards

    private let home = JSON.string("4b33a5fb-dfbf-241c-ba3c-4b234da5abbf")
    /// The newest of a kind.
    private func card(_ kind: String) -> XCUIElement {
        let all = app.descendants(matching: .any).matching(identifier: "card-\(kind)")
        return all.element(boundBy: max(0, all.count - 1))
    }
    /// The other device asks Bean for it.
    private func bring(_ word: String, button: String, line: Int = #line) async throws {
        try await control("say", ["chatId": home, "message": .string("stub:\(word)")])
        try expect(app.buttons[button].waitForExistence(timeout: 30), line: line)
    }
    private func press(_ button: String, on kind: String, says words: String..., line: Int = #line) throws {
        try reach(app.buttons[button], .down, line: line)
        app.buttons[button].tap()
        for words in words {
            try expect(wait { self.card(kind).staticTexts.containing(NSPredicate(format: "label CONTAINS %@", words)).firstMatch.exists }, line: line)
        }
    }
    /// The text grew and shrank for an audit, which may have moved the chat.
    private func settle() { if app.buttons["new-messages"].exists { app.buttons["new-messages"].tap() } }
    private func closeSheet(_ name: String, line: Int = #line) throws {
        app.navigationBars[name].buttons.firstMatch.tap()
        try expect(app.navigationBars[name].waitForNonExistence(timeout: 5), line: line)
    }
    private func type(_ words: String, into id: String, line: Int = #line) throws {
        let field = app.descendants(matching: .any)[id].firstMatch
        try expect(field.waitForExistence(timeout: 10), line: line)
        field.tap()
        try expect(field.takesKeys(), line: line)
        field.typeText(words)
    }

    /// On both devices.
    func testTheCardsOfBean() async throws {
        try await pair()
        // Two of them change the size of the text, and with it where the rows are: on their own, or the contrast is looked at in the wrong place.
        let sized: XCUIAccessibilityAuditType = [.dynamicType, .textClipped], still = XCUIAccessibilityAuditType.all.subtracting(sized)
        let here = isPad ? "iPad" : "iPhone"
        try write("stub:note")
        try send()
        try expect(app.buttons["Save note"].waitForExistence(timeout: 30))
        try audit(still)
        try audit(sized)
        settle()
        try reach(app.buttons["Edit"], .down)
        app.buttons["Edit"].tap()
        try type("Mine ", into: "card-title")
        try audit(still, isSheet: true)
        try audit(sized, isSheet: true)
        try closeSheet("Note")
        try expect(wait { self.app.buttons["Save note"].isEnabled })
        try press("Save note", on: "note", says: "Mine", "Saved", "Confirmed on \(here)")

        try await bring("skill", button: "Save skill")
        try press("Dismiss", on: "skill", says: "Dismissed on \(here)")
        try await bring("todo", button: "Run now")
        try press("Run now", on: "todo", says: "Finished")
        try await bring("sprout", button: "Run")
        try press("Run", on: "sprout", says: "Finished")
        try await bring("routine", button: "Save")
        try press("Save", on: "routine", says: "Saved")
        try await bring("delegate", button: "Delegate")
        try press("Delegate", on: "delegate", says: "Finished")
        try write("@claude Hello")
        try expect(app.staticTexts["agent-caption"].waitForExistence(timeout: 10))
        try send()
        // Home keeps its project, so the second device isn't asked.
        let project = app.buttons["project-demo"], agents = app.buttons["agents"]
        try expect(wait { project.exists || agents.exists })
        if project.exists { project.tap() }
        try expect(agents.waitForExistence(timeout: 30))
        try expect(wait { agents.label.contains("Open") })
        agents.tap()
        try expect(app.buttons["end-claude"].waitForExistence(timeout: 10))
        app.buttons["end-claude"].tap()
        try expect(app.buttons["end-claude"].waitForNonExistence(timeout: 20))
        try closeSheet("Agents")
        try expect(app.staticTexts["agent-caption"].waitForNonExistence(timeout: 5)) // it is Bean's chat again

        app.buttons["attach"].tap()
        try expect(app.buttons["Note"].waitForExistence(timeout: 5))
        app.buttons["Note"].tap()
        try expect(app.buttons["Groceries"].waitForExistence(timeout: 10))
        app.buttons["Groceries"].tap()
        let chip = app.buttons["note-chip"]
        try expect(chip.wait(for: \.label, toEqual: "Groceries", timeout: 10))
        chip.tap()
        try expect(text("Milk, tea.").waitForExistence(timeout: 10))
        app.buttons["ask-bean"].tap()
        try expect(app.buttons["ask-here"].waitForExistence(timeout: 5))
        app.buttons["ask-here"].tap()
        try expect(chip.waitForExistence(timeout: 10))
        try await Task.sleep(for: .seconds(1)) // it is dark for a moment yet
        try audit(still)
        try audit(sized)

        launch(largest: true)
        try expect(self.pill.wait(for: \.label, toEqual: "One, connected", timeout: 30))
        try await bring("note", button: "Dismiss")
        try expect(text("\"Groceries\" · v1 → v2").waitForExistence(timeout: 10)) // the card changes the chat's own note, and says which
        try audit()
        settle()
        try reach(app.buttons["Edit"], .down)
        app.buttons["Edit"].tap()
        try expect(app.navigationBars["Note"].waitForExistence(timeout: 5))
        try audit(isSheet: true)
        try closeSheet("Note")
        try press("Dismiss", on: "note", says: "Dismissed on \(here)")
        app.buttons["unlink-note"].tap()
        try expect(chip.waitForNonExistence(timeout: 10))
    }

    /// The stub core's other device, which is an iPhone too.
    func testAnotherDeviceIsFirst() async throws {
        try await pair()
        try await control("open", ["chatId": home])
        // While the person writes.
        try await bring("note", button: "Save note")
        try reach(app.buttons["Edit"], .down)
        app.buttons["Edit"].tap()
        try type("Mine ", into: "card-title")
        try await control("claim", ["chatId": home])
        let copy = app.buttons["copy-edits"].firstMatch
        try expect(copy.waitForExistence(timeout: 10))
        try expect(copy.label == "Already started on iPhone · Copy my edits")
        copy.tap()
        try expect(copy.wait(for: \.label, toEqual: "Copied", timeout: 5))
        try closeSheet("Note")

        // As the person presses: what the other one did isn't here yet.
        try await bring("note", button: "Save note")
        try reach(app.buttons["Save note"], .down)
        try await control.set(["delayMs": .number(4000)])
        try await control("claim", ["chatId": home])
        try press("Save note", on: "note", says: "Confirmed on iPhone")
        try await control("reset")
        try expect(wait { self.card("note").staticTexts["Saved"].exists })

        // And without a connection nothing can be pressed.
        try await bring("note", button: "Save note")
        try await control("unreachable")
        try expect(app.staticTexts["card-blocked"].waitForExistence(timeout: 30))
        try expect(!app.buttons["Save note"].isEnabled && !app.buttons["Dismiss"].isEnabled)
        try await control("reset")
        try expect(app.buttons["Save note"].wait(for: \.isEnabled, toEqual: true, timeout: 60))
        try await control("edit", ["chatId": home])
        try expect(wait { self.card("note").staticTexts["Dismissed on iPhone"].exists })
    }

    private func auditMenu(of message: String, line: Int = #line) throws -> CGFloat {
        let bubble = text(message)
        try expect(bubble.waitForExistence(timeout: 30) && wait { !bubble.frame.isEmpty && bubble.isHittable }, line: line) // asked of a row without a place yet, `isHittable` fails the test
        bubble.press(forDuration: 1)
        try expect(app.buttons["React"].waitForExistence(timeout: 5), line: line)
        try audit(.all.subtracting([.dynamicType, .textClipped]), line: line)
        try expect(app.buttons["React"].exists, line: line)
        let height = app.buttons["React"].frame.height
        app.buttons["React"].tap()
        try expect(app.buttons["❤️ Love"].waitForExistence(timeout: 5), line: line)
        try audit(.all.subtracting([.dynamicType, .textClipped]), line: line)
        try expect(app.buttons["❤️ Love"].exists, line: line)
        return height
    }

    /// In a saved chat, and given up. Returns how tall the dialog's title is.
    private func auditOffTheRecord(line: Int = #line) throws -> CGFloat {
        try toList()
        app.buttons["chat-A short task chat"].tap()
        try expect(app.buttons["chat-options"].waitForExistence(timeout: 10), line: line)
        app.buttons["chat-options"].tap()
        let toggle = app.descendants(matching: .any)["Off the record"].firstMatch
        try expect(toggle.waitForExistence(timeout: 5) && wait { toggle.isEnabled }, line: line)
        toggle.tap()
        let ask = app.alerts["Take it off the record?"]
        try expect(ask.waitForExistence(timeout: 5), line: line)
        try audit(line: line)
        let height = ask.staticTexts["Take it off the record?"].frame.height
        ask.buttons["Cancel"].tap()
        try expect(ask.waitForNonExistence(timeout: 5), line: line)
        return height
    }

    func testAPrivateChat() async throws {
        // Notifications go through the system, which only a UI test can see. Another key has this phone's address on the core: it says so, for good.
        let token = UUID().uuidString.replacing("-", with: "")
        app.launchEnvironment["BEAN_TEST_PUSH_TOKEN"] = token
        try await control("takeToken", ["push": .string(Data(token.utf8).map { String(format: "%02x", $0) }.joined())])
        try await control.set(["app": .bool(true)])
        try await pair()
        let allow = springboard.buttons["Allow"]
        if allow.waitForExistence(timeout: 10) { allow.tap() } // asked once per simulator
        pill.tap()
        app.buttons["Macs…"].tap()
        try expect(text("turn access off and on again, then reopen Bean here. This ends private chats on your other devices.").waitForExistence(timeout: 10))
        app.navigationBars["Macs"].buttons.firstMatch.tap()
        try expect(app.navigationBars["Macs"].waitForNonExistence(timeout: 5))

        let mark = "secret\(UUID().uuidString.prefix(6))"
        let small = try auditOffTheRecord()
        try toList()
        app.buttons["new-private-chat"].tap()
        try expect(app.staticTexts["blank-chat"].waitForExistence(timeout: 5))
        try expect(app.staticTexts["blank-chat"].label == "This chat won't be remembered or kept in history. It ends if Bean closes on this iPhone.")
        try audit()
        try write(mark)
        try send()
        try expect(text("Stub reply: \(mark)").waitForExistence(timeout: 20))

        // Nothing of it in the app switcher.
        let sign = app.images["privacy-sign"]
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.999)).press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.55)), withVelocity: .slow, thenHoldForDuration: 1)
        try expect(sign.waitForExistence(timeout: 10))
        _ = springboard.wait(for: .runningForeground, timeout: 5)
        app.activate()
        try expect(sign.waitForNonExistence(timeout: 10))
        try expect(text("Stub reply: \(mark)").waitForExistence(timeout: 20))

        try end()
        try toList()
        try expect(app.buttons["private-chat"].waitForNonExistence(timeout: 5))
        try expect(!text(mark).exists)

        try await push(["title": .string("A short task chat"), "body": .string("Tap this one")], ["kind": .string("chat"), "id": .string("00000000-0000-4000-8000-000000000002"), "itemId": .string("short-1")])
        try tapNotification("Tap this one")
        try expect(text("A README and a picture.").waitForExistence(timeout: 10))
        try toList()

        // One that is open as the app is killed: the next run has the core let go of it before anything else.
        app.buttons["new-private-chat"].tap()
        try write("\(mark) again")
        try send()
        try expect(text("Stub reply: \(mark) again").waitForExistence(timeout: 20))
        let before = try await control("isFree")
        XCTAssertEqual(before["free"], .bool(false))
        app.terminate()
        XCTAssertEqual(try kept(mark), [])
        // The system starts the app for a tap, without the test's key: so the core can't be told.
        try await push(["loc-key": .string("BEAN_PRIVATE_NEED_YOU")], ["kind": .string("chat")])
        try tapNotification("A private chat needs you.")
        try expect(text("That private chat can't be reopened because Bean closed on this iPhone. One ends it within about 30 minutes.").waitForExistence(timeout: 30))
        app.terminate()
        launch()
        try expect(pill.wait(for: \.label, toEqual: "One, connected", timeout: 30))
        let after = try await control("isFree")
        XCTAssertEqual(after["free"], .bool(true))
        try toList()
        try expect(!app.buttons["private-chat"].exists)
        XCTAssertEqual(try kept(mark), [])

        launch(largest: true)
        try expect(pill.wait(for: \.label, toEqual: "One, connected", timeout: 30))
        let large = try auditOffTheRecord()
        XCTAssertGreaterThan(large, small * 1.5)
        try toList()
        app.buttons["new-private-chat"].tap()
        try expect(app.staticTexts["blank-chat"].waitForExistence(timeout: 5))
        try audit()
        app.buttons["chat-options"].tap()
        app.buttons["End Private Chat"].tap()
        try expect(app.alerts["End private chat?"].waitForExistence(timeout: 5))
        try audit()
        app.alerts.buttons["End Chat"].tap()
    }

    private var springboard: XCUIApplication { XCUIApplication(bundleIdentifier: "com.apple.springboard") }

    /// As the core's would come, through the control server: a simulator can't ask for one.
    private func push(_ alert: [String: JSON], _ open: [String: JSON]) async throws {
        let macs = try JSONDecoder().decode(JSON.self, from: Data(contentsOf: container().appending(path: "Library/Application Support/Bean/macs.json")))
        try await control("push", [
            "device": .string(XCTUnwrap(ProcessInfo.processInfo.environment["SIMULATOR_UDID"])),
            "payload": .object(["aps": .object(["alert": .object(alert)]), "mac": XCTUnwrap(macs["selected"]), "open": .object(open)]),
        ])
    }

    private func tapNotification(_ words: String, line: Int = #line) throws {
        let banner = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
        try expect(banner.waitForExistence(timeout: 10), line: line)
        banner.tap()
        try expect(app.wait(for: .runningForeground, timeout: 20), line: line)
    }

    private func container() throws -> URL {
        let files = FileManager.default, apps = URL(filePath: NSHomeDirectory()).deletingLastPathComponent()
        let mine = try files.contentsOfDirectory(at: apps, includingPropertiesForKeys: nil).first {
            NSDictionary(contentsOf: $0.appending(path: ".com.apple.mobile_container_manager.metadata.plist"))?["MCMMetadataIdentifier"] as? String == "dev.scenk.bean.ios"
        }
        return try XCTUnwrap(mine)
    }

    /// The app's files that have these words. In a simulator every app's are in reach.
    private func kept(_ words: String) throws -> [String] {
        let files = FileManager.default, home = try container(), all = try files.subpathsOfDirectory(atPath: home.path())
        XCTAssertTrue(all.contains { $0.hasSuffix("rows.json") }, "these aren't the app's files")
        return all.filter { (try? Data(contentsOf: home.appending(path: $0)).range(of: Data(words.utf8))) != nil }
    }

    private func end() throws {
        app.buttons["chat-options"].tap()
        try expect(app.buttons["End Private Chat"].waitForExistence(timeout: 5))
        app.buttons["End Private Chat"].tap()
        let ask = app.alerts["End private chat?"]
        try expect(ask.waitForExistence(timeout: 5))
        try expect(ask.staticTexts["Bean keeps nothing of it."].exists)
        try audit()
        ask.buttons["End Chat"].tap()
        try expect(app.descendants(matching: .any)["transcript"].firstMatch.waitForExistence(timeout: 10))
    }

    // MARK: -

    private var isPad: Bool { core.device == .ipad }
    private func value(_ id: String) -> String? { app.buttons[id].firstMatch.exists ? app.buttons[id].firstMatch.value as? String : nil }

    private func wait(_ ok: () -> Bool) -> Bool {
        let end = Date.now + 10
        while Date.now < end {
            if ok() { return true }
            RunLoop.current.run(until: .now + 0.2)
        }
        return ok()
    }

    private func fromTheEdge() {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.003, dy: 0.6)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.6)))
    }

    private func toList() throws {
        if !isPad { app.buttons["chats"].tap() }
        try expect(app.descendants(matching: .any)["chat-list"].firstMatch.waitForExistence(timeout: 5))
    }

    /// From the menu of a row.
    private func act(_ what: String, on row: String, line: Int = #line) throws {
        try expect(app.buttons[row].waitForExistence(timeout: 5), line: line)
        app.buttons[row].press(forDuration: 1)
        try expect(app.buttons[what].waitForExistence(timeout: 5), line: line)
        app.buttons[what].tap()
    }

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
            try expect(field.takesKeys())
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

    private func audit(_ what: XCUIAccessibilityAuditType = .all, growing bottom: CGFloat = .infinity, isSheet: Bool = false, line: Int = #line) throws {
        let keyboard = app.keyboards.firstMatch, keys = keyboard.exists ? CGRect(x: 0, y: keyboard.frame.minY - 60, width: app.frame.width, height: app.frame.height) : .null
        let alert = app.alerts.firstMatch.exists ? app.alerts.firstMatch.frame : .null
        try app.performAccessibilityAudit(for: what) { issue in
            // Without one there is nothing to look at; and a row half under the top is judged by the half that isn't seen.
            guard let element = issue.element, element.frame.minY >= self.pill.frame.maxY || element == self.pill else { return true }
            if element.label.isEmpty, keys.contains(element.frame) { return true } // the system's own
            if issue.auditType == .dynamicType, element.frame.minY > bottom { return true }
            if issue.auditType == .dynamicType, element.identifier == "synced-footer" { return true } // the end of an iPad's list: larger, it leaves the screen
            if isSheet, !element.isHittable { return true } // the chat behind it, which an iPad darkens
            // The words of a system alert grow, but not to the largest size: "partially unsupported", whatever the app does. Its buttons pass.
            if issue.auditType == .dynamicType, element.elementType == .staticText, alert.contains(element.frame) { return true }
            XCTFail("line \(line): \(issue.compactDescription): \(issue.element?.debugDescription.prefix(300) ?? "no element"). \(issue.detailedDescription)")
            return true
        }
    }
}
