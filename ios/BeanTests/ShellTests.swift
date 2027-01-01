import XCTest
@testable import Bean
@testable import BeanLink

/// The core, by script: each call waits until the test answers it.
actor FakeWire {
    struct Opened { let chat: UUID, mount: UUID, since: RoomCursor? }
    enum Listing { case chats([UUID]), fails }

    private let handshake: Handshake
    private var meta: JSON
    private var cards: [WireRow] = []
    private let listing: Listing
    private let missing: Set<UUID>
    private(set) var opened: [Opened] = []
    /// What `openRoom` waits for.
    private var held: [CheckedContinuation<Void, Never>] = []
    private var holding: Bool

    init(meta: JSON = Sample.saved, listing: Listing = .fails, missing: Set<UUID> = [], holding: Bool = false, app: Bool? = nil) {
        handshake = Handshake(contract: 11, core: "test", platform: "darwin", capabilities: [], app: app)
        self.meta = meta
        self.listing = listing
        self.missing = missing
        self.holding = holding
    }

    /// `attach` was called, and waits for `release` when `holdingAttach`.
    private(set) var isAttaching = false
    private var holdingAttach = false
    func holdAttach() { holdingAttach = true }
    func attach() async throws -> Handshake {
        isAttaching = true
        if holdingAttach { await withCheckedContinuation { held.append($0) } }
        return handshake
    }

    func openRoom(chatId: UUID, mountId: UUID, since: RoomCursor?, tailLimit: Int?) async throws -> (mountId: UUID, answer: RoomSubscribed) {
        opened.append(Opened(chat: chatId, mount: mountId, since: since))
        if holding { await withCheckedContinuation { held.append($0) } }
        if missing.contains(chatId) { throw Attachment.CallFailed(message: "That chat isn't here any more.") }
        return (mountId, .snapshot(Sample.snapshot(chatId, rev: 1, meta: meta, cards: cards, more: !older.isEmpty)))
    }

    func release() {
        (holding, previewing, listingHeld, staging, holdingAttach) = (false, false, false, false, false)
        for one in held { one.resume() }
        held = []
    }

    func roomLoadOlder(_ cursor: RoomCursor, before rowId: String, limit: Int) async throws -> RoomPage {
        asked.append("older")
        guard !older.isEmpty else { return .snapshotRequired(cursor) }
        let page = older.removeFirst()
        return .page(cursor, items: page, hasMoreBefore: !older.isEmpty, newestAtBefore: nil)
    }
    /// The pages above what a room opens with.
    private var older: [[WireRow]] = []
    func has(older: [[WireRow]]) { self.older = older }
    /// What was registered for notifications; `pushRefusal` = the core's words.
    private(set) var registered: [String] = []
    private var pushRefusal: String?
    func refusesPush(_ why: String?) { pushRefusal = why }
    func pushRegister(token: Data, mac: UUID) async throws {
        registered.append("\(String(decoding: token, as: UTF8.self)) \(mac)")
        if let pushRefusal { throw Attachment.CallFailed(message: pushRefusal) }
    }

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
    let clientId: Int? = 7
    /// What was sent, and what comes back; none left = admitted.
    private(set) var sent: [RoomSend] = []
    private var replies: [Result<RoomSendReply, Error>] = []
    private(set) var did: [String] = []
    private var refuses: String?
    func answers(_ replies: [Result<RoomSendReply, Error>] = [], refusing: String? = nil) { (self.replies, refuses) = (replies, refusing) }
    func roomSend(_ request: RoomSend) async throws -> RoomSendReply {
        sent.append(request)
        return try replies.isEmpty ? .admitted(RoomCursor(chatId: request.chatId.wire, incarnation: "i", rev: 1), .running) : replies.removeFirst().get()
    }
    private func done(_ what: String) -> RoomDone {
        did.append(what)
        return refuses.map { .refused($0) } ?? .done
    }
    func roomStop(chatId: UUID, _ what: RoomStop) async throws -> RoomDone { done("stop \(what)") }
    func roomQueue(chatId: UUID, id: String, _ what: RoomQueueDo) async throws -> RoomDone { done("\(what) \(id)") }
    func roomDocument(chatId: UUID, mountId: UUID, pin: (data: Data, filename: String)?) async throws -> RoomDocumentReply {
        did.append("pin \(pin?.filename ?? "nothing")")
        return refuses.map { .refused($0) } ?? .attached(pin.map { .init(id: "d1", name: $0.filename, size: $0.data.count) })
    }
    func roomIntent(_ intent: RoomIntent, at cursor: RoomCursor, clientMsgId: UUID) async throws -> RoomIntentReply {
        did.append("\(intent)")
        return try JSON.object(["chatId": .string(cursor.chatId), "incarnation": .string("i"), "rev": .int(cursor.rev), "accepted": .bool(refuses == nil), "reason": refuses.map(JSON.string) ?? .null]).decode(RoomIntentReply.self)
    }
    private var skillName = "Draft reply"
    private var skillTarget: String? = "chat"
    func hasSkill(_ name: String, target: String? = "chat") { (skillName, skillTarget) = (name, target) }
    func listSkills() async throws -> [SkillInfo] { [SkillInfo(name: skillName, description: "", enabled: true, target: skillTarget, body: "---\ntarget: chat\n---\n# Draft\n")] }
    /// What a room has below its messages, from its next opening on.
    func shows(_ cards: [WireRow], meta: JSON = Sample.saved) { (self.cards, self.meta) = (cards, meta) }
    private(set) var tapped: [RoomCard] = []
    private var taps: [Result<RoomCardReply, Error>] = []
    func taps(_ taps: [Result<RoomCardReply, Error>]) { self.taps = taps }
    func roomCard(_ request: RoomCard) async throws -> RoomCardReply {
        tapped.append(request)
        return try taps.isEmpty ? .accepted(RoomCursor(chatId: request.chatId.wire, incarnation: "i", rev: 1)) : taps.removeFirst().get()
    }
    func listNotes(includeArchived: Bool) async throws -> [Note] {
        did.append("notes \(includeArchived)")
        let answer = notes
        if holdingNotes {
            holdingNotes = false
            await withCheckedContinuation { held.append($0) }
        }
        return answer
    }
    /// The core's notes, and what goes wrong: `losing` = the next save is done and its answer never comes; `holding` = the next list waits for `release`.
    private(set) var notes: [Note] = []
    private(set) var drafts: [NoteDraft] = []
    private var losing = false, holdingNotes = false, noteImages: [String: String] = [:], imageProblem: String?
    func has(notes: [Note], losing: Bool = false, holding: Bool = false) { (self.notes, self.losing, holdingNotes) = (notes, losing, holding) }
    func has(noteImages: [String: String], problem: String? = nil) { (self.noteImages, imageProblem) = (noteImages, problem) }
    func saveNote(_ draft: NoteDraft) async throws -> String {
        drafts.append(draft)
        let slug = draft.slug ?? "new-\(drafts.count)"
        if let asked = draft.slug {
            guard let at = notes.firstIndex(where: { $0.slug == asked }) else { throw Attachment.CallFailed(message: "note \(asked) does not exist") }
            if notes[at].archivedAt != nil { throw Attachment.CallFailed(message: "note \(asked) is archived") }
            if notes[at].version != draft.expectedVersion { throw Attachment.CallFailed(message: "note \(asked) changed since Bean read it") }
            (notes[at].title, notes[at].body, notes[at].version) = (draft.title, draft.body, notes[at].version + 1)
        } else { notes.append(Sample.note(slug, title: draft.title, draft.body)) }
        if losing {
            losing = false
            throw LinkEnd(.lost(""))
        }
        return slug
    }
    func archiveNote(slug: String) async throws { if let at = notes.firstIndex(where: { $0.slug == slug }) { notes[at].archivedAt = Sample.time(9) } }
    func starNote(slug: String, _ starred: Bool) async throws { if let at = notes.firstIndex(where: { $0.slug == slug }) { notes[at].starred = starred } }
    func noteImage(id: String) async throws -> String? {
        did.append("image \(id)")
        return noteImages[id]
    }
    func saveNoteImage(_ bytes: Data) async throws -> String {
        if let imageProblem { throw Attachment.CallFailed(message: imageProblem) }
        return Sample.image
    }
    private var sprouts: [Sprout] = [], states: [String: SproutState] = [:], admission = SproutAdmission(started: true)
    func has(sprouts: [Sprout], states: [String: SproutState], admission: SproutAdmission = SproutAdmission(started: true)) { (self.sprouts, self.states, self.admission) = (sprouts, states, admission) }
    func routinesList() async throws -> [Sprout] { sprouts }
    func routinesState() async throws -> [String: SproutState] { states }
    func routinesRunNow(_ name: String, force: Bool) async throws -> SproutAdmission {
        did.append("run \(name) \(force)")
        return admission
    }
    func routineStop(_ name: String, run id: String?) async throws { did.append("stop \(name)") }
    func routinesAttempts(runId: String) async throws -> [StepAttempt] { [] }
    func translate(_ text: String) async throws -> String { "In English: \(text)" }
    private(set) var toAgents: [RoomAgentSend] = [], legs: [RoomLegRetry] = [], images: [RoomStageImage] = [], lived: [RoomLiveDo] = []
    private var agentReplies: [Result<RoomAgentSendReply, Error>] = [], imageReplies: [RoomStageImageReply] = [], staging = false
    func answers(agents: [Result<RoomAgentSendReply, Error>] = [], images: [RoomStageImageReply] = [], holdingImages: Bool = false) { (agentReplies, imageReplies, staging) = (agents, images, holdingImages) }
    func roomAgentSend(_ request: RoomAgentSend) async throws -> RoomAgentSendReply {
        toAgents.append(request)
        return try agentReplies.isEmpty ? .sent(RoomCursor(chatId: request.chatId.wire, incarnation: "i", rev: 1), legs: []) : agentReplies.removeFirst().get()
    }
    func roomAgentSend(retry: RoomLegRetry) async throws -> RoomAgentSendReply {
        legs.append(retry)
        return try agentReplies.isEmpty ? .sent(RoomCursor(chatId: retry.chatId.wire, incarnation: "i", rev: 1), legs: []) : agentReplies.removeFirst().get()
    }
    func roomStageImage(_ request: RoomStageImage) async throws -> RoomStageImageReply {
        images.append(request)
        if staging { await withCheckedContinuation { held.append($0) } }
        if !imageReplies.isEmpty { return imageReplies.removeFirst() }
        if case .stage(_, let least, _) = request.what { return .staged(id: "image \(images.count)", label: least ?? 1) }
        return .dropped
    }
    func roomLive(_ what: RoomLiveDo, chatId: UUID, incarnation: String, mountId: UUID, clientMsgId: UUID) async throws -> RoomDone {
        lived.append(what)
        return refuses.map { .refused($0) } ?? .done
    }
    private(set) var planned: [RoomPlanDo] = []
    private var planReplies: [Result<RoomDone, Error>] = [], progress: PlanProgress?
    func hasPlan(_ plans: [Result<RoomDone, Error>] = [], progress: PlanProgress? = nil) { (planReplies, self.progress) = (plans, progress) }
    func roomPlan(_ what: RoomPlanDo, chatId: UUID, incarnation: String, mountId: UUID, clientMsgId: UUID) async throws -> RoomDone {
        guard incarnation == "i", opened.contains(where: { $0.mount == mountId }) else { throw Attachment.CallFailed(message: "another room") }
        planned.append(what)
        return try planReplies.isEmpty ? .done : planReplies.removeFirst().get()
    }
    func planProgress(of chat: UUID) async throws -> PlanProgress? { progress }
    func listProjects() async throws -> [ProjectInfo] { [ProjectInfo(name: "demo", path: "/demo")] }
    func availableClis() async throws -> [String] { ["claude", "codex"] }
    func availableModels() async throws -> [ModelInfo] { [] }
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

// Not in its first line: compiled beside some other files, Swift 6 then takes `nonisolated` from the protocol onto the actor, and refuses it.
extension FakeWire: Wire {}

final class Count: @unchecked Sendable {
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

    // MARK: what the person says

    private func live(_ shell: Shell) async throws {
        shell.resume()
        try await until("live") { shell.state == .live }
    }
    private func admitted(_ state: RoomSendReply.State = .running) -> Result<RoomSendReply, Error> { .success(.admitted(RoomCursor(chatId: chat.wire, incarnation: "i", rev: 1), state)) }

    func testADraftIsThereAgainAndCanBeWrittenWithoutAConnection() async throws {
        let first = shell(FakeWire())
        try await opened(first)
        first.close()
        first.talk(in: chat).text = "not yet"
        XCTAssertNotNil(first.blocked(chat))
        first.send(in: chat)
        XCTAssertEqual(first.talk(in: chat).text, "not yet")
        try await until("kept") { try await library.draft(of: chat) == "not yet" }
        calls = []
        store = MacStore(root: root)
        let wire = FakeWire(), next = shell(wire)
        try await opened(next)
        try await until("read") { next.talk(in: chat).text == "not yet" }
        try await until("current") { next.blocked(chat) == nil }
        next.send(in: chat)
        try await until("sent") { await wire.sent.count == 1 }
        let send = await wire.sent[0]
        XCTAssertEqual(send.message, "not yet")
        XCTAssertNil(send.create)
        try await until("gone") { try await library.draft(of: chat) == nil }
    }

    func testADraftIsKeptThoughTheMacWasNeverThere() async throws {
        let pass = try XCTUnwrap(library.pass(for: chat))
        try await library.save(Sample.view(chat), pass)
        let shell = shell(FakeWire())
        shell.open(chat)
        let talk = shell.talk(in: chat) // before its rows are read
        talk.text = "offline"
        try await until("kept") { try await library.draft(of: chat) == "offline" }
    }

    func testAMessageTheCoreRefusesComesBack() async throws {
        let wire = FakeWire(), shell = shell(wire)
        try await opened(shell)
        try await until("current") { shell.blocked(chat) == nil }
        await wire.answers([.success(.refused("No.", actedBy: nil))])
        let talk = shell.talk(in: chat), quote = RoomQuote(id: "r0", from: "user", text: "words 0")
        (talk.text, talk.quote, talk.photos) = ("Look", quote, [Photo(image: ImageData(data: Data([1]), mimeType: "image/jpeg"))])
        shell.send(in: chat)
        XCTAssertTrue(talk.isEmpty)
        talk.text = "and more"
        try await until("back") { talk.problem == "Not sent: No." }
        XCTAssertEqual(talk.text, "Look\n\nand more")
        XCTAssertEqual(talk.photos.count, 1)
        XCTAssertEqual(talk.quote, quote)
        XCTAssertTrue(talk.sent.isEmpty)
        // Four large ones never leave.
        talk.photos = (0..<4).map { _ in Photo(image: ImageData(data: Data(count: 3_200_000), mimeType: "image/jpeg")) }
        shell.send(in: chat)
        try await until("too large") { talk.problem == "Not sent: \(Photos.tooLarge)" }
        XCTAssertEqual(talk.photos.count, 4)
        let sent = await wire.sent.count
        XCTAssertEqual(sent, 1)
    }

    /// The same request under the same id, as the core may have had it.
    func testALostAnswerIsCheckedAndNeverCalledNotSent() async throws {
        let first = FakeWire(), second = FakeWire(holding: true), shell = shell(first, second, pause: .milliseconds(10))
        try await opened(shell)
        try await until("current") { shell.blocked(chat) == nil }
        await first.answers([.failure(LinkEnd(.lost("")))])
        let talk = shell.talk(in: chat)
        talk.text = "Hello"
        shell.send(in: chat)
        try await until("sent") { await first.sent.count == 1 }
        try await until("checking") { talk.sent.first.map { talk.isChecking($0.id) } == true }
        await calls[0].onEnd(LinkEnd(.lost("")))
        try await until("asked again") { await !second.opened.isEmpty }
        XCTAssertTrue(talk.isChecking(talk.sent[0].id))
        XCTAssertNil(talk.problem)
        await second.release()
        try await until("sent again") { await second.sent.count == 1 }
        let sent = await (first.sent[0], second.sent[0])
        XCTAssertEqual(sent.0, sent.1)
        try await until("taken") { talk.sent.isEmpty }
        XCTAssertEqual(talk.text, "")
    }

    func testANewChatOpensOnceItsFirstMessageIsThere() async throws {
        let wire = FakeWire(), shell = shell(wire)
        try await live(shell)
        shell.askSkills()
        try await until("skills") { !shell.skills.isEmpty }
        let talk = shell.talk(in: chat)
        talk.text = "/draft-reply thanks"
        shell.send(in: chat)
        try await until("opened") { shell.view(of: chat) != nil }
        let send = await wire.sent[0]
        XCTAssertEqual(send.create, RoomCreate())
        XCTAssertEqual(send.source, .skill)
        XCTAssertEqual(send.message, "# Draft\n\n## Task\nthanks")
        let mount = await wire.opened[0].mount
        XCTAssertEqual(mount, send.mountId)
        talk.text = "next"
        try await until("kept") { try await library.draft(of: chat) == "next" }
    }

    func testADocumentTakenOffIsNotSentAgain() async throws {
        guard case .object(var meta) = Sample.saved else { return }
        meta["document"] = .object(["id": .string("d1"), "name": .string("a.pdf"), "size": .int(5)])
        let wire = FakeWire(meta: .object(meta)), shell = shell(wire)
        try await live(shell)
        try await shell.pin((Data("%PDF-".utf8), "a.pdf"), for: shell.talk(in: chat))
        let talk = shell.talk(in: chat)
        talk.text = "first"
        shell.send(in: chat)
        try await until("opened") { shell.blocked(chat) == nil && shell.view(of: chat) != nil }
        XCTAssertEqual(shell.document(in: chat)?.id, "d1")
        try await shell.pin(nil, for: shell.talk(in: chat))
        await calls[0].onFrame(.room(try JSON.object([
            "chatId": .string(chat.wire), "incarnation": .string("i"), "rev": .int(2), "ops": .array([.object(["op": .string("meta"), "meta": Sample.saved])]),
        ]).decode(RoomPush.self)))
        XCTAssertNil(shell.document(in: chat))
        talk.text = "second"
        shell.send(in: chat)
        try await until("sent") { await wire.sent.count == 2 }
        let documents = await wire.sent.map(\.documentId)
        XCTAssertEqual(documents, ["d1", nil])
    }

    /// Home has the same id on every Mac.
    func testADocumentNeverGoesToAnotherMacOrAnEndedChat() async throws {
        let two = Mac(name: "Two", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:two"), first = FakeWire(), second = FakeWire(), shell = shell(first, second)
        try store.add(two)
        try store.select(mac.id)
        try await live(shell)
        let talk = shell.talk(in: homeChat), file = (data: Data("%PDF-".utf8), filename: "a.pdf") // it is being read
        try shell.select(two.id)
        try await until("the other one") { shell.state == .live }
        _ = shell.talk(in: homeChat)
        do { try await shell.pin(file, for: talk); XCTFail("not refused") } catch { XCTAssertTrue(error is Shell.Refused) }
        shell.startPrivate(chat)
        let over = shell.talk(in: chat)
        shell.end(chat)
        do { try await shell.pin(file, for: over); XCTFail("not refused") } catch { XCTAssertTrue(error is Shell.Refused) }
        let did = await first.did + second.did
        XCTAssertEqual(did, [])
    }

    func testAPrivateChatThatIsLeftBeforeItsRowsAreHereStays() async throws {
        let wire = FakeWire(meta: Sample.incognito, holding: true), shell = shell(wire)
        try await live(shell)
        shell.startPrivate(chat)
        let talk = shell.talk(in: chat)
        talk.text = "secret"
        shell.send(in: chat)
        try await until("taken") { await wire.opened.contains { $0.chat == chat } && talk.start == nil }
        XCTAssertNil(shell.view(of: chat))
        shell.leave(chat)
        await wire.release()
        try await until("shown") { shell.view(of: chat) != nil }
        let released = await wire.released
        XCTAssertTrue(released.isEmpty)
    }

    func testAMacHasOnePrivateChat() async throws {
        let shell = shell(FakeWire(meta: Sample.incognito)), navigator = Navigator()
        try await live(shell)
        navigator.newPrivateChat(in: shell)
        let first = navigator.chat
        XCTAssertNil(shell.privateChat()) // nothing is written yet
        shell.talk(in: first).text = "secret"
        XCTAssertEqual(shell.privateChat(besides: chat), first)
        shell.send(in: first)
        try await until("opened") { shell.view(of: first) != nil }
        navigator.started(first)
        navigator.open(homeChat)
        navigator.newPrivateChat(in: shell)
        XCTAssertEqual(navigator.chat, first)
        XCTAssertNil(navigator.blank)
        XCTAssertEqual(shell.privateChat(besides: chat), first)
        XCTAssertNil(shell.privateChat(besides: first))
        // One that has ended is in nobody's way.
        await calls[0].onFrame(.roomDeleted(RoomDeleted(chatId: first.wire, incarnation: "i", reason: "deleted")))
        XCTAssertNil(shell.privateChat())
        navigator.newPrivateChat(in: shell)
        XCTAssertNotEqual(navigator.chat, first)
        XCTAssertEqual(navigator.blank, navigator.chat)
    }

    /// The core may have had it, answered, and forgotten it as it stopped: nobody asks Bean twice but the person.
    func testThePrivateFirstMessageNeverGoesAgainByItself() async throws {
        let first = FakeWire(meta: Sample.incognito), second = FakeWire(meta: Sample.incognito, missing: [chat]), shell = shell(first, second, pause: .milliseconds(10))
        try await live(shell)
        shell.startPrivate(chat)
        XCTAssertTrue(shell.isPrivate(chat))
        await first.answers([.failure(LinkEnd(.lost("")))])
        let talk = shell.talk(in: chat)
        talk.text = "secret"
        shell.send(in: chat)
        try await until("sent") { await first.sent.count == 1 }
        let create = await first.sent[0].create
        XCTAssertEqual(create, RoomCreate(incognito: true))
        await calls[0].onEnd(LinkEnd(.lost("")))
        try await until("back") { talk.problem == "Not sent: the connection was lost." }
        XCTAssertEqual(talk.text, "secret")
        try await Task.sleep(for: .milliseconds(500))
        let again = await second.sent
        XCTAssertTrue(again.isEmpty)
        XCTAssertNil(shell.gone(chat))
        XCTAssertFalse(isKept(chat))
    }

    func testAPrivateChatStaysOnTheScreenWhenTheCoreLetsItGo() async throws {
        for meta in [Sample.incognito, Sample.sticky] {
            let wire = FakeWire(meta: meta), shell = shell(wire), chat = UUID()
            calls = []
            shell.resume()
            shell.open(chat)
            try await until("current") { shell.blocked(chat) == nil }
            shell.talk(in: chat).text = "secret"
            let rows = shell.view(of: chat)?.rows
            await calls[0].onFrame(.roomDeleted(RoomDeleted(chatId: chat.wire, incarnation: "i", reason: "deleted")))
            XCTAssertTrue(shell.hasEnded(chat))
            XCTAssertNil(shell.gone(chat))
            XCTAssertEqual(shell.view(of: chat)?.rows, rows)
            XCTAssertEqual(shell.blocked(chat), "This private chat has ended.")
            XCTAssertEqual(shell.privateChats().map(\.words), ["This private chat has ended."])
            try await Task.sleep(for: .milliseconds(500))
            XCTAssertFalse(isKept(chat))
            shell.leave(chat)
            XCTAssertNil(shell.view(of: chat))
            let released = await wire.released
            XCTAssertTrue(released.isEmpty)
            shell.close()
        }
    }

    func testEndingAPrivateChatLetsGoOfItsMountAlsoLater() async throws {
        let first = FakeWire(meta: Sample.incognito), second = FakeWire(), shell = shell(first, second)
        shell.resume()
        for chat in [chat, other] { shell.open(chat) }
        try await until("current") { shell.blocked(chat) == nil && shell.blocked(other) == nil }
        let mounts = await Dictionary(uniqueKeysWithValues: first.opened.map { ($0.chat, $0.mount) })
        shell.leave(chat) // another one is looked at: it stays
        XCTAssertNotNil(shell.view(of: chat))
        XCTAssertTrue(shell.end(chat))
        XCTAssertNil(shell.view(of: chat))
        try await until("let go") { await first.released == [mounts[chat]!] }
        shell.close()
        XCTAssertFalse(shell.end(other))
        shell.resume()
        try await until("let go later") { await second.released == [mounts[other]!] }
        let opened = await second.opened
        XCTAssertTrue(opened.isEmpty)
    }

    func testWhatIsDoneInAChat() async throws {
        let wire = FakeWire(), shell = shell(wire)
        try await opened(shell)
        try await until("current") { shell.blocked(chat) == nil }
        try await shell.stop(.turn("t1"), in: chat)
        try await shell.queued("u1", .cancel, in: chat)
        try await shell.queued("u1", .resend, in: chat)
        try await shell.intend(.memoryUndo(rowId: "m1"), in: chat)
        try await shell.intend(.forgotUndo(rowId: "f1"), in: chat)
        try await shell.pin((Data("%PDF-".utf8), "a.pdf"), for: shell.talk(in: chat))
        try await shell.pin(nil, for: shell.talk(in: chat))
        let did = await wire.did
        XCTAssertEqual(did, ["stop turn(\"t1\")", "cancel u1", "resend u1", "memoryUndo(rowId: \"m1\")", "forgotUndo(rowId: \"f1\")", "pin a.pdf", "pin nothing"])
        await wire.answers(refusing: "Already started.")
        do { try await shell.queued("u1", .cancel, in: chat); XCTFail("not refused") } catch { XCTAssertEqual(error.localizedDescription, "Already started.") }
        do { try await shell.intend(.retrySave, in: chat); XCTFail("not refused") } catch { XCTAssertEqual(error.localizedDescription, "Already started.") }

        await wire.answers()
        shell.tryAgain(WireRow(id: "s1", kind: "status", [:]), turn: WireRow(id: "u1", kind: "user", ["text": .string("Hi"), "display": .string("Hi there")]), in: chat)
        try await until("tried again") { await wire.sent.count == 1 }
        let send = await wire.sent[0]
        XCTAssertEqual([send.retryRowId, send.message, send.display], ["s1", "Hi", "Hi there"])
    }

    func testATranslationIsKeptNowhere() async throws {
        let shell = shell(FakeWire())
        try await opened(shell)
        try await until("current") { shell.blocked(chat) == nil }
        let acts = RowActs(shell: shell, chat: chat), row = WireRow(id: "r1", kind: "reply", ["text": .string("Hallo")])
        acts.translate(row, "Hallo")
        try await until("translated") { acts.translations["r1"] == .done("In English: Hallo", of: "Hallo") }
        try await Task.sleep(for: .milliseconds(1200)) // past the next save
        let files = try FileManager.default.subpathsOfDirectory(atPath: root.path()).map { root.appending(path: $0) }.filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }
        XCTAssertFalse(files.isEmpty)
        for file in files {
            XCTAssertNil(try Data(contentsOf: file).range(of: Data("In English".utf8)), file.lastPathComponent)
        }
        shell.close()
        acts.translate(row, "Hallo")
        try await until("offline") { acts.problems["r1"] == "Offline — reconnect to translate." }
        XCTAssertEqual(RowActs.untranslated(Shell.Refused(why: "At most 20,000 characters")), "Too long to translate (20,000 character limit).")
    }

    func testAPushForAnUnknownMountIsIgnored() async throws {
        let first = FakeWire(), second = FakeWire(), shell = shell(first, second)
        try await opened(shell)
        await calls[0].onFrame(.push(mountId: UUID().wire, seq: 9, kind: "x", payload: nil))
        shell.connect()
        try await until("live again") { calls.count == 2 }
        XCTAssertEqual(calls[1].acks, [:])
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

    /// The core hangs up on a request that comes before the handshake.
    func testTheListIsNotAskedForBeforeTheConnectionIsLive() async throws {
        let wire = FakeWire(), shell = shell(wire)
        await wire.has(rows: [row(chat)])
        await wire.holdAttach()
        shell.resume()
        try await until("attaching") { await wire.isAttaching }
        shell.refreshList()
        try await Task.sleep(for: .milliseconds(200))
        let early = await wire.asked
        XCTAssertEqual(early, [])
        XCTAssertEqual(shell.state, .connecting)
        XCTAssertFalse(shell.listFailed)
        await wire.release()
        try await until("listed") { shell.list.rows?.map(\.id) == [chat] }
        XCTAssertEqual(shell.state, .live)
        await wire.has(rows: [row(other)])
        shell.refreshList()
        try await until("asked again") { shell.list.rows?.map(\.id) == [other] }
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
        navigator.moved(to: mac.id)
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
