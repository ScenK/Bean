import BeanLink
import SwiftUI

@main
struct BeanApp: App {
    @State private var connection = Connection(store: MacStore())

    var body: some Scene {
        WindowGroup { RootView(connection: connection) }
    }
}

struct RootView: View {
    let connection: Connection
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ZStack {
            Color.ground.ignoresSafeArea()
            if let mac = connection.store.selected { MacView(connection: connection, mac: mac) } else { MacsScreen(connection: connection) }
        }
        .tint(.accentInk)
        // Inactive is still on the screen, under a system question for one.
        .onChange(of: phase, initial: true) {
            if phase == .background { connection.close() } else { connection.resume() }
        }
    }
}

/// The selected Mac. Its chats come with #2002.
private struct MacView: View {
    let connection: Connection
    let mac: Mac
    @State private var managing = false
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay {
                // Over the page and not the pill: whoever waits for a Mac that is asleep can go to another.
                if connection.switching {
                    Waiting(text: "Switching to \(mac.name)…").accessibilityIdentifier("switching")
                        .background(Color.ground.ignoresSafeArea())
                        .transition(still ? .opacity : .opacity.combined(with: .scale(scale: 1.04)))
                }
            }
            .animation(.easeInOut(duration: 0.25), value: connection.switching)
            // Not in a toolbar, whose text stays small.
            .safeAreaInset(edge: .top) { MacPill(connection: connection, mac: mac) { managing = true } }
            .sheet(isPresented: $managing) { MacsScreen(connection: connection) { managing = false }.presentationSizing(.page) }
            .onChange(of: mac.id) { managing = false }
            .onChange(of: connection.switching) {
                if connection.switching { AccessibilityNotification.Announcement("Switching to \(mac.name)").post() }
            }
    }

    @ViewBuilder private var content: some View {
        if let problem = connection.keyProblem {
            Page { Text(problem).foregroundStyle(Color.problem) }
        } else {
            switch connection.state {
            case .live:
                Label("Connected to \(mac.name)", systemImage: "checkmark.circle.fill").foregroundStyle(Color.ink).padding()
                    .accessibilityElement().accessibilityLabel("Connected to \(mac.name)").accessibilityAddTraits(.isStaticText).accessibilityIdentifier("connected")
            case .ended(let end): Trouble(end: end, mac: mac, connection: connection)
            case .idle, .connecting: Waiting(text: "Connecting to \(mac.name)…")
            }
        }
    }
}

private struct Waiting: View {
    let text: String

    var body: some View {
        VStack(spacing: 12) {
            ProgressView().accessibilityHidden(true)
            Text(text).foregroundStyle(Color.ink).multilineTextAlignment(.center)
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .combine)
    }
}
