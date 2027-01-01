import BeanLink
import SwiftUI

/// The selected Mac's chats.
struct ChatListScreen: View {
    let shell: Shell
    let mac: Mac
    let navigator: Navigator
    /// The list has the window for itself. Not its own size class: a sidebar is always compact.
    let isAlone: Bool
    @State private var query = ""
    /// What the core found, and for which words.
    @State private var found: (query: String, hits: [UUID: String]) = ("", [:])
    /// The words the core couldn't be asked about.
    @State private var unfound: String?
    @State private var question: Question?
    @State private var title = ""
    @State private var problem: String?
    /// The Discord thread that is being opened.
    @State private var adopting: String?
    @FocusState private var isSearching: Bool

    private struct Search: Equatable { let words: String, isLive: Bool }
    private enum Question: Equatable {
        case rename(Chat), delete(Chat), deleteThere(Chat, [String])
    }

    private var isLive: Bool { shell.state == .live }
    private var isLoading: Bool { shell.list.rows == nil && !shell.listFailed && (isLive || shell.state == .connecting) }
    private var words: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        // "3h" and the minutes of a private chat go on by themselves.
        TimelineView(.everyMinute) { _ in list(now: .now) }
            .scrollContentBackground(.hidden)
            .background(Color.ground.ignoresSafeArea())
            .safeAreaInset(edge: .top, spacing: 0) { top }
            .onAppear { shell.refreshList() }
            .onChange(of: navigator.searches) { isSearching = true }
            .onChange(of: navigator.chat) { isSearching = false }
            .task(id: Search(words: words, isLive: isLive)) {
                let words = words
                unfound = nil
                guard isLive, !words.isEmpty, (try? await Task.sleep(for: .milliseconds(250))) != nil else { return }
                let hits = try? await shell.search(words)
                guard !Task.isCancelled else { return }
                if let hits { found = (words, hits) } else { unfound = words }
            }
            .alert("Rename chat", isPresented: asks { if case .rename = $0 { true } else { false } }, presenting: question) { asked in
                TextField("Name", text: $title)
                Button("Rename") { if case .rename(let chat) = asked { act { try await shell.rename(chat.id, to: title) } } }
                Button("Cancel", role: .cancel) {}
            }
            .alert("Delete chat?", isPresented: asks { if case .delete = $0 { true } else { false } }, presenting: question) { asked in
                Button("Delete", role: .destructive) { if case .delete(let chat) = asked { delete(chat, force: false) } }
                Button("Cancel", role: .cancel) {}
            } message: { if case .delete(let chat) = $0 { Text("“\(chat.name)” is deleted on \(mac.name) and every device.") } }
            .alert("Delete it there too?", isPresented: asks { if case .deleteThere = $0 { true } else { false } }, presenting: question) { asked in
                Button("Delete", role: .destructive) { if case .deleteThere(let chat, _) = asked { delete(chat, force: true) } }
                Button("Cancel", role: .cancel) {}
            } message: { if case .deleteThere(let chat, let devices) = $0 { Text("“\(chat.name)” is also open on \(devices.map(ChatScreen.device).formatted(.list(type: .and))).") } }
            .alert("That didn't work", isPresented: Binding { problem != nil } set: { if !$0 { problem = nil } }, presenting: problem) { _ in } message: { Text($0) }
    }

    private func asks(_ which: @escaping (Question) -> Bool) -> Binding<Bool> {
        Binding { question.map(which) ?? false } set: { if !$0, question.map(which) ?? false { question = nil } }
    }

    // MARK: what it looks like

    private var top: some View {
        VStack(alignment: .leading, spacing: 8) {
            if isAlone { MacPill(shell: shell, mac: mac) { navigator.managing = true }.frame(maxWidth: .infinity) }
            HStack {
                Text("Chats").font(.title2.bold()).foregroundStyle(Color.ink).accessibilityAddTraits(.isHeader)
                Spacer()
                Button { navigator.newPrivateChat(in: shell) } label: { Image(systemName: "eye.slash").font(.title3).frame(minWidth: 44, minHeight: 44).contentShape(.rect) }
                    .buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityLabel("New private chat").accessibilityIdentifier("new-private-chat")
                Button { navigator.newChat() } label: { Image(systemName: "square.and.pencil").font(.title3).frame(minWidth: 44, minHeight: 44).contentShape(.rect) }
                    .buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityLabel("New chat").accessibilityIdentifier("new-chat")
            }
            HStack {
                Image(systemName: "magnifyingglass").accessibilityHidden(true)
                TextField("Search chats", text: $query, prompt: Text("Search").foregroundStyle(Color.dim)).focused($isSearching).autocorrectionDisabled().submitLabel(.search)
                    .foregroundStyle(Color.ink).frame(minHeight: 44).accessibilityIdentifier("search-chats")
                if !query.isEmpty {
                    Button { query = "" } label: { Image(systemName: "xmark.circle.fill").frame(minWidth: 44, minHeight: 44).contentShape(.rect) }.buttonStyle(.plain).accessibilityLabel("Clear the search")
                }
            }
            .foregroundStyle(Color.dim).padding(.leading, 12).background(Color.cell, in: .rect(cornerRadius: 12))
        }
        .padding(.horizontal, 16).padding(.bottom, 8)
        .background(Color.ground.ignoresSafeArea())
    }

    private func list(now: Date) -> some View {
        List {
            Group {
                if words.isEmpty { all(now: now) } else { results(now: now) }
            }
            .listRowBackground(Color.cell)
        }
        .listStyle(.insetGrouped) // in a sidebar it has another look
        .refreshable { shell.refreshList() }
        .accessibilityIdentifier("chat-list")
        // Never in a row: the list keeps the cell of one that went, hidden, and a spinner in it turns for good.
        .overlay { if words.isEmpty, isLoading { ProgressView().accessibilityLabel("Getting the chats") } }
    }

    @ViewBuilder private func all(now: Date) -> some View {
        Section {
            open(homeChat) { Words(title: shell.bean, isUnread: shell.homeIsUnread, badge: shell.list[homeChat]?.badge) }.accessibilityIdentifier("chat-home")
            ForEach(shell.privateChats()) { chat in
                Button { attempt { try navigator.open(chat, in: shell) } } label: { Words(title: chat.words, isUnread: false) }
                    .buttonStyle(.plain).listRowBackground(background(chat.id)).accessibilityIdentifier("private-chat")
            }
        }
        if shell.list.rows == nil, !isLoading {
            Section {
                if shell.listFailed {
                    Text("Couldn't get the chats from \(mac.name).").foregroundStyle(Color.problem)
                    Button("Try Again") { shell.refreshList() }.frame(minHeight: 44)
                } else { Text("Connect to \(mac.name) to see its chats.").foregroundStyle(Color.ink) }
            }
        }
        ForEach(shell.list.groups(now: now)) { group in
            Section { ForEach(group.chats) { row($0, now: now) } } header: { header(group.title) }
        }
        let threads = shell.synced.filter(\.opens)
        if !threads.isEmpty { Section { ForEach(threads, id: \.conversationId, content: thread) } header: { header("From Discord") } }
        if shell.synced.contains(where: { !$0.opens }) {
            Text("Other Discord and Teams chats are on your Mac").font(.footnote).foregroundStyle(Color.dim).listRowBackground(Color.clear).accessibilityIdentifier("synced-footer")
        }
    }

    @ViewBuilder private func results(now: Date) -> some View {
        let chats = shell.list.matches(words, hits: found.query == words ? found.hits : [:], home: shell.bean)
        let threads = shell.synced.filter { $0.opens && $0.title.localizedCaseInsensitiveContains(words) }
        ForEach(chats) { row($0, now: now, excerpt: found.query == words ? found.hits[$0.id] : nil) }
        ForEach(threads, id: \.conversationId, content: thread)
        if !isLive { Text("Connect to \(mac.name) to search what was said.").font(.footnote).foregroundStyle(Color.ink) }
        else if unfound == words { Text("Couldn't search what was said on \(mac.name).").foregroundStyle(Color.problem) }
        else if chats.isEmpty, threads.isEmpty { Text(found.query == words ? "Nothing found." : "Searching…").foregroundStyle(Color.ink) }
    }

    private func header(_ title: String) -> some View { Text(title).font(.footnote.bold()).foregroundStyle(Color.dim).textCase(nil) }
    /// On an iPhone none is open while the list is there.
    private func background(_ chat: UUID) -> Color { chat == navigator.chat && !isAlone ? .tint : .cell }

    private func open(_ chat: UUID, @ViewBuilder label: () -> some View) -> some View {
        Button {
            isSearching = false // the open one may be chosen again
            navigator.open(chat)
        } label: { label() }
            .buttonStyle(.plain).listRowBackground(background(chat)).accessibilityAddTraits(chat == navigator.chat && !isAlone ? .isSelected : [])
    }

    @ViewBuilder private func row(_ chat: Chat, now: Date, excerpt: String? = nil) -> some View {
        let more = excerpt ?? chat.linkedTo.map { $0.isEmpty ? "Linked to Discord" : "Linked to #\($0)" } ?? (chat.starred ? chat.group : nil)
        let line = open(chat.id) {
            Words(title: chat.isHome ? shell.bean : chat.name, more: more, time: ChatList.time(chat.updatedAt, now: now), isStarred: chat.starred,
                  isUnread: chat.isHome ? shell.homeIsUnread : shell.isUnread(chat), badge: chat.badge)
        }
        if chat.isHome { line.accessibilityIdentifier("chat-home") } else {
            line.accessibilityIdentifier("chat-\(chat.name)")
                .swipeActions(edge: .leading) { star(chat) }
                .swipeActions(edge: .trailing, allowsFullSwipe: false) { erase(chat); rename(chat) }
                .contextMenu { star(chat); rename(chat); erase(chat) }
        }
    }

    private func star(_ chat: Chat) -> some View {
        Button(chat.starred ? "Unstar" : "Star", systemImage: chat.starred ? "star.slash" : "star") { act { try await shell.star(chat.id, !chat.starred) } }.tint(.star).disabled(!isLive)
    }

    private func rename(_ chat: Chat) -> some View {
        Button("Rename", systemImage: "pencil") { (title, question) = (chat.title, .rename(chat)) }.tint(.accentInk).disabled(!isLive)
    }

    private func erase(_ chat: Chat) -> some View {
        // No `.destructive`: a swiped row of that role is taken away at once, and the core may say no.
        Button("Delete", systemImage: "trash") { question = .delete(chat) }.tint(.problem).disabled(!isLive)
    }

    private func thread(_ thread: SyncedChat) -> some View {
        Button {
            adopting = thread.conversationId
            act {
                defer { adopting = nil }
                navigator.open(try await shell.adopt(thread.conversationId))
            }
        } label: { Words(title: "#\(thread.title)", more: adopting == thread.conversationId ? "Opening…" : "Opens as a chat linked to this thread", isUnread: false) }
            .buttonStyle(.plain).disabled(adopting != nil || !isLive).accessibilityIdentifier("thread-\(thread.title)")
    }

    // MARK: what it does

    private func attempt(_ what: () throws -> Void) { do { try what() } catch { problem = say(error) } }
    private func act(_ what: @escaping () async throws -> Void) { Task { do { try await what() } catch { problem = say(error) } } }
    private func say(_ error: Error) -> String { (error as? LinkEnd)?.message(host: mac.name) ?? error.localizedDescription }

    private func delete(_ chat: Chat, force: Bool) {
        act {
            switch try await shell.delete(chat.id, force: force) {
            case .deleted: if navigator.chat == chat.id { navigator.deleted() }
            case .openOn(let devices): question = .deleteThere(chat, devices)
            case .running(let why): problem = "Couldn't delete that chat: \(why)"
            }
        }
    }
}

