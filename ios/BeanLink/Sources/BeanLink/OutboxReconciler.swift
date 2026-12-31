import Foundation

/// What became of the things this device asked of one chat, when an answer can be lost on the way. Pure: it says what is known and which
/// requests may go out again by themselves; the caller keeps the requests, sends them and gives the answers back.
///
/// The core answers the same request again as it did the first time, but only while it still knows it: for the same client (a `detach`,
/// or the end of the grace, makes this device another one), in the same opening of the room, and for its last 256. `reconcile` sends again only when
/// all of that holds, and only a `turn` or a `card`: the room's revs say how many of those it took since. Everything else whose answer was lost stays
/// `checking`, until the chat shows it or the person decides: never "not sent".
public struct OutboxReconciler: Sendable {
    public enum Op: Equatable, Sendable {
        /// A `RoomSend`. A Try again keeps the row it is for when agents share that one, so its own id may never be a row's.
        case turn
        /// A `RoomAgentSend`, Bean's leg included. The core remembers the last of all chats together, so nothing here proves it knows this one:
        /// it never goes out again.
        case agents
        /// A `RoomLegRetry`. As `agents`.
        case legRetry(rowId: String, agent: String)
        /// A `RoomCard`. `state` = the card's when it was tapped.
        case card(id: String, state: String = "pending")
        /// A `RoomPlanDo`, on the plan as the person saw it. Its own fence (`generation`) can't tell a repeat, so it never goes out again.
        case plan(id: String, generation: Int)
        /// A `RoomStageImage`. Nothing names the image before its answer, and dropping the chat's images forgets the answers too: a lost one is
        /// only staged anew.
        case image
    }

    public enum Status: Equatable, Sendable {
        /// Its answer may still come on this connection.
        case sending
        /// "Checking…": its answer was lost, and it may have arrived.
        case checking
        /// It waits its turn in the core.
        case queued
        /// It waits in the core and won't go by itself: `roomQueue` sends or cancels it.
        case unsent
        /// The core has it.
        case taken
        /// These agents (or `bean`) didn't get it: `legRetries`. The others did, or with `unsure` some of them may not have, and nobody knows which.
        case partly([String], unsure: Bool = false)
        /// The core had it waiting and has it no more: cancelled, maybe on another device. The core takes a message out of its queue one change
        /// before the turn shows, so give it a moment before saying so.
        case withdrawn
        /// Surely not done, and why, in the core's words. `actedBy` = the kind of device that used the card first.
        case refused(String, actedBy: String? = nil)
        /// Stage it anew, with a new id.
        case notStaged
    }

    public enum Answer: Equatable, Sendable {
        case turn(RoomSendReply)
        case agents(RoomAgentSendReply)
        case card(RoomCardReply)
        case done(RoomDone)
        case image(RoomStageImageReply)
    }

    public struct Item: Equatable, Sendable {
        public let id: UUID
        public let op: Op
        public fileprivate(set) var status = Status.sending
        /// What the core knows it by: the client this device was, and where the room was, as it went out. No room = nothing to go by.
        fileprivate let client: Int
        fileprivate let sentAt: RoomCursor?
        /// The core's answer was as of here.
        fileprivate var admittedAt: RoomCursor?
        fileprivate var answered = false
        /// The core itself can't say whether every agent has it ("Delivery unknown").
        fileprivate var unsure = false
        /// The agents of an `.agents` that didn't get it at some point.
        fileprivate var legs: [String: Leg] = [:]
    }

    fileprivate enum Leg: Equatable, Sendable {
        /// Said in this opening of the room, which marks the leg until somebody asks again.
        case missed(String)
        /// Asked again, by this device or another, and nobody here knows how that went.
        case asked
        /// Asked again, and it has it, as of here.
        case got(RoomCursor)
    }

    /// The messages, and the cards, a room remembers (`SENDS_KEPT`). Each is a rev of its own at least, so revs count them.
    static let kept = 256
    static let alreadySent = "That message was already sent."

    /// In the order they went out.
    public private(set) var items: [Item] = []

    public init() {}

    public func status(of id: UUID) -> Status? { items.first { $0.id == id }?.status }

    /// `op` is about to go out as `id`, its `clientMsgId`. `client` = `Attachment.clientId`; `cursor` = the room's, nil when the request makes the chat.
    public mutating func sending(_ id: UUID, _ op: Op, client: Int, at cursor: RoomCursor?) {
        items.removeAll { $0.id == id }
        items.append(Item(id: id, op: op, client: client, sentAt: cursor))
        if case .legRetry(let rowId, let agent) = op { changeLegs(of: rowId) { $0[agent] = .asked } }
    }

