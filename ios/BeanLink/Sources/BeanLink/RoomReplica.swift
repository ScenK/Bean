import Foundation

/// One connection to one core: `generation` goes up with each new `Attachment`, so what an old one still brings is never taken for this one's.
public struct Connection: Hashable, Sendable {
    public var macId: UUID
    public var generation: Int
    public init(macId: UUID, generation: Int) {
        self.macId = macId
        self.generation = generation
    }
}

/// What this device holds of a chat, kept in step with the core's room. Pure: it asks nothing itself. Every change hands back the
/// `Request`s to run, and the caller runs them outside `onFrame` (an answer comes through the same loop) and gives each answer back
/// under its ticket. A ticket that isn't in `outstanding` any more is over: cancel its call; its answer would be ignored.
/// The rules are those of the desktop's room-view.ts; packages/host/__test__/fixtures/wire/room-replay.json holds both to the same decisions.
public struct RoomReplica: Sendable {
    public struct View: Codable, Equatable, Sendable {
        public var cursor: RoomCursor
        /// Every row, or with `hasMoreBefore` only the newest ones, maybe under a notice (`isNotice`).
        public var rows: [WireRow]
        public var meta: JSON
        public var hasMoreBefore: Bool
        /// The newest time among the rows above.
        public var newestAtBefore: String?
        /// Those above too.
        public var totalCount: Int

        /// A notice over a page that cut a batch isn't a row of the room: it goes once the page before is in.
        public static func isNotice(_ row: WireRow) -> Bool { row.id.hasPrefix("trim:") }
        var first: String? { rows.first { !Self.isNotice($0) }?.id }

        /// Off the record, now or once: nothing of it goes to disk. So is one that doesn't say.
        public var isPrivate: Bool { meta["incognito"] != .bool(false) || meta["notSaved"] != .bool(false) }

        /// Only its newest `limit` rows, as the core would hand them out: `newestAtBefore` counts those let go.
        public func tail(_ limit: Int) -> View {
            guard rows.count > limit else { return self }
            var next = self
            next.rows = Array(rows.suffix(limit))
            next.hasMoreBefore = true
            for row in rows.dropLast(limit) { next.passed(row) }
            return next
        }
    }

    public struct Ticket: Hashable, Sendable {
        public let connection: Connection
        public let chatId: UUID
        public let attempt: Int
    }

    public enum Request: Equatable, Sendable {
        /// `roomSubscribe`. `since` = what is held; nil = the room afresh.
        case subscribe(Ticket, since: RoomCursor?, tailLimit: Int?)
        case loadOlder(Ticket, RoomCursor, before: String, limit: Int)

        public var ticket: Ticket {
            switch self {
            case .subscribe(let ticket, _, _), .loadOlder(let ticket, _, _, _): ticket
            }
        }
    }

    /// How many frames, and bytes of them, may wait for a subscribe's answer. Past it they are let go and the room is asked for afresh.
    struct Bounds { var frames = 256, bytes = 2 * 1024 * 1024 }
    /// The contract's ROOM_PAGE_MAX.
    static let pageMax = 500
    private static let pageTries = 3

    private struct Asking {
        let ticket: Ticket
        let since: RoomCursor?
        var early: [RoomPush] = []
        var bytes = 0
        var overflowed = false
    }
    private struct Paging {
        /// nil while a subscribe is on its way: it goes on after that.
        var ticket: Ticket?
        let limit: Int
        /// The first row when it was asked.
        var before = ""
        var tries = 0
    }

    public let chatId: UUID
    public private(set) var view: View?
    /// The chat is gone for this device: `private`, `deleted`, or nil in it when the core only said it isn't there.
    public private(set) var gone: Gone?
    public struct Gone: Equatable, Sendable { public var reason: String?, device: String? }

    private let tailLimit: Int?
    private let bounds: Bounds
    private var connection: Connection?
    private var asking: Asking?
    private var paging: Paging?
    private var attempts = 0
    /// The view was answered for on this connection, and nothing was missed since.
    private var confirmed = false

    /// `held` = what this device kept of it. `tailLimit` = hold only about that many of the newest rows and page back for the rest; nil = the whole room.
    public init(chatId: UUID, held: View? = nil, tailLimit: Int? = 80) { self.init(chatId: chatId, held: held, tailLimit: tailLimit, bounds: Bounds()) }

    init(chatId: UUID, held: View? = nil, tailLimit: Int?, bounds: Bounds) {
        self.chatId = chatId
        view = held
        self.tailLimit = tailLimit
        self.bounds = bounds
    }

    /// The view when it is the core's word on this connection, not what was left from the last one or is being asked for again.
    public var current: View? { confirmed ? view : nil }
    public var outstanding: Set<Ticket> { Set([asking?.ticket, paging?.ticket].compactMap { $0 }) }
    public var isPaging: Bool { paging != nil }

    // MARK: what happens to it

