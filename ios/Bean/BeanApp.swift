import BeanLink
import SwiftUI

@main
struct BeanApp: App {
    @UIApplicationDelegateAdaptor private var delegate: AppDelegate

    var body: some Scene {
        WindowGroup { RootView(shell: delegate.shell, navigator: delegate.navigator, arrivals: delegate.arrivals) }
            .commands { ChatCommands(shell: delegate.shell, navigator: delegate.navigator) }
    }
}

struct RootView: View {
    let shell: Shell
    let navigator: Navigator
    let arrivals: Arrivals
    @Environment(\.scenePhase) private var phase
    @State private var cover = PrivacyCover()

    var body: some View {
        ZStack {
            Color.ground.ignoresSafeArea()
            if let mac = shell.store.selected { MacView(shell: shell, mac: mac, navigator: navigator) } else { MacsScreen(shell: shell).safeAreaInset(edge: .top) { NoticeBar(shell: shell, navigator: navigator) } }
        }
        .tint(.accentInk)
        .gesture(TouchWatch { shell.touched() })
        .onChange(of: arrivals.watch) { arrivals.advance() }
        .onChange(of: phase != .active && shell.isPrivate(navigator.chat), initial: true) { _, isOn in cover.show(isOn) }
        // Inactive is still on the screen, under a system question for one.
        .onChange(of: phase, initial: true) {
            if phase == .background { shell.close() } else { shell.resume() }
        }
    }
}

