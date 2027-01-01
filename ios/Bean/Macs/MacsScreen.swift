import BeanLink
import SwiftUI

/// Every paired Mac. The whole app while there is none.
struct MacsScreen: View {
    let shell: Shell
    /// Closes it, where it is over something.
    var done: (() -> Void)?
    @State private var problem: String?
    @State private var path: [Edited] = []

    private var store: MacStore { shell.store }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Group {
                    if let problem = problem ?? store.problem?.localizedDescription { Text(problem).foregroundStyle(Color.problem) }
                    if store.macs.isEmpty {
                        Section { Text("Bean runs on your Mac. Add it to use it from this \(DeviceKind.here.name).") }
                    }
                    Section("Macs") {
                        ForEach(store.macs) { mac in
                            row(mac)
                            if let trouble = shell.pushTroubles[mac.id] {
                                Text(verbatim: trouble.words(mac: mac.name, device: DeviceKind.here.name)).font(.footnote).foregroundStyle(Color.problem).accessibilityIdentifier("push-trouble-\(mac.name)")
                            }
                        }
                        NavigationLink(value: Edited.new) { Text("Add a Mac").frame(minHeight: 44) }.accessibilityIdentifier("add-mac")
                    }
                    Section("This device") {
                        Text(DeviceKind.here.name).accessibilityIdentifier("device-kind")
                        if let problem = shell.keyProblem { Text(problem).foregroundStyle(Color.problem).accessibilityIdentifier("key-problem") }
                    }
                }
                .foregroundStyle(Color.ink)
                .listRowBackground(Color.cell)
            }
            .scrollContentBackground(.hidden)
            .background(Color.ground)
            .navigationTitle(done == nil ? "Bean" : "Macs")
            .navigationDestination(for: Edited.self) { MacForm(shell: shell, edited: $0) }
            .toolbar {
                if let done { ToolbarItem(placement: .cancellationAction) { Button(role: .close, action: done) } }
            }
        }
        .tint(.accentInk)
    }

    private func row(_ mac: Mac) -> some View {
        HStack {
            Button {
                do {
                    try shell.select(mac.id)
                    done?()
                } catch { problem = error.localizedDescription }
            } label: {
                HStack {
                    VStack(alignment: .leading) {
                        Text(mac.name)
                        Text(verbatim: "\(mac.user)@\(mac.host):\(mac.port)").font(.footnote).foregroundStyle(Color.dim)
                    }
                    Spacer()
                    if mac.id == store.selected?.id { Image(systemName: "checkmark").foregroundStyle(Color.accentInk) }
                }
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(mac.id == store.selected?.id ? .isSelected : [])
            .accessibilityIdentifier("mac-\(mac.name)")
            // Not a link: two things to tap in one row need styles of their own, or the row takes both.
            Button { path.append(.mac(mac)) } label: { Image(systemName: "info.circle").frame(width: 44, height: 44).contentShape(.rect) }
                .buttonStyle(.borderless)
                .accessibilityLabel("Edit \(mac.name)")
                .accessibilityIdentifier("edit-\(mac.name)")
        }
    }
}

enum Edited: Hashable {
    case new
    case mac(Mac)
}

/// A new Mac, or the address of one there is.
struct MacForm: View {
    let shell: Shell
    private let mac: Mac?
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var host: String
    @State private var user: String
    @State private var port: String
    @State private var problem: String?
    @State private var offered: Offered?
    @State private var asking = false
    /// Why the Mac couldn't be told that it is being removed.
    @State private var unreached: String?
    @State private var busy = false
    @State private var contact: Task<Void, Never>?

    private struct Offered: Identifiable {
        let mac: Mac
        var id: UUID { mac.id }
    }

    init(shell: Shell, edited: Edited) {
        self.shell = shell
        if case .mac(let mac) = edited { self.mac = mac } else { mac = nil }
        _name = State(initialValue: mac?.name ?? "")
        _host = State(initialValue: mac?.host ?? "")
        _user = State(initialValue: mac?.user ?? "")
        _port = State(initialValue: String(mac?.port ?? 22))
    }

