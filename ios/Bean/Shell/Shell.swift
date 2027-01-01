import BeanLink
import UIKit

extension DeviceKind {
    static let here: DeviceKind = UIDevice.current.userInterfaceIdiom == .pad ? .ipad : .ios
    var name: String { self == .ipad ? "iPad" : "iPhone" }
}

extension LinkEnd {
    init(_ error: Error) { self = error as? LinkEnd ?? LinkEnd(.lost(error.localizedDescription)) }
}

/// What the shell asks of an `Attachment`. A test answers in its place.
nonisolated protocol Wire: Sendable {
    func attach() async throws -> Handshake
    func openRoom(chatId: UUID, mountId: UUID, since: RoomCursor?, tailLimit: Int?) async throws -> (mountId: UUID, answer: RoomSubscribed)
    func roomLoadOlder(_ cursor: RoomCursor, before rowId: String, limit: Int) async throws -> RoomPage
    func chatAttach(mountId: UUID) async throws
    func chatRelease(mountId: UUID) async throws
    func chatThreadList() async throws -> [ChatListing]
    func chatThreadSearch(_ query: String) async throws -> [ChatHit]
    func chatThreadStar(id: UUID, _ starred: Bool) async throws -> String?
    func chatThreadRename(id: UUID, title: String) async throws -> String?
    func chatThreadDelete(id: UUID, force: Bool) async throws -> ChatDeleted
    func syncedChatList() async throws -> [SyncedChat]
    func chatAdopt(conversationId: String, mountId: UUID) async throws -> OpenedChat
    func homePending() async throws -> Int
    func homeMarkSeen(upTo postId: String) async throws -> Int
    func syncedChatGet(surface: String, conversationId: String, mountId: UUID) async throws -> [SyncedRow]
    func chatPreviewFile(_ path: String, mountId: UUID) async throws -> FilePreview
    func getPersona() async throws -> Persona
    func look(at attention: Attention?) async
    var clientId: Int? { get async }
    func roomSend(_ request: RoomSend) async throws -> RoomSendReply
    func roomStop(chatId: UUID, _ what: RoomStop) async throws -> RoomDone
    func roomQueue(chatId: UUID, id: String, _ what: RoomQueueDo) async throws -> RoomDone
    func roomDocument(chatId: UUID, mountId: UUID, pin: (data: Data, filename: String)?) async throws -> RoomDocumentReply
    func roomIntent(_ intent: RoomIntent, at cursor: RoomCursor, clientMsgId: UUID) async throws -> RoomIntentReply
    func listSkills() async throws -> [SkillInfo]
    func roomCard(_ request: RoomCard) async throws -> RoomCardReply
    func listNotes(includeArchived: Bool) async throws -> [Note]
    func translate(_ text: String) async throws -> String
    func roomAgentSend(_ request: RoomAgentSend) async throws -> RoomAgentSendReply
    func roomAgentSend(retry: RoomLegRetry) async throws -> RoomAgentSendReply
    func roomStageImage(_ request: RoomStageImage) async throws -> RoomStageImageReply
    func roomLive(_ what: RoomLiveDo, chatId: UUID, incarnation: String, mountId: UUID, clientMsgId: UUID) async throws -> RoomDone
    func roomPlan(_ what: RoomPlanDo, chatId: UUID, incarnation: String, mountId: UUID, clientMsgId: UUID) async throws -> RoomDone
    func planProgress(of chat: UUID) async throws -> PlanProgress?
    func listProjects() async throws -> [ProjectInfo]
    func availableClis() async throws -> [String]
    func availableModels() async throws -> [ModelInfo]
    func routinesList() async throws -> [Sprout]
    func routinesState() async throws -> [String: SproutState]
    func routinesRunNow(_ name: String, force: Bool) async throws -> SproutAdmission
    func routineStop(_ name: String, run id: String?) async throws
    func routinesAttempts(runId: String) async throws -> [StepAttempt]
    func saveNote(_ draft: NoteDraft) async throws -> String
    func archiveNote(slug: String) async throws
    func starNote(slug: String, _ starred: Bool) async throws
    func noteImage(id: String) async throws -> String?
    func saveNoteImage(_ bytes: Data) async throws -> String
    func pushRegister(token: Data, mac: UUID) async throws
}

extension Attachment: Wire {}

/// Home's chat, on every core. Until something in it is saved the core doesn't list it.
nonisolated let homeChat = UUID(uuidString: "4B33A5FB-DFBF-241C-BA3C-4B234DA5ABBF")!

/// The one connection this app has, to the selected Mac, and the chats open on it. Here is what is shown; the connection and the disk are actors of their own.
/// After each `await` it checks that the connection is still the one that was asked: what an earlier one brings is dropped.
@Observable
final class Shell {
    enum State: Equatable { case idle, connecting, live, ended(LinkEnd) }

    struct Dialed {
        let wire: any Wire
        let close: @Sendable () -> Void
    }

    struct Call {
        let mac: Mac, key: DeviceKey, shellId: UUID, acks: [String: Int]
        let onFrame: @Sendable (Frame) async -> Void
        let onEnd: @Sendable (LinkEnd) async -> Void
    }

    private struct Room {
        var replica: RoomReplica
        /// Its one mount, kept across connections.
        var mount = UUID()
        /// Another one = the mount was let go meanwhile, and what was asked for it is over.
        var stay = UUID()
        /// What it was last called.
        var title: String?
        /// What was kept of it is being read.
        var loading = false
        var saving = false, unsaved = false
        /// The last page above didn't come.
        var olderFailed = false
        /// Why the core didn't open it, on this connection.
        var refusal: String?
        /// The last of a chat off the record that is gone on the core: it stays until the person closes it.
        var ended: RoomReplica.View?

        var shown: RoomReplica.View? { replica.view ?? ended }
    }

    /// What there is of a Mac in memory, also while another one is selected.
    private struct Session {
        /// What an earlier run of the app left on its core is gone.
        var cleared = false
        /// The last push taken, per mount: what the next connection says it has.
        var acks: [String: Int] = [:]
        var rooms: [UUID: Room] = [:]
        /// What its Bean is called; nil = not heard yet.
        var bean: String?
        var list = ChatList()
        /// The connection the list is being asked for on, and whether something changed meanwhile that only another answer shows.
        var listing: Connection?, listAgain = false
        /// The last time it was asked for, it didn't come.
        var listFailed = false
        /// When each chat was last shown here, by the core's clock; nil = not read from the disk yet.
        var read: [UUID: Date]?
        /// How many posts in Home nobody has seen, on any device.
        var pending = 0
        /// The newest post on the screen, and the last one the core was told of.
        var homePost: String?, homeTold: String?
        var synced: [SyncedChat] = []
        var skills: [SkillInfo] = []
        /// What an agent can be started with; nil = not heard yet.
        var projects: [ProjectInfo]?, clis: [String]?
        var models: [ModelInfo] = []
        /// Mounts that were let go without a connection to say so on.
        var owed: [UUID] = []
        /// When its last connection ended; nil = there is one.
        var left: ContinuousClock.Instant?
    }

    /// The core's no, in its words.
    struct Refused: LocalizedError {
        let why: String
        /// The device that was first.
        var by: String?
        var errorDescription: String? { why }
    }

    struct ThreadGone: LocalizedError { var errorDescription: String? { "That thread isn't there any more." } }

    /// What there is above the rows held.
    enum Older { case start, more, loading, failed }

    let store: MacStore
    private(set) var state = State.idle
    /// From one Mac to another, until the other one is there or says why not.
    private(set) var switching = false
    private(set) var key: DeviceKey?
    private(set) var keyProblem: String?

