import UIKit
import XCTest
@testable import Bean
@testable import BeanLink

extension Sample {
    static let image = "0b7f4f54-93c5-4b0a-8f0a-1a2b3c4d5e6f"

    static func note(_ slug: String, title: String = "Trip", _ body: String = "Pack", version: Int = 1, archived: Bool = false) -> Note {
        Note(slug: slug, title: title, body: body, updated: time(version), version: version, source: "chat", openCount: 0, starred: false, archivedAt: archived ? time(5) : nil)
    }
    static func run(_ id: String?, _ status: String = "ok", quiet: String? = nil, stopped: Bool? = nil) -> SproutRun {
        SproutRun(id: id, startedAt: time(1), finishedAt: time(2), status: status, digest: "It works.", quiet: quiet, stopped: stopped)
    }
    static func sprout(_ name: String, enabled: Bool = true, triggered: Bool? = nil) -> Sprout { Sprout(name: name, enabled: enabled, triggered: triggered, steps: []) }
    static func state(_ runs: [SproutRun], running: Bool = false) -> SproutState { SproutState(running: running, runningCount: running ? 1 : 0, history: runs) }
}

final class SproutsTests: XCTestCase {
    func testAReportIsARunThatHadSomethingToSay() {
        let runs = [Sample.run("a", quiet: "no-work"), Sample.run("b"), Sample.run("c", "failed", quiet: "no-work"), Sample.run(nil, "failed", stopped: true)]
        let sprouts = Sprouts(list: [Sample.sprout("mail")], states: ["mail": Sample.state(runs)])
        let reports = sprouts.reports(of: "mail")
        XCTAssertEqual(reports.map(\.id), ["b", "c", Sample.time(1)])
        XCTAssertEqual(reports.map(\.status), ["Done", "Failed", "Stopped"])
        XCTAssertEqual(sprouts.shown(of: "mail", picked: "c")?.id, "c")
        XCTAssertEqual(sprouts.shown(of: "mail", picked: "gone")?.id, "b")
        XCTAssertNil(reports[0].active, "the core takes nothing but a UUID")
        XCTAssertEqual(sprouts.reports(of: "other"), [])
    }

    func testTheNameOfAReportAsAFile() {
        var run = Sample.run("a")
        run.startedAt = "2027-01-01T23:05:00.000Z"
        XCTAssertEqual(Sprouts.Report(run: run).file(of: "mail/work: all", in: TimeZone(identifier: "UTC")!), "mail-work- all report 2027-01-01 23-05.md")
    }

    func testTheGroupsAndHowEachStands() {
        var ended = Sample.state([])
        ended.ended = .init(archived: true, text: "Done for good")
        let sprouts = Sprouts(
            list: [Sample.sprout("hand", enabled: false), Sample.sprout("off", enabled: false, triggered: true), Sample.sprout("mail"), Sample.sprout("old", enabled: false)],
            states: ["mail": Sample.state([Sample.run("a", "failed")]), "old": ended, "hand": Sample.state([], running: true)])
        XCTAssertEqual(sprouts.groups().map(\.title), ["Automatic", "On demand", "Paused", "Archived"])
        XCTAssertEqual(sprouts.groups().flatMap(\.sprouts).map(\.name), ["mail", "hand", "off", "old"])
        XCTAssertEqual(sprouts.groups("MAI").flatMap(\.sprouts).map(\.name), ["mail"])
        XCTAssertEqual(sprouts.list.map(sprouts.dot), [.running, .off, .failed, .off])
        XCTAssertEqual(sprouts.list.map(sprouts.status), ["Running", "Paused", "On", "Done for good"])
    }
}

final class NoteBlocksTests: XCTestCase {
    func testWhatANoteIsMadeOf() {
        let body = "# Trip\r\nSee ![a map](bean-image:\(Sample.image)) here\r\n- [ ] Pack\r\n  the tent\r\n  * [X] Socks\n```\n- [ ] not one\n```\n![x](https://a.b/c.png)"
        XCTAssertEqual(NoteBlock.all(body), [
            .text("# Trip\r\nSee "), .image(id: Sample.image, alt: "a map"), .text(" here\r"),
            .task(line: 2, isDone: false, depth: 0, text: "Pack\nthe tent"), .task(line: 4, isDone: true, depth: 1, text: "Socks"),
            .text("```\n- [ ] not one\n```\n![x](https://a.b/c.png)"),
        ])
    }

    func testATickChangesNothingElse() {
        let body = "- [ ] One [ ]\r\n- [x] Two\n"
        XCTAssertEqual(NoteBlock.ticked(body, line: 0), "- [x] One [ ]\r\n- [x] Two\n")
        XCTAssertEqual(NoteBlock.ticked(body, line: 1), "- [ ] One [ ]\r\n- [ ] Two\n")
        XCTAssertNil(NoteBlock.ticked(body, line: 2))
        XCTAssertNil(NoteBlock.ticked(body, line: 9))
    }