/// What a row of the list says. One thing to VoiceOver, with what the signs mean as its value.
private struct Words: View {
    let title: String
    var more: String?
    var time: String?
    var isStarred = false
    let isUnread: Bool
    var badge: Chat.Badge?
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let isLarge = size.isAccessibilitySize
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Circle().fill(isUnread ? Color.accentInk : .clear).frame(width: 9, height: 9)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: title).fontWeight(isUnread ? .bold : .regular).foregroundStyle(Color.ink)
                if let more { Text(verbatim: more).font(.footnote).foregroundStyle(Color.dim) }
                if isLarge { signs }
            }
            if !isLarge {
                Spacer(minLength: 4)
                signs
            }
        }
        .multilineTextAlignment(.leading)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([title, more, time].compactMap { $0 }.joined(separator: ", "))
        .accessibilityValue([isUnread ? "Unread" : nil, badge?.rawValue, isStarred ? "Starred" : nil].compactMap { $0 }.joined(separator: ", "))
    }

    private var signs: some View {
        HStack(spacing: 6) {
            switch badge {
            case .working: Image(systemName: "ellipsis").foregroundStyle(Color.accentInk)
            case .awaiting: Image(systemName: "circle").foregroundStyle(Color.accentInk)
            case .live: Image(systemName: "dot.radiowaves.left.and.right").foregroundStyle(Color.good)
            case nil: EmptyView()
            }
            if isStarred { Image(systemName: "star.fill").foregroundStyle(Color.star) }
            if let time { Text(verbatim: time).foregroundStyle(Color.dim) }
        }
        .font(.footnote)
    }
}