    private var sessions: [UUID: Session] = [:]
    private var dialed: Dialed?
    private var attaching: Task<Void, Never>?
    /// The Mac it is attached to, which may not be the selected one any more as it is closed.
    private var connected: UUID?
    /// One more with each connection, and with each end of one: what an earlier one still says is not heard.
    private var attempt = 0
    /// Tries that failed since the last that worked.
    private var failures = 0
    private var retry: Task<Void, Never>?
    /// The Mac being removed, which nothing connects to meanwhile.
    private var leaving: UUID?
    private var gaze = Gaze()
    /// What is said in each chat, by Mac. Not in `sessions`, or every letter would draw the whole chat again.
    @ObservationIgnored private var talks: [UUID: [UUID: Talk]] = [:]
    /// The Sprouts and Notes of each Mac.
    @ObservationIgnored private var desks: [UUID: Desk] = [:]
    /// Who this device is to the core on this connection (`OutboxReconciler`).
    private var client = 0
    /// The core on this connection is Bean's Mac app.
    private var isApp = false
    /// Where Apple finds this app; nil = not said yet, or the person wants no notifications.
    @ObservationIgnored private var token: Data?
    /// The Macs that send this device none, and why. In memory: each says so again when it is connected.
    private(set) var pushTroubles: [UUID: PushTrouble] = [:]
    @ObservationIgnored var onAttached: () -> Void = {}
    /// The token each Mac answered to, and the ones not selected that are being told.
    @ObservationIgnored private var told: [UUID: Data] = [:]
    @ObservationIgnored private var telling: [UUID: Task<Void, Never>] = [:]
    private let dial: @MainActor (Call) -> Dialed
    private let clear: @MainActor (Call) async throws -> Void
    private let pause: (Int) -> Duration

    init(store: MacStore, dial: @escaping @MainActor (Call) -> Dialed = Shell.ssh, clear: @escaping @MainActor (Call) async throws -> Void = Shell.detachLeftovers,
         pause: @escaping (Int) -> Duration = { .seconds(min(15, 1 << min($0, 4))) }) {
        self.store = store
        self.dial = dial
        self.clear = clear
        self.pause = pause
    }

    /// What this app can show of what a core may send (`SHELL_FEATURES`).
    nonisolated static let features = ["routineDrafts", "coordinationCards", "sproutRunOnce", "noteLink"]

    private static func ssh(_ call: Call) -> Dialed {
        let link = SSHLink(target: call.mac.target, key: call.key)
        return Dialed(wire: Attachment(link: link, shellId: call.shellId, device: .here, features: features, acks: call.acks, onFrame: call.onFrame, onEnd: call.onEnd)) { link.close() }
    }

    private static func detachLeftovers(_ call: Call) async throws {
        try await Attachment.detachLeftovers(over: SSHLink(target: call.mac.target, key: call.key), shellId: call.shellId, device: .here)
    }

    /// The app is in front.
    func resume() {
        if state == .idle { gaze.input = .now } // somebody opened it
        // Again each time it comes to the front: before the first unlock the Keychain refuses.
        if key == nil { do { (key, keyProblem) = (try KeyStore().load(), nil) } catch { keyProblem = error.localizedDescription } }
        if store.problem != nil { store.load() }
        // What a locked device couldn't do.
        for mac in store.macs {
            let library = store.library(of: mac.id)
            Task { await library.catchUp() }
        }
        if let mac = store.selected?.id { 
            for chat in sessions[mac, default: Session()].rooms.keys {
                load(chat, of: mac)
                read(chat, of: mac)
            }
        }
        if state == .idle { connect() }
    }

    /// Hangs up; the core keeps this device's chats for a while, and its notifications.
    func close() {
        for mac in telling.keys { stopTelling(mac) } // what isn't done goes on with the next connection
        hangUp()
        failures = 0
        state = .idle
        switching = false
    }

    func connect() {
        close()
        guard store.selected != nil, store.selected?.id != leaving, key != nil else { return }
        state = .connecting
        call()
    }

    private func hangUp() {
        attempt += 1
        if let connected { sessions[connected]?.left = .now }
        connected = nil
        retry?.cancel()
        attaching?.cancel()
        dialed?.close()
        dialed = nil
        for (mac, talks) in talks {
            for talk in talks.values {
                talk.disconnected()
                if talk.start != nil { follow(talk, of: mac) } // the next one says whether it is there
            }
        }
        for mac in sessions.keys {
            for chat in sessions[mac]!.rooms.keys {
                sessions[mac]!.rooms[chat]!.replica.disconnected()
                sessions[mac]!.rooms[chat]!.refusal = nil
            }
        }
    }

    private func call() {
        hangUp()
        guard let mac = store.selected, let key else { return }
        let mine = Connection(macId: mac.id, generation: attempt)
        let call = Call(
            mac: mac, key: key, shellId: store.shellId, acks: sessions[mac.id]?.acks ?? [:],
            onFrame: { [weak self] in await self?.receive($0, on: mine) }, onEnd: { [weak self] in await self?.ended($0, mine) })
        let dialed = dial(call)
        self.dialed = dialed
        attaching = Task {
            do {
                // The mounts of an earlier run aren't known here: the core would keep them beside the new ones. Until that is certain none is opened.
                if sessions[mac.id]?.cleared != true {
                    try await clear(call)
                    guard isCurrent(mine) else { return }
                    sessions[mac.id, default: Session()].cleared = true
                }
                let handshake = try await dialed.wire.attach()
                let client = await dialed.wire.clientId
                if isCurrent(mine) { (self.client, isApp) = (client ?? 0, handshake.app == true) }
            } catch { return ended(LinkEnd(error), mine) }
            await attached(mine)
        }
    }

    private func isCurrent(_ connection: Connection) -> Bool { connection.generation == attempt && dialed != nil }

    private func attached(_ connection: Connection) async {
        guard isCurrent(connection) else { return }
        state = .live
        switching = false
        failures = 0
        connected = connection.macId
        sessions[connection.macId, default: Session()].left = nil
        tell()
        let owed = sessions[connection.macId]!.owed
        sessions[connection.macId]!.owed = []
        for mount in owed { release(mount, of: connection.macId) }
        askPending()
        askSynced()
        askAgents()
        registerPush()
        onAttached()
        if let wire = dialed?.wire {
            Task {
                guard let bean = try? await wire.getPersona().name, isCurrent(connection) else { return }
                sessions[connection.macId, default: Session()].bean = bean
            }
        }
        await withTaskGroup { group in
            for (chat, room) in sessions[connection.macId, default: Session()].rooms where !room.loading {
                let asks = change(chat, of: connection.macId) { $0.connected(connection) }
                group.addTask { await self.run(asks) }
            }
        }
        await askList(connection) // the rooms first: one that the core just opened is there, listed or not
    }

    /// The system says it with each connection, and when it changed.
    func got(token: Data) {
        guard token != self.token else { return }
        self.token = token
        registerPush()
    }

    /// With the selected Mac once it is connected, and each other one that hasn't heard of this token.
    private func registerPush() {
        guard state != .idle, let token else { return }
        if state == .live, let wire = dialed?.wire, let mac = connected {
            let mine = Connection(macId: mac, generation: attempt), isApp = isApp
            Task { await register(token, with: wire, mac, isApp: isApp) { self.isCurrent(mine) } }
        }
        for other in store.macs where other.id != store.selected?.id && other.id != leaving && told[other.id] != token {
            stopTelling(other.id) // of the one before
            telling[other.id] = Task { await tell(other, token) }
        }
    }

    private func register(_ token: Data, with wire: any Wire, _ mac: UUID, isApp: Bool, while counts: () -> Bool) async {
        var trouble: PushTrouble?
        do { try await wire.pushRegister(token: token, mac: mac) }
        catch let no as Attachment.CallFailed { trouble = PushTrouble(no.message, isApp: isApp) }
        catch is Attachment.Unsupported {} // it has no notifications
        catch { return } // the next connection asks again
        if counts(), token == self.token { (pushTroubles[mac], told[mac]) = (trouble, token) }
    }

    /// On a short connection of its own to a Mac that isn't selected. It opens nothing, and hangs up without a `detach`: the chats it has from here stay.
    private func tell(_ mac: Mac, _ token: Data) async {
        defer { if !Task.isCancelled { telling[mac.id] = nil } }
        guard let key else { return }
        let call = Call(mac: mac, key: key, shellId: store.shellId, acks: sessions[mac.id]?.acks ?? [:], onFrame: { _ in }, onEnd: { _ in })
        do {
            if sessions[mac.id]?.cleared != true {
                try await clear(call)
                try Task.checkCancellation()
                sessions[mac.id, default: Session()].cleared = true
            }
            let dialed = dial(call)
            defer { dialed.close() }
            let handshake = try await dialed.wire.attach()
            try Task.checkCancellation()
            await register(token, with: dialed.wire, mac.id, isApp: handshake.app == true) { !Task.isCancelled }
        } catch {} // away: with the next connection
    }

    /// Before anything else connects to that Mac: a key has one connection at a time.
    private func stopTelling(_ mac: UUID) { telling.removeValue(forKey: mac)?.cancel() }

