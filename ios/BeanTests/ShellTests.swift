import XCTest
@testable import Bean
@testable import BeanLink

/// The core, by script: each call waits until the test answers it.
actor FakeWire: Wire {
    struct Opened { let chat: UUID, mount: UUID, since: RoomCursor? }
    enum Listing { case chats([UUID]), fails }

    private let handshake = Handshake(contract: 11, core: "test", platform: "darwin", capabilities: [])
    private var meta: JSON
    private let listing: Listing
    private let missing: Set<UUID>
    private(set) var opened: [Opened] = []
    /// What `openRoom` waits for.
    private var held: [CheckedContinuation<Void, Never>] = []
    private var holding: Bool

    init(meta: JSON = Sample.saved, listing: Listing = .fails, missing: Set<UUID> = [], holding: Bool = false) {
        self.meta = meta
        self.listing = listing
        self.missing = missing
        self.holding = holding
    }

    func attach() async throws -> Handshake { handshake }

    func openRoom(chatId: UUID, mountId: UUID, since: RoomCursor?, tailLimit: Int?) async throws -> (mountId: UUID, answer: RoomSubscribed) {
        opened.append(Opened(chat: chatId, mount: mountId, since: since))
        if holding { await withCheckedContinuation { held.append($0) } }
        if missing.contains(chatId) { throw Attachment.CallFailed(message: "That chat isn't here any more.") }
        return (mountId, .snapshot(Sample.snapshot(chatId, rev: 1, meta: meta)))
    }

    func release() {
        (holding, previewing, listingHeld) = (false, false, false)
        for one in held { one.resume() }
        held = []
    }

    func roomLoadOlder(_ cursor: RoomCursor, before rowId: String, limit: Int) async throws -> RoomPage { .snapshotRequired(cursor) }

    private(set) var looks: [Attention] = []
    /// Each path asked for, and what comes back; `previewing` = it waits for `release`.
    private(set) var previewed: [String] = []
    private var previews: [String: FilePreview] = [:]
    private var previewing = false

    func answer(_ previews: [String: FilePreview], waiting: Bool = false) { (self.previews, previewing) = (previews, waiting) }
    func chatPreviewFile(_ path: String, mountId: UUID) async throws -> FilePreview {
        previewed.append(path)
        if previewing { await withCheckedContinuation { held.append($0) } }
        guard let preview = previews[path] else { throw Attachment.CallFailed(message: "no such answer") }
        return preview
    }
    func syncedChatGet(surface: String, conversationId: String, mountId: UUID) async throws -> [SyncedRow] {
        guard surface == "discord", conversationId == "123", opened.contains(where: { $0.mount == mountId }) else { throw Attachment.CallFailed(message: "not a synced chat") }
        return [SyncedRow(role: "user", text: "Ready?", name: "Ann"), SyncedRow(role: "agent", text: "Yes", agent: "claude"), SyncedRow(role: "bean", text: "Good"), SyncedRow(role: "status", text: "Later")]
    }
    func getPersona() async throws -> Persona { Persona(name: "Mocha", tags: []) }
    func look(at attention: Attention?) async { if let attention { looks.append(attention) } }

    /// What was asked of the list and of mounts, in order.
    private(set) var asked: [String] = []
    private(set) var released: [UUID] = []
    private var rows: [ChatListing]?
    private var deletes: [ChatDeleted] = []
    private var threads: [SyncedChat] = [], adopted: OpenedChat?
    private var pending = 0, listingHeld = false

    func has(rows: [ChatListing]? = nil, deletes: [ChatDeleted] = [], threads: [SyncedChat] = [], adopted: OpenedChat? = nil, pending: Int = 0, holdingList: Bool = false) {
        (self.rows, self.deletes, self.threads, self.adopted, self.pending, listingHeld) = (rows, deletes, threads, adopted, pending, holdingList)
    }
    func chatAttach(mountId: UUID) async throws { asked.append("attach") }
    func chatRelease(mountId: UUID) async throws {
        asked.append("release")
        released.append(mountId)
    }
    func chatThreadSearch(_ query: String) async throws -> [ChatHit] { (rows ?? []).map { ChatHit(id: $0.id, excerpt: "…\(query)…") } }
    func chatThreadStar(id: UUID, _ starred: Bool) async throws -> String? { "" }
    func chatThreadRename(id: UUID, title: String) async throws -> String? { title }
    func chatThreadDelete(id: UUID, force: Bool) async throws -> ChatDeleted {
        asked.append(force ? "force" : "delete")
        guard !deletes.isEmpty else { throw Attachment.CallFailed(message: "no such answer") }
        return deletes.removeFirst()
    }
    func syncedChatList() async throws -> [SyncedChat] { threads }
    func chatAdopt(conversationId: String, mountId: UUID) async throws -> OpenedChat {
        asked.append("adopt")
        guard let adopted else { throw Attachment.CallFailed(message: "That thread can't open as a desk chat.") }
        return adopted
    }
    func homePending() async throws -> Int { pending }
    func homeMarkSeen(upTo postId: String) async throws -> Int {
        asked.append("seen \(postId)")
        pending = 0
        return 0
    }

    func chatThreadList() async throws -> [ChatListing] {
        asked.append("list")
        if let rows {
            if listingHeld { await withCheckedContinuation { held.append($0) } }
            return rows
        }
        guard case .chats(let chats) = listing else { throw LinkEnd(.lost("")) }
        return chats.map { ChatListing(id: $0.wire, title: "", updatedAt: "", agents: [], starred: false) }
    }
}

