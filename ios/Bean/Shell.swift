import BeanLink
import NIOSSH
import Observation
import UIKit
import WebKit

/// The app's one connection and the page that drives it. The page (packages/app/src/mobile) speaks the
/// attach protocol and decides when to retry; this side only opens, carries and closes connections.
@MainActor @Observable
final class Shell: NSObject, WKScriptMessageHandler {
    private(set) var macs: [Mac]
    private(set) var macId: Mac.ID?
    private(set) var state = "connecting"
    private(set) var message: String?
    /// How many times this run attached, and how long the last one took from launch or return: the spike's gate.
    private(set) var attaches = 0
    private(set) var attachSeconds = 0.0
    private(set) var publicKey = ""
    /// What the page last said (wire.ts `ToScreen`): the shown chat, its rows in order, the chat list.
    private(set) var chat: ChatView?
    private(set) var rows: [Row] = []
    private(set) var chats: ChatList?
    var notice: String?
    /// Which chat is shown: the same number while it moves between devices or is first saved (`Drafts`).
    private(set) var chatNumber = 0
    let drafts: Drafts
    var unknownHost: String?
    /// Which page serves which Mac: another Mac or address is a new page, not a reused one.
    private(set) var pageId = UUID()

    enum Tab { case bean, sprouts, notes }
    var tab = Tab.bean
    /// The report a tapped notification is about, until the Sprouts tab shows it.
    var wantedReport: String?
    /// Goes up when a report's notification arrives while the app is open.
    private(set) var news = 0
    /// Apple's address of this app on this phone.
    @ObservationIgnored var pushToken: String? { didSet { introduce() } }
    /// The chat a tapped notification is about, until the Mac answers.
    @ObservationIgnored private var wantedChat: Topic?

    @ObservationIgnored private var key: NIOSSHPrivateKey?
    @ObservationIgnored private var keyError: String?
    @ObservationIgnored private var link: SSHLink?
    @ObservationIgnored private var linkId = 0
    /// Keeps the app running for a while after it leaves the screen.
    @ObservationIgnored private var awake = UIBackgroundTaskIdentifier.invalid
    @ObservationIgnored private var bedtime: Task<Void, Never>?
    @ObservationIgnored private var asleep = false
    @ObservationIgnored private var waitingSince: Date? = .now
    @ObservationIgnored weak var page: WKWebView?
    @ObservationIgnored private let defaults = UserDefaults.standard

