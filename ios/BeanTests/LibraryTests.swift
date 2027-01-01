import XCTest
@testable import Bean
@testable import BeanLink

/// A chat's values, as the wire brings them.
enum Sample {
    static let saved: JSON = .object(["title": .string("A chat"), "incognito": .bool(false), "notSaved": .bool(false)])
    static let incognito: JSON = .object(["incognito": .bool(true), "notSaved": .bool(true)])
    /// Off the record once: it stays unsaved.
    static let sticky: JSON = .object(["incognito": .bool(false), "notSaved": .bool(true)])

    static func time(_ n: Int) -> String { Date(timeIntervalSince1970: 1_798_000_000 + Double(n) * 60).formatted(WireRow.iso) }

    static func snapshot(_ chat: UUID, rev: Int = 1, rows: Int = 3, meta: JSON = saved, cards: [WireRow] = [], more: Bool = false) -> RoomSnapshot {
        let items = (0..<rows).map { JSON.object(["id": .string("r\($0)"), "kind": .string("user"), "text": .string("words \($0)"), "at": .string(time($0))]) } + cards.map { .object($0.fields) }
        return try! JSON.object([
            "chatId": .string(chat.wire), "incarnation": .string("i"), "rev": .int(rev), "meta": meta, "items": .array(items), "hasMoreBefore": .bool(more), "totalCount": .int(items.count + (more ? 9 : 0)),
        ]).decode(RoomSnapshot.self)
    }

    static func view(_ chat: UUID, rev: Int = 1, rows: Int = 3, meta: JSON = saved) -> RoomReplica.View {
        var it = RoomReplica(chatId: chat)
        let ask = it.connected(Connection(macId: UUID(), generation: 1))[0]
        _ = it.subscribed(.snapshot(snapshot(chat, rev: rev, rows: rows, meta: meta)), for: ask.ticket)
        return it.view!
    }
}

final class LibraryTests: XCTestCase {
    /// A device that locks: nothing protected can be opened or made. `stuck` = nothing can be removed either.
    private final class Lock: @unchecked Sendable {
        var locked = false, stuck = false, unmarkable = false
        var made: [(file: URL, how: Data.WritingOptions)] = []
        var disk: Disk {
            let real = Disk()
            var disk = Disk()
            disk.read = { if self.locked { throw CocoaError(.fileReadNoPermission) } else { return try real.read($0) } }
            disk.create = {
                self.made.append(($1, $2))
                if self.locked { throw CocoaError(.fileWriteNoPermission) } else { try real.create($0, $1, $2) }
            }
            disk.makeFolder = { if self.unmarkable { throw CocoaError(.fileWriteNoPermission) } else { try real.makeFolder($0) } }
            disk.remove = { if self.stuck { throw CocoaError(.fileWriteNoPermission) } else { try real.remove($0) } }
            return disk
        }
    }

    private var folder: URL!
    private let chat = UUID(), other = UUID()

    override func setUp() { folder = .temporaryDirectory.appending(path: UUID().uuidString) }
    override func tearDown() { try? FileManager.default.removeItem(at: folder) }

    private var files: [URL] {
        (FileManager.default.enumerator(at: folder, includingPropertiesForKeys: nil)?.compactMap { $0 as? URL } ?? []).filter { !$0.hasDirectoryPath }
    }
    private func files(of chat: UUID) -> [String] { files.filter { $0.path().contains(chat.uuidString) }.map(\.lastPathComponent).sorted() }

    /// One of everything a chat has.
    private func fill(_ library: Library, _ chat: UUID) async throws {
        let pass = try XCTUnwrap(library.pass(for: chat))
        try await library.save(Sample.view(chat), pass)
        try await library.save(thumbnail: Data("small".utf8), "row/1", pass)
        try await library.save(draft: "not yet", pass)
        try await library.save(outbox: [XCTUnwrap(unsent(chat))], pass)
        try await library.markRead(at: .now, pass)
        XCTAssertEqual(files(of: chat).count, 6)
    }
    private func unsent(_ chat: UUID, images: [ImageData] = [], create: RoomCreate? = nil) -> Unsent? {
        Unsent(RoomSend(chatId: chat, mountId: UUID(), clientMsgId: UUID(), message: "Hello", images: images, create: create), client: 7, sentAt: Sample.view(chat).cursor)
    }