    /// Gets the whole list of chats, and forgets those that aren't there any more.
    private func askList(_ connection: Connection) async {
        let mac = connection.macId
        // Before `attach` has returned the core hangs up on any request. `attached` asks for the list itself.
        guard state == .live, isCurrent(connection), let wire = dialed?.wire else { return }
        guard sessions[mac, default: Session()].listing != connection else {
            sessions[mac]!.listAgain = true
            return
        }
        sessions[mac]!.listing = connection
        let library = store.library(of: mac)
        repeat {
            sessions[mac]!.listAgain = false
            sessions[mac]!.list.asked()
            let known = await library.known() // before the core is asked: a chat that comes later isn't missing
            let listed = try? await wire.chatThreadList()
            guard isCurrent(connection), sessions[mac] != nil else { return }
            sessions[mac]!.list.answered(listed)
            sessions[mac]!.listFailed = listed == nil
            guard let listed else { break } // no answer is no empty list
            let chats = listed.compactMap { UUID(uuidString: $0.id) }
            let open = sessions[mac]!.rooms.filter { $0.value.replica.current != nil }.keys
            await library.reconcile(known: known, listed: Set(chats), except: Set(open).union([homeChat]))
            let read = try? await library.lastReads(chats) // not while the device is locked
            guard isCurrent(connection), sessions[mac] != nil else { return }
            if let read { sessions[mac]!.read = read.merging(sessions[mac]!.read ?? [:]) { max($0, $1) } }
            markRead()
        } while sessions[mac]!.listAgain
        sessions[mac]!.listing = nil
    }

    /// An end can be told twice, and before `attach` has returned.
    private func ended(_ end: LinkEnd, _ connection: Connection) {
        guard isCurrent(connection) else { return }
        hangUp()
        state = .ended(end) // and so it stays while it tries again by itself
        switching = false
        guard end.mayRetry else { return }
        let wait = pause(failures)
        failures += 1
        retry = Task { [weak self] in
            guard (try? await Task.sleep(for: wait)) != nil else { return }
            self?.call()
        }
    }

    // MARK: the chats

    /// What there is to show of a chat of the selected Mac: from the disk first, then the core's.
    func view(of chat: UUID) -> RoomReplica.View? { room(chat)?.shown }

    private func room(_ chat: UUID) -> Room? { store.selected.flatMap { sessions[$0.id]?.rooms[chat] } }

    /// `view` is the core's word, not what was kept or is being caught up with.
    func isCurrent(_ chat: UUID) -> Bool { state == .live && room(chat)?.replica.current != nil }
    func gone(_ chat: UUID) -> RoomReplica.Gone? { hasEnded(chat) ? nil : room(chat)?.replica.gone }
    func refusal(of chat: UUID) -> String? { room(chat)?.refusal }
    func older(than chat: UUID) -> Older {
        guard let room = room(chat), room.replica.view?.hasMoreBefore == true else { return .start }
        return room.replica.isPaging ? .loading : room.olderFailed ? .failed : .more
    }
    var bean: String { store.selected.flatMap { sessions[$0.id]?.bean } ?? "Bean" }

    /// Follows a chat of the selected Mac, on this connection and those that come.
    func open(_ chat: UUID) {
        guard let mac = store.selected?.id, sessions[mac]?.rooms[chat] == nil else { return }
        sessions[mac, default: Session()].rooms[chat] = Room(replica: RoomReplica(chatId: chat))
        load(chat, of: mac)
        read(chat, of: mac)
    }

    /// The person went to another chat. One off the record stays open, as it would end; of any other the disk has the rows, and the core isn't
    /// told any longer that it is open here.
    func leave(_ chat: UUID) {
        if let mac = store.selected?.id { leave(chat, of: mac) }
    }

    private func leave(_ chat: UUID, of mac: UUID) {
        guard chat != homeChat, let room = sessions[mac]?.rooms[chat], talks[mac]?[chat]?.start == nil else { return }
        if room.replica.gone == nil, room.replica.view?.isPrivate ?? (talks[mac]?[chat]?.startsPrivate == true) { return } // also before its first rows are here
        let library = store.library(of: mac)
        if room.unsaved, let view = room.replica.view, let pass = library.pass(for: chat) { Task { try? await library.save(view, pass) } }
        sessions[mac]!.rooms[chat] = nil
        if room.ended != nil { talks[mac]?[chat] = nil } else { release(room.mount, of: mac) }
    }

    /// Has the core let go of a mount, as soon as it can be told.
    private func release(_ mount: UUID, of mac: UUID) {
        sessions[mac]?.acks[mount.uuidString.lowercased()] = nil
        guard state == .live, store.selected?.id == mac, let wire = dialed?.wire else {
            sessions[mac]?.owed.append(mount)
            return
        }
        Task {
            do { try await wire.chatRelease(mountId: mount) } catch is Attachment.CallFailed {} catch { sessions[mac]?.owed.append(mount) }
        }
    }

    // MARK: the list of chats

    private var session: Session? { store.selected.flatMap { sessions[$0.id] } }

    var list: ChatList { session?.list ?? ChatList() }
    var listFailed: Bool { state == .live && session?.listFailed == true }
    /// Posts in Home that nobody has seen.
    var homeIsUnread: Bool { (session?.pending ?? 0) > 0 }
    /// The owner's chats in Discord and Teams, but for those that are in the list.
    var synced: [SyncedChat] { (session?.synced ?? []).filter { $0.boundDesktopId == nil } }
    func isUnread(_ chat: Chat) -> Bool { chat.isUnread(read: session?.read, since: store.selected?.added) }
    func title(of chat: UUID) -> String? { session?.list[chat]?.title ?? room(chat)?.title }

    /// Those off the record, on every Mac: nothing but the memory of this app knows them.
    func privateChats(at now: ContinuousClock.Instant = .now) -> [PrivateChat] {
        store.macs.flatMap { mac -> [PrivateChat] in
            let here = mac.id == store.selected?.id, left = PrivateChat.grace - (sessions[mac.id]?.left?.duration(to: now) ?? .zero)
            guard here || left > .zero else { return [] }
            return (sessions[mac.id]?.rooms ?? [:]).filter { $0.value.shown?.isPrivate == true }.sorted { $0.key.uuidString < $1.key.uuidString }
                .map { PrivateChat(id: $0.key, mac: mac.id, elsewhere: here ? nil : (mac.name, left), hasEnded: $0.value.ended != nil) }
        }
    }

    func refreshList() {
        guard let mac = store.selected?.id else { return }
        let connection = Connection(macId: mac, generation: attempt)
        askPending()
        askSynced()
        Task { await askList(connection) }
    }

    private func askPending() {
        Task { if let pending = try? await ask({ try await $0.homePending() }), let mac = store.selected?.id { sessions[mac]?.pending = pending } }
    }

    private func askSynced() {
        Task { if let synced = try? await ask({ try await $0.syncedChatList() }), let mac = store.selected?.id { sessions[mac]?.synced = synced } }
    }

    /// What was said in the chats, searched on the core: an excerpt of each that has it.
    func search(_ query: String) async throws -> [UUID: String] {
        try await ask { try await $0.chatThreadSearch(query) }.reduce(into: [:]) { found, hit in UUID(uuidString: hit.id).map { found[$0] = hit.excerpt } }
    }

    // The core tells everybody of these, this device too.
    func star(_ chat: UUID, _ starred: Bool) async throws { if try await ask({ try await $0.chatThreadStar(id: chat, starred) }) == nil { refreshList() } }
    func rename(_ chat: UUID, to title: String) async throws { if try await ask({ try await $0.chatThreadRename(id: chat, title: title) }) == nil { refreshList() } }

    /// Deletes a chat, unless the core has a reason not to: then everything stays, here as well. Its own mount goes first, or this device would be
    /// one of those that have it open.
    func delete(_ chat: UUID, force: Bool = false) async throws -> ChatDeleted {
        guard state == .live, let mac = store.selected?.id else { throw LinkEnd(.closed) }
        let connection = Connection(macId: mac, generation: attempt)
        var mount: UUID?
        if let room = sessions[mac]?.rooms[chat] {
            mount = room.mount
            sessions[mac]!.acks[room.mount.uuidString.lowercased()] = nil
            sessions[mac]!.rooms[chat]!.replica.disconnected()
            (sessions[mac]!.rooms[chat]!.mount, sessions[mac]!.rooms[chat]!.stay) = (UUID(), UUID())
        }
        do {
            let answer = try await ask { wire in
                if let mount { try await wire.chatRelease(mountId: mount) }
                return try await wire.chatThreadDelete(id: chat, force: force)
            }
            if answer == .deleted {
                store.library(of: mac).forget(chat, forGood: true)
                sessions[mac]?.rooms[chat] = nil
                talks[mac]?[chat] = nil
                _ = sessions[mac]?.list.take(.delete(id: chat.uuidString))
            } else { rejoin(chat, connection) }
            return answer
        } catch {
            rejoin(chat, connection)
            throw error
        }
    }

