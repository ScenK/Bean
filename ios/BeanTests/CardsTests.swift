import XCTest
@testable import Bean
@testable import BeanLink

final class CardsTests: XCTestCase {
    private func json(_ text: String) -> JSON { try! JSONDecoder().decode(JSON.self, from: Data(text.utf8)) }
    private func row(_ kind: String, _ data: String, state: String = "pending", _ more: [String: JSON] = [:]) -> WireRow {
        let field = ["proposal": "run", "sprout": "plan", "send": "card", "routine": "card", "coordination": "card"][kind] ?? kind
        return WireRow(id: "c", kind: kind, [field: json(data), "state": .string(state)].merging(more) { $1 })
    }
    private func titles(_ row: WireRow) -> [String] { Card(row)!.actions.map(\.title) }
    private func has(_ card: Card?, _ text: String, line: UInt = #line) { XCTAssertTrue("\(card!.parts)".replacing("\\'", with: "'").contains(text), "\(text) isn't in \(card!.parts)", line: line) }

    private let note = #"{"title":"T","body":"B"}"#
    private let update = #"{"title":"T","body":"B","slug":"s","baseVersion":3,"originalTitle":"Old","added":["new"],"removed":["gone"]}"#
    private let send = #"{"id":"p","destination":"general","body":"Hi","options":[{"id":"o1","surface":"discord","label":"general","detail":"Server"},{"id":"o2","surface":"teams","label":"Team","detail":""}]}"#

    func testWhatEachCardOffers() {
        XCTAssertEqual(titles(row("proposal", #"{"skillName":"draft","composedPrompt":"Do","target":"chat"}"#)), ["Confirm & run"])
        XCTAssertEqual(titles(row("note", note)), ["Save note"])
        XCTAssertEqual(titles(row("note", update)), ["Update note", "Save as new note"])
        XCTAssertEqual(titles(row("skill", #"{"name":"a","body":"b","updating":false}"#)), ["Save skill"])
        XCTAssertEqual(titles(row("skill", #"{"name":"a","body":"b","updating":true}"#)), ["Update skill"])
        XCTAssertEqual(titles(row("send", send)), ["Send"])
        XCTAssertEqual(titles(row("todo", #"{"routine":"q","text":"t","held":{"text":"Off","canForce":false}}"#)), ["Run now", "Queue"])
        let held = #"{"routine":"q","text":"t","held":{"text":"Off","canForce":true}}"#
        XCTAssertEqual(titles(row("todo", held)), ["Run 1 task anyway", "Queue"])
        XCTAssertEqual(titles(row("todo", held, state: "queued")), ["Run 1 task anyway"])
        XCTAssertNil(Card(row("todo", held, state: "queued"))?.refusal)
        func sprout(_ more: String) -> [String] { titles(row("sprout", #"{"routine":"r","actionLine":"Runs","resultsTo":"this chat","# + more + "}")) }
        XCTAssertEqual(sprout(#""action":"run""#), ["Run"])
        XCTAssertEqual(sprout(#""action":"check""#), ["Check now"])
        XCTAssertEqual(sprout(#""action":"run","held":{"text":"x","canForce":true}"#), ["Run anyway"])
        XCTAssertEqual(sprout(#""action":"check","held":{"text":"x","canForce":true}"#), ["Check anyway"])
        XCTAssertEqual(sprout(#""action":"run","once":{"at":"x","when":"Friday"},"held":{"text":"x","canForce":true}"#), ["Schedule"], "one that is scheduled is never forced")
        XCTAssertEqual(titles(row("routine", #"{"name":"n","how":["Daily"],"tellYou":["Home"]}"#)), ["Save"])
        XCTAssertEqual(titles(row("routine", #"{"name":"n","problem":"no steps"}"#)), [])
        XCTAssertEqual(Card(row("routine", #"{"name":"n","problem":"no steps"}"#))?.refusal, "Cancel")
        for (action, verb) in [("set", "Set"), ("clear", "Clear"), ("pause", "Pause"), ("resume", "Resume")] { XCTAssertEqual(titles(row("coordination", #"{"action":"\#(action)","title":"t"}"#)), [verb]) }
        for kind in Card.Kind.allCases where kind != .proposal {
            for state in ["sending", "saving", "done", "dismissed", "expired", "unknown"] {
                let card = Card(row(kind.rawValue, "{}", state: state))!
                XCTAssertTrue(card.actions.isEmpty && card.refusal == nil && !card.canEdit, "\(kind) \(state)")
                XCTAssertNotNil(card.status)
            }
            // Only these have words to change; a destination is picked on the card.
            XCTAssertEqual(Card(row(kind.rawValue, "{}"))!.canEdit, kind == .note || kind == .skill || kind == .delegate)
        }
    }

    func testWhatItSays() {
        let changed = Card(row("note", update))
        for text in [#"\"Old\" · v3 → v4"#, "- gone", "+ new"] { has(changed, text) }
        // A chat's own note comes without its name.
        let linked = #"{"title":"T","body":"B","slug":"s"}"#
        has(Card(row("note", linked)), #"\"s\""#)
        func known(_ slug: String) -> Note { Note(slug: slug, title: "Plans", body: "", updated: "", version: 7, source: "chat", openCount: 0, starred: false) }
        has(Card(row("note", linked), linked: known("s")), #"\"Plans\" · v7 → v8"#)
        has(Card(row("note", linked), linked: known("other")), #"\"s\""#)
        has(Card(row("note", note, state: "unknown")), "May have gone through — check Notes.")
        has(Card(row("routine", #"{"name":"n"}"#, state: "unknown")), "check Sprouts")
        let routine = Card(row("routine", #"{"name":"n","replaces":"paused","changes":[{"label":"When","from":"daily"},{"label":"Step","added":["x"]}],"ask":"rain","commitment":true,"how":["h"],"tellYou":["t"]}"#))
        for text in ["Replaces «n» and turns it back on", "When: daily → removed", "+ x", "Nothing else changes.", "Watch for"] { has(routine, text) }
        has(Card(row("routine", #"{"name":"n","problem":"no steps"}"#)), "Can't save: no steps")
        has(Card(row("coordination", #"{"title":"t","change":"c","lines":["l"]}"#, ["notice": .string("This changed — here's the new version")])), "This changed")
        has(Card(row("todo", #"{"routine":"q","text":"t","ahead":2}"#)), "Queue: 2 ahead in queue")
        func ended(_ kind: String, _ data: String, _ result: String, _ more: [String: JSON] = ["jobId": .string("j")]) -> String? {
            Card(row(kind, data, state: "done", ["result": .string(result)].merging(more) { $1 }))?.status?.text
        }
        XCTAssertEqual(ended("todo", "{}", "Finished"), "Finished")
        XCTAssertEqual(ended("sprout", #"{"action":"run"}"#, "Needs attention: x"), "Needs attention")
        XCTAssertEqual(ended("sprout", #"{"action":"run"}"#, "It is off", [:]), "Didn't start")
        XCTAssertEqual(ended("sprout", #"{"action":"check"}"#, "Nothing new", [:]), "Checked")
        XCTAssertEqual(ended("sprout", #"{"action":"check"}"#, "No", ["failed": .bool(true)]), "Failed")
        XCTAssertEqual(ended("todo", "{}", "Started — see the Dashboard for how it went"), "Outcome unknown")
    }

    /// As `parseFrontmatter` of core reads it.
    func testASkillThatUsesTheBrowserSaysSo() {
        for head in ["browser: true", " browser: true", "browser : true", "\tbrowser\t:\ttrue\t", "browser:true", "browser: TRUE", "browser: \"true\"", "browser: 'True'", "a: b\nbrowser: true\nc", "browser: false\nbrowser: true"] {
            XCTAssertTrue(Card.usesBrowser("\n---\n\(head)\n---\nx"), head)
        }
        for head in ["browser: false", "Browser: true", "browser: \"true'", "browser: true # yes", "xbrowser: true", ": true", "browser: true\nbrowser: false"] {
            XCTAssertFalse(Card.usesBrowser("---\n\(head)\n---\nx"), head)
        }
        for body in ["browser: true", "---\nbrowser: true", "---\n---\nbrowser: true", "x\n---\nbrowser: true\n---"] { XCTAssertFalse(Card.usesBrowser(body), body) }
        XCTAssertTrue(Card.usesBrowser("---\nbrowser: true\n---"), "nothing below it")
        has(Card(row("skill", #"{"name":"a","body":"---\n browser : true\n---\nx"}"#)), "uses your browser")
    }

    func testWhoAnswered() {
        func said(_ state: String, _ by: String?, typed: CardEdit? = nil) -> Card { Card(row("note", note, state: state, by.map { ["actedBy": .string($0)] } ?? [:]), typed: typed)! }
        for (by, name) in [("mac", "Mac"), ("windows", "Windows"), ("ios", "iPhone"), ("ipad", "iPad"), ("watch", "another device")] {
            XCTAssertEqual(said("saving", by).answered, "Confirmed on \(name)")
            XCTAssertEqual(said("dismissed", by).answered, "Dismissed on \(name)")
        }
        XCTAssertNil(said("dismissed", nil).answered)
        XCTAssertNil(said("pending", "mac").answered)
        let mine = CardEdit.note(title: "T", body: "Mine")
        XCTAssertEqual(said("saving", "ipad", typed: mine).copy, "Already started on iPad · Copy my edits")
        XCTAssertEqual(said("saving", nil, typed: mine).copy, "Already started on another device · Copy my edits")
        XCTAssertEqual(said("dismissed", "ipad", typed: mine).copy, "Copy my edits")
        XCTAssertEqual(said("saving", "ipad", typed: mine).lost, "T\n\nMine")
        XCTAssertNil(said("saving", "ipad", typed: .note(title: "T", body: "B")).copy, "it went on with what was typed")
        XCTAssertNil(said("pending", nil, typed: mine).lost)
    }

    func testWhatIsSent() {
        func ask(_ row: WireRow, _ press: Card.Press, typed: CardEdit? = nil, pictures: Bool = true) -> JSON {
            let ask = Card(row, typed: typed)!.request(press, pictures: pictures)
            return RoomCard(chatId: homeChat, mountId: homeChat, clientMsgId: homeChat, cardId: "c", tap: ask.tap, edits: ask.edits, asNew: ask.asNew, includeImages: ask.includeImages).json
        }
        let withPictures = row("note", update, ["imageCount": .number(2)])
        XCTAssertEqual(ask(withPictures, .confirm)["edits"], .object(["kind": .string("note"), "title": .string("T"), "body": .string("B")]), "what the screen shows is what is saved")
        XCTAssertEqual(ask(withPictures, .confirm)["includeImages"], .bool(true))
        XCTAssertNil(ask(withPictures, .confirm, pictures: false)["includeImages"])
        XCTAssertNil(ask(withPictures, .confirm)["asNew"])
        XCTAssertEqual(ask(withPictures, .asNew)["asNew"], .bool(true))
        XCTAssertEqual(ask(row("skill", #"{"name":"a","body":"b"}"#), .confirm, typed: .skill(name: " new ", body: "b"))["edits"]?["name"], .string("new"))
        XCTAssertEqual(ask(row("send", send), .confirm, typed: .send(pick: "o2"))["edits"]?["pick"], .string("o2"))
        XCTAssertEqual(ask(row("todo", "{}"), .queue)["do"], .string("queue"))
        XCTAssertEqual(ask(row("sprout", "{}"), .force)["do"], .string("force"))
        for kind in ["todo", "sprout", "routine", "coordination"] {
            XCTAssertEqual(ask(row(kind, "{}"), .confirm)["do"], .string("confirm"))
            XCTAssertNil(ask(row(kind, "{}"), .confirm)["edits"], kind)
        }
    }

    func testWhatCannotBeConfirmed() {
        func why(_ row: WireRow, typed: CardEdit? = nil, isPrivate: Bool = false, isBusy: Bool = false) -> String? { Card(row, typed: typed)!.problem(isPrivate: isPrivate, isBusy: isBusy, bean: "Mocha") }
        XCTAssertEqual(why(row("todo", "{}"), isPrivate: true), "This chat is off the record, so it can't queue tasks. Ask in a new chat.")
        XCTAssertNil(why(row("note", note), isPrivate: true, isBusy: true))
        XCTAssertEqual(why(row("proposal", #"{"target":"chat"}"#), isBusy: true), "Mocha is still answering.")
        XCTAssertEqual(why(row("send", send)), "Pick a conversation first.")
        XCTAssertNil(why(row("send", send), typed: .send(pick: "o1")))
        XCTAssertEqual(why(row("send", send), typed: .send(pick: "gone")), "Pick a conversation first.")
        for (name, problem) in [(" ", "Name is required"), ("a/b", "Name can't contain / \\ or .."), ("a..b", "Name can't contain / \\ or .."), ("a b", nil)] { XCTAssertEqual(why(row("skill", "{}"), typed: .skill(name: name, body: "")), problem) }
        // A new name may be one there is.
        XCTAssertEqual(Card(row("skill", #"{"name":"a","body":"b"}"#), typed: .skill(name: "there", body: "b"), skills: ["there"])?.title, "Update skill")
        // So is one that differs in its capitals only, on a Mac's disk.
        XCTAssertEqual(Card(row("skill", #"{"name":"There","body":"b"}"#), skills: ["there"])?.actions.first?.title, "Update skill")
        // A hidden one isn't in the list: a card that says "Save" says what that may do.
        let warning = Card.Part.quiet("If a skill of this name exists, saving replaces it.")
        func warns(_ state: String = "pending", skills: [String] = []) -> Bool { Card(row("skill", #"{"name":"a","body":"b"}"#, state: state), skills: skills)!.parts.contains(warning) }
        XCTAssertTrue(warns())
        XCTAssertFalse(warns(skills: ["a"]), "it says that it replaces one")
        XCTAssertFalse(warns("saved"))
    }

    // MARK: on a core

    @MainActor private func start(_ rows: [WireRow], meta: JSON = Sample.saved) async throws -> (shell: Shell, acts: CardActs, wire: FakeWire, chat: UUID) {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString), store = MacStore(root: root), wire = FakeWire(), chat = UUID()
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        try store.add(Mac(name: "Studio", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:one"))
        await wire.shows(rows, meta: meta)
        let shell = Shell(store: store, dial: { _ in Shell.Dialed(wire: wire) {} }, clear: { _ in }, pause: { _ in .seconds(60) })
        shell.resume()
        shell.open(chat)
        try await until { shell.isCurrent(chat) }
        return (shell, CardActs(shell: shell, chat: chat), wire, chat)
    }
    @MainActor private func until(line: UInt = #line, _ ok: () async throws -> Bool) async throws {
        for _ in 0..<500 {
            if try await ok() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("never", line: line)
        throw CancellationError()
    }

    func testWhatThisAppShows() { XCTAssertEqual(Set(Shell.features), ["routineDrafts", "coordinationCards", "sproutRunOnce", "noteLink"]) }

    @MainActor func testAPressGoesOutOnceAndWithWhatWasTyped() async throws {
        let (_, acts, wire, chat) = try await start([row("note", note)])
        acts.type(.note(title: "T", body: "Mine"), into: "c")
        let card = try XCTUnwrap(acts.card("c"))
        acts.press(.confirm, card)
        acts.press(.confirm, card) // a second tap
        try await until { acts.going.isEmpty }
        let tapped = await wire.tapped
        XCTAssertEqual(tapped.map(\.edits), [.note(title: "T", body: "Mine")])
        XCTAssertEqual(tapped.map(\.incarnation), ["i"])
        XCTAssertEqual(tapped.map(\.chatId), [chat])
    }

    @MainActor func testARunIsAMessageOfTheCard() async throws {
        let (shell, acts, wire, chat) = try await start([row("proposal", #"{"skillName":"Draft","composedPrompt":"Do it","target":"chat"}"#)])
        await wire.answers([.success(.refused("That card was already used.", actedBy: "windows"))])
        acts.press(.confirm, try XCTUnwrap(acts.card("c")))
        try await until { acts.going.isEmpty }
        let sent = await wire.sent
        XCTAssertEqual(sent.map(\.cardId), ["c"])
        XCTAssertEqual(sent.map(\.source), [.skill])
        XCTAssertEqual(sent.map(\.message), ["Do it"])
        XCTAssertEqual(sent.map(\.display), ["▶ Draft"])
        XCTAssertEqual(acts.losses, 1)
        XCTAssertEqual(acts.problems["c"], "Already answered on Windows.")
        XCTAssertEqual(shell.talk(in: chat).text, "", "the composer isn't the card's")
    }

    @MainActor func testEditsAreKeptOnTheCardAndADismissalIsSaid() async throws {
        let (_, acts, wire, _) = try await start([row("note", note)])
        acts.type(.note(title: "T", body: "B"), into: "c")
        acts.keep("c")
        XCTAssertTrue(acts.going.isEmpty, "nothing changed")
        acts.type(.note(title: "New", body: "B"), into: "c")
        XCTAssertEqual(acts.card("c")?.edit, .note(title: "New", body: "B"))
        acts.keep("c")
        try await until { acts.going.isEmpty }
        acts.dismiss(try XCTUnwrap(acts.card("c")))
        try await until { acts.going.isEmpty }
        let did = await wire.did
        XCTAssertEqual(did, ["\(RoomIntent.cardEdit(cardId: "c", .note(title: "New", body: "B")))", "\(RoomIntent.cardDismiss(cardId: "c"))"])
    }

    @MainActor func testARefusalIsNoLostRaceAndALostAnswerSaysNothing() async throws {
        let (_, acts, wire, _) = try await start([row("note", note)])
        await wire.taps([.success(.refused("This chat couldn't be saved.", actedBy: nil)), .failure(LinkEnd(.lost("gone"))), .success(.refused("That card was already used.", actedBy: "ipad"))])
        func press() async throws {
            acts.press(.confirm, try XCTUnwrap(acts.card("c")))
            try await until { acts.going.isEmpty }
        }
        try await press()
        XCTAssertEqual(acts.problems["c"], "This chat couldn't be saved.")
        XCTAssertEqual(acts.losses, 0)
        try await press()
        XCTAssertNil(acts.problems["c"])
        try await press()
        XCTAssertEqual(acts.problems["c"], "Already answered on iPad.")
        XCTAssertEqual(acts.loss, "Already answered on iPad.")
        XCTAssertEqual(acts.losses, 1)
    }

    @MainActor func testASaveNeverReplacesASkillUnsaid() async throws {
        let (_, acts, wire, _) = try await start([row("skill", #"{"name":"there","body":"b","updating":false}"#)])
        await wire.hasSkill("there")
        let card = try XCTUnwrap(acts.card("c"))
        XCTAssertEqual(card.actions.first?.title, "Save skill")
        acts.press(.confirm, card)
        try await until { acts.going.isEmpty }
        var tapped = await wire.tapped
        XCTAssertTrue(tapped.isEmpty)
        XCTAssertEqual(acts.problems["c"], "There is a skill of this name already. Saving replaces it.")
        XCTAssertEqual(acts.losses, 0)
        let now = try XCTUnwrap(acts.card("c"))
        XCTAssertEqual(now.actions.first?.title, "Update skill")
        acts.press(.confirm, now)
        try await until { acts.going.isEmpty }
        tapped = await wire.tapped
        XCTAssertEqual(tapped.map(\.edits), [.skill(name: "there", body: "b")])
    }

    /// What `ChatScreen` sees of a card that leaves those that wait.
    @MainActor func testACardAnsweredElsewhereIsFeltOnceAndOneFromHereIsNot() async throws {
        func answered(by: String?, pressing: Bool = false) async throws -> CardActs {
            let (shell, acts, wire, chat) = try await start([row("note", note)])
            XCTAssertEqual(acts.waiting, ["c"])
            if pressing {
                acts.press(.confirm, try XCTUnwrap(acts.card("c")))
                try await until { acts.going.isEmpty }
            }
            shell.close()
            XCTAssertNil(acts.waiting)
            await wire.shows([row("note", note, state: by == nil ? "expired" : "saved", by.map { ["actedBy": .string($0)] } ?? [:])])
            shell.resume()
            try await until { shell.isCurrent(chat) }
            XCTAssertEqual(acts.waiting, [])
            acts.settle(nil, acts.waiting)
            XCTAssertEqual(acts.losses, 0, "it was answered before the core was there")
            acts.settle(["c"], acts.waiting)
            return acts
        }
        let other = try await answered(by: "ipad")
        XCTAssertEqual(other.losses, 1)
        XCTAssertEqual(other.loss, "Already answered on iPad.")
        other.lose("c") // the open sheet sees it too
        XCTAssertEqual(other.losses, 1)
        let mine = try await answered(by: "ios", pressing: true), expired = try await answered(by: nil)
        XCTAssertEqual(mine.losses, 0)
        XCTAssertEqual(expired.losses, 0)
    }

    @MainActor func testNothingIsPressedOnAStaleOrReadOnlyCard() async throws {
        let (shell, acts, wire, chat) = try await start([row("note", note)])
        XCTAssertNil(acts.blocked)
        let card = try XCTUnwrap(acts.card("c"))
        shell.close()
        XCTAssertNotNil(shell.view(of: chat), "it is still shown")
        XCTAssertEqual(acts.blocked, "Connecting to Studio…")
        acts.press(.confirm, card)
        XCTAssertTrue(acts.going.isEmpty)
        // Back, it is asked for again, and is what the core says it is.
        await wire.shows([row("note", note, state: "saved", ["actedBy": .string("mac")])], meta: .object(["incognito": .bool(false), "notSaved": .bool(false), "readOnly": .bool(true)]))
        shell.resume()
        try await until { shell.isCurrent(chat) }
        XCTAssertEqual(acts.card("c")?.answered, "Confirmed on Mac")
        XCTAssertEqual(acts.blocked, "This chat is read-only for now.")
        let tapped = await wire.tapped
        XCTAssertTrue(tapped.isEmpty)
    }

    @MainActor func testTheNoteOfAChat() async throws {
        let (shell, _, wire, chat) = try await start([])
        try await shell.intend(.setNote(slug: "groceries"), in: chat)
        try await shell.intend(.setNote(slug: nil), in: chat)
        let notes = try await shell.notes()
        XCTAssertEqual(notes, [])
        let did = await wire.did
        XCTAssertEqual(did, ["\(RoomIntent.setNote(slug: "groceries"))", "\(RoomIntent.setNote(slug: nil))", "notes true"])
        await wire.answers(refusing: "This chat is read-only.")
        do { try await shell.intend(.setNote(slug: "x"), in: chat); XCTFail("it was refused") } catch { XCTAssertEqual(error.localizedDescription, "This chat is read-only.") }
    }
}