    func testAChatComesBackWhole() async throws {
        let library = Library(folder: folder), pass = try XCTUnwrap(library.pass(for: chat)), now = Date.now
        let view = Sample.view(chat, rev: 5, rows: 100), message = try XCTUnwrap(unsent(chat))
        try await library.save(view, pass)
        try await library.save(draft: "Hi", pass)
        try await library.save(outbox: [message], pass)
        try await library.markRead(at: now, pass)

        let again = Library(folder: folder)
        let read = try await again.view(of: chat)
        let kept = try XCTUnwrap(read)
        XCTAssertEqual(kept, view.tail(80))
        XCTAssertEqual(kept.rows.map(\.id), (20..<100).map { "r\($0)" })
        XCTAssertEqual(kept.cursor, view.cursor)
        XCTAssertEqual(kept.meta, view.meta)
        XCTAssertTrue(kept.hasMoreBefore)
        XCTAssertEqual(kept.newestAtBefore, Sample.time(19))
        XCTAssertEqual(kept.totalCount, 100)
        let draft = try await again.draft(of: chat), outbox = try await again.outbox(of: chat), seen = try await again.lastRead(chat)
        XCTAssertEqual(draft, "Hi")
        XCTAssertEqual(outbox, [message])
        XCTAssertEqual(try XCTUnwrap(seen).timeIntervalSince(now), 0, accuracy: 0.001)

        let next = try XCTUnwrap(again.pass(for: chat))
        try await again.save(draft: "", next)
        try await again.save(outbox: [], next)
        XCTAssertEqual(files(of: chat), ["known", "read.json", "rows.json"])
    }

    func testEveryFileIsProtectedAndNotBackedUp() async throws {
        let lock = Lock(), library = Library(folder: folder, disk: lock.disk)
        try await fill(library, chat)
        try await library.save(Data("[]".utf8), on: .notes)
        XCTAssertEqual(files.count, 7)
        // How each was made, under its first name: a simulator doesn't say how a file is protected.
        XCTAssertEqual(lock.made.count, 7)
        for made in lock.made { XCTAssertEqual(made.how, .completeFileProtection, made.file.lastPathComponent) }
        XCTAssertEqual(Set(lock.made.map { $0.file.deletingPathExtension().lastPathComponent }), Set(files.map(\.lastPathComponent)))
        for file in files {
            XCTAssertEqual(try URL(filePath: file.path(percentEncoded: false)).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true, file.lastPathComponent)
        }
    }

    func testPicturesNeverPushOutAChat() async throws {
        let library = Library(folder: folder)
        let old = try XCTUnwrap(library.pass(for: chat)), new = try XCTUnwrap(library.pass(for: other)), megabyte = Data(count: 1024 * 1024)
        try await library.save(Sample.view(chat), old)
        try await library.save(megabyte, on: .sprouts)
        for n in 0..<32 { try await library.save(thumbnail: megabyte, "\(n)", n < 16 ? old : new) }
        _ = try await library.thumbnail("0", of: chat) // used again, so the next one is the oldest
        try await library.save(thumbnail: megabyte, "32", new)
        for (n, there) in [(0, true), (1, false), (2, true), (32, true)] {
            let image = try await library.thumbnail("\(n)", of: n < 16 ? chat : other)
            XCTAssertEqual(image != nil, there, "\(n)")
        }
        let view = try await library.view(of: chat), sprouts = try await library.data(on: .sprouts)
        XCTAssertNotNil(view)
        XCTAssertNotNil(sprouts)

        // And the other way: the text's own room runs out, the pictures stay, and so does what the person wrote.
        try await library.save(draft: "mine", old)
        try await library.save(Data(count: 32 * 1024 * 1024 - 10), on: .notes)
        let pushed = try await library.view(of: chat), draft = try await library.draft(of: chat), image = try await library.thumbnail("0", of: chat)
        XCTAssertNil(pushed)
        XCTAssertEqual(draft, "mine")
        XCTAssertNotNil(image)
        let known = await library.known()
        XCTAssertEqual(known, [chat]) // still the core's, so its draft goes when the chat does
    }

    func testForgettingLeavesNothingAndLateWritesNeverBringItBack() async throws {
        for forGood in [true, false] {
            let library = Library(folder: folder)
            try await fill(library, chat)
            try await fill(library, other)
            let late = try XCTUnwrap(library.pass(for: chat))
            library.forget(chat, forGood: forGood)
            XCTAssertEqual(files(of: chat), [])
            try await library.save(Sample.view(chat), late)
            try await library.save(thumbnail: Data("late".utf8), "row/1", late)
            try await library.save(draft: "late", late)
            try await library.markRead(at: .now, late)
            XCTAssertEqual(files(of: chat), [])
            XCTAssertEqual(files(of: other).count, 6)
            XCTAssertEqual(library.pass(for: chat) == nil, forGood)
        }
    }

    func testAWriteUnderWayIsForgottenToo() async throws {
        let library = Library(folder: folder)
        for _ in 0..<50 {
            let chat = UUID(), pass = try XCTUnwrap(library.pass(for: chat)), view = Sample.view(chat, rows: 80)
            let writing = Task.detached { for _ in 0..<5 { try await library.save(view, pass) } }
            await Task.yield()
            library.forget(chat, forGood: true)
            try await writing.value
            XCTAssertEqual(files(of: chat), [])
        }
    }

