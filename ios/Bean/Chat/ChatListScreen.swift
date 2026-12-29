import SwiftUI

struct ChatListScreen: View {
    let shell: Shell
    /// A chat was chosen; nil beside the chat, where nothing needs to close.
    let done: (() -> Void)?

    struct Found: Decodable, Identifiable { var id: String; var title: String; var snippet: String }
    @State private var query = ""
    @State private var found: [Found] = []
    @State private var renaming: ChatList.Entry?
    @State private var grouping: ChatList.Entry?
    @State private var deleting: ChatList.Entry?
    @State private var name = ""

    var body: some View {
        List {
            if let problem = shell.chats?.problem {
                Label(problem, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Color.dim).plainRow()
            }
            if query.isEmpty { chats } else { results }
        }
        .listStyle(.plain).scrollContentBackground(.hidden).background(Color.surface)
        .navigationTitle("Chats").navigationBarTitleDisplayMode(.large)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search messages")
        .toolbar {
            if let done {
                ToolbarItem(placement: .primaryAction) {
                    Button("New chat", systemImage: "square.and.pencil") { shell.tellPage("newChat"); done() }.tint(.ink)
                }
            }
        }
        .task(id: query) {
            guard !query.isEmpty else { return found = [] }
            guard (try? await Task.sleep(for: .milliseconds(250))) != nil else { return }
            if let hits: [Found] = try? await shell.ask("searchChats", ["query": query]), !Task.isCancelled { found = hits }
        }
        .alert("Rename chat", isPresented: $renaming.isSet, presenting: renaming) { chat in
            TextField("Name", text: $name)
            Button("Rename") { shell.tellPage("renameChat", ["id": chat.id, "title": name]) }.disabled(name.allSatisfy(\.isWhitespace))
            Button("Cancel", role: .cancel) {}
        }
        .alert("New group", isPresented: $grouping.isSet, presenting: grouping) { chat in
            TextField("Name", text: $name)
            Button("Create") { group(chat, name) }.disabled(name.allSatisfy(\.isWhitespace))
            Button("Cancel", role: .cancel) {}
        }
        .alert("Delete this chat?", isPresented: $deleting.isSet, presenting: deleting) { chat in
            Button("Delete", role: .destructive) { delete(chat) }
            Button("Cancel", role: .cancel) {}
        } message: { Text("“\($0.title)” is deleted from your Mac too.") }
    }

    @ViewBuilder private var chats: some View {
        Button { shell.tellPage("openHome"); done?() } label: {
            HStack(spacing: 12) {
                Avatar(who: .bean, size: 32)
                Text(shell.chat?.beanName ?? "Bean").font(.body.weight(.semibold))
                Spacer()
                if shell.chats?.homeUnread == true { UnreadDot() }
            }
            .padding(.vertical, 4)
        }
        .plainRow(selected: shell.chats?.homeActive == true).listRowSeparator(.hidden).accessibilityIdentifier("home")
        ForEach(shell.chats?.sections ?? [], id: \.key) { section in
            Section {
                ForEach(section.rows) { chat in
                    Button { shell.tellPage("openChat", ["id": chat.id]); done?() } label: { ChatLine(chat: chat) }
                        .plainRow(selected: chat.active)
                        .swipeActions(edge: .leading) { if chat.editable { star(chat).tint(.star) } }
                        .swipeActions(edge: .trailing) {
                            if chat.editable, !chat.starred { Button("Delete", systemImage: "trash") { deleting = chat }.tint(.problem) }
                        }
                        .contextMenu { if chat.editable { menu(chat) } }
                }
            } header: { Text(section.label).font(.subheadline.weight(.semibold)).foregroundStyle(Color.dim).textCase(nil) }
        }
    }