private final class Count: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var n: Int { lock.withLock { count } }
    func up() { lock.withLock { count += 1 } }
}

@MainActor
final class ShellTests: XCTestCase {
    private var root: URL!
    private var store: MacStore!
    private var calls: [Shell.Call] = []
    private let hungUp = Count()
    /// How many connections there had been at each cleaning up.
    private var cleared: [Int] = []
    private var clearing: Error?
    private let mac = Mac(name: "One", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:one")
    private let chat = UUID(), other = UUID()

    override func setUp() async throws {
        root = .temporaryDirectory.appending(path: UUID().uuidString)
        store = MacStore(root: root)
        try store.add(mac)
        (calls, cleared, clearing) = ([], [], nil)
    }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: root) }

    /// One wire per connection, the last again for all after.
    private func shell(_ wires: FakeWire..., pause: Duration = .seconds(60)) -> Shell {
        Shell(store: store, dial: { [unowned self] call in
            calls.append(call)
            return Shell.Dialed(wire: wires[min(calls.count, wires.count) - 1]) { [hungUp] in hungUp.up() }
        }, clear: { [unowned self] _ in
            cleared.append(calls.count)
            if let clearing { throw clearing }
        }, pause: { _ in pause })
    }

    private func until(_ what: String, line: UInt = #line, _ ok: () async throws -> Bool) async throws {
        for _ in 0..<500 {
            if try await ok() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("never: \(what)", line: line)
        throw CancellationError()
    }

    private var library: Library { store.library(of: mac.id) }
    private func isKept(_ chat: UUID) -> Bool { FileManager.default.fileExists(atPath: library.folder(of: chat).path()) }
    private func fill(_ chats: UUID...) async throws {
        for chat in chats {
            let pass = try XCTUnwrap(library.pass(for: chat))
            try await library.save(Sample.view(chat), pass)
            try await library.save(draft: "mine", pass)
        }
    }
    private func row(_ chat: UUID, _ title: String = "A chat", at minutes: Int = 0, starred: Bool = false) -> ChatListing {
        ChatListing(id: chat.wire, title: title, updatedAt: Sample.time(minutes), agents: [], starred: starred)
    }
    private func upsert(_ row: ChatListing) -> Frame {
        .event(kind: "threads", payload: .object(["kind": .string("upsert"), "row": .object([
            "id": .string(row.id), "title": .string(row.title), "updatedAt": .string(row.updatedAt), "agents": .array([]), "starred": .bool(row.starred), "groupName": .null,
        ])]))
    }
    private func thread(_ id: String, adoptable: Bool = true, bound: String? = nil) -> SyncedChat {
        SyncedChat(surface: "discord", conversationId: id, kind: "thread", title: id, updatedAt: Sample.time(0), live: false, resumable: true, archived: false, adoptable: adoptable, boundDesktopId: bound)
    }

    /// The chat open and its rows in the library.
    private func opened(_ shell: Shell) async throws {
        shell.resume()
        shell.open(chat)
        try await until("kept") { try await library.view(of: chat) != nil }
    }
    private func deleted(_ chat: UUID) -> Frame { .event(kind: "threads", payload: .object(["kind": .string("delete"), "id": .string(chat.wire)])) }

    func testTheNextConnectionGoesOnFromTheLast() async throws {
        let first = FakeWire(), second = FakeWire(), shell = shell(first, second)
        try await opened(shell)
        let mount = await first.opened[0].mount
        await calls[0].onFrame(.push(mountId: mount.wire, seq: 4, kind: "x", payload: nil))
        shell.close()
        XCTAssertEqual(shell.state, .idle)
        await calls[0].onFrame(.push(mountId: mount.wire, seq: 5, kind: "x", payload: nil)) // came too late: not taken, so not said to be
        XCTAssertNotNil(shell.view(of: chat))
        shell.resume()
        try await until("asked again") { await !second.opened.isEmpty }
        XCTAssertEqual(calls[1].acks, [mount.wire: 4])
        XCTAssertEqual(calls[1].shellId, calls[0].shellId)
        let again = await second.opened[0]
        XCTAssertEqual(again.mount, mount)
        XCTAssertEqual(again.since?.rev, 1)
        try await until("hung up") { hungUp.n == 1 }
    }

    /// Within the core's grace the last run's mounts are there still.
    func testAnAppThatStartsLetsGoOfItsOldMountsFirst() async throws {
        clearing = LinkEnd(.lost(""))
        let wire = FakeWire(), first = shell(wire, pause: .milliseconds(20))
        first.open(chat)
        first.resume()
        try await until("tried again") { cleared.count > 2 }
        let none = await wire.opened
        XCTAssertTrue(none.isEmpty, "a chat was opened beside the old mounts")
        XCTAssertNotEqual(first.state, .live)
        clearing = nil
        try await until("opened") { await wire.opened.count == 1 }
        let once = cleared.count
        first.close()
        first.resume()
        try await until("opened again") { await wire.opened.count == 2 }
        XCTAssertEqual(cleared.count, once) // it knows its mounts now
        first.close()

        let next = shell(wire)
        next.resume()
        try await until("live") { next.state == .live }
        XCTAssertEqual(cleared.count, once + 1)
    }

    func testWhatAnEarlierConnectionBringsIsDropped() async throws {
        let first = FakeWire(holding: true), second = FakeWire(holding: true), shell = shell(first, second)
        shell.resume()
        shell.open(chat)
        try await until("asked") { await !first.opened.isEmpty }
        shell.connect()
        try await until("asked again") { await !second.opened.isEmpty }
        await first.release()
        await calls[0].onEnd(LinkEnd(.lost("")))
        await calls[0].onFrame(deleted(chat))
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertNil(shell.view(of: chat))
        XCTAssertEqual(shell.state, .live)
        XCTAssertNotNil(library.pass(for: chat))
        await second.release()
        try await until("shown") { shell.view(of: chat) != nil }
    }

    func testItTriesAgainByItselfUnlessThePersonIsNeeded() async throws {
        let wire = FakeWire(), shell = shell(wire, pause: .milliseconds(20))
        shell.resume()
        try await until("live") { shell.state == .live }
        await calls[0].onEnd(LinkEnd(.beanAway))
        XCTAssertEqual(shell.state, .ended(LinkEnd(.beanAway)))
        try await until("live again") { shell.state == .live }
        XCTAssertEqual(calls.count, 2)
        await calls[1].onEnd(LinkEnd(.keyRefused))
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(calls.count, 2)
        // Nor once the app is away.
        shell.connect()
        try await until("live") { shell.state == .live }
        await calls[2].onEnd(LinkEnd(.beanAway))
        shell.close()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(calls.count, 3)
    }

    func testKeptRowsShowWithoutAConnection() async throws {
        try await fill(chat)
        let shell = shell(FakeWire(holding: true))
        shell.resume()
        shell.open(chat)
        try await until("shown") { shell.view(of: chat) != nil }
        XCTAssertEqual(shell.view(of: chat), Sample.view(chat))
    }

    func testADeletedChatIsForgottenBeforeAnythingElse() async throws {
        for reason in ["private", "deleted"] {
            let wire = FakeWire(), shell = shell(wire)
            calls = []
            try await opened(shell)
            try await fill(other)
            await calls[0].onFrame(.roomDeleted(RoomDeleted(chatId: chat.wire, incarnation: "i", reason: reason)))
            XCTAssertFalse(isKept(chat))
            XCTAssertNil(shell.view(of: chat))
            XCTAssertNil(shell.pass(for: chat))
            await calls[0].onFrame(deleted(other)) // one that isn't open
            XCTAssertFalse(isKept(other))
            shell.close()
            store = MacStore(root: root) // as the app starts again
        }
    }

    /// The core deletes the row first and says it's private after; when it can't delete it, the owner goes on with `saveError`.
    func testTheOwnerGoesOnSeeingAChatThatWentOffTheRecord() async throws {
        let shell = shell(FakeWire())
        try await opened(shell)
        let late = try XCTUnwrap(shell.pass(for: chat)), rows = shell.view(of: chat)?.rows
        await calls[0].onFrame(deleted(chat))
        XCTAssertFalse(isKept(chat))
        XCTAssertEqual(shell.view(of: chat)?.rows, rows)
        guard case .object(var meta) = Sample.incognito else { return }
        meta["saveError"] = .string("Couldn't delete the saved copy of this chat")
        let delta = try JSON.object([
            "chatId": .string(chat.wire), "incarnation": .string("i"), "rev": .int(2), "ops": .array([.object(["op": .string("meta"), "meta": .object(meta)])]),
        ]).decode(RoomPush.self)
        await calls[0].onFrame(.room(delta))
        XCTAssertEqual(shell.view(of: chat)?.meta, .object(meta))
        XCTAssertEqual(shell.view(of: chat)?.rows, rows)
        try await late.library.save(Sample.view(chat), late.pass)
        try await late.library.save(draft: "secret", late.pass)
        try await Task.sleep(for: .milliseconds(1200)) // past the next save
        XCTAssertFalse(isKept(chat))
    }

    func testAChatOffTheRecordNeverReachesTheDisk() async throws {
        for meta in [Sample.incognito, Sample.sticky] {
            let shell = shell(FakeWire(meta: meta)), chat = UUID()
            calls = []
            shell.resume()
            shell.open(chat)
            try await until("shown") { shell.view(of: chat) != nil }
            XCTAssertNil(shell.pass(for: chat))
            try await Task.sleep(for: .milliseconds(100))
            XCTAssertFalse(isKept(chat))
            shell.close()
        }
        let shell = shell(FakeWire())
        shell.keepNothing(of: other) // one that starts so, before the core knows it
        XCTAssertNil(shell.pass(for: other))
    }

    func testOnlyAWholeListForgetsWhatIsMissing() async throws {
        let gone = UUID(), new = UUID()
        try await fill(chat, gone, homeChat)
        let pass = try XCTUnwrap(library.pass(for: new))
        try await library.save(draft: "the first words of a new chat", pass)

        let failing = shell(FakeWire(listing: .fails))
        failing.resume()
        try await until("live") { failing.state == .live }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertTrue([chat, gone, homeChat, new].allSatisfy(isKept))
        failing.close()

        calls = []
        let whole = shell(FakeWire(listing: .chats([chat])))
        whole.resume()
        try await until("forgotten") { !isKept(gone) }
        XCTAssertTrue([chat, homeChat, new].allSatisfy(isKept))
    }

    func testAnOpenChatTheCoreDoesNotHaveAnyMoreIsForgotten() async throws {
        try await fill(chat)
        let shell = shell(FakeWire(missing: [chat]))
        shell.open(chat)
        try await until("shown") { shell.view(of: chat) != nil }
        shell.resume()
        try await until("forgotten") { !isKept(chat) }
        XCTAssertNil(shell.view(of: chat))
    }

    func testRemovingOrPairingAgainWipesTheMac() async throws {
        for remove in [false, true] {
            let shell = shell(FakeWire())
            calls = []
            try await opened(shell)
            let late = try XCTUnwrap(shell.pass(for: chat)), folder = library.folder(of: chat)
            if remove { try shell.remove(mac) } else { try shell.pairAgain(mac.id, fingerprint: "SHA256:new") }
            XCTAssertNil(shell.view(of: chat))
            try await late.library.save(Sample.view(chat), late.pass)
            try await Task.sleep(for: .milliseconds(100))
            XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path()))
            shell.close()
        }
    }

    func testADiscordThreadIsOnlyRead() async throws {
        let wire = FakeWire(), shell = shell(wire)
        try await opened(shell)
        try await until("current") { shell.isCurrent(chat) }
        let rows = DiscordThread.rows(try await shell.thread("123", from: chat))
        XCTAssertEqual(rows.map(\.kind), ["user", "reply", "reply", "status"])
        XCTAssertEqual(rows.map { $0.text("name") ?? $0.text("agent") }, ["Ann", "claude", nil, nil])
        XCTAssertEqual(Set(rows.map(\.id)).count, 4)
        do { _ = try await shell.thread("9", from: chat); XCTFail("not refused") } catch {
            XCTAssertEqual(DiscordThread.words(error, host: "One"), "That Discord thread can't be shown. Check that the Discord bot's owner is still you.")
        }
        let chats = await wire.opened.map(\.chat)
        XCTAssertEqual(chats, [chat], "no chat came of it")
    }

    // MARK: the list

    func testTheListFollowsItsEventsAlsoWhileItIsAskedFor() async throws {
        let wire = FakeWire(), shell = shell(wire), new = UUID()
        await wire.has(rows: [row(chat, "Old name"), row(other)], holdingList: true)
        shell.resume()
        try await until("asked") { await wire.asked.contains("list") }
        // All before the answer, which doesn't have them.
        for frame in [upsert(row(chat, "New name", at: 5)), deleted(other), upsert(row(new))] { await calls[0].onFrame(frame) }
        XCTAssertNil(shell.list.rows)
        await wire.release()
        try await until("listed") { shell.list.rows != nil }
        XCTAssertEqual(shell.list.rows?.map(\.id), [chat, new])
        XCTAssertEqual(shell.list[chat]?.title, "New name")
        await calls[0].onFrame(deleted(new))
        XCTAssertNil(shell.list[new])
        await wire.has(rows: [row(other)])
        await calls[0].onFrame(.event(kind: "threads", payload: .object(["kind": .string("refresh")])))
        try await until("asked again") { shell.list.rows?.map(\.id) == [other] }
        // What is known stays when there is no answer.
        shell.close()
        XCTAssertEqual(shell.list.rows?.map(\.id), [other])
    }

    func testAChatIsNewUntilItWasOnTheScreen() async throws {
        let wire = FakeWire(), shell = shell(wire), later = 60 * 24 * 365 * 20 // after the Mac was paired
        await wire.has(rows: [row(chat, at: later), row(other, at: -later)])
        try await opened(shell)
        try await until("read marks") { shell.list[chat].map(shell.isUnread) == true }
        XCTAssertEqual(shell.list[other].map(shell.isUnread), false, "it was there before this device")
        shell.look(at: chat, inFront: false)
        XCTAssertEqual(shell.list[chat].map(shell.isUnread), true)
        shell.look(at: chat, inFront: true)
        XCTAssertEqual(shell.list[chat].map(shell.isUnread), false)
        await calls[0].onFrame(upsert(row(chat, at: later + 1))) // read as it comes
        XCTAssertEqual(shell.list[chat].map(shell.isUnread), false)
        shell.look(at: nil, inFront: true)
        await calls[0].onFrame(upsert(row(chat, at: later + 2)))
        XCTAssertEqual(shell.list[chat].map(shell.isUnread), true)
        try await until("kept") { try await library.lastRead(chat) == WireRow.date(Sample.time(later + 1)) }
    }

    func testDeletingLetsGoOfTheOwnMountFirst() async throws {
        let wire = FakeWire(), shell = shell(wire)
        await wire.has(rows: [row(chat)], deletes: [.openOn(["a Mac"]), .running("Something is still running in that chat."), .deleted])
        try await opened(shell)
        try await until("current") { shell.isCurrent(chat) && shell.list.rows != nil }
        let mount = await wire.opened[0].mount
        let first = try await shell.delete(chat)
        XCTAssertEqual(first, .openOn(["a Mac"]))
        var asked = await wire.asked.filter { $0 != "list" }, released = await wire.released
        XCTAssertEqual(asked, ["release", "delete"])
        XCTAssertEqual(released, [mount])
        // Nothing is lost, and it is followed again.
        XCTAssertNotNil(shell.view(of: chat))
        try await until("open again") { shell.isCurrent(chat) }
        let second = try await shell.delete(chat, force: true)
        XCTAssertEqual(second, .running("Something is still running in that chat."))
        XCTAssertNotNil(shell.view(of: chat))
        XCTAssertTrue(isKept(chat))
        XCTAssertNotNil(shell.list[chat])
        try await until("open again") { shell.isCurrent(chat) }
        let third = try await shell.delete(chat, force: true)
        XCTAssertEqual(third, .deleted)
        (asked, released) = (await wire.asked.filter { $0 != "list" }, await wire.released)
        XCTAssertEqual(asked, ["release", "delete", "release", "force", "release", "force"])
        XCTAssertEqual(Set(released).count, 3)
        XCTAssertNil(shell.view(of: chat))
        XCTAssertNil(shell.list[chat])
        XCTAssertFalse(isKept(chat))
        // One that fails takes nothing either.
        await wire.has(rows: [row(other)])
        do { _ = try await shell.delete(other); XCTFail("not refused") } catch {}
    }

    func testAChatThatWasLeftIsLetGoAndKept() async throws {
        let wire = FakeWire(), shell = shell(wire)
        try await opened(shell)
        try await until("current") { shell.isCurrent(chat) }
        let mount = await wire.opened[0].mount
        shell.leave(chat)
        XCTAssertNil(shell.view(of: chat))
        try await until("let go") { await wire.released == [mount] }
        XCTAssertTrue(isKept(chat))
        // Without a connection, with the next one.
        shell.open(chat)
        try await until("current") { shell.isCurrent(chat) }
        shell.close()
        shell.leave(chat)
        shell.resume()
        try await until("let go") { await wire.released.count == 2 }
        // Home, and one off the record, go on.
        let secret = self.shell(FakeWire(meta: Sample.incognito))
        calls = []
        secret.resume()
        secret.open(other)
        try await until("shown") { secret.view(of: other) != nil }
        secret.leave(other)
        XCTAssertNotNil(secret.view(of: other))
    }

    func testAPrivateChatIsListedFromMemory() async throws {
        let two = Mac(name: "Two", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:two")
        let shell = shell(FakeWire(meta: Sample.incognito))
        try store.add(two)
        try store.select(mac.id)
        shell.resume()
        shell.open(chat)
        try await until("shown") { shell.isCurrent(chat) }
        XCTAssertEqual(shell.privateChats().map(\.words), ["Private chat · still open"])
        try shell.select(two.id)
        XCTAssertEqual(shell.privateChats().map(\.words), ["Private chat on One · ends in about 30 min unless you go back"])
        XCTAssertEqual(shell.privateChats(at: .now + .seconds(28.5 * 60)).map(\.words), ["Private chat on One · ends in about 2 min unless you go back"])
        XCTAssertTrue(shell.privateChats(at: .now + .seconds(31 * 60)).isEmpty)
        // And the way back to it.
        let navigator = Navigator()
        try navigator.open(shell.privateChats()[0], in: shell)
        XCTAssertEqual(store.selected?.id, mac.id)
        navigator.moved()
        XCTAssertEqual(navigator.chat, chat)
    }

    func testADiscordThreadOpensAsAChatOnce() async throws {
        let wire = FakeWire(), shell = shell(wire)
        await wire.has(threads: [thread("live"), thread("plain", adoptable: false), thread("linked", bound: chat.wire)], adopted: OpenedChat(id: other.wire, title: "live"))
        shell.resume()
        try await until("asked") { !shell.synced.isEmpty }
        XCTAssertEqual(shell.synced.map(\.conversationId), ["live", "plain"])
        XCTAssertEqual(shell.synced.filter(\.opens).map(\.conversationId), ["live"])
        await wire.has(rows: [row(other, "live")], adopted: OpenedChat(id: other.wire, title: "live"))
        let opened = try await shell.adopt("live")
        XCTAssertEqual(opened, other)
        try await until("listed, which the core doesn't tell of") { shell.list[other] != nil }
        try await until("open") { shell.isCurrent(other) }
        var released = await wire.released
        XCTAssertTrue(released.isEmpty)
        // It is open already, or refused: no mount is left behind.
        _ = try await shell.adopt("live")
        await wire.has(threads: [], adopted: OpenedChat(missing: true))
        do { _ = try await shell.adopt("live"); XCTFail("not refused") } catch { XCTAssertTrue(error is Shell.ThreadGone) }
        try await until("let go") { await wire.released.count == 2 }
        released = await wire.released
        let mount = await wire.opened.last?.mount
        XCTAssertFalse(released.contains { $0 == mount })
    }

    func testHomeIsSeenByAPersonWhoIsAtItsEnd() async throws {
        let wire = FakeWire(), shell = shell(wire)
        await wire.has(rows: [], pending: 2)
        shell.resume()
        shell.open(homeChat)
        try await until("unread") { shell.isCurrent(homeChat) && shell.homeIsUnread }
        shell.homeShows(post: nil, of: mac.id)
        shell.look(at: homeChat, inFront: true)
        shell.look(at: nil, inFront: true)
        shell.homeShows(post: "p1", of: mac.id) // behind the list
        XCTAssertTrue(shell.homeIsUnread)
        shell.look(at: homeChat, inFront: true)
        try await until("seen") { !shell.homeIsUnread }
        shell.touched()
        shell.look(at: homeChat, inFront: false)
        shell.look(at: homeChat, inFront: true)
        let told = await wire.asked.filter { $0.hasPrefix("seen") }
        XCTAssertEqual(told, ["seen p1"])
    }
}
