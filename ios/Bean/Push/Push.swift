import BeanLink
import UIKit
import UserNotifications

/// What a tapped notification opens (packages/host/src/notices.ts). Made where the notification comes in: its dictionary goes no further.
nonisolated struct Tapped: Equatable, Sendable {
    enum Open: Equatable, Sendable {
        /// `item` = a post (`postId`), or the row of a reply or card.
        case home(item: String?)
        case chat(UUID, item: String?)
        case report(UUID)
        /// The one off the record: the core names no chat.
        case privateChat
    }

    let mac: UUID, open: Open

    /// nil = not one of Bean's, or of a newer one.
    init?(_ userInfo: [AnyHashable: Any]) {
        guard let mac = (userInfo["mac"] as? String).flatMap(UUID.init), let open = userInfo["open"] as? [String: Any] else { return nil }
        let id = open["id"] as? String, item = (open["itemId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        self.mac = mac
        switch open["kind"] as? String {
        case "home": self.open = .home(item: item)
        case "chat" where id == nil: self.open = .privateChat
        case "chat":
            guard let chat = id.flatMap(UUID.init) else { return nil }
            self.open = .chat(chat, item: item)
        case "report":
            guard let run = id.flatMap(UUID.init) else { return nil }
            self.open = .report(run)
        default: return nil
        }
    }
}

/// Why a Mac sends this device no notifications.
nonisolated enum PushTrouble: Equatable {
    /// An older key of this device has its address still. `isApp` = the core is the Mac app, whose switch forgets its phones.
    case setUpBefore(isApp: Bool)
    case refused(String)

    /// The core has no codes for its refusals: these are the words of phones.ts.
    init(_ words: String, isApp: Bool) { self = words.contains("Another device key") ? .setUpBefore(isApp: isApp) : .refused(words) }

    func words(mac: String, device: String) -> String {
        let off = "Notifications from \(mac) are off."
        return switch self {
        case .setUpBefore(isApp: true):
            "\(off) This \(device) was set up there before. On \(mac), open Bean Settings → Other devices, turn access off and on again, then reopen Bean here. This ends private chats on your other devices."
        case .setUpBefore(isApp: false):
            "\(off) This \(device) was set up there before. On \(mac), remove its old entry from ~/.bean/phones.json, then reopen Bean here."
        case .refused(let why): "\(off) \(why)"
        }
    }
}

nonisolated struct PushWords {
    let mac: String, device: String

    static func removed(device: String) -> String { "That notification is from a Mac that isn't set up on this \(device) any more." }
    var switched: String { "Switched to \(mac)" }
    var away: String { "Not connected to \(mac)." }
    static let pruned = "That report isn't kept any more. Bean keeps the last 20 runs of each sprout."
    static let unavailable = "This private chat is unavailable on this device."
    var ended: String { "That private chat has ended. Private chats end when Bean closes on this \(device)." }
    var lost: String { "That private chat can't be reopened because Bean closed on this \(device). \(mac) ends it within about 30 minutes." }
}

/// Takes the person where a tapped notification points, as far as the connection and the chat's rows allow it so far: `advance` goes on when `watch` changes.
/// Whatever the person opens meanwhile ends it.
@Observable
final class Arrivals {
    private struct Way {
        let tap: Tapped, from: Navigator.Back?
        /// Said once it is known whether the Mac is there.
        var here: String?, away: String?
        /// `Navigator.steps` after the last one taken here.
        var steps = 0
        var wasHere = false, wasAway = false, isLooking = false
        var pages = 0
    }

    struct Watch: Equatable { let mac: UUID?, state: Shell.State, steps: Int, isCurrent: Bool, first: String?, older: Shell.Older }

    /// shortcut: looks this many pages up for the row, then stays at the chat's end; ask the core for the page around a row if that is ever too few.
    static let mostPages = 5

    private let shell: Shell
    private let navigator: Navigator
    private var way: Way?

    init(shell: Shell, navigator: Navigator) { (self.shell, self.navigator) = (shell, navigator) }

    var watch: Watch? {
        guard way != nil else { return nil }
        let chat = navigator.chat
        return Watch(mac: shell.store.selected?.id, state: shell.state, steps: navigator.steps, isCurrent: shell.isCurrent(chat), first: shell.view(of: chat)?.rows.first?.id, older: shell.older(than: chat))
    }

    /// `launched` = the app was not running, and the tap started it: whatever was off the record before is over.
    func tapped(_ tap: Tapped, launched: Bool = false) {
        way = nil
        navigator.arrived()
        if shell.store.problem != nil { shell.store.load() }
        let device = DeviceKind.here.name, was = shell.store.selected
        guard let mac = shell.store.macs.first(where: { $0.id == tap.mac }) else { return navigator.say(shell.store.problem?.localizedDescription ?? PushWords.removed(device: device)) }
        let words = PushWords(mac: mac.name, device: device)
        var way = Way(tap: tap, from: was.flatMap { $0.id == mac.id ? nil : Navigator.Back(mac: $0, chat: navigator.blank == nil ? navigator.chat : homeChat) })
        if was?.id != mac.id {
            do { try shell.select(mac.id) } catch { return navigator.say("Couldn't switch to \(mac.name): \(error.localizedDescription)") }
            navigator.moved(to: mac.id)
        } else { shell.touched() }
        switch tap.open {
        case .home(let item): navigator.open(homeChat, at: item)
        case .chat(let chat, let item): navigator.open(chat, at: item)
        case .report: navigator.show(.sprouts)
        case .privateChat:
            if let chat = shell.sentPrivateChat { navigator.open(chat) } else if !launched {
                (way.here, way.away) = (PushWords.unavailable, PushWords.unavailable)
                navigator.say(PushWords.unavailable)
            } else { (way.here, way.away) = (words.ended, words.lost) }
        }
        if way.from != nil {
            way.here = [words.switched, way.here].compactMap { $0 }.joined(separator: "\n")
            way.away = [words.away, way.away].compactMap { $0 }.joined(separator: "\n")
        }
        way.steps = navigator.steps
        self.way = way
        advance()
    }

    func advance() {
        guard let now = way else { return }
        guard shell.store.selected?.id == now.tap.mac, navigator.steps == now.steps else { return way = nil }
        switch shell.state {
        case .idle, .connecting: return
        case .ended:
            guard !now.wasHere, !now.wasAway else { return }
            way!.wasAway = true
            if let away = now.away { navigator.say(away, back: now.from) }
            if case .report(let run) = now.tap.open { look(for: run) } // it may be among what was kept
        case .live:
            if !now.wasHere {
                way!.wasHere = true
                if let here = now.here { navigator.say(here) }
            }
            switch now.tap.open {
            case .home(let item): seek(item, in: homeChat)
            case .chat(let chat, let item): seek(item, in: chat)
            case .report(let run): look(for: run)
            case .privateChat: way = nil
            }
        }
    }

    /// The page goes to the row by itself once it is there (`Navigator.aim`).
    private func seek(_ item: String?, in chat: UUID) {
        guard let item else { return way = nil }
        guard shell.isCurrent(chat), let rows = shell.view(of: chat)?.rows else { return } // or it is gone, and the page says so
        if WireRow.named(item, in: rows, isHome: chat == homeChat) != nil { return way = nil }
        switch shell.older(than: chat) {
        case .more where way!.pages < Self.mostPages:
            way!.pages += 1
            shell.loadOlder(chat)
        case .loading: return
        default: way = nil
        }
    }

    private func look(for run: UUID) {
        guard let now = way, !now.isLooking else { return }
        way!.isLooking = true
        let desk = shell.desk(of: now.tap.mac), wasLive = shell.state == .live
        Task {
            await desk.read()
            let answered = await desk.askSprouts()
            guard let then = way, then.tap == now.tap, then.steps == navigator.steps, shell.store.selected?.id == now.tap.mac else { return }
            way!.isLooking = false
            if let found = desk.sprouts?.report(of: run) {
                navigator.openSprout(found.sprout)
                navigator.read(found.report.id)
                way!.steps = navigator.steps
            } else if answered { navigator.say([then.from == nil ? nil : then.here, PushWords.pruned].compactMap { $0 }.joined(separator: "\n")) }
            // Without an answer the next connection looks again. It may be there already.
            if answered { way = nil } else if !wasLive, shell.state == .live { look(for: run) }
        }
    }
}

/// What the app was started for. Only its first scene knows: one that comes later in the same run is no start.
struct Start {
    private(set) var hadScene = false
    private var notification: String?

    mutating func connected(for notification: String?) {
        if !hadScene { self.notification = notification }
        hadScene = true
    }

    /// True once.
    mutating func wasTap(on notification: String) -> Bool {
        defer { self.notification = nil }
        return notification == self.notification
    }
}

/// Made by SwiftUI. Not the app delegate's `configurationForConnecting`: the system skips that for a scene it restores, after it killed the app.
final class SceneDelegate: NSObject, UIWindowSceneDelegate {
    static var start = Start()

    func scene(_: UIScene, willConnectTo _: UISceneSession, options: UIScene.ConnectionOptions) {
        Self.start.connected(for: options.notificationResponse?.notification.request.identifier)
    }
}

/// Owns the shell: a tapped notification can start the app before there is any window.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    let shell: Shell, navigator: Navigator, arrivals: Arrivals

    override init() {
        shell = Shell(store: MacStore())
        navigator = Navigator()
        arrivals = Arrivals(shell: shell, navigator: navigator)
        super.init()
    }

    func application(_: UIApplication, didFinishLaunchingWithOptions _: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        shell.onAttached = { [weak self] in self?.askToNotify() }
        return true
    }

    func application(_: UIApplication, configurationForConnecting session: UISceneSession, options _: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }

    private func tapped(_ tap: Tapped, _ notification: String) { arrivals.tapped(tap, launched: SceneDelegate.start.wasTap(on: notification)) }

    /// With each connection: the system asks the person only once, and its answer may be another one since, made in Settings.
    private func askToNotify() {
        #if DEBUG && targetEnvironment(simulator)
        let environment = ProcessInfo.processInfo.environment, fake = environment["BEAN_TEST_PUSH_TOKEN"]
        if fake == nil, environment["BEAN_TEST_DEVICE_KEY"] != nil { return } // the system's question would be in the way of every other UI test
        #endif
        Task {
            guard (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) == true else { return }
            #if DEBUG && targetEnvironment(simulator)
            if let fake { return shell.got(token: Data(fake.utf8)) }
            #endif
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func application(_: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) { shell.got(token: token) }

    // The forms with a handler: what an `async` one returns to may not be the main thread, where UIKit wants it.
    nonisolated func userNotificationCenter(_: UNUserNotificationCenter, willPresent _: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) { done([.banner, .list, .sound]) }

    nonisolated func userNotificationCenter(_: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier, let tap = Tapped(response.notification.request.content.userInfo) {
            let notification = response.notification.request.identifier
            Task { @MainActor in tapped(tap, notification) }
        }
        done()
    }
}