    private func rejoin(_ chat: UUID, _ connection: Connection) {
        guard isCurrent(connection) else { return } // the next one opens it
        let asks = change(chat, of: connection.macId) { $0.connected(connection) }
        Task { await run(asks) }
    }

    /// Opens the owner's Discord thread as a chat, which links the two for good.
    func adopt(_ conversation: String) async throws -> UUID {
        guard let mac = store.selected?.id else { throw LinkEnd(.closed) }
        let mount = UUID()
        do {
            let opened = try await ask { wire in
                try await wire.chatAttach(mountId: mount)
                return try await wire.chatAdopt(conversationId: conversation, mountId: mount)
            }
            guard opened.missing != true, let chat = opened.id.flatMap({ UUID(uuidString: $0) }) else { throw ThreadGone() }
            askSynced()
            refreshList() // the core doesn't tell of it
            if sessions[mac]?.rooms[chat] == nil {
                sessions[mac, default: Session()].rooms[chat] = Room(replica: RoomReplica(chatId: chat), mount: mount)
                load(chat, of: mac)
                read(chat, of: mac)
            } else { release(mount, of: mac) }
            return chat
        } catch {
            release(mount, of: mac)
            throw error
        }
    }

    /// What was shown of the chat on the screen isn't new any more.
    private func markRead() {
        guard gaze.inFront, let chat = gaze.chat, chat != homeChat, isCurrent(chat), let mac = store.selected?.id,
              let at = sessions[mac]?.list[chat]?.updatedAt, let read = sessions[mac]?.read, read[chat].map({ $0 < at }) ?? true, let pass = pass(for: chat) else { return }
        sessions[mac]!.read![chat] = at
        Task { try? await pass.library.markRead(at: at, pass.pass) }
    }

    /// `post` = the newest one in Home that is on the screen. It stands for all before it.
    func homeShows(post: String?, of mac: UUID) {
        sessions[mac]?.homePost = post
        markHomeSeen()
    }

    /// Only for a person who is there: the desktop's `homeSeen`.
    private func markHomeSeen() {
        guard gaze.inFront, gaze.chat == homeChat, isCurrent(homeChat), gaze.input.map({ $0.duration(to: .now) <= .seconds(120) }) == true,
              let mac = store.selected?.id, let post = sessions[mac]?.homePost, post != sessions[mac]?.homeTold else { return }
        sessions[mac]!.homeTold = post
        Task {
            if let pending = try? await ask({ try await $0.homeMarkSeen(upTo: post) }) { sessions[mac]?.pending = pending } else if sessions[mac]?.homeTold == post { sessions[mac]!.homeTold = nil }
        }
    }

    /// What was said in a Discord thread, asked for on `chat`'s mount. Only read: opening it as a chat (`chatAdopt`) would link the two.
    func thread(_ conversation: String, from chat: UUID) async throws -> [SyncedRow] {
        try await ask(from: chat) { try await $0.syncedChatGet(surface: "discord", conversationId: conversation, mountId: $1) }
    }

    /// Asks again after a `refusal`.
    func reopen(_ chat: UUID) {
        guard let mac = store.selected?.id else { return }
        sessions[mac]?.rooms[chat]?.refusal = nil
        let asks = change(chat, of: mac) { $0.resubscribe() }
        Task { await run(asks) }
    }

    /// A file named in a chat.
    func preview(_ path: String, in chat: UUID) async throws -> FilePreview {
        try await ask(from: chat) { try await $0.chatPreviewFile(path, mountId: $1) }
    }

    /// Throws a `LinkEnd` when there is no connection to ask on, or it went meanwhile.
    private func ask<Answer: Sendable>(from chat: UUID, _ question: (any Wire, UUID) async throws -> Answer) async throws -> Answer {
        guard isCurrent(chat), let mount = room(chat)?.mount else { throw LinkEnd(.closed) }
        return try await ask { try await question($0, mount) }
    }

    func ask<Answer: Sendable>(_ question: (any Wire) async throws -> Answer) async throws -> Answer {
        guard state == .live, let wire = dialed?.wire, let mac = store.selected?.id else { throw LinkEnd(.closed) }
        let mine = Connection(macId: mac, generation: attempt)
        let answer = try await question(wire)
        guard isCurrent(mine) else { throw LinkEnd(.closed) }
        return answer
    }

    // MARK: what the person looks at

    /// `chat` = the one on the screen, nil = none; `report` = the run whose report is; `inFront` = nothing of the system's is over the app.
    func look(at chat: UUID?, report: UUID? = nil, inFront: Bool) {
        guard (gaze.chat, gaze.report, gaze.inFront) != (chat, report, inFront) else { return }
        (gaze.chat, gaze.report, gaze.inFront) = (chat, report, inFront)
        tell()
        markRead()
        markHomeSeen()
    }

    /// The person touched the screen. The core counts on from what it was told, so not every touch is told.
    func touched() {
        if gaze.touched(at: .now) { tell() }
        markHomeSeen()
    }

    private func tell() {
        guard state == .live, let wire = dialed?.wire else { return }
        gaze.told = gaze.input
        Task { await wire.look(at: gaze.attention(at: .now)) }
    }

    func loadOlder(_ chat: UUID) {
        guard let mac = store.selected?.id else { return }
        sessions[mac]?.rooms[chat]?.olderFailed = false
        let asks = change(chat, of: mac) { $0.loadOlder() }
        Task { await run(asks) }
    }

    /// Leave to keep something of a chat: its draft, an image, that it was read. Take it when that is there, before any `await`. nil = nothing of it may be kept.
    func pass(for chat: UUID) -> (library: Library, pass: Library.Pass)? {
        guard let mac = store.selected?.id else { return nil }
        let library = store.library(of: mac)
        return library.pass(for: chat).map { (library, $0) }
    }

    /// This chat is, or starts, off the record: nothing of it is kept from here on, and what was kept is gone. What is shown stays.
    func keepNothing(of chat: UUID) {
        guard let mac = store.selected?.id else { return }
        store.library(of: mac).forget(chat, forGood: true)
    }

    private func load(_ chat: UUID, of mac: UUID) {
        guard let room = sessions[mac]?.rooms[chat], !room.loading, room.replica.view == nil, room.replica.gone == nil, room.replica.outstanding.isEmpty else { return }
        sessions[mac]!.rooms[chat]!.loading = true
        let library = store.library(of: mac), pass = library.pass(for: chat)
        Task {
            let held = try? await library.view(of: chat) // not while the device is locked: then the core's
            guard sessions[mac]?.rooms[chat] != nil else { return }
            sessions[mac]!.rooms[chat]!.loading = false
            if let held, let pass, library.isValid(pass) {
                sessions[mac]!.rooms[chat]!.replica = RoomReplica(chatId: chat, held: held)
                talks[mac]?[chat]?.isSaved = true // or it wouldn't be there
            }
            guard state == .live, store.selected?.id == mac else { return }
            let connection = Connection(macId: mac, generation: attempt)
            await run(change(chat, of: mac) { $0.connected(connection) })
        }
    }

    private func receive(_ frame: Frame, on connection: Connection) {
        guard isCurrent(connection) else { return }
        let mac = connection.macId
        // Before anything else happens. Its owner goes on seeing a chat that went off the record.
        if let chat = frame.lostChat { store.library(of: mac).forget(chat, forGood: true) }
        // One of a mount nobody knows here is an earlier run's, or a chat's that was let go.
        if case .push(let mount, let seq, _, _) = frame, sessions[mac]?.rooms.values.contains(where: { $0.mount.uuidString.lowercased() == mount }) == true { sessions[mac]!.acks[mount] = seq }
        if let change = frame.listChange {
            if sessions[mac, default: Session()].list.take(change) { Task { await askList(connection) } }
            switch change {
            case .upsert(let row): if UUID(uuidString: row.id) == homeChat { askPending() }
            case .delete: askSynced() // the thread it was linked to is free again
            case .refresh: break
            }
            markRead()
        }
        if case .event("synced", _) = frame { askSynced() }
        for chat in sessions[mac, default: Session()].rooms.keys {
            let asks = change(chat, of: mac) { $0.receive(frame, on: connection) }
            if !asks.isEmpty { Task { await run(asks) } } // not awaited: the answer comes the way this frame did
        }
    }

