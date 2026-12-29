import SwiftUI

/// The Bean tab: the chat, with the list of chats a push away (iPhone) or beside it (iPad).
struct ChatScreen: View {
    let shell: Shell
    @State private var model: ChatModel
    @State private var listOpen = false
    @Environment(\.horizontalSizeClass) private var width

    init(shell: Shell) {
        self.shell = shell
        _model = State(initialValue: ChatModel(shell))
    }

    var body: some View {
        if width == .regular {
            NavigationSplitView {
                ChatListScreen(shell: shell, done: nil)
            } detail: {
                NavigationStack { ChatDetail(model: model, openList: nil) }
            }
        } else {
            NavigationStack {
                ChatDetail(model: model) { listOpen = true }
                    .navigationDestination(isPresented: $listOpen) { ChatListScreen(shell: shell) { listOpen = false } }
            }
        }
    }
}

private struct ChatDetail: View {
    @Bindable var model: ChatModel
    let openList: (() -> Void)?
    @Namespace private var photos

    var body: some View {
        let shell = model.shell
        Group {
            if let view = shell.chat {
                Transcript(model: model, view: view).id(view.mountId)
                    .safeAreaBar(edge: .bottom, spacing: 0) {
                        if let readOnly = view.readOnly { ReadOnlyBar(shell: shell, readOnly: readOnly) } else { Composer(model: model, view: view).id(view.mountId) }
                    }
                    .safeAreaInset(edge: .top, spacing: 0) { Trouble(shell: shell, compact: true) }
            } else {
                Trouble(shell: shell, compact: false).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Color.surface)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let openList {
                ToolbarItem(placement: .topBarLeading) {
                    Button("All chats", systemImage: "line.3.horizontal.decrease", action: openList).tint(.ink).accessibilityIdentifier("chat-list")
                }
            }
            ToolbarItem(placement: .principal) { MacPill(shell: shell) }
            ToolbarItem(placement: .topBarTrailing) {
                Button("New chat", systemImage: "square.and.pencil") { shell.tellPage("newChat") }.tint(.ink).disabled(shell.chat == nil)
                    .accessibilityIdentifier("new-chat")
            }
        }
        .sheet(item: $model.card) { CardSheet(model: model, id: $0.id) }
        .fullScreenCover(item: $model.photo) { PhotoViewer(open: $0) }
        .onChange(of: shell.refill, initial: true) { if let refill = shell.refill { model.take(refill) } }
        .onChange(of: shell.chat?.mountId) { model.hint = nil }
    }
}
