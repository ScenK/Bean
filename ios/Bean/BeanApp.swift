import BeanLink
import SwiftUI

@main
struct BeanApp: App {
    @State private var shell = Shell(store: MacStore())

    var body: some Scene {
        WindowGroup { RootView(shell: shell) }
    }
}

struct RootView: View {
    let shell: Shell
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ZStack {
            Color.ground.ignoresSafeArea()
            if let mac = shell.store.selected { MacView(shell: shell, mac: mac) } else { MacsScreen(shell: shell) }
        }
        .tint(.accentInk)
        // Inactive is still on the screen, under a system question for one.
        .onChange(of: phase, initial: true) {
            if phase == .background { shell.close() } else { shell.resume() }
        }
    }
}

/// The selected Mac. Its chats come with #2002.
private struct MacView: View {
    let shell: Shell
    let mac: Mac
    @State private var managing = false
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay {
                // Over the page and not the pill: whoever waits for a Mac that is asleep can go to another.
                if shell.switching {
                    Waiting(text: "Switching to \(mac.name)…").accessibilityIdentifier("switching")
                        .background(Color.ground.ignoresSafeArea())
                        .transition(still ? .opacity : .opacity.combined(with: .scale(scale: 1.04)))
                }
            }
            .animation(.easeInOut(duration: 0.25), value: shell.switching)
            // Not in a toolbar, whose text stays small.
            .safeAreaInset(edge: .top) { MacPill(shell: shell, mac: mac) { managing = true } }
            .sheet(isPresented: $managing) { MacsScreen(shell: shell) { managing = false }.presentationSizing(.page) }
            .onChange(of: mac.id) { managing = false }
            .onChange(of: shell.switching) {
                if shell.switching { AccessibilityNotification.Announcement("Switching to \(mac.name)").post() }
            }
    }

    @ViewBuilder private var content: some View {
        if let problem = shell.keyProblem {
            Page { Text(problem).foregroundStyle(Color.problem) }
        } else {
            switch shell.state {
            case .live:
                Label("Connected to \(mac.name)", systemImage: "checkmark.circle.fill").foregroundStyle(Color.ink).padding()
                    .accessibilityElement().accessibilityLabel("Connected to \(mac.name)").accessibilityAddTraits(.isStaticText).accessibilityIdentifier("connected")
            case .ended(let end): Trouble(end: end, mac: mac, shell: shell)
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