    var body: some View {
        Form {
            Group {
                if mac == nil {
                    Section("On your Mac") {
                        Text("1. Open Bean's Settings → Other devices and allow your other devices to connect.")
                        Text("2. Choose \(DeviceKind.here.name), paste the key of this \(DeviceKind.here.name), and run the command it gives you.")
                        if let key = shell.key { PublicKey(key: key) }
                        if let problem = shell.keyProblem { Text(problem).foregroundStyle(Color.problem) }
                        Text("3. Enter the host and user it shows here.")
                    }
                }
                Section("Mac") {
                    field("Host", "address", $host).keyboardType(.URL)
                    field("User", "user", $user)
                    field("Port", "port", $port).keyboardType(.numberPad)
                    field("Name (optional)", "name", $name)
                }
                if let problem { Text(problem).foregroundStyle(Color.problem).accessibilityIdentifier("form-problem") }
                Section {
                    Button(mac == nil ? "Connect" : "Save", action: submit).disabled(busy || typed == nil).accessibilityIdentifier("submit")
                    if let mac { Button("Remove \(mac.name)", role: .destructive) { asking = true }.foregroundStyle(Color.problem).disabled(busy).accessibilityIdentifier("remove") }
                    if busy { ProgressView().accessibilityLabel(mac == nil ? "Connecting" : "Removing").frame(maxWidth: .infinity) }
                }
                .frame(minHeight: 44)
            }
            .listRowBackground(Color.cell)
        }
        .onSubmit(submit)
        .foregroundStyle(Color.ink)
        .scrollContentBackground(.hidden)
        .background(Color.ground)
        .navigationTitle(mac?.name ?? "Add a Mac")
        .navigationBarTitleDisplayMode(.inline)
        // A Mac is being told: that is seen through.
        .navigationBarBackButtonHidden(busy && mac != nil)
        .interactiveDismissDisabled(busy && mac != nil)
        .onDisappear { contact?.cancel() }
        .sheet(item: $offered) { offered in
            TrustSheet(name: offered.mac.name, fingerprint: offered.mac.fingerprint) {
                do { try shell.add(offered.mac) } catch { problem = error.localizedDescription }
            }
        }
        .alert("Remove \(mac?.name ?? "")?", isPresented: $asking) {
            Button("Remove", role: .destructive, action: remove)
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("What this \(DeviceKind.here.name) keeps of it is deleted. To take away its access too, remove its line from ~/.ssh/authorized_keys on that Mac.")
        }
        .alert("\(mac?.name ?? "") wasn't told", isPresented: Binding { unreached != nil } set: { if !$0 { unreached = nil } }, presenting: unreached) { _ in
            Button("Remove Anyway", role: .destructive, action: forget)
            Button("Keep", role: .cancel) { shell.keep() }
        } message: {
            Text("\($0)\n\nIf you remove it now, nothing is cleaned up there: it may go on sending notifications to this \(DeviceKind.here.name).")
        }
    }

    private func field(_ label: String, _ id: String, _ text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.footnote).foregroundStyle(Color.dim).accessibilityHidden(true)
            TextField(label, text: text, prompt: Text(verbatim: ""))
                .textInputAutocapitalization(.never).autocorrectionDisabled().frame(minHeight: 44)
                .accessibilityLabel(label).accessibilityIdentifier(id)
        }
    }

    /// nil until it can be one.
    private var typed: Mac? {
        let host = host.trimmingCharacters(in: .whitespaces), user = user.trimmingCharacters(in: .whitespaces), name = name.trimmingCharacters(in: .whitespaces)
        guard !host.isEmpty, !user.isEmpty, let port = Int(port), (1...65535).contains(port) else { return nil }
        return Mac(id: mac?.id ?? UUID(), name: name.isEmpty ? host : name, host: host, port: port, user: user, fingerprint: mac?.fingerprint ?? "")
    }

    private func submit() {
        guard !busy, var typed else { return }
        problem = nil
        if mac != nil {
            do {
                try shell.edit(typed)
                dismiss()
            } catch { problem = error.localizedDescription }
            return
        }
        busy = true
        contact = Task {
            defer { busy = false }
            do {
                typed.fingerprint = try await shell.fingerprint(host: typed.host, port: typed.port)
                if !Task.isCancelled { offered = Offered(mac: typed) }
            } catch { problem = LinkEnd(error).message(host: typed.name) }
        }
    }

    private func remove() {
        guard let mac else { return }
        busy = true
        Task {
            defer { busy = false }
            do { try await shell.leave(mac) } catch {
                unreached = (error as? LinkEnd)?.message(host: mac.name) ?? error.localizedDescription
                return
            }
            forget()
        }
    }

    private func forget() {
        guard let mac else { return }
        do {
            try shell.remove(mac)
            dismiss()
        } catch {
            problem = error.localizedDescription
            shell.keep()
        }
    }
}
