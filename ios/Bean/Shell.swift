import BeanLink
import NIOSSH
import Observation
import UIKit
import WebKit

/// The app's one connection and the page that drives it. The page (packages/app/src/mobile) speaks the
/// attach protocol and decides when to retry; this side only opens, carries and closes connections.
@MainActor @Observable
final class Shell: NSObject, WKScriptMessageHandler {
    private(set) var target: Target
    private(set) var state = "connecting"
    private(set) var message: String?
    /// How many times this run attached, and how long the last one took from launch or return: the spike's gate.
    private(set) var attaches = 0
    private(set) var attachSeconds = 0.0
    private(set) var publicKey = ""
    var editing = false
    /// What the page last said (wire.ts `ToScreen`): the shown chat, its rows in order, the chat list.
    private(set) var chat: ChatView?
    private(set) var rows: [Row] = []
    private(set) var chats: ChatList?
    var notice: String?
    var unknownHost: String?

    @ObservationIgnored private var key: NIOSSHPrivateKey?
    @ObservationIgnored private var keyError: String?
    @ObservationIgnored private var link: SSHLink?
    @ObservationIgnored private var linkId = 0
    @ObservationIgnored private var backgroundedAt: Date?
    @ObservationIgnored private var waitingSince: Date? = .now
    @ObservationIgnored weak var page: WKWebView?
    @ObservationIgnored private let defaults = UserDefaults.standard

    override init() {
        let d = UserDefaults.standard
        target = Target(host: d.string(forKey: "host") ?? "", port: d.integer(forKey: "port"), user: d.string(forKey: "user") ?? "",
                        hostKey: d.string(forKey: "hostKey"))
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
        #endif
    }

    var stateText: String {
        switch state {
        case "connecting": "Connecting…"
        case "reconnecting": message ?? "Reconnecting…"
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
        let device = ["label": target.host, "shellId": shellId, "version": version]
        let json = String(data: try! JSONEncoder().encode(device), encoding: .utf8)!
        return "window.beanDevice = \(json);"
    }

    func connect(host: String, port: Int, user: String) {
        let sameMac = host == target.host && port == target.port
        save(Target(host: host, port: port, user: user, hostKey: sameMac ? target.hostKey : nil))
        editing = false
    }

    func trust(_ hostKey: String) {
        var t = target
        t.hostKey = hostKey
        save(t)
        unknownHost = nil
        page?.evaluateJavaScript("beanForeground()")
    }

    private func save(_ t: Target) {
        drop()
        target = t
        defaults.set(t.host, forKey: "host"); defaults.set(t.port, forKey: "port"); defaults.set(t.user, forKey: "user")
        defaults.set(t.hostKey, forKey: "hostKey")
    }

    func background() { backgroundedAt = .now }

    /// iOS froze the socket: past a few seconds away it can be dead without either side having heard.
    func foreground() {
        guard let since = backgroundedAt else { return }
        backgroundedAt = nil
        if Date.now.timeIntervalSince(since) > 5 { waitingSince = .now; drop(); tell(["type": "closed", "id": linkId]) }
        page?.evaluateJavaScript("beanForeground()")
    }

    private func drop() { link?.close(); link = nil }

    func userContentController(_: WKUserContentController, didReceive m: WKScriptMessage) {
        guard let body = m.body as? [String: Any], let type = body["type"] as? String else { return }
        if show(type, body) { return }
        if type == "status" {
            state = body["state"] as? String ?? state
            message = body["message"] as? String
            if state == "attached", let since = waitingSince {
                waitingSince = nil
                attachSeconds = Date.now.timeIntervalSince(since)
                attaches += 1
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
    private func show(_ type: String, _ body: [String: Any]) -> Bool {
        switch type {
        case "chat":
            guard let view: ChatView = read(body["view"]), let changed: [Row] = read(body["rows"]), let order = body["order"] as? [String] else { return true }
            let known = Dictionary((rows + changed).map { ($0.id, $0) }) { $1 }
            chat = view
            rows = order.compactMap { known[$0] }
        case "chats": chats = read(body["list"])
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
        guard let page else { throw NotReady() }
        do {
            let answer = try await page.callAsyncJavaScript("return await beanAsk(n, a)", arguments: ["n": name, "a": args], contentWorld: .page)
            guard let value: T = read(answer ?? NSNull()) else { throw NotReady() }
            return value
        } catch let e as WKError where e.code == .javaScriptExceptionOccurred {
            throw PageError(errorDescription: e.userInfo["WKJavaScriptExceptionMessage"] as? String)
        }
    }

    /// The same when there is nothing to read; a failure becomes the notice.
    func tellPage(_ name: String, _ args: [String: Any] = [:]) {
        Task {
            do { let _: Nothing = try await ask(name, args) } catch { notice = error.localizedDescription }
        }
    }

    private struct Nothing: Decodable { init(from _: Decoder) {} }
    struct NotReady: LocalizedError { var errorDescription: String? { "Bean isn't ready yet." } }
    struct PageError: LocalizedError { var errorDescription: String? }

    private func open(_ id: Int) {
        drop()
        linkId = id
        guard let key else { return tell(["type": "closed", "id": id, "why": keyError ?? "No device key."]) }
        let l = SSHLink(target: target, key: key) { event in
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
