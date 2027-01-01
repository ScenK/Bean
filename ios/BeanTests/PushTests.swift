import UIKit
import XCTest
@testable import Bean
@testable import BeanLink

final class TappedTests: XCTestCase {
    private let mac = UUID(), id = UUID()
    private func tap(_ open: [String: Any]?) -> Tapped? { Tapped(["aps": ["alert": ["body": "x"]], "mac": mac.wire, "open": open as Any]) }

    func testWhatANotificationOpens() {
        XCTAssertEqual(tap(["kind": "home"])?.open, .home(item: nil))
        XCTAssertEqual(tap(["kind": "home", "itemId": "p1"])?.open, .home(item: "p1"))
        XCTAssertEqual(tap(["kind": "chat", "id": id.wire, "itemId": "r1"])?.open, .chat(id, item: "r1"))
        XCTAssertEqual(tap(["kind": "chat", "id": id.wire])?.mac, mac)
        XCTAssertEqual(tap(["kind": "chat"])?.open, .privateChat)
        XCTAssertEqual(tap(["kind": "report", "id": id.wire])?.open, .report(id))
    }

    func testWhatIsNotBeansOpensNothing() {
        for open in [nil, [:], ["kind": "report"], ["kind": "report", "id": "../x"], ["kind": "chat", "id": "x"], ["kind": "new", "id": id.wire]] as [[String: Any]?] { XCTAssertNil(tap(open), "\(open ?? [:])") }
        XCTAssertNil(Tapped([:]))
        XCTAssertNil(Tapped(["mac": "x", "open": ["kind": "home"]]))
        XCTAssertNil(Tapped(["mac": mac.wire, "open": "home"]))
    }

    func testAPostGoesByItsOwnIdOnlyInHome() throws {
        func row(_ id: String, post: String? = nil) -> WireRow {
            try! JSON.object(["id": .string(id), "kind": .string(post == nil ? "reply" : "post"), "text": .string("x"), "postId": post.map(JSON.string) ?? .null]).decode(WireRow.self)
        }
        let rows = [row("p1"), row("row-9", post: "p1"), row("r2")]
        XCTAssertEqual(WireRow.named("p1", in: rows, isHome: true)?.id, "row-9")
        XCTAssertEqual(WireRow.named("p1", in: rows, isHome: false)?.id, "p1")
        XCTAssertEqual(WireRow.named("r2", in: rows, isHome: true)?.id, "r2")
        XCTAssertNil(WireRow.named("row-10", in: rows, isHome: true))
        // Posts that are drawn together: the line that has it.
        let batch = Line.batch("b", count: 2, [.row(rows[1], opens: true), .time(row: "x", .now)])
        XCTAssertTrue(batch.holds("row-9"))
        XCTAssertFalse(batch.holds("x"))
    }

    func testWhyThereAreNoNotifications() {
        let held = "Error: Another device key already registered this phone's notifications."
        XCTAssertEqual(
            PushTrouble(held, isApp: true).words(mac: "Mini", device: "iPad"),
            "Notifications from Mini are off. This iPad was set up there before. On Mini, open Bean Settings → Other devices, turn access off and on again, then reopen Bean here. This ends private chats on your other devices.")
        XCTAssertEqual(
            PushTrouble(held, isApp: false).words(mac: "Mini", device: "iPhone"),
            "Notifications from Mini are off. This iPhone was set up there before. On Mini, remove its old entry from ~/.bean/phones.json, then reopen Bean here.")
        XCTAssertEqual(PushTrouble("10 phones already get notifications from this Bean.", isApp: true).words(mac: "Mini", device: "iPhone"), "Notifications from Mini are off. 10 phones already get notifications from this Bean.")
    }
}

@MainActor
final class ArrivalsTests: XCTestCase {
    private var root: URL!
    private var store: MacStore!
    private var calls: [Shell.Call] = []
    private var clearing: Error?
    /// The connections to Two that were closed.
    private var hungUp = Count()
    private let one = Mac(name: "One", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:one")
    private let two = Mac(name: "Two", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:two")
    private let chat = UUID(), run = UUID()
    private let navigator = Navigator()

    override func setUp() async throws {
        root = .temporaryDirectory.appending(path: UUID().uuidString)
        store = MacStore(root: root)
        for mac in [one, two] { try store.add(mac) }
        try store.select(one.id)
        (calls, clearing, hungUp) = ([], nil, Count())
    }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: root) }