    public mutating func forget(_ id: UUID) { items.removeAll { $0.id == id } }

    public mutating func answered(_ id: UUID, _ answer: Answer) {
        change(id) { item in
            item.answered = true
            switch answer {
            case .turn(.admitted(let cursor, let state)):
                item.admittedAt = cursor
                item.status = state == .queued ? .queued : .taken
            case .agents(.sent(let cursor, let legs)):
                item.admittedAt = cursor
                let refused = legs.filter { $0.state == "refused" }.map(\.agent)
                item.unsure = legs.contains { $0.state != "refused" && $0.reason != nil }
                for agent in refused { item.legs[agent] = .missed(cursor.incarnation) }
                item.status = Self.legs(refused.sorted(), unsure: item.unsure)
            case .turn(.refused(Self.alreadySent, _)): item.status = .taken
            case .agents(.refused(Self.alreadySent, _, _)): // not to whom
                item.unsure = true
                item.status = .checking
            case .turn(.refused(let why, let by)), .agents(.refused(let why, _, let by)), .card(.refused(let why, let by)), .done(.refused(let why, _, let by)):
                item.status = .refused(why, actedBy: by)
            case .image(.refused(let why)): item.status = .refused(why)
            case .card(.accepted), .done(.done), .image: item.status = .taken
            }
        }
        guard case .agents(.sent(let cursor, let legs)) = answer, case .legRetry(let rowId, let agent)? = items.first(where: { $0.id == id })?.op,
              let leg = legs.first(where: { $0.agent == agent }) else { return }
        changeLegs(of: rowId) { $0[agent] = leg.state == "refused" ? .missed(cursor.incarnation) : leg.reason == nil ? .got(cursor) : .asked }
    }

    /// The call threw. Only what surely never ran is a no.
    public mutating func failed(_ id: UUID, _ error: Error) {
        change(id) { item in
            switch error {
            case let no as Attachment.CallFailed where no.message != "This shell is no longer attached to the core.":
                item.answered = true
                item.status = .refused(no.message)
            case is Attachment.Unsupported, is SSHLink.OutboxFull:
                item.answered = true
                item.status = .refused(error.localizedDescription)
            default: item.status = .checking // the connection, or an answer this build can't read
            }
        }
    }

    /// The connection ended: what it hadn't answered may have arrived.
    public mutating func disconnected() {
        for i in items.indices where items[i].status == .sending { items[i].status = .checking }
    }

    /// What the chat shows of each now. Returns those to send again, the same request under the same id, in this order: the core tells a
    /// repeat from a new one. Call it after every change of the replica and every answer; a view that isn't the core's word on this connection says nothing.
    public mutating func reconcile(with replica: RoomReplica, client: Int) -> [UUID] {
        guard let view = replica.current else { return [] }
        var again: [UUID] = []
        for i in items.indices where items[i].status != .sending {
            Self.readLegs(&items[i], in: view)
            let status = Self.read(items[i], in: view)
            items[i].status = status
            guard status == .checking, !items[i].answered else { continue }
            guard Self.isKnown(items[i], in: view, to: client) else { continue }
            items[i].status = .sending
            again.append(items[i].id)
        }
        return again
    }

    /// A retry for each leg of `id` that the chat says didn't get there, and for no other: requests of their own, with ids of their own, to be
    /// sent when the person asks. Empty once the room was opened again: the core forgot what was asked.
    public func legRetries(of id: UUID, in replica: RoomReplica, mountId: UUID, newId: () -> UUID = { UUID() }) -> [RoomLegRetry] {
        guard let view = replica.current, let item = items.first(where: { $0.id == id }), item.op == .agents else { return [] }
        return Self.failedLegs(id.wire, in: view).map {
            RoomLegRetry(chatId: replica.chatId, mountId: mountId, clientMsgId: newId(), incarnation: view.cursor.incarnation, rowId: id.wire, agent: $0)
        }
    }

    // MARK: reading the chat

    private static func isKnown(_ item: Item, in view: RoomReplica.View, to client: Int) -> Bool {
        switch item.op {
        case .turn, .card: break
        case .agents, .legRetry, .plan, .image: return false
        }
        guard let sentAt = item.sentAt else { return false }
        return item.client == client && sentAt.incarnation == view.cursor.incarnation && view.cursor.rev - sentAt.rev < kept
    }