    func testALockedDeviceLosesNothingAndForgetsLater() async throws {
        let lock = Lock(), library = Library(folder: folder, disk: lock.disk)
        try await fill(library, chat)
        try await fill(library, other)
        lock.locked = true
        for read in [{ _ = try await library.view(of: self.chat) }, { _ = try await library.draft(of: self.chat) }] {
            do {
                try await read()
                XCTFail("it was read")
            } catch { XCTAssertEqual((error as? CocoaError)?.code, .fileReadNoPermission) }
        }
        XCTAssertEqual(files(of: chat).count, 6)
        lock.stuck = true
        library.forget(chat, forGood: true)
        XCTAssertEqual(files(of: chat).count, 6)

        // The app dies, and starts while it still can't.
        let next = Library(folder: folder, disk: lock.disk)
        lock.locked = false
        await next.catchUp()
        do {
            _ = try await next.view(of: chat)
            XCTFail("a forgotten chat was shown")
        } catch {}
        lock.stuck = false
        let view = try await next.view(of: chat), kept = try await next.view(of: other)
        XCTAssertNil(view)
        XCTAssertEqual(files(of: chat), [])
        XCTAssertNotNil(kept)
        await next.catchUp()
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.appending(path: "forgotten").path()), [])
    }

    func testWhatCouldNotBeMarkedIsForgottenOnceItCan() async throws {
        let lock = Lock(), library = Library(folder: folder, disk: lock.disk)
        try await fill(library, chat)
        (lock.stuck, lock.unmarkable) = (true, true)
        library.forget(chat, forGood: false)
        XCTAssertEqual(files(of: chat).count, 6)
        (lock.stuck, lock.unmarkable) = (false, false)
        await library.catchUp()
        XCTAssertEqual(files(of: chat), [])
    }

    func testAPassIsForOneChatOfOneLibrary() async throws {
        let library = Library(folder: folder), mine = try XCTUnwrap(library.pass(for: chat)), theirs = try XCTUnwrap(unsent(other))
        library.forget(other, forGood: true)
        try await library.save(Sample.view(other), mine)
        try await library.save(outbox: [theirs], mine)
        XCTAssertEqual(files, [])

        let elsewhere = folder.appending(path: "other Mac"), next = Library(folder: elsewhere)
        try await next.save(Sample.view(chat), mine)
        try await next.save(draft: "mine", mine)
        XCTAssertEqual(files, [])
    }

    /// The Mac was paired again: its folder is the same, what is in it is the new one's.
    func testALateClearLeavesWhatIsNewer() async throws {
        let old = Library(folder: folder), late = try XCTUnwrap(old.pass(for: chat))
        try await fill(old, chat)
        old.shut()
        try FileManager.default.removeItem(at: folder)
        let new = Library(folder: folder)
        try await fill(new, chat)
        for library in [old, new] {
            try await library.save(draft: "", late)
            try await library.save(outbox: [], late)
        }
        old.forget(chat, forGood: true)
        XCTAssertEqual(files(of: chat).count, 6)

        // Nor in one library, once the chat was forgotten and written again.
        let before = try XCTUnwrap(new.pass(for: chat))
        new.forget(chat, forGood: false)
        try await fill(new, chat)
        try await new.save(draft: "", before)
        let draft = try await new.draft(of: chat)
        XCTAssertEqual(draft, "not yet")
    }

    func testOnlyWhatMakesNoSenseIsRemoved() async throws {
        let library = Library(folder: folder)
        try await fill(library, chat)
        try Data("junk".utf8).write(to: library.folder(of: chat).appending(path: "rows.json"))
        let view = try await library.view(of: chat), draft = try await library.draft(of: chat)
        XCTAssertNil(view)
        XCTAssertEqual(draft, "not yet")
        XCTAssertFalse(files(of: chat).contains("rows.json"))
    }

    func testChatsOffTheRecordAndPicturesAreNeverKept() async throws {
        let library = Library(folder: folder), pass = try XCTUnwrap(library.pass(for: chat))
        for meta in [Sample.incognito, Sample.sticky, .object([:])] { try await library.save(Sample.view(chat, meta: meta), pass) }
        XCTAssertEqual(files, [])
        XCTAssertNil(unsent(chat, images: [ImageData(data: Data(), mimeType: "image/png")]))
        XCTAssertNil(unsent(chat, create: RoomCreate(incognito: true)))
        XCTAssertNil(unsent(chat, create: RoomCreate(notSaved: true)))
        XCTAssertNotNil(unsent(chat, create: RoomCreate()))
    }

    func testAMacThatIsRemovedStaysRemoved() async throws {
        let library = Library(folder: folder)
        try await fill(library, chat)
        let pass = try XCTUnwrap(library.pass(for: chat))
        library.shut()
        try FileManager.default.removeItem(at: folder)
        try await library.save(Sample.view(chat), pass)
        try await library.save(Data(), on: .notes)
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path()))
        XCTAssertNil(library.pass(for: chat))
    }
}
