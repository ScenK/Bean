import UIKit
import UserNotifications

/// What a notification is about (the core's phones.ts): shown when tapped.
struct Topic: Equatable {
    enum Kind: String { case home, chat, report }
    var mac: UUID
    var kind: Kind
    var id: String?

    init?(_ info: [AnyHashable: Any]) {
        guard let mac = (info["mac"] as? String).flatMap(UUID.init), let open = info["open"] as? [String: Any],
              let kind = (open["kind"] as? String).flatMap(Kind.init) else { return nil }
        (self.mac, self.kind, id) = (mac, kind, open["id"] as? String)
    }
}

/// Owns the shell: a tapped notification can start the app before there is any window.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    let shell = Shell()

    func application(_: UIApplication, didFinishLaunchingWithOptions _: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    /// Asked for once a Mac answered, so it's clear whose news it is; iOS shows its question only the first time.
    static func askToNotify() async {
        #if DEBUG
        if UserDefaults.standard.object(forKey: "push") != nil, !UserDefaults.standard.bool(forKey: "push") { return } // the UI tests
        #endif
        guard (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) == true else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    func application(_: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        shell.pushToken = token.map { String(format: "%02x", $0) }.joined()
    }

    func application(_: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        print("bean: no push token: \(error.localizedDescription)")
    }

    func userNotificationCenter(_: UNUserNotificationCenter, willPresent n: UNNotification) async -> UNNotificationPresentationOptions {
        guard let topic = Topic(n.request.content.userInfo) else { return [.banner, .list, .sound] }
        return shell.sees(topic) ? [] : [.banner, .list, .sound]
    }

    func userNotificationCenter(_: UNUserNotificationCenter, didReceive r: UNNotificationResponse) async {
        if let topic = Topic(r.notification.request.content.userInfo) { shell.follow(topic) }
    }

    /// Takes what was seen in the app out of Notification Center.
    static func clear(_ seen: @escaping (Topic) -> Bool) {
        Task {
            let center = UNUserNotificationCenter.current()
            let ids = await center.deliveredNotifications().filter { Topic($0.request.content.userInfo).map(seen) ?? false }.map(\.request.identifier)
            if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }
}