    override init() {
        (macs, macId) = Mac.load()
        var file: URL? = .applicationSupportDirectory.appending(path: "drafts.json")
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "demo") { file = nil }
        #endif
        drafts = Drafts(file: file)
        super.init()
        do {
            let k = try DeviceKey.load()
            key = k
            publicKey = String(openSSHPublicKey: k.publicKey)
        } catch {
            keyError = error.localizedDescription
            publicKey = error.localizedDescription
        }
        #if DEBUG
        print("bean device key: \(publicKey)")
        if defaults.bool(forKey: "demo") { startDemo() }
        #endif
    }

    #if DEBUG
    var hasPage: Bool { demo == nil }
    @ObservationIgnored private(set) var demo: Demo?
    /// Canned chats instead of a page and a Mac (`-demo YES`), for UI tests and screenshots.
    private func startDemo() {
        macs = Demo.macs
        macId = macs[0].id
        state = "attached"
        demo = Demo(self)
        demo?.start()
    }
    func pretend(_ state: String) { self.state = state }
    #else
    let hasPage = true
    #endif

    var mac: Mac? { macs.first { $0.id == macId } }

    var stateText: String {
        switch state {
        case "attached": "Connected"
        case "connecting": "Connecting…"
        case "reconnecting": "Reconnecting…"
        case "busy": "Another device is using it"
        case "revoked": "Another device took over"
        case "mismatch": "Different version"
        default: state
        }
    }

    /// The per-install id the core knows this shell by.
    private var shellId: String {
        if let id = defaults.string(forKey: "shellId") { return id }
        let id = UUID().uuidString.lowercased()
        defaults.set(id, forKey: "shellId")
        return id
    }

    /// `window.beanDevice`, set before the page's scripts run.
    var bootScript: String {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0"
        let device = ["label": mac?.name ?? "", "shellId": shellId, "version": version]
        let json = String(data: try! JSONEncoder().encode(device), encoding: .utf8)!
        return "window.beanDevice = \(json);"
    }

    /// Adds a Mac or changes a saved one, and connects to it.
    func save(_ mac: Mac) {
        var mac = mac
        if let i = macs.firstIndex(where: { $0.id == mac.id }) {
            if macs[i].host != mac.host || macs[i].port != mac.port { mac.hostKey = nil }
            macs[i] = mac
        } else { macs.append(mac) }
        open(mac.id)
    }

    func remove(_ mac: Mac) {
        guard mac.id == macId, state == "attached" else { return drop(mac) }
        // It shouldn't push here any more; the frame needs a moment to leave.
        Task { try? await run("phone", ["forget": true]); try? await Task.sleep(for: .milliseconds(300)); drop(mac) }
    }

    private func drop(_ mac: Mac) {
        macs.removeAll { $0.id == mac.id }
        if macId == mac.id { open(macs.first?.id) } else { Mac.save(macs, selected: macId) }
        // Not before its page is gone: a store in use can't be removed.
        Task { try? await Task.sleep(for: .seconds(1)); try? await WKWebsiteDataStore.remove(forIdentifier: mac.id) }
    }

    /// Closes the connection and starts over with a fresh page for this Mac.
    func open(_ id: Mac.ID?) {
        drop()
        (macId, page, linkId) = (id, nil, 0)
        (chat, rows, chats) = (nil, [], nil)
        (state, message, unknownHost, waitingSince) = ("connecting", nil, nil, .now)
        pageId = UUID()
        Mac.save(macs, selected: id)
        #if DEBUG
        if let demo { state = "attached"; demo.start() }
        #endif
    }

    func trust(_ hostKey: String) {
        guard let i = macs.firstIndex(where: { $0.id == macId }) else { return }
        macs[i].hostKey = hostKey
        Mac.save(macs, selected: macId)
        unknownHost = nil
        retry()
    }

    /// Doesn't sit out the page's wait before its next try.
    func retry() { page?.evaluateJavaScript("beanForeground()") }

    /// A reply about to land still gets here, and the page saves it, before iOS freezes the app.
    func background() {
        drafts.save()
        introduce(away: true)
        guard awake == .invalid else { return }
        // Waiting on a promise also keeps the page's own process running, timers and all.
        page?.callAsyncJavaScript("await new Promise((done) => setTimeout(done, 25000))", arguments: [:], in: nil, in: .page)
        awake = UIApplication.shared.beginBackgroundTask { [weak self] in MainActor.assumeIsolated { self?.sleep() } }
        guard awake != .invalid else { return sleep() }
        // Hangs up in good time rather than at iOS's last moment.
        bedtime = Task { if (try? await Task.sleep(for: .seconds(25))) != nil { sleep() } }
    }

    /// Tells the Mac where to push, and whether this app is on screen.
    private func introduce(away: Bool = UIApplication.shared.applicationState == .background) {
        guard state == "attached", let macId else { return }
        Task { try? await run("phone", ["mac": macId.uuidString, "away": away].merging(pushToken.map { ["token": $0] } ?? [:]) { $1 }) }
    }

    /// Whether a notification's subject is in front of the user already.
    func sees(_ topic: Topic) -> Bool {
        if topic.kind == .report { news += 1 }
        guard topic.mac == macId else { return false }
        return switch topic.kind {
        case .report: tab == .sprouts
        case .home: tab == .bean && chat?.home == true
        case .chat: tab == .bean && chat?.draftKey == topic.id
        }
    }

    /// Opens what a tapped notification is about, on the Mac it came from.
    func follow(_ topic: Topic) {
        guard macs.contains(where: { $0.id == topic.mac }) else { return }
        if topic.mac != macId { open(topic.mac) }
        if topic.kind == .report { (tab, wantedReport) = (.sprouts, topic.id); return }
        (tab, wantedChat) = (.bean, topic)
        if link != nil, state == "attached" { openWanted() }
    }

    private func openWanted() {
        guard let topic = wantedChat else { return }
        wantedChat = nil
        Task {
            // A page that just started has no chat yet, and nothing in it to ask.
            for _ in 0..<100 where chat == nil { try? await Task.sleep(for: .milliseconds(100)) }
            if topic.kind == .chat, let id = topic.id {
                if chat?.draftKey != id { tellPage("openChat", ["id": id]) }
            } else if chat?.home != true { tellPage("openHome") }
        }
    }

    /// iOS is about to freeze the app: a connection left open could be dead later without either side having heard.
    private func sleep() {
        asleep = true
        hangUp()
        letGo()
    }

    private func hangUp() {
        drop()
        tell(["type": "closed", "id": linkId])
    }

    private func letGo() {
        bedtime?.cancel()
        UIApplication.shared.endBackgroundTask(awake)
        awake = .invalid
    }

    func foreground() {
        letGo()
        AppDelegate.clear { [macId] in $0.mac == macId && $0.kind != .report }
        guard asleep else { return introduce(away: false) }
        asleep = false
        waitingSince = .now
        hangUp() // the page may have dialled again before the freeze
        retry()
    }

    private func drop() { link?.close(); link = nil }

    func userContentController(_: WKUserContentController, didReceive m: WKScriptMessage) {
        // A replaced page may still have something to say.
        guard m.webView === page, let body = m.body as? [String: Any], let type = body["type"] as? String else { return }
        if show(type, body) { return }
        if type == "status" {
            state = body["state"] as? String ?? state
            message = body["message"] as? String
            if state == "attached", let since = waitingSince {
                waitingSince = nil
                attachSeconds = Date.now.timeIntervalSince(since)
                attaches += 1
            }
            if state == "attached" {
                introduce()
                openWanted()
                if pushToken == nil { Task { await AppDelegate.askToNotify() } }
            }
            return
        }
        guard let id = body["id"] as? Int else { return }
        switch type {
        case "open": open(id)
        case "frame": if id == linkId, let frame = body["body"] as? String { link?.send(frame) }
        case "close": if id == linkId { drop() }
        default: break
        }
    }

    /// The page's screen messages; false for the link's own.
    func show(_ type: String, _ body: [String: Any]) -> Bool {
        switch type {
        case "chat":
            guard let view: ChatView = read(body["view"]), let changed: [Row] = read(body["rows"]), let order = body["order"] as? [String] else { return true }
            let known = Dictionary((rows + changed).map { ($0.id, $0) }) { $1 }
            let number = drafts.show(view, was: chat, mac: macId)
            // A chat that moved here or reopened loads its rows once more: until then the ones on screen stay.
            let loading = number == chatNumber && view.mountId != chat?.mountId && order.isEmpty
            if !loading { rows = order.compactMap { known[$0] } }
            (chatNumber, chat) = (number, view)
        case "chats": chats = read(body["list"])
        case "refill": if let refill: Refill = read(body) { drafts.take(refill) }
        case "notice": notice = body["text"] as? String
        default: return false
        }
        return true
    }

    private func read<T: Decodable>(_ json: Any?) -> T? {
        guard let json else { return nil }
        do { return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: json, options: .fragmentsAllowed)) } catch {
            assertionFailure("\(T.self) doesn't match wire.ts: \(error)")
            return nil
        }
    }

    /// Asks the page to do something (wire.ts `Asks`) and reads what it answers.
    func ask<T: Decodable>(_ name: String, _ args: [String: Any] = [:]) async throws -> T {
        #if DEBUG
        if let demo {
            guard let value: T = read(try await demo.answer(name, args) ?? NSNull()) else { throw NotReady() }
            return value
        }
        #endif
        guard let page else { throw NotReady() }
        do {
            let answer = try await page.callAsyncJavaScript("return await beanAsk(n, a)", arguments: ["n": name, "a": args], contentWorld: .page)
            guard let value: T = read(answer ?? NSNull()) else { throw NotReady() }
            return value
        } catch let e as WKError where e.code == .javaScriptExceptionOccurred {
            throw PageError(errorDescription: (e.userInfo["WKJavaScriptExceptionMessage"] as? String)?.replacing(#/^Error: /#, with: ""))
        }
    }

    /// The same when there is nothing to read; a failure becomes the notice.
    func tellPage(_ name: String, _ args: [String: Any] = [:]) {
        Task {
            do { try await run(name, args) } catch { notice = error.localizedDescription }
        }
    }

    func run(_ name: String, _ args: [String: Any] = [:]) async throws { let _: Nothing = try await ask(name, args) }

    private struct Nothing: Decodable { init(from _: Decoder) {} }
    struct NotReady: LocalizedError { var errorDescription: String? { "Bean isn't ready yet." } }
    struct PageError: LocalizedError { var errorDescription: String? }

    private func open(_ id: Int) {
        drop()
        linkId = id
        guard let mac else { return }
        guard let key else { return tell(["type": "closed", "id": id, "why": keyError ?? "No device key."]) }
        let l = SSHLink(target: mac.target, key: key) { event in
            // The main queue keeps frames in order; a Task per frame would not.
            DispatchQueue.main.async { MainActor.assumeIsolated { self.on(event, id) } }
        }
        link = l
        l.open()
    }

    private func on(_ event: LinkEvent, _ id: Int) {
        guard id == linkId else { return }
        switch event {
        case .frame(let body): tell(["type": "frame", "id": id, "body": body])
        case .closed(let why): tell(["type": "closed", "id": id].merging(why.map { ["why": $0] } ?? [:]) { $1 })
        case .unknownHost(let key): unknownHost = key
        }
    }

    private func tell(_ m: [String: Any]) {
        page?.callAsyncJavaScript("beanReceive(m)", arguments: ["m": m], in: nil, in: .page)
    }
}