    /// Each Mac has its wire; nil = it can't be reached.
    private func shell(_ first: FakeWire, _ second: FakeWire? = nil) -> Shell {
        Shell(store: store, dial: { [unowned self] call in
            calls.append(call)
            return Shell.Dialed(wire: call.mac.id == one.id ? first : second ?? FakeWire()) { [hungUp, isTwo = call.mac.id == two.id] in if isTwo { hungUp.up() } }
        }, clear: { [unowned self] call in if let clearing { throw clearing } else if call.mac.id == two.id, second == nil { throw LinkEnd(.unreachable("")) } }, pause: { _ in .seconds(60) })
    }

    private func until(_ what: String, line: UInt = #line, _ ok: () async throws -> Bool) async throws {
        for _ in 0..<500 {
            if try await ok() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("never: \(what)", line: line)
        throw CancellationError()
    }

    /// As the pages do: what is shown is open, and the tap goes on as the shell does.
    private func arrive(_ it: Arrivals, _ shell: Shell, _ tap: Tapped, until done: () -> Bool, line: UInt = #line) async throws {
        it.tapped(tap)
        try await until("arrived", line: line) {
            shell.open(navigator.chat)
            it.advance()
            return done()
        }
    }
    private func tap(_ mac: Mac, _ open: [String: Any]) throws -> Tapped { try XCTUnwrap(Tapped(["mac": mac.id.wire, "open": open])) }

    func testAChatOfThisMac() async throws {
        let shell = shell(FakeWire()), it = Arrivals(shell: shell, navigator: navigator)
        shell.resume()
        navigator.managing = true
        try await arrive(it, shell, tap(one, ["kind": "chat", "id": chat.wire, "itemId": "r1"])) { it.watch == nil }
        XCTAssertEqual(navigator.chat, chat)
        XCTAssertEqual(navigator.aim?.item, "r1")
        XCTAssertFalse(navigator.managing)
        XCTAssertNil(navigator.notice)
        let was = navigator.aim
        it.tapped(try tap(one, ["kind": "chat", "id": chat.wire, "itemId": "r1"])) // the same again goes there again
        XCTAssertNotEqual(navigator.aim, was)
        navigator.show(.chats)
        XCTAssertNil(navigator.aim)
        it.tapped(try tap(one, ["kind": "home", "itemId": "p1"]))
        XCTAssertEqual(navigator.chat, homeChat)
        XCTAssertEqual(navigator.aim?.item, "p1")
    }

    func testARowFurtherUpIsLookedForAndNotForever() async throws {
        let wire = FakeWire(), shell = shell(wire), it = Arrivals(shell: shell, navigator: navigator)
        let row = { (id: String) in try! JSON.object(["id": .string(id), "kind": .string("user"), "text": .string("x")]).decode(WireRow.self) }
        await wire.has(older: [[row("b")], [row("a")], [row("z")]])
        shell.resume()
        try await arrive(it, shell, tap(one, ["kind": "chat", "id": chat.wire, "itemId": "a"])) { it.watch == nil }
        XCTAssertEqual(shell.view(of: chat)?.rows.first?.id, "a")
        let other = UUID()
        await wire.has(older: (0..<9).map { [row("c\($0)")] })
        try await arrive(it, shell, tap(one, ["kind": "chat", "id": other.wire, "itemId": "gone"])) { it.watch == nil }
        let asked = await wire.asked.filter { $0 == "older" }.count
        XCTAssertEqual(asked, 2 + Arrivals.mostPages)
    }

    func testAnAnsweredCardIsShownAsItIsNow() async throws {
        let wire = FakeWire(), shell = shell(wire), it = Arrivals(shell: shell, navigator: navigator)
        func card(_ state: String) throws -> WireRow { try JSON.object(["id": .string("c1"), "kind": .string("note"), "state": .string(state), "fallbackText": .string("A note")]).decode(WireRow.self) }
        await wire.shows([try card("pending")])
        shell.resume()
        shell.open(chat)
        try await until("kept") { try await store.library(of: one.id).view(of: chat)?.rows.last?.text("state") == "pending" }
        shell.close()
        // Another opening of the room, where it was answered.
        await wire.shows([try card("saved")])
        shell.resume()
        try await arrive(it, shell, tap(one, ["kind": "chat", "id": chat.wire, "itemId": "c1"])) { it.watch == nil }
        XCTAssertEqual(navigator.chat, chat)
        XCTAssertEqual(shell.view(of: chat)?.rows.last?.text("state"), "saved")
    }

    func testAChatOfAnotherMac() async throws {
        let shell = shell(FakeWire(), FakeWire()), it = Arrivals(shell: shell, navigator: navigator)
        shell.resume()
        try await until("live") { shell.state == .live }
        it.tapped(try tap(two, ["kind": "chat", "id": chat.wire]))
        XCTAssertEqual(store.selected?.id, two.id)
        XCTAssertTrue(shell.switching, "the page is covered as for any other switch")
        navigator.moved(to: two.id) // the page says it too, later
        XCTAssertEqual(navigator.chat, chat)
        try await until("there") { it.advance(); return navigator.notice != nil }
        XCTAssertEqual(navigator.notice, "Switched to Two")
        XCTAssertNil(navigator.back)
    }

    func testAMacThatIsAwayOffersTheWayBack() async throws {
        let shell = shell(FakeWire()), it = Arrivals(shell: shell, navigator: navigator)
        navigator.open(chat)
        shell.resume()
        try await until("live") { shell.state == .live }
        try await arrive(it, shell, tap(two, ["kind": "home"])) { navigator.notice != nil }
        XCTAssertEqual(navigator.notice, "Not connected to Two.")
        XCTAssertEqual(navigator.back?.mac.name, "One")
        navigator.goBack(in: shell)
        XCTAssertEqual(store.selected?.id, one.id)
        XCTAssertEqual(navigator.chat, chat)
        XCTAssertNil(navigator.notice)
        XCTAssertNil(navigator.back)
        it.advance()
        XCTAssertNil(it.watch, "the person went elsewhere")
    }

    func testAMacThatWasRemoved() throws {
        let shell = shell(FakeWire()), it = Arrivals(shell: shell, navigator: navigator)
        try store.remove(two.id)
        it.tapped(try tap(two, ["kind": "chat", "id": chat.wire]))
        XCTAssertEqual(navigator.notice, "That notification is from a Mac that isn't set up on this \(DeviceKind.here.name) any more.")
        XCTAssertEqual(store.selected?.id, one.id)
        XCTAssertEqual(navigator.chat, homeChat)
    }

    func testADeletedChatIsForgotten() async throws {
        let shell = shell(FakeWire(missing: [chat])), it = Arrivals(shell: shell, navigator: navigator), library = store.library(of: one.id)
        try await library.save(Sample.view(chat), XCTUnwrap(library.pass(for: chat)))
        shell.resume()
        try await arrive(it, shell, tap(one, ["kind": "chat", "id": chat.wire, "itemId": "r1"])) { shell.gone(chat) != nil }
        XCTAssertEqual(ChatScreen.words(try XCTUnwrap(shell.gone(chat)), title: nil), "This chat isn't there any more.")
        try await until("purged") { !FileManager.default.fileExists(atPath: library.folder(of: chat).path()) }
        navigator.left(because: "gone") // the page does
        it.advance()
        XCTAssertNil(it.watch)
        XCTAssertEqual(navigator.notice, "gone")
    }

    func testAReportAndOneThatIsNotKeptAnyMore() async throws {
        let wire = FakeWire(), shell = shell(wire), it = Arrivals(shell: shell, navigator: navigator)
        await wire.has(sprouts: [Sample.sprout("mail"), Sample.sprout("news")], states: ["news": Sample.state([Sample.run(UUID().wire), Sample.run(run.wire)])])
        shell.resume()
        try await arrive(it, shell, tap(one, ["kind": "report", "id": run.wire])) { it.watch == nil }
        XCTAssertEqual([navigator.sprout, navigator.report], ["news", run.wire])
        XCTAssertEqual(navigator.tab, .sprouts)
        XCTAssertEqual(navigator.side, .detail)
        try await arrive(it, shell, tap(one, ["kind": "report", "id": UUID().wire])) { it.watch == nil }
        XCTAssertEqual(navigator.notice, PushWords.pruned)
        XCTAssertEqual(navigator.tab, .sprouts)
        XCTAssertEqual(navigator.side, .sidebar)
    }

    func testAPrivateChatThatIsOpenHere() async throws {
        let shell = shell(FakeWire(meta: Sample.incognito)), it = Arrivals(shell: shell, navigator: navigator)
        shell.resume()
        shell.open(chat)
        try await until("open") { shell.isCurrent(chat) }
        it.tapped(try tap(one, ["kind": "chat"]))
        XCTAssertEqual(navigator.chat, chat)
        XCTAssertNil(navigator.notice)
        shell.end(chat)
        navigator.open(homeChat)
        it.tapped(try tap(one, ["kind": "chat"]))
        XCTAssertEqual(navigator.notice, "This private chat is unavailable on this device.")
        XCTAssertEqual(navigator.chat, homeChat)
    }

    func testAPrivateChatOfAMacThisRunNeverReached() async throws {
        let shell = shell(FakeWire()), it = Arrivals(shell: shell, navigator: navigator)
        shell.resume()
        try await until("live") { shell.state == .live }
        // The app was running: nothing of it closed, so nothing says so.
        it.tapped(try tap(two, ["kind": "chat"]))
        XCTAssertEqual(navigator.notice, "This private chat is unavailable on this device.")
        try await until("away") { it.advance(); return navigator.back != nil }
        XCTAssertEqual(navigator.notice, "Not connected to Two.\nThis private chat is unavailable on this device.")
        navigator.goBack(in: shell)
        // The same Mac, for a tap that started the app.
        it.tapped(try tap(two, ["kind": "chat"]), launched: true)
        try await until("away") { it.advance(); return navigator.back != nil }
        XCTAssertEqual(navigator.notice, "Not connected to Two.\nThat private chat can't be reopened because Bean closed on this \(DeviceKind.here.name). Two ends it within about 30 minutes.")
    }

    func testAPrivateChatOfAnAppThatWasKilled() async throws {
        let device = DeviceKind.here.name
        clearing = LinkEnd(.unreachable(""))
        let shell = shell(FakeWire()), it = Arrivals(shell: shell, navigator: navigator)
        // The tap comes before the app is in front.
        try it.tapped(tap(one, ["kind": "chat"]), launched: true)
        XCTAssertNil(navigator.notice, "nothing is said before it is sure")
        shell.resume()
        try await until("away") { it.advance(); return navigator.notice != nil }
        XCTAssertEqual(navigator.notice, "That private chat can't be reopened because Bean closed on this \(device). One ends it within about 30 minutes.")
        XCTAssertNil(navigator.back)
        clearing = nil
        shell.connect()
        try await until("there") { it.advance(); return it.watch == nil }
        XCTAssertEqual(navigator.notice, "That private chat has ended. Private chats end when Bean closes on this \(device).")
    }

    func testNotificationsAreAskedForOnceConnectedAndOnEveryMac() async throws {
        let first = FakeWire(app: true), second = FakeWire(), shell = shell(first, second)
        var asked = 0
        shell.onAttached = { asked += 1 }
        await first.refusesPush("Another device key already registered this phone's notifications.")
        XCTAssertEqual(asked, 0)
        shell.resume()
        try await until("live") { shell.state == .live }
        XCTAssertEqual(asked, 1)
        shell.got(token: Data("t1".utf8))
        shell.got(token: Data("t1".utf8))
        try await until("refused") { shell.pushTroubles[one.id] == .setUpBefore(isApp: true) }
        // The one that isn't selected too, and nothing else of it changes.
        try await until("registered") { await second.registered == ["t1 \(two.id)"] }
        shell.got(token: Data("t2".utf8))
        try await until("the new one") { await first.registered.last == "t2 \(one.id)" }
        try await until("the new one") { await second.registered.last == "t2 \(two.id)" }
        XCTAssertEqual(store.selected?.id, one.id)
        XCTAssertEqual(shell.state, .live)
        let opened = await second.opened.count
        XCTAssertEqual(opened, 0)
        try await until("hung up") { hungUp.n == 2 }
        // Another connection asks it nothing again.
        shell.connect()
        try await until("live") { shell.state == .live }
        XCTAssertEqual(calls.count, 4)
        try shell.select(two.id)
        try await until("registered") { await second.registered.count == 3 }
        XCTAssertEqual(shell.pushTroubles, [one.id: .setUpBefore(isApp: true)], "it stays while another Mac is selected")
        await first.refusesPush(nil)
        try shell.select(one.id)
        try await until("registered") { shell.pushTroubles.isEmpty }
        let all = await first.registered
        XCTAssertEqual(all, ["t1", "t2", "t2", "t2"].map { "\($0) \(one.id)" })
    }

    func testANewTokenReachesTheOthersWhileTheSelectedMacIsAway() async throws {
        let first = FakeWire(), second = FakeWire(), shell = shell(first, second)
        shell.got(token: Data("t0".utf8))
        XCTAssertEqual(calls.count, 0, "nothing connects before the app is in front")
        clearing = LinkEnd(.unreachable(""))
        shell.resume()
        try await until("away") { shell.state == .ended(LinkEnd(.unreachable(""))) }
        clearing = nil
        shell.got(token: Data("t1".utf8))
        try await until("registered") { await second.registered == ["t1 \(two.id)"] }
        let none = await first.registered
        XCTAssertEqual(none, [])
    }

    func testOnlyTheFirstSceneSaysWhatStartedTheApp() {
        XCTAssertTrue(SceneDelegate.start.hadScene, "SwiftUI tells the delegate of this app's own scene")
        var start = Start()
        start.connected(for: "a")
        start.connected(for: "b")
        XCTAssertFalse(start.wasTap(on: "b"))
        start = Start()
        start.connected(for: "a")
        XCTAssertTrue(start.wasTap(on: "a"))
        XCTAssertFalse(start.wasTap(on: "a"))
        start = Start()
        start.connected(for: nil)
        start.connected(for: "a")
        XCTAssertFalse(start.wasTap(on: "a"), "the app was running")
    }

    func testAMacThatWasAwayHearsOfTheTokenLater() async throws {
        let second = FakeWire(app: true), shell = shell(FakeWire(), second)
        await second.refusesPush("Another device key already registered this phone's notifications.")
        shell.resume()
        try await until("live") { shell.state == .live }
        clearing = LinkEnd(.unreachable(""))
        shell.got(token: Data("t1".utf8))
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertNil(shell.pushTroubles[two.id])
        XCTAssertEqual(shell.state, .live)
        clearing = nil
        shell.connect()
        try await until("refused") { shell.pushTroubles[two.id] == .setUpBefore(isApp: true) }
        XCTAssertEqual(store.selected?.id, one.id)
    }
}

@MainActor
final class RowTargetTests: XCTestCase, UITableViewDataSource {
    nonisolated func tableView(_: UITableView, numberOfRowsInSection _: Int) -> Int { 60 }
    func tableView(_: UITableView, cellForRowAt at: IndexPath) -> UITableViewCell {
        let cell = UITableViewCell()
        cell.contentView.heightAnchor.constraint(equalToConstant: at.row % 3 == 0 ? 300 : 80).isActive = true
        return cell
    }

    func testTheTableGoesToTheRowOnceItHasALayout() throws {
        let table = RowTable(frame: .zero, style: .plain), window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 800))
        table.dataSource = self
        table.target = { IndexPath(row: 20, section: 0) }
        table.layoutIfNeeded()
        XCTAssertNotNil(table.target, "there is no room yet")
        window.addSubview(table)
        window.isHidden = false
        table.frame = window.bounds
        table.layoutIfNeeded()
        XCTAssertNil(table.target)
        XCTAssertEqual(table.rectForRow(at: IndexPath(row: 20, section: 0)).minY, table.contentOffset.y + table.adjustedContentInset.top, accuracy: 2)
        XCTAssertFalse(table.followsEnd)
        table.target = { IndexPath(row: 59, section: 0) }
        table.layoutIfNeeded()
        XCTAssertTrue(table.followsEnd, "the last row is the end")
    }
}