    /// A new connection is attached (before its `chatAttach`: frames are held from here on). What was asked on the old one is over.
    public mutating func connected(_ connection: Connection) -> [Request] {
        guard gone == nil else { return [] }
        self.connection = connection
        paging = nil
        return ask(since: view?.cursor)
    }

    /// The connection ended.
    public mutating func disconnected() {
        connection = nil
        confirmed = false
        asking = nil
        paging = nil
    }

    /// Asks again after a `subscribeFailed` that wasn't the end.
    public mutating func resubscribe() -> [Request] { gone == nil && connection != nil && asking == nil ? ask(since: nil) : [] }

    /// A frame of `connection`'s; others than this chat's are left alone.
    public mutating func receive(_ frame: Frame, on connection: Connection) -> [Request] {
        guard gone == nil, connection == self.connection else { return [] }
        switch frame {
        case .room(let push) where push.cursor.chatId == chatId.wire:
            if asking != nil {
                hold(push)
                return []
            }
            guard var next = view else { return [] }
            let step = next.follow(push)
            view = next
            return recover(step)
        case .roomDeleted(let deleted) where deleted.chatId == chatId.wire:
            // Of an opening other than the one held: ask, and the core says whether there is still a chat.
            if let view, view.cursor.incarnation != deleted.incarnation { return asking == nil ? ask(since: nil) : overflow() }
            end(Gone(reason: deleted.reason, device: deleted.device))
            return []
        default: return []
        }
    }

    public mutating func subscribed(_ answer: RoomSubscribed, for ticket: Ticket) -> [Request] {
        guard let asked = asking, asked.ticket == ticket else { return [] }
        asking = nil
        var next: View
        switch answer {
        case .snapshot(let s):
            guard s.cursor.chatId == chatId.wire else { return stopPaging() }
            next = View(cursor: s.cursor, rows: s.items, meta: s.meta, hasMoreBefore: s.hasMoreBefore, newestAtBefore: s.newestAtBefore, totalCount: s.totalCount)
        case .delta(let cursor, let deltas):
            guard let held = view, held.cursor == asked.since else { return ask(since: nil) }
            next = held
            for delta in deltas { if next.follow(.delta(delta)).isBehind { return ask(since: nil) } }
            guard next.cursor == cursor else { return ask(since: nil) }
        }
        view = next
        confirmed = true
        if asked.overflowed { return ask(since: nil) }
        for push in asked.early {
            let step = next.follow(push)
            view = next
            if step.isBehind { return recover(step) }
        }
        return goOnPaging()
    }

    /// `CallFailed` = the core's no; anything else, the connection's.
    public mutating func subscribeFailed(_ error: Error, for ticket: Ticket) {
        guard asking?.ticket == ticket else { return }
        asking = nil
        paging = nil
        if (error as? Attachment.CallFailed)?.message == "That chat isn't here any more." { end(Gone()) }
    }

    /// Loads the page above the first row held; nothing when there is none, or one is on its way.
    public mutating func loadOlder(limit: Int? = nil) -> [Request] {
        guard gone == nil, connection != nil, paging == nil, let view, view.hasMoreBefore else { return [] }
        paging = Paging(limit: min(Self.pageMax, max(1, limit ?? tailLimit ?? Self.pageMax)))
        return goOnPaging()
    }

    public mutating func paged(_ page: RoomPage, for ticket: Ticket) -> [Request] {
        guard let asked = paging, asked.ticket == ticket else { return [] }
        paging?.ticket = nil
        guard asking == nil, var next = view else { return [] } // it goes on once that is answered
        switch page {
        case .snapshotRequired(let at):
            // Rows can't be added to what was held when this was asked. The room afresh is right whatever came since.
            return at.chatId == next.cursor.chatId ? ask(since: nil) : stopPaging()
        case .page(let at, let items, let hasMoreBefore, let newestAtBefore):
            // Changes that never came, or another opening.
            if at.incarnation != next.cursor.incarnation || at.rev > next.cursor.rev { return ask(since: nil) }
            // What changed since may be in it, or the rows it goes on top of.
            if at.chatId != next.cursor.chatId || at.rev < next.cursor.rev || next.first != asked.before { return goOnPaging() }
            paging = nil
            let rows = items.filter { !View.isNotice($0) }
            if rows.isEmpty && hasMoreBefore { return [] } // it would never get further
            next.rows = items + next.rows.filter { !View.isNotice($0) }
            next.hasMoreBefore = hasMoreBefore
            next.newestAtBefore = newestAtBefore
            view = next
            return []
        }
    }

    public mutating func pageFailed(for ticket: Ticket) {
        if paging?.ticket == ticket { paging = nil }
    }

    // MARK: how

    private mutating func ticket() -> Ticket? {
        attempts += 1
        return connection.map { Ticket(connection: $0, chatId: chatId, attempt: attempts) }
    }