    func testWhyTheCoreDidNotTakeIt() {
        func conflict(_ words: String) -> NoteConflict? { NoteConflict(Attachment.CallFailed(message: words)) }
        XCTAssertEqual(conflict("Error: note trip changed since Bean read it"), .changed)
        XCTAssertEqual(conflict("note trip is archived"), .archived)
        XCTAssertEqual(conflict("note trip does not exist"), .deleted)
        XCTAssertNil(conflict("the disk is full"))
        XCTAssertNil(NoteConflict(LinkEnd(.closed)))
    }
}

@MainActor
final class DeskTests: XCTestCase {
    /// A desk doesn't hold it.
    private var shell: Shell?

    private func start(_ notes: [Note] = []) async throws -> (shell: Shell, desk: Desk, wire: FakeWire, library: Library) {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString), store = MacStore(root: root), wire = FakeWire()
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        let mac = Mac(name: "Studio", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:one")
        try store.add(mac)
        await wire.has(notes: notes)
        let shell = Shell(store: store, dial: { _ in Shell.Dialed(wire: wire) {} }, clear: { _ in }, pause: { _ in .seconds(60) })
        self.shell = shell
        shell.resume()
        try await until { shell.state == .live }
        let desk = shell.desk(of: mac.id)
        await desk.askNotes()
        return (shell, desk, wire, store.library(of: mac.id))
    }
    private func until(line: UInt = #line, _ ok: () async throws -> Bool) async throws {
        for _ in 0..<500 {
            if try await ok() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("never", line: line)
        throw CancellationError()
    }
    private var png: Data { UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { $0.fill(CGRect(x: 0, y: 0, width: 4, height: 4)) } }

    func testWhatIsKeptIsThereWithoutAConnection() async throws {
        let (shell, desk, wire, library) = try await start([Sample.note("trip"), Sample.note("old", archived: true)])
        await wire.has(sprouts: [Sample.sprout("mail")], states: ["mail": Sample.state([Sample.run("a")])])
        await desk.askSprouts()
        XCTAssertEqual(desk.notes?.count, 2)
        XCTAssertEqual(desk.live.map(\.slug), ["trip"])
        shell.close()
        let later = Desk(mac: desk.mac, shell: shell, library: library)
        await later.read()
        XCTAssertEqual(later.notes?.map(\.slug), ["trip"], "an archived note isn't kept")
        XCTAssertEqual(later.sprouts, desk.sprouts)
        await later.askNotes()
        XCTAssertEqual(later.notes?.count, 1)
        XCTAssertNil(later.notesProblem)
    }

    func testATickGoesOutWithItsVersionAndAnOlderAnswerDoesNotUndoIt() async throws {
        let (_, desk, wire, _) = try await start([Sample.note("trip", "- [ ] Pack", version: 3)])
        await wire.has(notes: [Sample.note("trip", "- [ ] Pack", version: 3)], holding: true)
        let old = Task { await desk.askNotes() }
        try await until { await wire.did.count { $0 == "notes true" } == 2 }
        try await desk.tick(0, of: XCTUnwrap(desk.note("trip")))
        XCTAssertEqual(desk.note("trip")?.body, "- [x] Pack")
        XCTAssertEqual(desk.note("trip")?.version, 4)
        await wire.release()
        await old.value
        XCTAssertEqual(desk.note("trip")?.body, "- [x] Pack")
        let draft = await wire.drafts.first
        XCTAssertEqual(draft, NoteDraft(title: "Trip", body: "- [x] Pack", slug: "trip", expectedVersion: 3, source: "chat"))
    }

    func testAChangedNoteIsNotOverwrittenAndNothingWrittenIsLost() async throws {
        let (_, desk, wire, _) = try await start([Sample.note("trip")])
        let edit = NoteEdit(try XCTUnwrap(desk.note("trip")))
        desk.editing = edit
        edit.body = "Mine"
        await wire.has(notes: [Sample.note("trip", "Theirs", version: 2)])
        var slug = await desk.save(edit)
        XCTAssertNil(slug)
        XCTAssertEqual(edit.conflict, .changed)
        XCTAssertEqual(edit.body, "Mine")
        XCTAssertEqual(desk.note("trip")?.body, "Theirs", "both can be seen")
        edit.asNew()
        slug = await desk.save(edit)
        XCTAssertNil(desk.editing)
        XCTAssertEqual(desk.note(try XCTUnwrap(slug))?.body, "Mine")
        XCTAssertEqual(desk.note("trip")?.body, "Theirs")
        let last = await wire.drafts.last
        XCTAssertNil(last?.slug)
        XCTAssertNil(last?.expectedVersion)
    }

    func testTheLatestIsTakenWithItsProject() async throws {
        let edit = NoteEdit(Sample.note("trip"))
        edit.body = "Mine"
        var moved = Sample.note("trip", "Theirs", version: 2)
        (moved.project, moved.source) = ("/elsewhere", "manual")
        edit.take(moved)
        XCTAssertEqual(edit.draft, NoteDraft(title: "Trip", body: "Theirs", project: "/elsewhere", slug: "trip", expectedVersion: 2, source: "manual"))
        XCTAssertFalse(edit.isChanged)
    }

    func testASaveWhoseAnswerWasLostIsNoConflict() async throws {
        let (_, desk, wire, _) = try await start([Sample.note("trip")])
        let edit = NoteEdit(try XCTUnwrap(desk.note("trip")))
        desk.editing = edit
        edit.body = "Mine"
        await wire.has(notes: [Sample.note("trip")], losing: true)
        var slug = await desk.save(edit)
        XCTAssertNil(slug)
        XCTAssertNotNil(edit.problem)
        slug = await desk.save(edit)
        XCTAssertEqual(slug, "trip")
        XCTAssertNil(desk.editing)
    }

    func testAPictureThatDoesNotGoUpWaitsAndTheWordsStay() async throws {
        let (_, desk, wire, _) = try await start()
        let edit = NoteEdit(), photo = Photo(image: ImageData(data: Data([1]), mimeType: "image/jpeg"))
        (edit.title, edit.body) = ("Trip", "Pack")
        await wire.has(noteImages: [:], problem: "the disk is full")
        await desk.add(photo, to: edit)
        XCTAssertEqual(edit.unsent.count, 1)
        XCTAssertEqual(edit.body, "Pack")
        XCTAssertNil(edit.blocked, "the words can be saved without it")
        await wire.has(noteImages: [:])
        edit.unsent = []
        await desk.add(photo, to: edit)
        XCTAssertEqual(edit.unsent.count, 0)
        XCTAssertEqual(edit.body, "Pack\n\n![image](bean-image:\(Sample.image))\n")
    }

    func testAThumbnailGoesWithItsNote() async throws {
        let (_, desk, wire, library) = try await start([Sample.note("trip"), Sample.note("other")])
        await wire.has(noteImages: [Sample.image: "data:image/png;base64,\(png.base64EncodedString())"])
        func picture(_ id: String = Sample.image, tapped: Bool = false, constrained: Bool = false) async -> Desk.Picture { await desk.picture(id, of: "trip", tapped: tapped, isConstrained: { constrained }) }
        let waits = await picture(constrained: true), gone = await picture("none")
        XCTAssertEqual(waits, .tapToLoad)
        XCTAssertEqual(gone, .unavailable)
        guard case .shown = await picture(tapped: true, constrained: true), case .shown = await picture() else { return XCTFail("not shown") }
        let asked = await wire.did.count { $0 == "image \(Sample.image)" }
        XCTAssertEqual(asked, 1, "the second is the one that was kept")
        try await library.save(thumbnail: Data([1]), Sample.image, ofNote: "other")
        try await desk.archive(XCTUnwrap(desk.note("trip")))
        let (its, others) = (try await library.thumbnail(Sample.image, ofNote: "trip"), try await library.thumbnail(Sample.image, ofNote: "other"))
        XCTAssertNil(its)
        XCTAssertNotNil(others)
        XCTAssertNotNil(desk.note("trip")?.archivedAt)
    }

    func testAskingBeanAboutANote() async throws {
        let (shell, desk, wire, _) = try await start([Sample.note("trip")]), navigator = Navigator(), note = try XCTUnwrap(desk.note("trip"))
        shell.open(homeChat)
        try await until { shell.isCurrent(homeChat) }
        navigator.openNote("trip")
        XCTAssertEqual(navigator.tab, .notes)
        try await navigator.ask(about: note, in: shell, here: true)
        XCTAssertEqual(navigator.chat, homeChat)
        XCTAssertEqual(navigator.tab, .chats)
        let did = await wire.did
        XCTAssertTrue(did.contains("\(RoomIntent.setNote(slug: "trip"))"))

        try await navigator.ask(about: note, in: shell, here: false)
        let chat = navigator.chat, talk = shell.talk(in: chat)
        XCTAssertEqual(navigator.blank, chat)
        // What was begun about it isn't taken for something else.
        navigator.openNote("trip")
        XCTAssertThrowsError(try navigator.startChat(in: shell))
        XCTAssertEqual(navigator.tab, .notes)
        XCTAssertEqual(talk.note?.slug, "trip")
        talk.text = "What is missing?"
        shell.send(in: chat)
        try await until { await wire.sent.count == 1 }
        let sent = await wire.sent.first
        XCTAssertEqual(sent?.create, RoomCreate(noteSlug: "trip"))
    }

    func testARunThatWasNotLetInSaysWhy() async throws {
        let (_, desk, wire, _) = try await start()
        await wire.has(sprouts: [], states: [:], admission: SproutAdmission(started: false, reason: "It is paused."))
        do { try await desk.run("mail"); XCTFail("it was let in") } catch { XCTAssertEqual(error.localizedDescription, "It is paused.") }
        let did = await wire.did
        XCTAssertTrue(did.contains("run mail false"))
    }
}