/// The selected Mac: the list of its chats, sprouts or notes, and the one that is open, beside each other where there is room.
private struct MacView: View {
    let shell: Shell
    let mac: Mac
    @Bindable var navigator: Navigator
    @State private var thread: DiscordThread?
    @State private var question: Question?
    private enum Question { case end, goPrivate }
    @Environment(\.accessibilityReduceMotion) private var still
    @Environment(\.scenePhase) private var phase
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.dynamicTypeSize) private var size

    /// Whatever the chat shown must be opened, or the core told of it, again for.
    private struct Shown: Equatable { let mac: Mac, chat: UUID, state: Shell.State }
    private struct Seen: Equatable { let chat: UUID?, report: UUID?, inFront: Bool }
    private struct Lost: Equatable { let chat: UUID, gone: RoomReplica.Gone? }

    private var chat: UUID { navigator.chat }
    private var desk: Desk { shell.desk(of: mac.id) }
    /// The list is in front of it.
    private var isCovered: Bool { width == .compact && navigator.side == .sidebar }

    var body: some View {
        // Where there is room for one only, the list is the page before the chat: the swipe from the left edge goes back to it.
        NavigationSplitView(columnVisibility: $navigator.columns, preferredCompactColumn: $navigator.side) {
            list.id(mac.id)
                .safeAreaInset(edge: .bottom, spacing: 0) { TabBar(navigator: navigator) }
                .toolbar(removing: .sidebarToggle)
                .toolbarVisibility(.hidden, for: .navigationBar)
                .navigationSplitViewColumnWidth(min: 280, ideal: 320, max: 400)
        } detail: { page.toolbarVisibility(.hidden, for: .navigationBar) }
            .navigationSplitViewStyle(.balanced)
            .sheet(isPresented: $navigator.managing) { MacsScreen(shell: shell) { navigator.managing = false }.presentationSizing(.page) }
            .sheet(item: $thread) { ThreadScreen(shell: shell, mac: mac, chat: chat, thread: $0) { thread = nil }.presentationSizing(.page) }
            .modifier(DeskWatch(shell: shell, desk: desk, navigator: navigator))
            .onChange(of: mac.id) {
                thread = nil
                navigator.moved(to: mac.id)
            }
            .onChange(of: navigator.arrivals) { thread = nil }
            .onChange(of: chat) { old, _ in
                thread = nil
                shell.leave(old)
            }
            .onChange(of: Shown(mac: mac, chat: chat, state: shell.state), initial: true) { if navigator.blank != chat { shell.open(chat) } }
            .onChange(of: navigator.unstarted.filter { shell.view(of: $0) != nil }) { _, started in
                for new in started {
                    navigator.started(new)
                    if new != chat { shell.leave(new) }
                }
            }
            .onChange(of: shell.hasEnded(chat)) { _, hasEnded in if hasEnded { Spoken.say(PrivateWords.ended) } }
            .alert(PrivateWords.endTitle, isPresented: asks(.end)) {
                Button("End Chat", role: .destructive) { end() }
                Button("Cancel", role: .cancel) {}
            } message: { Text(PrivateWords.end(agents: PrivateWords.agents(shell.view(of: chat)?.rows ?? [], Names(bean: shell.bean)))) }
            .alert("Take it off the record?", isPresented: asks(.goPrivate)) {
                Button("Off the Record", role: .destructive) { setPrivate(true) }
                Button("Cancel", role: .cancel) {}
            } message: { Text("This also removes the chat from history, on every device. \(PrivateWords(mac: mac.name, device: DeviceKind.here.name).start)") }
            .onChange(of: Lost(chat: chat, gone: shell.gone(chat)), initial: true) { _, lost in
                guard let gone = lost.gone, chat != homeChat else { return }
                let words = ChatScreen.words(gone, title: shell.title(of: chat))
                navigator.left(because: words)
                Spoken.say(words)
            }
            .onChange(of: seen, initial: true) { _, seen in
                shell.look(at: seen.chat, report: seen.report, inFront: seen.inFront)
            }
            .onChange(of: shell.switching) {
                if shell.switching { Spoken.say("Switching to \(mac.name)") }
                else if shell.state == .live { Spoken.say("Connected to \(mac.name)") }
                else if case .ended(let end) = shell.state { Spoken.say(end.message(host: mac.name)) }
            }
    }

    private var seen: Seen {
        let isCovered = isCovered || navigator.managing || thread != nil || desk.editing != nil || shell.switching
        return Seen(
            chat: isCovered || navigator.tab != .chats || shell.view(of: chat) == nil ? nil : chat,
            report: isCovered || navigator.tab != .sprouts ? nil : navigator.sprout.flatMap { desk.sprouts?.shown(of: $0, picked: navigator.report)?.active }, inFront: phase == .active)
    }

    @ViewBuilder private var list: some View {
        let isAlone = width == .compact
        switch navigator.tab {
        case .chats: ChatListScreen(shell: shell, mac: mac, navigator: navigator, isAlone: isAlone)
        case .sprouts: SproutsScreen(shell: shell, mac: mac, navigator: navigator, desk: desk, isAlone: isAlone)
        case .notes: NotesScreen(shell: shell, mac: mac, navigator: navigator, desk: desk, isAlone: isAlone)
        }
    }

    private func asks(_ which: Question) -> Binding<Bool> { Binding { question == which } set: { if !$0, question == which { question = nil } } }

    private func end() {
        let chat = chat, wasTold = shell.end(chat)
        navigator.started(chat)
        navigator.open(homeChat)
        if !wasTold { navigator.notice = PrivateWords(mac: mac.name).endedOffline }
    }

    private func setPrivate(_ isOn: Bool) {
        Task { do { try await shell.intend(.setIncognito(isOn), in: chat) } catch { navigator.notice = (error as? LinkEnd)?.message(host: mac.name) ?? error.localizedDescription } }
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
                    .buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityLabel(navigator.tab.title).accessibilityIdentifier("chats")
                Spacer(minLength: 0)
                MacPill(shell: shell, mac: mac) { navigator.managing = true }
                Spacer(minLength: 0)
                if navigator.tab != .chats || chat == homeChat || (navigator.blank == chat && !shell.isPrivate(chat)) { Color.clear.frame(width: 44, height: 1) } else { more } // the pill is in the middle
            }
            .padding(.horizontal, 8)
            // At the largest sizes it would take the page; the list says it there.
            if navigator.tab == .chats, chat != homeChat, !size.isAccessibilitySize, let title = shell.title(of: chat), !title.isEmpty {
                Text(verbatim: title).font(.headline).foregroundStyle(Color.ink).multilineTextAlignment(.center).padding(.horizontal, 16).accessibilityAddTraits(.isHeader).accessibilityIdentifier("chat-title")
            }
            NoticeBar(shell: shell, navigator: navigator)
        }
        .frame(maxWidth: .infinity)
        .background { if showsChat || navigator.tab != .chats { Color.ground.ignoresSafeArea() } } // the rows go by under it
    }

    private var more: some View {
        Menu {
            if shell.view(of: chat) != nil, !shell.hasEnded(chat) {
                Toggle("Off the record", systemImage: "eye.slash", isOn: Binding { shell.view(of: chat)?.meta["incognito"] == .bool(true) } set: { isOn in
                    guard isOn, !shell.isPrivate(chat) else { return setPrivate(isOn) }
                    if shell.privateChat(besides: chat) == nil { question = .goPrivate } else { navigator.notice = PrivateWords(mac: mac.name).another }
                }).disabled(!shell.isCurrent(chat))
            }
            if shell.hasEnded(chat) { Button("Close Chat", systemImage: "xmark") { end() } }
            else if shell.isPrivate(chat) { Button("End Private Chat", systemImage: "xmark", role: .destructive) { question = .end } }
        } label: { Image(systemName: shell.isPrivate(chat) ? "eye.slash" : "ellipsis").font(.title3).frame(width: 44, height: 44).contentShape(.rect) }
            .buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityLabel(shell.isPrivate(chat) ? "Private chat" : "Chat options").accessibilityIdentifier("chat-options")
    }

    @ViewBuilder private var content: some View {
        if let problem = shell.keyProblem {
            Page { Text(problem).foregroundStyle(Color.problem) }
        } else if navigator.tab == .sprouts, !mustAct {
            if let name = navigator.sprout { ReportPage(shell: shell, mac: mac, navigator: navigator, desk: desk, name: name).id([mac.id.uuidString, name]) } else { Nothing(tab: .sprouts) }
        } else if navigator.tab == .notes, !mustAct {
            if let slug = navigator.note { NotePage(shell: shell, mac: mac, navigator: navigator, desk: desk, slug: slug).id([mac.id.uuidString, slug]) } else { Nothing(tab: .notes) }
        } else if showsChat {
            ChatScreen(shell: shell, mac: mac, chat: chat, isBlank: navigator.blank == chat, aim: navigator.aim, close: end) { navigator.open($0) } read: { thread = $0 } openNote: { navigator.openNote($0) }.id([mac.id, chat])
        } else if case .ended(let end) = shell.state {
            Trouble(end: end, mac: mac, shell: shell)
        } else {
            Waiting(text: "Connecting to \(mac.name)…")
        }
    }

    /// The person has to do something before there can be a connection.
    private var mustAct: Bool { if case .ended(let end) = shell.state { !end.mayRetry } else { false } }

    /// Without a connection there is still what was kept, unless the person has to do something first.
    private var showsChat: Bool {
        switch shell.state {
        case .live: shell.keyProblem == nil
        case .ended(let end) where !end.mayRetry: false
        default: shell.keyProblem == nil && (shell.view(of: chat) != nil || navigator.blank == chat)
        }
    }
}

/// Beside a list nothing of which is open.
private struct Nothing: View {
    let tab: Navigator.Tab

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: tab.symbol).font(.largeTitle).accessibilityHidden(true)
            Text(tab == .sprouts ? "Pick a sprout to see its reports." : "Pick a note to read it.").multilineTextAlignment(.center)
        }
        .foregroundStyle(Color.dim).padding().frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// What there is to say over the page, until it is dismissed or another one is opened.
struct NoticeBar: View {
    let shell: Shell
    let navigator: Navigator

    var body: some View {
        if let notice = navigator.notice {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Text(verbatim: notice).font(.footnote).foregroundStyle(Color.ink).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading).accessibilityIdentifier("notice")
                    Button { navigator.notice = nil } label: { Image(systemName: "xmark").frame(minWidth: 44, minHeight: 44).contentShape(.rect) }.buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityLabel("Dismiss")
                }
                if let back = navigator.back { LinkButton(title: "Back to \(back.mac.name)") { navigator.goBack(in: shell) }.font(.footnote).accessibilityIdentifier("back-to-mac") }
            }
            .padding(.leading, 16).background(Color.cell, in: .rect(cornerRadius: 12)).padding(.horizontal, 12)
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