    private func run(_ asks: [RoomReplica.Request]) async {
        for ask in asks {
            let ticket = ask.ticket, chat = ticket.chatId, mac = ticket.connection.macId
            guard isCurrent(ticket.connection), let wire = dialed?.wire, let room = sessions[mac]?.rooms[chat], case let mount = room.mount else { return }
            var next: [RoomReplica.Request] = []
            do {
                switch ask {
                case .subscribe(_, let since, let tailLimit):
                    let opened = try await wire.openRoom(chatId: chat, mountId: mount, since: since, tailLimit: tailLimit)
                    guard isCurrent(ticket.connection) else { return }
                    guard sessions[mac]?.rooms[chat]?.stay == room.stay else { return release(opened.mountId, of: mac) } // it may have taken a new one
                    if opened.mountId != mount { sessions[mac]!.acks[mount.uuidString.lowercased()] = nil }
                    sessions[mac]!.rooms[chat]!.mount = opened.mountId
                    sessions[mac]!.rooms[chat]!.refusal = nil
                    next = change(chat, of: mac) { $0.subscribed(opened.answer, for: ticket) }
                case .loadOlder(_, let cursor, let before, let limit):
                    let page = try await wire.roomLoadOlder(cursor, before: before, limit: limit)
                    guard isCurrent(ticket.connection) else { return }
                    next = change(chat, of: mac) { $0.paged(page, for: ticket) }
                }
            } catch {
                guard isCurrent(ticket.connection), sessions[mac]?.rooms[chat]?.stay == room.stay else { return }
                if case .subscribe = ask { sessions[mac]?.rooms[chat]?.refusal = error.localizedDescription } else { sessions[mac]?.rooms[chat]?.olderFailed = true }
                _ = change(chat, of: mac) {
                    if case .subscribe = ask { $0.subscribeFailed(error, for: ticket) } else { $0.pageFailed(for: ticket) }
                    return []
                }
                // The core has no such chat, so its first message surely never ran. It doesn't go again by itself: one off the record may have run, and have
                // ended with the core since.
                if let talk = talks[mac]?[chat], let start = talk.start, sessions[mac]?.rooms[chat]?.replica.gone != nil {
                    sessions[mac]!.rooms[chat] = nil
                    talk.giveBack(start.id, because: "Not sent: the connection was lost.")
                }
            }
            await run(next)
        }
    }

    /// Every change of a chat goes through here, and to the disk, or off it.
    private func change(_ chat: UUID, of mac: UUID, _ how: (inout RoomReplica) -> [RoomReplica.Request]) -> [RoomReplica.Request] {
        guard var replica = sessions[mac]?.rooms[chat]?.replica else { return [] }
        let was = replica.view, asks = how(&replica)
        sessions[mac]!.rooms[chat]!.replica = replica
        if let title = replica.view?.meta["title"]?.text { sessions[mac]!.rooms[chat]!.title = title }
        if let view = replica.view {
            talks[mac]?[chat]?.isSaved = !view.isPrivate
            if view.isPrivate { talks[mac]?[chat]?.letGoOfImages() } // the core has dropped them
        }
        defer {
            if replica.current != nil { markRead() }
            // Its answer was lost, and it did start.
            if let card = talks[mac]?[chat]?.card, replica.current?.rows.contains(where: { $0.id == card.id }) == true { talks[mac]![chat]!.card = nil }
            if let talk = talks[mac]?[chat], !talk.sent.isEmpty, replica.current != nil {
                for send in talk.reconcile(with: replica, client: client) { deliver(send, for: talk, of: mac) }
            }
        }
        guard replica.view != was else { return asks }
        if replica.gone != nil, let was {
            if was.isPrivate { sessions[mac]!.rooms[chat]!.ended = was } else { talks[mac]?[chat] = nil }
        }
        // Gone after it was there. One the core never knew may be new here, with a draft.
        if replica.view?.isPrivate ?? true { store.library(of: mac).forget(chat, forGood: true) } else { save(chat, of: mac) }
        return asks
    }

    private func save(_ chat: UUID, of mac: UUID) {
        sessions[mac]!.rooms[chat]!.unsaved = true
        guard !sessions[mac]!.rooms[chat]!.saving else { return }
        sessions[mac]!.rooms[chat]!.saving = true
        let library = store.library(of: mac)
        Task {
            while let room = sessions[mac]?.rooms[chat], room.unsaved {
                sessions[mac]!.rooms[chat]!.unsaved = false
                // One that fails leaves the last one, whose cursor goes with its rows.
                if let view = room.replica.view, let pass = library.pass(for: chat) { try? await library.save(view, pass) }
                try? await Task.sleep(for: .seconds(1)) // a reply changes many times a second
            }
            sessions[mac]?.rooms[chat]?.saving = false
        }
    }

    func desk(of mac: UUID) -> Desk {
        if let desk = desks[mac] { return desk }
        let desk = Desk(mac: mac, shell: self, library: store.library(of: mac))
        desks[mac] = desk
        return desk
    }

    // MARK: what the person says

    func talk(in chat: UUID) -> Talk {
        guard let mac = store.selected?.id else { return Talk(chat: chat) }
        if let talk = talks[mac]?[chat] { return talk }
        let library = store.library(of: mac), talk = Talk(chat: chat) { [weak self] in self?.keep($0, in: library) }
        if let view = sessions[mac]?.rooms[chat]?.replica.view { talk.isSaved = !view.isPrivate }
        talks[mac, default: [:]][chat] = talk
        return talk
    }

    /// The draft and the messages on their way, from the disk.
    private func read(_ chat: UUID, of mac: UUID) {
        guard store.selected?.id == mac, case let talk = talk(in: chat), !talk.isRead else { return }
        let library = store.library(of: mac)
        Task {
            guard let draft = try? await library.draft(of: chat) as String??, let sent = try? await library.outbox(of: chat), !talk.isRead else { return } // not while the device is locked
            talk.read(draft: draft, sent)
            if let replica = sessions[mac]?.rooms[chat]?.replica, mac == connected { for send in talk.reconcile(with: replica, client: client) { deliver(send, for: talk, of: mac) } }
        }
    }

    /// Keeps the words of a saved chat, never a picture. What it may keep is asked as it is written.
    private func keep(_ talk: Talk, in library: Library) {
        talk.isChanged = true
        guard !talk.isKeeping else { return }
        talk.isKeeping = true
        Task {
            while talk.isChanged {
                try? await Task.sleep(for: .milliseconds(300))
                talk.isChanged = false
                guard talk.isSaved, talk.isRead, let pass = library.pass(for: talk.chat) else { continue }
                try? await library.save(draft: talk.text, pass)
                try? await library.save(outbox: talk.sent.filter { !$0.isForAgents }.compactMap { Unsent($0.send, client: $0.client, sentAt: $0.sentAt) }, pass)
            }
            talk.isKeeping = false
        }
    }

    var skills: [SkillInfo] { session?.skills ?? [] }
    func askSkills() { Task { try? await loadSkills() } }
    func loadSkills() async throws {
        let skills = try await ask { try await $0.listSkills() }
        if let mac = store.selected?.id { sessions[mac]?.skills = skills }
    }

    // What an agent can be started with, on the selected Mac.
    var projects: [ProjectInfo]? { session?.projects }
    var clis: [String]? { session?.clis }
    var models: [ModelInfo] { session?.models ?? [] }
    func askAgents() {
        Task {
            if let clis = try? await ask({ try await $0.availableClis() }), let mac = store.selected?.id { sessions[mac]?.clis = clis }
            if let models = try? await ask({ try await $0.availableModels() }), let mac = store.selected?.id { sessions[mac]?.models = models }
            try? await loadProjects()
        }
    }
    func loadProjects() async throws {
        let projects = try await ask { try await $0.listProjects() }
        if let mac = store.selected?.id { sessions[mac]?.projects = projects }
    }

