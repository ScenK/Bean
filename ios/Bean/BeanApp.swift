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
        .gesture(TouchWatch { shell.touched() })
        // Inactive is still on the screen, under a system question for one.
        .onChange(of: phase, initial: true) {
            if phase == .background { shell.close() } else { shell.resume() }
        }
    }
}

/// The selected Mac: Home, or a chat opened from it. The list of chats comes with #2003.
private struct MacView: View {
    let shell: Shell
    let mac: Mac
    @State private var managing = false
    @State private var chat = homeChat
    @State private var thread: DiscordThread?
    @Environment(\.accessibilityReduceMotion) private var still
    @Environment(\.scenePhase) private var phase

    /// Whatever the chat shown must be opened, or the core told of it, again for.
    private struct Shown: Equatable { let mac: Mac, chat: UUID, state: Shell.State }
    private struct Seen: Equatable { let chat: UUID?, inFront: Bool }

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
            .safeAreaInset(edge: .top) {
                HStack {
                    if chat != homeChat {
                        Button { chat = homeChat } label: { Label("Home", systemImage: "chevron.left").frame(minHeight: 44).contentShape(.rect) }
                            .buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityIdentifier("home")
                    }
                    MacPill(shell: shell, mac: mac) { managing = true }
                }
                .frame(maxWidth: .infinity)
                .background { if showsChat { Color.ground.ignoresSafeArea() } } // the rows go by under it
            }
            .sheet(isPresented: $managing) { MacsScreen(shell: shell) { managing = false }.presentationSizing(.page) }
            .sheet(item: $thread) { ThreadScreen(shell: shell, mac: mac, chat: chat, thread: $0) { thread = nil }.presentationSizing(.page) }
            .onChange(of: mac.id) {
                managing = false
                thread = nil
                chat = homeChat
            }
            .onChange(of: Shown(mac: mac, chat: chat, state: shell.state), initial: true) { shell.open(chat) }
            .onChange(of: Seen(chat: managing || thread != nil || shell.switching || shell.view(of: chat) == nil ? nil : chat, inFront: phase == .active), initial: true) { _, seen in
                shell.look(at: seen.chat, inFront: seen.inFront)
            }
            .onChange(of: shell.switching) {
                if shell.switching { AccessibilityNotification.Announcement("Switching to \(mac.name)").post() }
            }
    }

    @ViewBuilder private var content: some View {
        if let problem = shell.keyProblem {
            Page { Text(problem).foregroundStyle(Color.problem) }
        } else if showsChat {
            ChatScreen(shell: shell, mac: mac, chat: chat) { chat = $0 } read: { thread = $0 }.id([mac.id, chat])
        } else if case .ended(let end) = shell.state {
            Trouble(end: end, mac: mac, shell: shell)
        } else {
            Waiting(text: "Connecting to \(mac.name)…")
        }
    }

    /// Without a connection there is still what was kept, unless the person has to do something first.
    private var showsChat: Bool {
        switch shell.state {
        case .live: shell.keyProblem == nil
        case .ended(let end) where !end.mayRetry: false
        default: shell.keyProblem == nil && shell.view(of: chat) != nil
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
