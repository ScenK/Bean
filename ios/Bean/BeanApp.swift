import BeanLink
import SwiftUI

@main
struct BeanApp: App {
    @State private var shell = Shell(store: MacStore())
    @State private var navigator = Navigator()

    var body: some Scene {
        WindowGroup { RootView(shell: shell, navigator: navigator) }
            .commands { ChatCommands(shell: shell, navigator: navigator) }
    }
}

struct RootView: View {
    let shell: Shell
    let navigator: Navigator
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ZStack {
            Color.ground.ignoresSafeArea()
            if let mac = shell.store.selected { MacView(shell: shell, mac: mac, navigator: navigator) } else { MacsScreen(shell: shell) }
        }
        .tint(.accentInk)
        .gesture(TouchWatch { shell.touched() })
        // Inactive is still on the screen, under a system question for one.
        .onChange(of: phase, initial: true) {
            if phase == .background { shell.close() } else { shell.resume() }
        }
    }
}

/// The selected Mac: the list of its chats, and the one that is open, beside each other where there is room.
private struct MacView: View {
    let shell: Shell
    let mac: Mac
    @Bindable var navigator: Navigator
    @State private var thread: DiscordThread?
    @Environment(\.accessibilityReduceMotion) private var still
    @Environment(\.scenePhase) private var phase
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.dynamicTypeSize) private var size

    /// Whatever the chat shown must be opened, or the core told of it, again for.
    private struct Shown: Equatable { let mac: Mac, chat: UUID, state: Shell.State }
    private struct Seen: Equatable { let chat: UUID?, inFront: Bool }
    private struct Lost: Equatable { let chat: UUID, gone: RoomReplica.Gone? }

    private var chat: UUID { navigator.chat }
    /// The list is in front of it.
    private var isCovered: Bool { width == .compact && navigator.side == .sidebar }

    var body: some View {
        // Where there is room for one only, the list is the page before the chat: the swipe from the left edge goes back to it.
        NavigationSplitView(columnVisibility: $navigator.columns, preferredCompactColumn: $navigator.side) {
            ChatListScreen(shell: shell, mac: mac, navigator: navigator, isAlone: width == .compact).id(mac.id)
                .toolbar(removing: .sidebarToggle)
                .toolbarVisibility(.hidden, for: .navigationBar)
                .navigationSplitViewColumnWidth(min: 280, ideal: 320, max: 400)
        } detail: { page.toolbarVisibility(.hidden, for: .navigationBar) }
            .navigationSplitViewStyle(.balanced)
            .sheet(isPresented: $navigator.managing) { MacsScreen(shell: shell) { navigator.managing = false }.presentationSizing(.page) }
            .sheet(item: $thread) { ThreadScreen(shell: shell, mac: mac, chat: chat, thread: $0) { thread = nil }.presentationSizing(.page) }
            .onChange(of: mac.id) {
                thread = nil
                navigator.moved()
            }
            .onChange(of: chat) { old, _ in
                thread = nil
                shell.leave(old)
            }
            .onChange(of: Shown(mac: mac, chat: chat, state: shell.state), initial: true) { if navigator.blank != chat { shell.open(chat) } }
            .onChange(of: Lost(chat: chat, gone: shell.gone(chat)), initial: true) { _, lost in
                guard let gone = lost.gone, chat != homeChat else { return }
                let words = ChatScreen.words(gone, title: shell.title(of: chat))
                navigator.left(because: words)
                AccessibilityNotification.Announcement(words).post()
            }
            .onChange(of: Seen(chat: isCovered || navigator.managing || thread != nil || shell.switching || shell.view(of: chat) == nil ? nil : chat, inFront: phase == .active), initial: true) { _, seen in
                shell.look(at: seen.chat, inFront: seen.inFront)
            }
            .onChange(of: shell.switching) {
                if shell.switching { AccessibilityNotification.Announcement("Switching to \(mac.name)").post() }
            }
    }

    private var page: some View {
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
            .safeAreaInset(edge: .top) { top }
            .gesture(EdgeSwipe(isOn: width == .compact || navigator.columns == .detailOnly) { navigator.showList() })
            .background(Color.ground.ignoresSafeArea())
    }

    private var top: some View {
        VStack(spacing: 4) {
            HStack {
                Button {
                    if width == .compact || navigator.columns == .detailOnly { navigator.showList() } else { navigator.columns = .detailOnly }
                } label: { Image(systemName: width == .compact ? "line.3.horizontal" : "sidebar.left").font(.title3).frame(minWidth: 44, minHeight: 44).contentShape(.rect) }
                    .buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityLabel("Chats").accessibilityIdentifier("chats")
                Spacer(minLength: 0)
                MacPill(shell: shell, mac: mac) { navigator.managing = true }
                Spacer(minLength: 0)
                Color.clear.frame(width: 44, height: 1) // the pill is in the middle
            }
            .padding(.horizontal, 8)
            // At the largest sizes it would take the page; the list says it there.
            if chat != homeChat, !size.isAccessibilitySize, let title = shell.title(of: chat), !title.isEmpty {
                Text(verbatim: title).font(.headline).foregroundStyle(Color.ink).multilineTextAlignment(.center).padding(.horizontal, 16).accessibilityAddTraits(.isHeader).accessibilityIdentifier("chat-title")
            }
            if let notice = navigator.notice {
                HStack {
                    Text(verbatim: notice).font(.footnote).foregroundStyle(Color.ink).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading).accessibilityIdentifier("notice")
                    Button { navigator.notice = nil } label: { Image(systemName: "xmark").frame(minWidth: 44, minHeight: 44).contentShape(.rect) }.buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityLabel("Dismiss")
                }
                .padding(.leading, 16).background(Color.cell, in: .rect(cornerRadius: 12)).padding(.horizontal, 12)
            }
        }
        .frame(maxWidth: .infinity)
        .background { if showsChat { Color.ground.ignoresSafeArea() } } // the rows go by under it
    }

    @ViewBuilder private var content: some View {
        if let problem = shell.keyProblem {
            Page { Text(problem).foregroundStyle(Color.problem) }
        } else if navigator.blank == chat {
            Page {
                Text("New chat").font(.title2.bold()).accessibilityAddTraits(.isHeader)
                Text("You can't write on this \(DeviceKind.here.name) yet. Start the chat on \(mac.name), and it opens here.").accessibilityIdentifier("blank-chat")
            }
            .foregroundStyle(Color.ink)
        } else if showsChat {
            ChatScreen(shell: shell, mac: mac, chat: chat) { navigator.open($0) } read: { thread = $0 }.id([mac.id, chat])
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
