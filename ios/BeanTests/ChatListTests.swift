import XCTest
@testable import Bean
@testable import BeanLink

final class ChatListTests: XCTestCase {
    private var calendar: Calendar {
        var it = Calendar(identifier: .gregorian)
        it.timeZone = .gmt
        return it
    }
    private let now = Date(timeIntervalSince1970: 1_798_027_200) // noon

    private func listing(_ title: String, hoursAgo: Double, starred: Bool = false, id: UUID = UUID(), activity: ChatActivity? = nil) -> ChatListing {
        ChatListing(id: id.wire, title: title, updatedAt: (now - hoursAgo * 3600).formatted(WireRow.iso), agents: [], starred: starred, groupName: starred ? "Work" : nil, activity: activity)
    }
    private func list(_ rows: ChatListing...) -> ChatList {
        var it = ChatList()
        it.asked()
        it.answered(rows)
        return it
    }

    func testStarredThenByDay() {
        let list = list(
            listing("third day", hoursAgo: 73), listing("Home", hoursAgo: 0, id: homeChat), listing("old star", hoursAgo: 900, starred: true), listing("yesterday", hoursAgo: 24),
            listing("long ago", hoursAgo: 500), listing("new star", hoursAgo: 3, starred: true), listing("this morning", hoursAgo: 5), listing("now", hoursAgo: 0), listing("two days", hoursAgo: 49), listing("two days, later", hoursAgo: 48))
        let groups = list.groups(now: now, calendar: calendar)
        XCTAssertEqual(groups.map { $0.chats.map(\.title) }, [["new star", "old star"], ["now", "this morning"], ["yesterday"], ["two days, later", "two days"], ["third day", "long ago"]])
        XCTAssertEqual([groups[0].title, groups[1].title, groups[4].title], ["Starred", "Today", "Earlier"])
        XCTAssertEqual(Set(groups.map(\.id)).count, 5)
        XCTAssertTrue(ChatList().groups(now: now).isEmpty)
    }

    func testSearchTakesNamesGroupsAndWhatTheCoreFound() {
        let found = UUID(), list = list(listing("Groceries", hoursAgo: 2), listing("Untold", hoursAgo: 1, id: found), listing("Plans", hoursAgo: 3, starred: true), listing("Home", hoursAgo: 4, id: homeChat))
        XCTAssertEqual(list.matches("grocer", hits: [:], home: "Mocha").map(\.title), ["Groceries"])
        XCTAssertEqual(list.matches("milk", hits: [found: "…milk…", UUID(): "gone"], home: "Mocha").map(\.title), ["Untold"])
        XCTAssertEqual(list.matches("work", hits: [:], home: "Mocha").map(\.title), ["Plans"])
        XCTAssertEqual(list.matches("moch", hits: [:], home: "Mocha").map(\.id), [homeChat])
    }

    func testWhatAChatSaysOfItself() throws {
        func badge(_ working: Bool, _ live: Bool, _ awaiting: Bool) -> Chat.Badge? { Chat(listing("", hoursAgo: 0, activity: ChatActivity(working: working, live: live, awaiting: awaiting)))?.badge }
        XCTAssertEqual([badge(true, true, true), badge(false, true, true), badge(false, true, false), badge(false, false, false)], [.working, .awaiting, .live, nil])

        let chat = try XCTUnwrap(Chat(listing("", hoursAgo: 1)))
        XCTAssertEqual(chat.name, "Untitled chat")
        XCTAssertFalse(chat.isUnread(read: nil, since: .distantPast), "what was read isn't known yet")
        XCTAssertTrue(chat.isUnread(read: [:], since: now - 7200))
        XCTAssertFalse(chat.isUnread(read: [:], since: now))
        XCTAssertFalse(chat.isUnread(read: [chat.id: chat.updatedAt], since: .distantPast))
        XCTAssertTrue(chat.isUnread(read: [chat.id: chat.updatedAt - 0.001], since: now))
        XCTAssertNil(Chat(ChatListing(id: "x", title: "", updatedAt: "", agents: [], starred: false)))

        XCTAssertEqual([0, 5, 59, 60, 300].map { ChatList.time(now - $0 * 60, now: now, calendar: calendar) }, ["now", "5m", "59m", "1h", "5h"])
    }

    @MainActor func testWhyAChatWasLeft() {
        XCTAssertEqual(ChatScreen.words(.init(reason: "deleted", device: "a Mac"), title: "Lunch"), "“Lunch” was deleted on a Mac.")
        XCTAssertEqual(ChatScreen.words(.init(reason: "private", device: "mac"), title: ""), "This chat went off the record on a Mac.")
        XCTAssertEqual(ChatScreen.words(.init(reason: nil, device: nil), title: nil), "This chat isn't there any more.")
    }

    @MainActor func testWhereThePersonIs() {
        let it = Navigator(), chat = UUID()
        it.showList()
        it.open(chat)
        XCTAssertEqual(it.side, .detail)
        it.left(because: "gone")
        XCTAssertEqual(it.side, .detail)
        XCTAssertEqual([it.chat, it.notice == "gone" ? homeChat : chat], [homeChat, homeChat])
        it.newChat()
        XCTAssertEqual(it.blank, it.chat)
        XCTAssertNil(it.notice)
        let blank = it.chat
        it.newChat()
        XCTAssertEqual(it.chat, blank)
        it.open(chat)
        XCTAssertNil(it.blank)
        it.showList()
        it.deleted()
        XCTAssertEqual(it.chat, homeChat)
        XCTAssertEqual(it.side, .sidebar)
        it.left(because: "gone")
        XCTAssertEqual(it.side, .sidebar)
        it.moved(to: UUID())
        XCTAssertEqual(it.chat, homeChat)
    }
}
