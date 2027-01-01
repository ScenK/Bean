import BeanLink
import Foundation

/// A chat as the list shows it.
nonisolated struct Chat: Identifiable, Equatable, Sendable {
    let id: UUID
    var title: String
    var updatedAt: Date
    var starred = false
    var group: String?
    /// The Discord thread it is linked to; "" = its name isn't known.
    var linkedTo: String?
    var activity: ChatActivity?

    var isHome: Bool { id == homeChat }
    var name: String { title.isEmpty ? "Untitled chat" : title }

    /// The one thing to know of what goes on in it, the most pressing first.
    enum Badge: String { case working = "Working", awaiting = "Waiting for you", live = "Agent session open" }
    var badge: Badge? { activity.flatMap { $0.working ? .working : $0.awaiting ? .awaiting : $0.live ? .live : nil } }

    /// `read` = what was shown here, nil = not known yet. `since` = when this device began to follow the Mac: what is older isn't new to anybody.
    func isUnread(read: [UUID: Date]?, since: Date?) -> Bool { read.map { updatedAt > $0[id] ?? since ?? .distantFuture } ?? false }
}

extension Chat {
    nonisolated init?(_ row: ChatListing) {
        guard let id = UUID(uuidString: row.id) else { return nil }
        self.init(id: id, title: row.title, updatedAt: WireRow.date(row.updatedAt) ?? .distantPast, starred: row.starred, group: row.groupName, linkedTo: row.linkedTo, activity: row.activity)
    }
}

/// The core's list of chats, kept in step by its events. Pure.
nonisolated struct ChatList: Equatable, Sendable {
    struct Group: Identifiable, Equatable {
        let title: String
        var chats: [Chat]
        var id: String { title }
    }

    /// nil = the core never said.
    private(set) var rows: [Chat]?
    /// What came while the core was asked: its answer can be older than these, and be handed over after them.
    private var early: [ChatListChange]?

    subscript(_ id: UUID) -> Chat? { rows?.first { $0.id == id } }

    mutating func asked() { early = [] }

    /// nil = it didn't answer: what was there stays.
    mutating func answered(_ listed: [ChatListing]?) {
        let changes = early ?? []
        early = nil
        guard let listed else { return }
        rows = listed.compactMap(Chat.init)
        changes.forEach { apply($0) }
    }

    /// True = ask for the list again.
    mutating func take(_ change: ChatListChange) -> Bool {
        early?.append(change)
        apply(change)
        return change == .refresh
    }

    private mutating func apply(_ change: ChatListChange) {
        switch change {
        case .upsert(let row):
            guard let chat = Chat(row) else { return }
            if let at = rows?.firstIndex(where: { $0.id == chat.id }) { rows![at] = chat } else { rows?.append(chat) }
        case .delete(let id): rows?.removeAll { $0.id == UUID(uuidString: id) }
        case .refresh: break
        }
    }

    /// Starred, then by day: today, the two latest days before it, and the rest (the desktop's `groupThreads`). Home has a row of its own.
    func groups(now: Date, calendar: Calendar = .current) -> [Group] {
        let chats = (rows ?? []).filter { !$0.isHome }.sorted { ($1.updatedAt, $0.id.uuidString) < ($0.updatedAt, $1.id.uuidString) }
        var groups = [Group(title: "Starred", chats: chats.filter(\.starred))].filter { !$0.chats.isEmpty }
        var days = 0, last: Date?
        for chat in chats where !chat.starred {
            let day = calendar.startOfDay(for: chat.updatedAt)
            if day == last || days > 2 {
                groups[groups.count - 1].chats.append(chat)
                continue
            }
            let isToday = calendar.isDate(day, inSameDayAs: now)
            if !isToday { days += 1 }
            last = day
            groups.append(Group(title: isToday ? "Today" : days > 2 ? "Earlier" : day.formatted(.dateTime.month(.abbreviated).day()), chats: [chat]))
        }
        return groups
    }

    /// Those whose name or group has the words, or that the core found (`hits`), newest first.
    func matches(_ query: String, hits: [UUID: String], home: String) -> [Chat] {
        (rows ?? []).filter { chat in
            hits[chat.id] != nil || [chat.isHome ? home : chat.name, chat.group ?? ""].contains { $0.localizedCaseInsensitiveContains(query) }
        }.sorted { $0.updatedAt > $1.updatedAt }
    }

    /// "now", "5m" or "3h" today, "Nov 20" before.
    static func time(_ date: Date, now: Date, calendar: Calendar = .current) -> String {
        guard calendar.isDate(date, inSameDayAs: now) else { return date.formatted(.dateTime.month(.abbreviated).day()) }
        let minutes = Int(now.timeIntervalSince(date) / 60)
        return minutes < 1 ? "now" : minutes < 60 ? "\(minutes)m" : "\(minutes / 60)h"
    }
}

/// A chat off the record that is open on this device, known only in memory.
nonisolated struct PrivateChat: Identifiable, Equatable {
    /// The core keeps a device's chats this long after it went (`DISCONNECT_GRACE_MS`).
    static let grace = Duration.seconds(30 * 60)

    let id: UUID
    let mac: UUID
    /// nil = its Mac is the one that is open.
    let elsewhere: (name: String, left: Duration)?
    var hasEnded = false

    static func minutes(_ left: Duration) -> Int { max(1, Int((left / .seconds(60)).rounded(.up))) }

    var words: String {
        if hasEnded { return PrivateWords.ended }
        guard let elsewhere else { return "Private chat · still open" }
        return "Private chat on \(elsewhere.name) · ends in about \(Self.minutes(elsewhere.left)) min unless you go back"
    }

    static func == (a: PrivateChat, b: PrivateChat) -> Bool { (a.id, a.mac, a.words) == (b.id, b.mac, b.words) }
}

extension SyncedChat {
    /// It opens as a chat here, and isn't one yet.
    nonisolated var opens: Bool { adoptable && boundDesktopId == nil }
}