    /// The document Bean reads in this chat. Once the core has the chat, only the core says so: it may have been taken off.
    func document(in chat: UUID) -> RoomDocumentReply.Document? {
        guard let view = view(of: chat) else { return talk(in: chat).document }
        return try? view.meta["document"]?.decode(RoomDocumentReply.Document.self)
    }

    /// Why nothing can be sent in this chat now; nil = it can.
    func blocked(_ chat: UUID) -> String? {
        let mac = store.selected?.name ?? "your Mac", talk = talk(in: chat), meta = view(of: chat)?.meta
        if hasEnded(chat) { return PrivateWords.ended }
        if state != .live || (room(chat) != nil && talk.start == nil && !isCurrent(chat)) {
            if case .ended = state { return "Not connected to \(mac). You can write, and send it later." }
            return "Connecting to \(mac)…"
        }
        if talk.start != nil { return "The first message is still on its way." }
        if meta?["readOnly"] == .bool(true) || meta?["unreadable"] == .bool(true) { return "This chat is read-only for now." }
        if talk.adding > 0 { return "Getting the photos ready…" }
        let route = Agents.route(talk.text, to: talk.to), names = Names(bean: bean)
        if route.ask.isEmpty, route.isNamed, talk.photos.isEmpty { return "Add a message to send to \(Agents.names(route.to, names))." }
        if route.agents.isEmpty {
            guard let skill = Say.skill(route.ask, skills)?.skill else { return nil }
            if skill.isBeans { return meta?["turn"] != nil ? "\(bean) is still answering." : nil }
            return talk.card != nil ? "Start or dismiss the card above first." : nil
        }
        if let clis, case let off = route.agents.filter({ !clis.contains($0) }), !off.isEmpty { return "\(Agents.names(off, names)) \(off.count == 1 ? "isn't" : "aren't") installed or turned off in Settings." }
        if document(in: chat) != nil { return "\(Agents.names(route.agents, names)) can't open this document. Message \(bean) on its own, or take it off." }
        if !talk.photos.isEmpty, isPrivate(chat) { return ImageLabels.refused }
        return BotHeld(meta)?.refusal(route, hasMore: !talk.photos.isEmpty || talk.quote != nil, names)
    }

    /// An agent would start in a folder nobody has picked: `send` needs it.
    func needsProject(_ chat: UUID) -> Bool {
        let talk = talk(in: chat), route = Agents.route(talk.text, to: talk.to), meta = view(of: chat)?.meta
        return !route.agents.isEmpty && BotHeld(meta)?.takes(route) != true && Agents.gate(meta, projects: projects) == .pick
    }

    /// Sends what is in the composer. It comes back there when the core surely doesn't have it.
    /// `project` = where an agent that isn't open starts, when `needsProject`.
    func send(in chat: UUID, project: String? = nil) {
        let talk = talk(in: chat)
        guard blocked(chat) == nil, !talk.isEmpty, project != nil || !needsProject(chat), let mac = store.selected?.id else { return }
        let route = Agents.route(talk.text, to: talk.to), run = Say.skill(route.ask, skills), cursor = room(chat)?.replica.current?.cursor
        if route.isNamed, route.to.count == 1 { talk.to = route.to[0] }
        if let held = BotHeld(view(of: chat)?.meta), held.takes(route) { return steer(held, route.ask, in: talk) }
        if route.agents.isEmpty, let run, !run.skill.isBeans {
            (talk.text, talk.problem, talk.card) = ("", nil, Say.card(run.skill, run.rest, id: UUID().wire))
            return
        }
        if cursor == nil, talk.document == nil { talk.mount = UUID() } // one the core let go of is never taken again
        if !route.agents.isEmpty { return sendToAgents(route, run.map { ($0.skill.name, $0.rest) }, project: project, talk, at: cursor, of: mac) }
        let send = RoomSend(
            chatId: chat, mountId: room(chat)?.mount ?? talk.mount, clientMsgId: UUID(), message: run.map { Say.prompt($0.skill, $0.rest) } ?? (route.ask.isEmpty ? Say.image : route.ask),
            source: run == nil ? .typed : .skill, display: run.map { Say.display($0.skill, $0.rest) }, quote: talk.quote, images: talk.photos.map(\.image),
            documentId: document(in: chat)?.id, create: cursor == nil ? talk.create : nil)
        talk.take()
        talk.going(send, client: client, at: cursor)
        deliver(send, for: talk, of: mac)
    }

    /// Bean's turn on that message again, in place of what `row` says.
    func tryAgain(_ row: WireRow, turn: WireRow, in chat: UUID) {
        guard isCurrent(chat), let mac = store.selected?.id, let room = room(chat), let cursor = room.replica.current?.cursor else { return }
        let talk = talk(in: chat)
        let send = RoomSend(
            chatId: chat, mountId: room.mount, clientMsgId: UUID(), message: turn.text("text") ?? "", source: turn.text("source") == "skill" ? .skill : .typed, display: turn.text("display"),
            retryRowId: row.id, documentId: document(in: chat)?.id)
        talk.going(send, client: client, at: cursor)
        deliver(send, for: talk, of: mac)
    }

    private func deliver(_ send: RoomSend, for talk: Talk, of mac: UUID) {
        let mine = Connection(macId: mac, generation: attempt), id = send.clientMsgId
        var send = send
        if let mount = sessions[mac]?.rooms[talk.chat]?.mount { send.mountId = mount } // it may have a new one
        Task { [send] in
            guard await Photos.fits(send) else { return talk.answered(id, .refused(Photos.tooLarge, actedBy: nil)) }
            guard isCurrent(mine), talks[mac]?[talk.chat] === talk, let wire = dialed?.wire else { return } // `hangUp` has said so, or it was ended
            do {
                if send.create != nil { try await wire.chatAttach(mountId: send.mountId) }
                let answer = try await wire.roomSend(send)
                guard isCurrent(mine), talks[mac]?[talk.chat] === talk else { return }
                if send.create != nil, case .admitted = answer { follow(talk, of: mac) }
                talk.answered(id, answer)
            } catch {
                guard isCurrent(mine), talks[mac]?[talk.chat] === talk else { return }
                talk.failed(id, error)
                if talk.start != nil { follow(talk, of: mac) }
            }
        }
    }

    /// Opens a chat that its first message made, or may have made.
    private func follow(_ talk: Talk, of mac: UUID) { if let start = talk.start { enter(talk, on: start.send.mountId, of: mac) } }

    private func enter(_ talk: Talk, on mount: UUID, of mac: UUID) {
        guard sessions[mac] != nil, sessions[mac]!.rooms[talk.chat] == nil else { return }
        talk.isRead = true // there is nothing of it on the disk
        sessions[mac]!.rooms[talk.chat] = Room(replica: RoomReplica(chatId: talk.chat), mount: mount)
        load(talk.chat, of: mac)
    }

    // MARK: agents

    private func sendToAgents(_ route: Agents.Route, _ skill: (name: String, rest: String)?, project: String?, _ talk: Talk, at cursor: RoomCursor?, of mac: UUID) {
        let meta = view(of: talk.chat)?.meta, picks = talk.picks, mine = Connection(macId: mac, generation: attempt)
        let path: String? = if let project { project } else if case .ready(let path) = Agents.gate(meta, projects: projects) { path } else { nil }
        let send = RoomSend(
            chatId: talk.chat, mountId: room(talk.chat)?.mount ?? talk.mount, clientMsgId: UUID(), message: talk.text.trimmingCharacters(in: .whitespacesAndNewlines), quote: talk.quote,
            images: talk.photos.map(\.image), create: cursor == nil ? talk.create : nil)
        talk.take()
        talk.going(send, client: client, at: cursor, toAgents: true)
        Task {
            let request: RoomAgentSend
            do {
                // An open session goes on with what it was started with.
                let open = Live.all(meta).map(\.agent)
                let labels = try await stage(send, for: talk, at: cursor, mine)
                request = Agents.request(send, route, skill: skill, labels: labels, held: talk.held(in: cursor?.incarnation), project: path, pick: picks.filter { !open.contains($0.key) }, incarnation: cursor?.incarnation)
                guard await Photos.fits(request) else { throw Refused(why: Photos.tooLarge) }
                guard isWaiting(send, for: talk, mine) else { throw LinkEnd(.closed) }
            } catch { return notSent(send, error, for: talk, of: mac) }
            guard let wire = dialed?.wire else { return }
            do {
                let answer = try await wire.roomAgentSend(request)
                guard isCurrent(mine), talks[mac]?[talk.chat] === talk else { return }
                if case .refused(let why, _, _) = answer, send.create != nil { return notSent(send, Refused(why: why), for: talk, of: mac) }
                follow(talk, of: mac)
                talk.answered(send.clientMsgId, answer)
            } catch {
                guard isCurrent(mine), talks[mac]?[talk.chat] === talk else { return }
                if send.create != nil, error is Attachment.CallFailed { return notSent(send, error, for: talk, of: mac) }
                talk.failed(send.clientMsgId, error)
                follow(talk, of: mac)
            }
        }
    }

