import BeanLink
import SwiftUI

@main
struct BeanApp: App {
    var body: some Scene {
        WindowGroup { RootView() }
    }
}

/// What this device is to a Mac: its kind and its public key.
struct RootView: View {
    @Environment(\.scenePhase) private var phase
    @State private var publicKey: String?
    @State private var problem: String?

    private let device: DeviceKind = UIDevice.current.userInterfaceIdiom == .pad ? .ipad : .ios

    var body: some View {
        NavigationStack {
            List {
                Section("This device") {
                    Text(device == .ipad ? "iPad" : "iPhone").accessibilityIdentifier("device-kind")
                    if let publicKey {
                        Text(publicKey).font(.caption.monospaced()).textSelection(.enabled).accessibilityIdentifier("public-key")
                    } else if let problem {
                        Text(problem).foregroundStyle(Color.problem).accessibilityIdentifier("key-problem")
                    }
                }
                .foregroundStyle(Color.ink)
                .listRowBackground(Color.cell)
            }
            .scrollContentBackground(.hidden)
            .background(Color.ground)
            .navigationTitle("Bean")
        }
        .tint(.accentInk)
        // Again whenever it comes to the front: before the first unlock the Keychain refuses.
        .task(id: phase) {
            guard publicKey == nil else { return }
            do { publicKey = try KeyStore().load().publicKey } catch { problem = error.localizedDescription }
        }
    }
}