    private mutating func ask(since: RoomCursor?) -> [Request] {
        guard let ticket = ticket() else { return [] }
        asking = Asking(ticket: ticket, since: since)
        confirmed = false // until an answer is in, also when this one fails
        paging?.ticket = nil
        // Asked afresh, a tail keeps what was paged in, as far as one answer goes.
        let tail = tailLimit.map { min(Self.pageMax, max($0, view?.rows.count ?? 0)) }
        return [.subscribe(ticket, since: since, tailLimit: tail)]
    }

    private mutating func recover(_ step: View.Step) -> [Request] {
        switch step {
        case .took, .had: []
        // The view is whole, only behind: the core may still have what is missing.
        case .gap: ask(since: view?.cursor)
        case .lost: ask(since: nil)
        }
    }

    private mutating func hold(_ push: RoomPush) {
        guard asking?.overflowed == false else { return }
        let size = (try? JSONEncoder().encode(push).count) ?? bounds.bytes
        guard asking!.early.count < bounds.frames, asking!.bytes + size <= bounds.bytes else {
            _ = overflow()
            return
        }
        asking!.early.append(push)
        asking!.bytes += size
    }

    /// What waits is let go, so the answer on its way is only good to show meanwhile.
    private mutating func overflow() -> [Request] {
        asking?.overflowed = true
        asking?.early = []
        return []
    }

    private mutating func goOnPaging() -> [Request] {
        guard let page = paging, page.ticket == nil, asking == nil else { return [] }
        guard let view, view.hasMoreBefore, let before = view.first, page.tries < Self.pageTries, let ticket = ticket() else { return stopPaging() }
        paging = Paging(ticket: ticket, limit: page.limit, before: before, tries: page.tries + 1)
        return [.loadOlder(ticket, view.cursor, before: before, limit: page.limit)]
    }

    private mutating func stopPaging() -> [Request] {
        paging = nil
        return []
    }

    private mutating func end(_ why: Gone) {
        disconnected()
        view = nil
        gone = why
    }
}

extension RoomReplica.View {
    enum Step: Equatable {
        case took, had, gap, lost
        var isBehind: Bool { self == .gap || self == .lost }
    }

    /// Takes one push, whole or not at all. A put with a place names either a row held here or one above the tail, and a row new to the
    /// view is new to the room: the core only ever moves a row up.
    mutating func follow(_ push: RoomPush) -> Step {
        // Before "I have that": a room that closes resets at the rev this view has.
        guard push.cursor.chatId == cursor.chatId, push.cursor.incarnation == cursor.incarnation, case .delta(let delta) = push else { return .lost }
        if delta.cursor.rev <= cursor.rev { return .had }
        if delta.cursor.rev != cursor.rev + 1 { return .gap }
        var next = self
        for op in delta.ops { if !next.apply(op) { return .lost } }
        if next.hasMoreBefore && next.first == nil { return .lost } // nothing left to page from
        next.cursor = delta.cursor
        self = next
        return .took
    }

    /// `row` is above the ones held.
    fileprivate mutating func passed(_ row: WireRow) {
        if let time = row.time, newestAtBefore.flatMap(WireRow.date).map({ time > $0 }) ?? true { newestAtBefore = time.formatted(WireRow.iso) }
    }

    /// False = only the core can say what this does to the rows held.
    private mutating func apply(_ op: RoomChange) -> Bool {
        switch op {
        case .unknown: return false
        case .meta(let new): meta = new
        case .remove(let id):
            // Above the tail: whether some are left there, and their newest time, only the core knows.
            guard let at = rows.firstIndex(where: { $0.id == id }) else { return false }
            rows.remove(at: at)
            totalCount -= 1
        case .put(let row, .same):
            if let at = rows.firstIndex(where: { $0.id == row.id }) { rows[at] = row; break }
            guard hasMoreBefore else { return false }
            // A row above changed where it is (a card up there streams): its page brings it, and only its time shows here.
            passed(row)
        case .put(let row, let place):
            if let at = rows.firstIndex(where: { $0.id == row.id }) { rows.remove(at: at) } else { totalCount += 1 }
            if case .after(let id) = place {
                guard let at = rows.firstIndex(where: { $0.id == id }) else { return false }
                rows.insert(row, at: at + 1)
            } else {
                if hasMoreBefore { return false }
                rows.insert(row, at: 0)
            }
        }
        return true
    }
}

extension RoomPush {
    var cursor: RoomCursor {
        switch self {
        case .delta(let delta): delta.cursor
        case .reset(let cursor): cursor
        }
    }
}

extension WireRow {
    static let iso = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    public static func date(_ text: String) -> Date? { (try? Date(text, strategy: iso)) ?? (try? Date(text, strategy: .iso8601)) }
    /// When it was said, of the kinds the time dividers count (core's `newestAt`).
    public var time: Date? { ["user", "reply", "post"].contains(kind) ? fields["at"]?.text.flatMap(Self.date) : nil }
}