    /// What was asked for it still counts: the same connection, and the person hasn't taken it back.
    private func isWaiting(_ send: RoomSend, for talk: Talk, _ mine: Connection) -> Bool { isCurrent(mine) && talks[mine.macId]?[talk.chat] === talk && talk.sent.contains { $0.id == send.clientMsgId } }

    /// Hands the core a message's photos for the agents, one after the other, and returns their numbers. An answer that comes too late is no one's.
    private func stage(_ send: RoomSend, for talk: Talk, at cursor: RoomCursor?, _ mine: Connection) async throws -> [Int] {
        guard isWaiting(send, for: talk, mine), let wire = dialed?.wire else { throw LinkEnd(.closed) }
        if send.create != nil { try await wire.chatAttach(mountId: send.mountId) }
        var labels: [Int] = []
        func check() throws {
            guard isWaiting(send, for: talk, mine) else { throw LinkEnd(.closed) }
            if isPrivate(talk.chat) { throw Refused(why: ImageLabels.refused) }
        }
        for image in send.images {
            try check()
            let least = ImageLabels.next(view(of: talk.chat)?.rows ?? [], draft: "\(send.message)\n\(talk.text)", held: talk.held(in: cursor?.incarnation).keys)
            let answer = try await wire.roomStageImage(RoomStageImage(chatId: talk.chat, mountId: send.mountId, clientMsgId: UUID(), incarnation: cursor?.incarnation, .stage(image, minLabel: least, create: send.create)))
            try check()
            switch answer {
            case .staged(let id, let label):
                talk.hold(id, as: label, in: cursor?.incarnation)
                labels.append(label)
            case .refused(let why): throw Refused(why: why)
            case .dropped: throw Refused(why: "The photos couldn't be attached.")
            }
        }
        return labels
    }

    /// It surely never went to anybody. A new chat's mount goes too, or the photos on it would keep the chat's id from the next one.
    private func notSent(_ send: RoomSend, _ error: Error, for talk: Talk, of mac: UUID) {
        guard talks[mac]?[talk.chat] === talk else { return }
        if send.create != nil {
            if sessions[mac]?.rooms[talk.chat]?.replica.view == nil { sessions[mac]?.rooms[talk.chat] = nil }
            release(send.mountId, of: mac)
        }
        talk.giveBack(send.clientMsgId, because: "Not sent: \(error is LinkEnd ? "the connection was lost." : error.localizedDescription)")
    }

    /// To the agent that the Discord bot runs.
    private func steer(_ held: BotHeld, _ words: String, in talk: Talk) {
        guard let generation = held.generation else { return }
        talk.take()
        Task {
            do { try await live(.botSteer(text: words, generation: generation), in: talk.chat) } catch {
                talk.refill(words)
                talk.problem = error is LinkEnd ? "The connection was lost. This may have arrived, so check Discord before you send it again." : "Not sent: \(error.localizedDescription)"
            }
        }
    }

    func live(_ what: RoomLiveDo, in chat: UUID) async throws {
        guard let incarnation = room(chat)?.replica.current?.cursor.incarnation else { throw LinkEnd(.closed) }
        let talk = talk(in: chat), was = talk.to, view = view(of: chat)
        try done(await ask(from: chat) { wire, mount in try await wire.roomLive(what, chatId: chat, incarnation: incarnation, mountId: mount, clientMsgId: UUID()) })
        guard talk.to == was else { return } // the person picked another one meanwhile
        switch what {
        case .resume(let id): if let agent = view?.rows.first(where: { $0.id == id })?.fields["receipt"]?["agent"]?.text { talk.to = agent }
        case .end(let ids): if Live.all(view?.meta).contains(where: { $0.agent == was && ids.contains($0.id) }) { talk.to = "bean" }
        default: break
        }
    }

    /// Once more to the one that `row` says didn't get it, and to nobody else.
    func retryLeg(_ row: WireRow, in chat: UUID) async throws {
        guard let leg = row.fields["deliveryRetry"], let to = leg["rowId"]?.text, let agent = leg["agent"]?.text, let incarnation = room(chat)?.replica.current?.cursor.incarnation else { throw LinkEnd(.closed) }
        let answer = try await ask(from: chat) { wire, mount in
            try await wire.roomAgentSend(retry: RoomLegRetry(chatId: chat, mountId: mount, clientMsgId: UUID(), incarnation: incarnation, rowId: to, agent: agent))
        }
        if case .refused(let why, _, let by) = answer { throw Refused(why: why, by: by) }
    }

    /// Starts the card that only this device has (`Talk.card`), which puts it in the chat, or makes the chat with it. Its id makes sure it runs once.
    func start(_ card: WireRow, edits: CardEdit?, in chat: UUID) async throws {
        guard let mac = store.selected?.id else { return }
        let local: RoomCard.Local
        if let plan = card.text("fromCardId") { local = .restOfPlan(cardId: plan) }
        else if let name = card.fields["proposal"]?["skillName"]?.text, let asked = card.fields["proposal"]?["instruction"]?.text {
            local = .skill(name: name, rest: asked.hasPrefix("\(name) — ") ? String(asked.dropFirst(name.count + 3)) : "")
        } else { return }
        let talk = talk(in: chat), isNew = room(chat) == nil, incarnation = room(chat)?.replica.current?.cursor.incarnation
        guard isNew || incarnation != nil else { throw LinkEnd(.closed) }
        if isNew, talk.document == nil { talk.mount = UUID() }
        let mount = room(chat)?.mount ?? talk.mount
        let request = RoomCard(
            chatId: chat, mountId: mount, clientMsgId: UUID(), cardId: card.id, tap: .confirm, incarnation: incarnation, edits: edits, local: local,
            create: isNew ? talk.create : nil)
        let answer = try await ask { wire in
            if isNew { try await wire.chatAttach(mountId: mount) }
            return try await wire.roomCard(request)
        }
        if case .refused(let why, let by) = answer { throw Refused(why: why, by: by) }
        guard talks[mac]?[chat] === talk else { return }
        if isNew { enter(talk, on: mount, of: mac) }
        talk.card = nil
    }

    /// A press on the chat's plan. It is never sent again by itself.
    func plan(_ what: RoomPlanDo, in chat: UUID) async throws {
        guard let incarnation = room(chat)?.replica.current?.cursor.incarnation else { throw LinkEnd(.closed) }
        let answer = try await ask(from: chat) { wire, mount in try await wire.roomPlan(what, chatId: chat, incarnation: incarnation, mountId: mount, clientMsgId: UUID()) }
        if case .refused(let why, _, let by) = answer { throw Refused(why: why, by: by) }
    }
    func progress(of chat: UUID) async throws -> PlanProgress? { try await ask { try await $0.planProgress(of: chat) } }

    func stop(_ what: RoomStop, in chat: UUID) async throws { try done(await ask(from: chat) { wire, _ in try await wire.roomStop(chatId: chat, what) }) }
    func queued(_ id: String, _ what: RoomQueueDo, in chat: UUID) async throws { try done(await ask(from: chat) { wire, _ in try await wire.roomQueue(chatId: chat, id: id, what) }) }
    private func done(_ answer: RoomDone) throws { if case .refused(let why, _, _) = answer { throw Refused(why: why) } }

    func intend(_ intent: RoomIntent, in chat: UUID) async throws {
        guard let cursor = room(chat)?.replica.current?.cursor else { throw LinkEnd(.closed) }
        let answer = try await ask(from: chat) { wire, _ in try await wire.roomIntent(intent, at: cursor, clientMsgId: UUID()) }
        if !answer.accepted { throw Refused(why: answer.reason ?? "That didn't work.") }
    }