    /// What is said of a leg stands below its row, and a message never moves: a view that holds the row holds these too.
    private static func failedLegs(_ rowId: String, in view: RoomReplica.View) -> [String] {
        view.rows.compactMap { row in
            guard let retry = row.fields["deliveryRetry"], retry["rowId"]?.text == rowId else { return nil }
            return retry["agent"]?.text
        }
    }

    /// A mark says an agent didn't get it. One that went means it was asked again, not that it has it.
    private static func readLegs(_ item: inout Item, in view: RoomReplica.View) {
        let id = item.id.wire, opening = view.cursor.incarnation
        guard item.op == .agents, !isAhead(item.admittedAt, of: view), view.rows.contains(where: { $0.id == id }) else { return }
        let marked = Set(failedLegs(id, in: view))
        for agent in marked {
            switch item.legs[agent] {
            case .asked: break // the mark may be from before that
            case .got(let at) where isAhead(at, of: view): break
            default: item.legs[agent] = .missed(opening)
            }
        }
        for (agent, leg) in item.legs where leg == .missed(opening) && !marked.contains(agent) { item.legs[agent] = .asked }
    }

    /// The core's answer is about something later than this view.
    private static func isAhead(_ at: RoomCursor?, of view: RoomReplica.View) -> Bool {
        at.map { $0.incarnation == view.cursor.incarnation && $0.rev > view.cursor.rev } ?? false
    }

    private static func legs(_ failed: [String], unsure: Bool) -> Status { failed.isEmpty ? (unsure ? .checking : .taken) : .partly(failed, unsure: unsure) }

    private static func read(_ item: Item, in view: RoomReplica.View) -> Status {
        let id = item.id.wire
        func row(_ id: String) -> WireRow? { view.rows.first { $0.id == id } }
        let waiting = view.meta["queue"]?.list?.first { $0["id"]?.text == id }
        if isAhead(item.admittedAt, of: view) { return item.status }

        switch item.op {
        case .turn:
            if item.status == .taken { return .taken }
            if case .refused = item.status { return item.status }
            if let waiting { return waiting["unsent"] == .bool(true) ? .unsent : .queued }
            if view.meta["turn"]?["id"]?.text == id || row(id) != nil { return .taken }
            // Admitted to the queue, and in no place it could be. A row above the tail, or a queue lost with its core, can't be told from that.
            return item.admittedAt?.incarnation == view.cursor.incarnation && !view.hasMoreBefore ? .withdrawn : .checking
        case .agents:
            if case .refused = item.status { return item.status }
            // Marked now, or said before the room was opened again: that has no marks any more, but whoever didn't get it still didn't.
            let failed = Set(failedLegs(id, in: view)).union(item.legs.compactMap { if case .missed = $0.value { $0.key } else { nil } })
            // The row says it was asked, not that everyone else has it: only an answer does.
            return legs(failed.sorted(), unsure: item.unsure || !item.answered || item.legs.contains { $0.value == .asked && !failed.contains($0.key) })
        // The chat takes back "didn't get it" as the retry starts, so that proves nothing.
        case .legRetry: return item.status
        case .card(let cardId, let state):
            guard item.status == .checking, let now = row(cardId)?.fields["state"]?.text else { return item.status }
            return now == state ? .checking : .taken
        case .plan(let planId, let generation):
            guard item.status == .checking else { return item.status }
            let plan = view.meta["plan"]
            // It moved on, by this or by someone else's tap: a repeat would be refused either way.
            return plan?["planId"]?.text == planId && plan?["generation"]?.number == Double(generation) ? .checking : .taken
        case .image:
            if item.status == .checking { return .notStaged } // nothing can name it now
            // What was staged goes with the room.
            return item.status == .taken && item.sentAt?.incarnation != view.cursor.incarnation ? .notStaged : item.status
        }
    }

    private mutating func changeLegs(of rowId: String, _ how: (inout [String: Leg]) -> Void) {
        if let i = items.firstIndex(where: { $0.op == .agents && $0.id.wire == rowId }) { how(&items[i].legs) }
    }

    private mutating func change(_ id: UUID, _ how: (inout Item) -> Void) {
        if let i = items.firstIndex(where: { $0.id == id }) { how(&items[i]) }
    }
}
