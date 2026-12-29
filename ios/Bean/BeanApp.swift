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
            if shell.target.host.isEmpty || shell.editing { SetupView(shell: shell) } else { Tabs(shell: shell) }
        }
        .onChange(of: phase) { _, now in
            if now == .active { shell.foreground() }
            if now == .background { shell.background() }
        }
        .alert("Trust this Mac?", isPresented: Binding(get: { shell.unknownHost != nil }, set: { if !$0 { shell.unknownHost = nil } }),
               presenting: shell.unknownHost) { key in
            Button("Trust") { shell.trust(key) }
            Button("Cancel", role: .cancel) { shell.editing = true }
        } message: { key in
            Text("First connection to \(shell.target.host). Its key should match the Mac's:\n\(fingerprint(key))")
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
            Tab("Sprouts", systemImage: "leaf", value: Choice.sprouts) { SproutsScreen(library: library) { choice = .bean } }
                .badge(library.unread.count)
            Tab("Notes", systemImage: "note.text", value: Choice.notes) { NotesScreen(library: library) { choice = .bean } }
        }
        .modifier(KeepsFresh(library: library))
        .tint(.accentInk)
        // Not .hidden(): a page out of the view tree is frozen.
        .background { WebShell(shell: shell).frame(width: 1, height: 1).opacity(0.01).allowsHitTesting(false).accessibilityHidden(true) }
    }
}

struct SetupView: View {
    let shell: Shell
    @State private var host = ""
    @State private var port = "22"
    @State private var user = ""

    var body: some View {
        NavigationStack {
            Form {
                Section("Mac") {
                    TextField("Host", text: $host)
                    TextField("Port", text: $port).keyboardType(.numberPad)
                    TextField("User", text: $user)
                }
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                Section {
                    Text(shell.publicKey).font(.caption.monospaced()).textSelection(.enabled)
                    Button("Copy") { UIPasteboard.general.string = shell.publicKey }
                } header: { Text("This device's key") } footer: { Text("Add it on the Mac before connecting. The private half never leaves this device.") }
            }
            .navigationTitle("Connect to Bean")
            .toolbar {
                if !shell.target.host.isEmpty { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { shell.editing = false } } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Connect") { shell.connect(host: host, port: Int(port) ?? 0, user: user) }
                        .disabled(host.isEmpty || user.isEmpty || !(1...65535).contains(Int(port) ?? 0))
                }
            }
        }
        .onAppear {
            guard !shell.target.host.isEmpty else { return }
            host = shell.target.host; port = String(shell.target.port); user = shell.target.user
        }
    }
}
