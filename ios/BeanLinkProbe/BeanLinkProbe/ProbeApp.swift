import BeanLink
import SwiftUI
import UserNotifications

@main
struct ProbeApp: App {
    @UIApplicationDelegateAdaptor private var delegate: AppDelegate
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup { ProbeScreen(probe: delegate.probe) }
            // Inactive is still on the screen, under a system question for one.
            .onChange(of: phase) { delegate.probe.scene(inFront: phase != .background) }
    }
}

/// Owns the probe: a tapped notification can start the app before there is any window.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    let probe = Probe()

    func application(_ app: UIApplication, didFinishLaunchingWithOptions _: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        Task {
            do {
                guard try await center.requestAuthorization(options: [.alert, .sound]) else { return probe.note("notifications are not allowed") }
                app.registerForRemoteNotifications()
            } catch { probe.note("notifications: \(error.localizedDescription)") }
        }
        return true
    }

    func application(_: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) { probe.got(token: token) }

    func application(_: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        probe.note("no push token: \(error.localizedDescription)")
    }

    func userNotificationCenter(_: UNUserNotificationCenter, willPresent _: UNNotification) async -> UNNotificationPresentationOptions { [.banner, .list, .sound] }

    func userNotificationCenter(_: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        probe.tapped(response.notification.request.content.userInfo)
    }
}

struct ProbeScreen: View {
    @Bindable var probe: Probe
    @State private var draft = ""

    var body: some View {
        NavigationStack {
            List {
                Section("Mac") {
                    TextField("Address", text: $probe.host).keyboardType(.URL)
                    TextField("User", text: $probe.user)
                    TextField("Port", text: $probe.port).keyboardType(.numberPad)
                    LabeledContent("Status", value: probe.status)
                    if probe.wanted { Button("Disconnect") { probe.disconnect() } } else {
                        Button("Connect") { probe.connect() }.disabled(probe.host.isEmpty || probe.user.isEmpty)
                    }
                }
                Section("This phone's key") {
                    Text(probe.publicKey).font(.caption.monospaced()).lineLimit(2)
                    Button("Copy") { UIPasteboard.general.string = probe.publicKey }
                }
                Section("The Mac's fingerprint") {
                    Text(probe.fingerprint ?? "None yet").font(.caption.monospaced())
                    Button("Forget it") { probe.forget() }.disabled(probe.fingerprint == nil)
                    Button("Pin another one") { probe.pinAnother() }
                }
                Section("Home") {
                    ForEach(probe.rows.suffix(20), id: \.id) { row in
                        VStack(alignment: .leading) {
                            Text(row.kind).font(.caption).foregroundStyle(.secondary)
                            Text(words(row))
                        }
                    }
                    HStack {
                        TextField("Message", text: $draft)
                        Button("Send") {
                            probe.send(draft)
                            draft = ""
                        }.disabled(!probe.connected || draft.isEmpty)
                    }
                }
                Section("Notifications") {
                    Button("Send a test") { probe.testPush() }.disabled(!probe.connected)
                    Button("Ask something off the record") { probe.startPrivate() }.disabled(!probe.connected)
                    Text(probe.tapped ?? "None tapped yet").font(.caption.monospaced())
                }
                Section("Log") {
                    ForEach(Array(probe.log.enumerated().reversed()), id: \.offset) { Text($1).font(.caption.monospaced()) }
                }
            }
            .navigationTitle("Bean Probe")
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .alert("Is this your Mac?", isPresented: Binding { probe.offered != nil } set: { if !$0 { probe.offered = nil } }, presenting: probe.offered) { seen in
                Button("Trust") { probe.trust(seen) }
                Button("Cancel", role: .cancel) {}
            } message: { Text("\($0)\n\nCompare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the Mac.") }
        }
    }

    private func words(_ row: WireRow) -> String {
        for key in ["text", "fallbackText"] { if case .string(let text)? = row.fields[key] { return text } }
        return Probe.text(.object(row.fields))
    }
}
