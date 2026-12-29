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
            if shell.target.host.isEmpty || shell.editing { SetupView(shell: shell) } else { ChatScreen(shell: shell) }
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

struct ChatScreen: View {
    let shell: Shell
    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Circle().fill(shell.state == "attached" ? .green : .orange).frame(width: 8, height: 8)
                Text(shell.state == "attached" ? shell.target.host : "\(shell.target.host) · \(shell.stateText)")
                    .font(.footnote).lineLimit(1)
                if shell.state == "attached" {
                    Text("#\(shell.attaches) · \(shell.attachSeconds, format: .number.precision(.fractionLength(2))) s")
                        .font(.caption2).foregroundStyle(.secondary).accessibilityIdentifier("attach-time")
                }
                Spacer()
                Button("Connection", systemImage: "gearshape") { shell.editing = true }.labelStyle(.iconOnly)
            }
            .padding(.horizontal, 16).padding(.vertical, 6)
            .accessibilityElement(children: .contain)
            WebShell(shell: shell).ignoresSafeArea(.container, edges: .bottom)
        }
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