    /// A press on a card, all but a proposal's. What comes of it, the card says.
    func answer(_ card: String, _ tap: RoomCard.Tap, edits: CardEdit? = nil, asNew: Bool? = nil, includeImages: Bool? = nil, in chat: UUID) async throws {
        let incarnation = room(chat)?.replica.current?.cursor.incarnation, talk = talk(in: chat), was = talk.to
        let answer = try await ask(from: chat) { wire, mount in
            try await wire.roomCard(RoomCard(chatId: chat, mountId: mount, clientMsgId: UUID(), cardId: card, tap: tap, incarnation: incarnation, edits: edits, asNew: asNew, includeImages: includeImages))
        }
        if case .refused(let why, let by) = answer { throw Refused(why: why, by: by) }
        if tap == .confirm, case .offer(let cli, _, _, _) = edits, talk.to == was { talk.to = cli } // you talk to the agent it starts
    }

    /// Runs the skill of a proposal. Not through `Talk`: the card is the record of it, and can't be used twice.
    func run(_ proposal: WireRow, in chat: UUID) async throws {
        let run = proposal.fields["run"], document = document(in: chat)?.id
        let answer = try await ask(from: chat) { wire, mount in
            try await wire.roomSend(RoomSend(
                chatId: chat, mountId: mount, clientMsgId: UUID(), message: run?["composedPrompt"]?.text ?? "", source: .skill, display: "▶ \(run?["skillName"]?.text ?? "")",
                cardId: proposal.id, documentId: document))
        }
        if case .refused(let why, let by) = answer { throw Refused(why: why, by: by) }
    }

    /// The archived ones too.
    func notes() async throws -> [Note] { try await ask { try await $0.listNotes(includeArchived: true) } }

    func words(_ error: Error) -> String { (error as? LinkEnd)?.message(host: store.selected?.name ?? "your Mac") ?? error.localizedDescription }

    /// nil takes the one there is off. Reading a file takes a while: by now the chat may be over, or another Mac selected, which must not get it.
    func pin(_ file: (data: Data, filename: String)?, for talk: Talk) async throws {
        let chat = talk.chat
        guard let mac = store.selected?.id, talks[mac]?[chat] === talk else { throw Refused(why: "The PDF wasn't attached: you went to another Mac. Attach it again.") }
        let isNew = room(chat) == nil, mount = room(chat)?.mount ?? talk.mount
        let answer = try await ask { wire in
            if isNew { try await wire.chatAttach(mountId: mount) }
            return try await wire.roomDocument(chatId: chat, mountId: mount, pin: file)
        }
        switch answer {
        case .refused(let why): throw Refused(why: why)
        case .attached(let document): if isNew { talk.document = document }
        }
    }

    /// Kept nowhere.
    func translate(_ text: String) async throws -> String { try await ask { try await $0.translate(text) } }

    // MARK: off the record

    /// A new chat of which nothing is ever kept.
    func startPrivate(_ chat: UUID) {
        keepNothing(of: chat)
        let talk = talk(in: chat), mount = talk.mount
        talk.startsPrivate = true
        guard !talk.staged.isEmpty, room(chat) == nil else { return }
        talk.letGoOfImages()
        Task { _ = try? await ask { try await $0.roomStageImage(RoomStageImage(chatId: chat, mountId: mount, clientMsgId: UUID(), incarnation: nil, .invalidate(stickyPrivate: true))) } }
    }

    func isPrivate(_ chat: UUID) -> Bool { view(of: chat)?.isPrivate ?? store.selected.map { talks[$0.id]?[chat]?.startsPrivate == true } ?? false }
    /// The one chat off the record the selected Mac may have from here: it is open, or something for it is written.
    func privateChat(besides chat: UUID? = nil) -> UUID? {
        guard let mac = store.selected?.id else { return nil }
        let begun = (talks[mac] ?? [:]).filter { $0.value.startsPrivate && ($0.value.start != nil || !$0.value.isEmpty || $0.value.document != nil || $0.value.card != nil) }
        return Set(begun.keys).union((sessions[mac]?.rooms ?? [:]).keys).filter { $0 != chat && isPrivate($0) && !hasEnded($0) }.min { $0.uuidString < $1.uuidString }
    }
    /// The one the selected Mac has from here, if it isn't over.
    var sentPrivateChat: UUID? { session?.rooms.keys.filter { isPrivate($0) && !hasEnded($0) }.min { $0.uuidString < $1.uuidString } }
    /// The core said that it is gone. What was said stays until it is closed.
    func hasEnded(_ chat: UUID) -> Bool { room(chat)?.ended != nil }
    /// How long the core keeps the chats of this device yet; nil = it is there.
    func grace(at now: ContinuousClock.Instant = .now) -> Duration? { session?.left.map { PrivateChat.grace - $0.duration(to: now) } }

    /// The person ends it, here at once. False = the core couldn't be told: it is as soon as there is a connection, or ends it by itself.
    @discardableResult
    func end(_ chat: UUID) -> Bool {
        guard let mac = store.selected?.id else { return true }
        let room = sessions[mac]?.rooms[chat], talk = talks[mac]?[chat]
        sessions[mac]?.rooms[chat] = nil
        talks[mac]?[chat] = nil
        guard room?.ended == nil, let mount = room?.mount ?? (talk?.start != nil || talk?.document != nil ? talk?.mount : nil) else { return true }
        release(mount, of: mac)
        return state == .live
    }

    // MARK: the Macs

    func select(_ id: UUID) throws {
        guard id != store.selected?.id else { return }
        try moving { try store.select(id) }
    }

    func add(_ mac: Mac) throws { try moving { try store.add(mac) } }

    func edit(_ mac: Mac) throws {
        let was = store.selected
        try store.edit(mac)
        stopTelling(mac.id)
        told[mac.id] = nil
        if store.selected?.target != was?.target { connect() }
    }

    func pairAgain(_ id: UUID, fingerprint: String) throws {
        close()
        defer { connect() }
        (sessions[id], talks[id], desks[id], pushTroubles[id], told[id]) = (nil, nil, nil, nil, nil)
        try store.pairAgain(id, fingerprint: fingerprint)
    }

    /// The host key of a computer nobody has accepted yet. Neither the user name nor a key is sent.
    func fingerprint(host: String, port: Int) async throws(LinkEnd) -> String {
        guard let key else { throw LinkEnd(.lost(keyProblem ?? "")) }
        let link = SSHLink(target: Target(host: host, port: port, user: "", fingerprint: nil), key: key)
        link.open()
        do { _ = try await link.next() } catch {
            if case .unknownHost(let seen) = error.reason { return seen }
            throw error
        }
        link.close()
        throw LinkEnd(.wire(.malformed)) // can't be: without a pin there is no first frame
    }

    /// Has a Mac forget this device's notifications and chats. When that isn't certain it throws, and nothing is removed here:
    /// `remove` or `keep` comes next either way.
    func leave(_ mac: Mac) async throws {
        leaving = mac.id
        stopTelling(mac.id)
        told[mac.id] = nil
        if mac.id == store.selected?.id { close() }
        guard let key else { throw LinkEnd(.lost(keyProblem ?? "")) }
        let link = SSHLink(target: mac.target, key: key, patience: .seconds(10))
        let attachment = Attachment(link: link, shellId: store.shellId, device: .here, onFrame: { _ in }, onEnd: { _ in })
        let late = Task {
            try await Task.sleep(for: .seconds(15))
            link.close()
        }
        defer { late.cancel() }
        do {
            _ = try await attachment.attach()
            do { try await attachment.pushUnregister() } catch is Attachment.Unsupported {} // then it has none of this device's
        } catch {
            link.close()
            throw error
        }
        await attachment.detach()
        sessions[mac.id]?.acks = [:]
    }

    func remove(_ mac: Mac) throws {
        defer { leaving = nil }
        (sessions[mac.id], talks[mac.id], desks[mac.id], pushTroubles[mac.id], told[mac.id]) = (nil, nil, nil, nil, nil)
        if mac.id == store.selected?.id { try moving { try store.remove(mac.id) } } else { try store.remove(mac.id) }
    }

    func keep() {
        leaving = nil
        if state == .idle { connect() }
    }

    /// To another Mac. The old connection is closed first; one that can't be saved leaves this one as it was.
    private func moving(_ change: () throws -> Void) throws {
        let had = store.selected, rooms = had.flatMap { sessions[$0.id]?.rooms.keys.map { $0 } } ?? []
        try change()
        if let had, had.id != store.selected?.id { for chat in rooms { leave(chat, of: had.id) } }
        connect()
        switching = had != nil && state == .connecting
    }
}