    @ViewBuilder private var results: some View {
        let titled = (shell.chats?.sections ?? []).flatMap(\.rows).filter { $0.title.localizedCaseInsensitiveContains(query) }
        let rest = found.filter { hit in !titled.contains { $0.id == hit.id } }
        ForEach(titled) { chat in
            Button { shell.tellPage("openChat", ["id": chat.id]); done?() } label: { ChatLine(chat: chat) }.plainRow()
        }
        ForEach(rest) { hit in
            Button { shell.tellPage("openChat", ["id": hit.id]); done?() } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(hit.title).font(.body.weight(.semibold)).lineLimit(1)
                    Text(hit.snippet).font(.subheadline).foregroundStyle(Color.dim).lineLimit(2)
                }
            }
            .plainRow()
        }
        if titled.isEmpty, rest.isEmpty { ContentUnavailableView.search(text: query).listRowSeparator(.hidden).listRowBackground(Color.clear) }
    }

    @ViewBuilder private func menu(_ chat: ChatList.Entry) -> some View {
        star(chat)
        Button("Rename", systemImage: "pencil") { name = chat.title; renaming = chat }
        Menu("Move to group", systemImage: "folder") {
            ForEach(shell.chats?.groups ?? [], id: \.self) { g in
                Toggle(g, isOn: Binding(get: { chat.group == g }, set: { group(chat, $0 ? g : nil) }))
            }
            Button("New group…", systemImage: "folder.badge.plus") { name = ""; grouping = chat }
        }
        if !chat.starred { Button("Delete", systemImage: "trash", role: .destructive) { deleting = chat } } // the star protects it
    }

    private func star(_ chat: ChatList.Entry) -> some View {
        Button(chat.starred ? "Unstar" : "Star", systemImage: chat.starred ? "star.slash" : "star") {
            shell.tellPage("starChat", ["id": chat.id, "on": !chat.starred])
        }
    }

    /// The page won't delete the chat it shows, and here that is the one just come from.
    private func delete(_ chat: ChatList.Entry) {
        Task {
            do {
                if chat.active { try await shell.run("openHome") }
                try await shell.run("deleteChat", ["id": chat.id])
            } catch { shell.notice = error.localizedDescription }
        }
    }

    private func group(_ chat: ChatList.Entry, _ group: String?) {
        Task {
            do {
                let refused: String? = try await shell.ask("groupChat", ["id": chat.id, "group": group ?? NSNull()])
                if let refused { shell.notice = refused }
            } catch { shell.notice = error.localizedDescription }
        }
    }
}

private struct ChatLine: View {
    let chat: ChatList.Entry
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(chat.title).font(.body.weight(.semibold)).lineLimit(1)
                Spacer(minLength: 6)
                Text(chat.time).font(.subheadline).foregroundStyle(Color.dim)
            }
            if let state {
                HStack(spacing: 6) {
                    switch state {
                    case .awaiting: Circle().strokeBorder(Color.accentFill, lineWidth: 2.5).frame(width: 11, height: 11)
                    case .working: ProgressView().controlSize(.mini)
                    case .live: Circle().fill(Color.good).frame(width: 8, height: 8)
                    case .via: Image(systemName: "bubble.left.and.bubble.right").font(.caption2)
                    }
                    Text(words(state)).foregroundStyle(state == .awaiting ? Color.accentInk : .dim)
                }
                .font(.subheadline).foregroundStyle(Color.dim)
            }
        }
        .padding(.vertical, 2)
        .overlay(alignment: .leading) { if chat.unread { UnreadDot().offset(x: -17) } }
        .accessibilityElement(children: .combine)
    }

    private enum State { case awaiting, working, live, via }
    private var state: State? { chat.awaiting ? .awaiting : chat.working ? .working : chat.live ? .live : chat.via != nil ? .via : nil }
    private func words(_ state: State) -> String {
        switch state {
        case .awaiting: "Waiting for you"
        case .working: "Working"
        case .live: "Agent open"
        case .via: chat.via ?? ""
        }
    }
}

private struct UnreadDot: View {
    var body: some View { Circle().fill(Color.accentFill).frame(width: 10, height: 10).accessibilityElement().accessibilityLabel("Unread") }
}

private extension View {
    func plainRow(selected: Bool = false) -> some View {
        foregroundStyle(Color.ink)
            .listRowInsets(.init(top: 9, leading: 24, bottom: 9, trailing: 16))
            .listRowBackground(selected ? Color.theirs : Color.surface)
            .listRowSeparatorTint(.line)
    }
}

private extension Optional {
    /// For alerts about one thing: closing one forgets it.
    var isSet: Bool {
        get { self != nil }
        set { if !newValue { self = nil } }
    }
}
