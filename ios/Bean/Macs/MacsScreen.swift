import SwiftUI

/// The saved Macs: add, change, remove.
struct MacsScreen: View {
    enum Start: Identifiable, Hashable {
        case list, add, edit(Mac.ID?)
        var id: Self { self }
    }
    let shell: Shell
    let start: Start
    @Environment(\.dismiss) private var dismiss
    @State private var removing: Mac?

    var body: some View {
        NavigationStack {
            switch start {
            case .list: list
            case .add: MacForm(shell: shell, mac: Mac(), cancel: { dismiss() }) { shell.save($0); dismiss() }
            case .edit(let id): MacForm(shell: shell, mac: shell.macs.first { $0.id == id } ?? Mac(), cancel: { dismiss() }) { shell.save($0); dismiss() }
            }
        }
        .tint(.accentInk)
    }

    private var list: some View {
        List {
            Section {
                ForEach(shell.macs) { mac in
                    NavigationLink {
                        MacForm(shell: shell, mac: mac) { shell.save($0); dismiss() }
                    } label: {
                        Label {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(mac.name).foregroundStyle(Color.ink)
                                Text("\(mac.user)@\(mac.host)").font(.footnote).foregroundStyle(Color.dim)
                            }
                        } icon: { Image(systemName: "laptopcomputer").foregroundStyle(Color.accentInk) }
                    }
                    .swipeActions { Button("Remove", systemImage: "trash") { removing = mac }.tint(.problem) }
                }
                NavigationLink { MacForm(shell: shell, mac: Mac()) { shell.save($0); dismiss() } } label: { Label("Add a Mac", systemImage: "plus") }
            }
            .listRowBackground(Color.cell)
        }
        .scrollContentBackground(.hidden).background(Color.ground)
        .navigationTitle("Macs").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        .alert("Remove \(removing?.name ?? "")?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { mac in
            Button("Remove", role: .destructive) { shell.remove(mac) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in Text("Your chats stay on the Mac. To add it again you need its address.") }
    }
}

/// The first run: what this is, then the same form.
struct SetupView: View {
    let shell: Shell
    var body: some View {
        NavigationStack { MacForm(shell: shell, mac: Mac(), welcome: true) { shell.save($0) } }.tint(.accentInk)
    }
}

/// One Mac's address, and how to let this device in.
struct MacForm: View {
    let shell: Shell
    @State var mac: Mac
    var welcome = false
    var cancel: (() -> Void)?
    let save: (Mac) -> Void
    @State private var port = ""
    @State private var copied = false
    @FocusState private var focus: Place?
    private enum Place { case host, user, name, port }

    var body: some View {
        Form {
            if welcome {
                Section {
                    VStack(spacing: 10) {
                        Avatar(who: .bean, size: 64)
                        Text("Meet Bean on your Mac").font(.title2.bold())
                        Text("This app talks to the Bean on your own Mac. Nothing goes through anyone else's server.")
                            .font(.subheadline).foregroundStyle(Color.dim).multilineTextAlignment(.center)
                    }
                    .foregroundStyle(Color.ink).frame(maxWidth: .infinity).padding(.top, 12)
                }
                .listRowBackground(Color.clear)
            }
            Section {
                step(1, "On the Mac, turn on Remote Login: System Settings → General → Sharing.")
                step(2, "In Bean on the Mac, open Settings → Phone, allow your phone and paste this key. Add the line it gives you to ~/.ssh/authorized_keys.")
                Button {
                    UIPasteboard.general.string = shell.publicKey
                    copied = true
                } label: {
                    HStack(spacing: 12) {
                        Text(shell.publicKey).font(.caption.monospaced()).foregroundStyle(Color.dim).lineLimit(1).truncationMode(.middle)
                        Spacer(minLength: 0)
                        Label(copied ? "Copied" : "Copy key", systemImage: copied ? "checkmark" : "doc.on.doc").labelStyle(.titleOnly).font(.subheadline.weight(.semibold)).contentTransition(.symbolEffect(.replace))
                    }
                }
                .accessibilityLabel(copied ? "Key copied" : "Copy this device's key")
                step(3, "Enter the Mac's address below.")
            } header: { Text("Let this device in") } footer: { Text("The key is safe to share: its private half never leaves this device.") }
            .listRowSeparator(.hidden).listRowBackground(Color.cell)

            Section {
                field("Address", "macbook.local or 100.64.0.1", $mac.host, .host).keyboardType(.URL).textContentType(.URL)
                field("User", "Your account name on the Mac", $mac.user, .user).textContentType(.username)
                field("Name", mac.host.isEmpty ? "MacBook Pro" : mac.host, $mac.name, .name)
                field("Port", "22", $port, .port).keyboardType(.numberPad)
            } header: { Text("The Mac") } footer: { Text("Away from home, use its Tailscale or VPN address.") }
            .listRowBackground(Color.cell)
        }
        .scrollContentBackground(.hidden).background(Color.ground).scrollDismissesKeyboard(.interactively)
        .navigationTitle(welcome ? "" : mac.host.isEmpty ? "Add a Mac" : "Edit Mac").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let cancel { ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: cancel) } }
            ToolbarItem(placement: .confirmationAction) { Button("Connect", action: connect).disabled(!valid).accessibilityIdentifier("connect") }
        }
        .onAppear { if port.isEmpty { port = String(mac.port) } }
        .sensoryFeedback(.success, trigger: copied) { $1 }
    }

    private func step(_ n: Int, _ text: String) -> some View {
        Label { Text(text).font(.subheadline).foregroundStyle(Color.ink) } icon: { Image(systemName: "\(n).circle.fill").foregroundStyle(Color.accentInk) }
    }

    private func field(_ label: String, _ hint: String, _ text: Binding<String>, _ place: Place) -> some View {
        LabeledContent {
            TextField(label, text: text, prompt: Text(hint)).focused($focus, equals: place)
                .textInputAutocapitalization(place == .name ? .words : .never).autocorrectionDisabled()
                .submitLabel(place == .name ? .done : .next)
                .onSubmit { focus = place == .host ? .user : place == .user ? .name : nil }
        } label: { Text(label).foregroundStyle(Color.ink).frame(minWidth: 72, alignment: .leading) }
    }

    private var valid: Bool { !trim(mac.host).isEmpty && !trim(mac.user).isEmpty && (1...65535).contains(Int(port) ?? 0) }
    private func trim(_ s: String) -> String { s.trimmingCharacters(in: .whitespaces) }

    private func connect() {
        mac.host = trim(mac.host)
        mac.user = trim(mac.user)
        mac.port = Int(port) ?? 22
        mac.name = trim(mac.name).isEmpty ? mac.host : trim(mac.name)
        save(mac)
    }
}
