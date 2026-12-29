import BeanLink
import SwiftUI

@main
struct BeanApp: App {
    @State private var shell = Shell()
    var body: some Scene {
        WindowGroup { RootView(shell: shell) }
    }
}

struct RootView: View {
    let shell: Shell
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if shell.macs.isEmpty { SetupView(shell: shell) } else { Tabs(shell: shell) }
        }
        .onChange(of: phase) { _, now in
            if now == .active { shell.foreground() }
            if now == .background { shell.background() }
        }
        .alert("Trust this Mac?", isPresented: Binding(get: { shell.unknownHost != nil }, set: { if !$0 { shell.unknownHost = nil } }),
               presenting: shell.unknownHost) { key in
            Button("Trust") { shell.trust(key) }
            Button("Cancel", role: .cancel) {}
        } message: { key in
            Text("First connection to \(shell.mac?.host ?? "it"). Its key should match the Mac's:\n\(fingerprint(key))")
        }
    }
}

/// The chat page works unseen behind the native screens (it holds the connection and the chat's logic).
struct Tabs: View {
    enum Choice { case bean, sprouts, notes }
    let shell: Shell
    @State private var library: Library
    @State private var choice = Choice.bean

    init(shell: Shell) {
        self.shell = shell
        _library = State(initialValue: Library(shell: shell))
    }

    var body: some View {
        TabView(selection: $choice) {
            Tab(value: Choice.bean) { ChatScreen(shell: shell) } label: { Label { Text("Bean") } icon: { Image("bean") } }
            Tab("Sprouts", systemImage: "leaf", value: Choice.sprouts) { SproutsScreen(library: library) { choice = .bean }.id(shell.macId) }
                .badge(library.unread.count)
            Tab("Notes", systemImage: "note.text", value: Choice.notes) { NotesScreen(library: library) { choice = .bean }.id(shell.macId) }
        }
        .modifier(KeepsFresh(library: library))
        .onChange(of: shell.macId) { library = Library(shell: shell) }
        .tint(.accentInk)
        // Not .hidden(): a page out of the view tree is frozen.
        .background {
            if shell.hasPage {
                WebShell(shell: shell).id(shell.pageId).frame(width: 1, height: 1).opacity(0.01).allowsHitTesting(false).accessibilityHidden(true)
            }
        }
        .overlay(alignment: .top) { Notice(shell: shell) }
    }
}

/// Something the page or a screen had to say once.
private struct Notice: View {
    let shell: Shell
    var body: some View {
        ZStack {
            if let text = shell.notice {
                Text(text).font(.subheadline.weight(.medium)).foregroundStyle(Color.ink).multilineTextAlignment(.center)
                    .padding(.horizontal, 18).padding(.vertical, 12).glassEffect(.regular.interactive(), in: .rect(cornerRadius: 22, style: .continuous))
                    .padding(.horizontal, 24).padding(.top, 60)
                    .onTapGesture { shell.notice = nil }
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .task(id: text) {
                        AccessibilityNotification.Announcement(text).post()
                        guard (try? await Task.sleep(for: .seconds(max(3, Double(text.count) / 15)))) != nil else { return }
                        shell.notice = nil
                    }
                    .accessibilityIdentifier("notice")
            }
        }
        .animation(.spring(duration: 0.35), value: shell.notice)
    }
}
