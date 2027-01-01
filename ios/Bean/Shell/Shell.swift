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
        /// The newest post there is where the end of Home is on the screen, and the last one the core was told of.
        var homeEnd: String?, homeTold: String?
        var synced: [SyncedChat] = []
        /// Mounts that were let go without a connection to say so on.
        var owed: [UUID] = []
        /// When its last connection ended; nil = there is one.
        var left: ContinuousClock.Instant?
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

    private static func ssh(_ call: Call) -> Dialed {
        let link = SSHLink(target: call.mac.target, key: call.key)
        return Dialed(wire: Attachment(link: link, shellId: call.shellId, device: .here, acks: call.acks, onFrame: call.onFrame, onEnd: call.onEnd)) { link.close() }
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
        if let mac = store.selected?.id { for chat in sessions[mac, default: Session()].rooms.keys { load(chat, of: mac) } }
        if state == .idle { connect() }
    }

    /// Hangs up; the core keeps this device's chats for a while, and its notifications.
    func close() {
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
                _ = try await dialed.wire.attach()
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

    /// Gets the whole list of chats, and forgets those that aren't there any more.
    private func askList(_ connection: Connection) async {
        let mac = connection.macId
        guard isCurrent(connection), let wire = dialed?.wire else { return }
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
    func view(of chat: UUID) -> RoomReplica.View? { store.selected.flatMap { sessions[$0.id]?.rooms[chat]?.replica.view } }

    private func room(_ chat: UUID) -> Room? { store.selected.flatMap { sessions[$0.id]?.rooms[chat] } }

    /// `view` is the core's word, not what was kept or is being caught up with.
    func isCurrent(_ chat: UUID) -> Bool { state == .live && room(chat)?.replica.current != nil }
    func gone(_ chat: UUID) -> RoomReplica.Gone? { room(chat)?.replica.gone }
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
    }

    /// The person went to another chat. One off the record stays open, as it would end; of any other the disk has the rows, and the core isn't
    /// told any longer that it is open here.
    func leave(_ chat: UUID) {
        if let mac = store.selected?.id { leave(chat, of: mac) }
    }

    private func leave(_ chat: UUID, of mac: UUID) {
        guard chat != homeChat, let room = sessions[mac]?.rooms[chat], room.replica.view?.isPrivate != true else { return }
        let library = store.library(of: mac)
        if room.unsaved, let view = room.replica.view, let pass = library.pass(for: chat) { Task { try? await library.save(view, pass) } }
        sessions[mac]!.rooms[chat] = nil
        release(room.mount, of: mac)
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
    var listFailed: Bool { session?.listFailed ?? false }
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
            return (sessions[mac.id]?.rooms ?? [:]).filter { $0.value.replica.view?.isPrivate == true }.keys.sorted { $0.uuidString < $1.uuidString }
                .map { PrivateChat(id: $0, mac: mac.id, elsewhere: here ? nil : (mac.name, left)) }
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

    /// `post` = the newest one in Home, when its end is on the screen; else nil.
    func homeShows(post: String?, of mac: UUID) {
        sessions[mac]?.homeEnd = post
        markHomeSeen()
    }

    /// Only for a person who is there: the desktop's `homeSeen`.
    private func markHomeSeen() {
        guard gaze.inFront, gaze.chat == homeChat, isCurrent(homeChat), gaze.input.map({ $0.duration(to: .now) <= .seconds(120) }) == true,
              let mac = store.selected?.id, let post = sessions[mac]?.homeEnd, post != sessions[mac]?.homeTold else { return }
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

    private func ask<Answer: Sendable>(_ question: (any Wire) async throws -> Answer) async throws -> Answer {
        guard state == .live, let wire = dialed?.wire, let mac = store.selected?.id else { throw LinkEnd(.closed) }
        let mine = Connection(macId: mac, generation: attempt)
        let answer = try await question(wire)
        guard isCurrent(mine) else { throw LinkEnd(.closed) }
        return answer
    }

    // MARK: what the person looks at

    /// `chat` = the one on the screen, nil = none; `inFront` = nothing of the system's is over the app.
    func look(at chat: UUID?, inFront: Bool) {
        guard (gaze.chat, gaze.inFront) != (chat, inFront) else { return }
        (gaze.chat, gaze.inFront) = (chat, inFront)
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
            if let held, let pass, library.isValid(pass) { sessions[mac]!.rooms[chat]!.replica = RoomReplica(chatId: chat, held: held) }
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
        if case .push(let mount, let seq, _, _) = frame { sessions[mac, default: Session()].acks[mount] = seq }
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
        defer { if replica.current != nil { markRead() } }
        guard replica.view != was else { return asks }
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

    // MARK: the Macs

    func select(_ id: UUID) throws {
        guard id != store.selected?.id else { return }
        try moving { try store.select(id) }
    }

    func add(_ mac: Mac) throws { try moving { try store.add(mac) } }

    func edit(_ mac: Mac) throws {
        let was = store.selected
        try store.edit(mac)
        if store.selected?.target != was?.target { connect() }
    }

    func pairAgain(_ id: UUID, fingerprint: String) throws {
        close()
        defer { connect() }
        sessions[id] = nil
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
        sessions[mac.id] = nil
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
