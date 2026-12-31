import BeanLink
import SwiftUI

/// Why there is no connection, in `LinkEnd`'s own words.
struct Trouble: View {
    let end: LinkEnd
    let mac: Mac
    let connection: Connection

    var body: some View {
        if case .hostChanged(let seen) = end.reason {
            HostChanged(message: end.message(host: mac.name), seen: seen, mac: mac, connection: connection)
        } else {
            Page {
                Image(systemName: "wifi.exclamationmark").font(.largeTitle).foregroundStyle(Color.problem).accessibilityHidden(true)
                Text(end.message(host: mac.name)).font(.headline).foregroundStyle(Color.ink).accessibilityIdentifier("trouble")
                if let hint { Text(hint).foregroundStyle(Color.dim) }
                if end.reason == .keyRefused, let key = connection.key {
                    Text("On that Mac, open Bean's Settings → Other devices and set up this \(DeviceKind.here.name) with its key:").foregroundStyle(Color.dim)
                    PublicKey(key: key)
                }
                Button("Try Again") { connection.connect() }.buttonStyle(.filled).accessibilityIdentifier("try-again")
            }
        }
    }

    private var hint: String? {
        switch end.reason {
        case .noAnswer, .unreachable:
            "It may be asleep. Away from its network, this \(DeviceKind.here.name) needs Tailscale or a VPN; on it, Bean needs Local Network access in Settings → Privacy & Security."
        default: nil
        }
    }
}

/// Another computer, or somebody in between: nothing here goes on with one tap.
private struct HostChanged: View {
    let message: String
    let seen: String
    let mac: Mac
    let connection: Connection
    @State private var checking = false
    @State private var problem: String?

    var body: some View {
        Page {
            Image(systemName: "exclamationmark.shield.fill").font(.largeTitle).accessibilityHidden(true)
            Text("This may not be your Mac").font(.title2.bold()).accessibilityAddTraits(.isHeader)
            Text(message).accessibilityIdentifier("host-changed")
            Text("Set up with").font(.headline)
            Fingerprint(mac.fingerprint).accessibilityIdentifier("pinned-fingerprint")
            Text("Now it shows").font(.headline)
            Fingerprint(seen).accessibilityIdentifier("seen-fingerprint")
            if let problem { Text(problem) }
            Button("Check and Set Up Again…") { checking = true }.buttonStyle(.filled(.white, on: .alarm)).accessibilityIdentifier("pair-again")
            Button("Try Again") { connection.connect() }.buttonStyle(.filled(.white, on: .alarm))
        }
        .foregroundStyle(.white)
        .background(Color.alarm.ignoresSafeArea())
        .sheet(isPresented: $checking) {
            TrustSheet(name: mac.name, fingerprint: seen, changed: true) {
                do { try connection.pairAgain(mac.id, fingerprint: seen) } catch { problem = error.localizedDescription }
            }
        }
    }
}

/// The question before a host key is pinned.
struct TrustSheet: View {
    let name: String
    let fingerprint: String
    /// It had another one: then a tap alone isn't enough.
    var changed = false
    let trust: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var compared = false

    var body: some View {
        Page {
            Text("Is this \(name)?").font(.title2.bold()).accessibilityAddTraits(.isHeader)
            Text("On that Mac, open Bean's Settings → Other devices. The fingerprint there must be exactly this one:")
            Fingerprint(fingerprint).accessibilityIdentifier("fingerprint")
            Text("If anything differs, cancel: this is another computer.").foregroundStyle(Color.dim)
            if changed {
                Text("What this \(DeviceKind.here.name) kept from the old one is deleted.").foregroundStyle(Color.dim)
                Toggle("I compared the whole fingerprint on that Mac", isOn: $compared).tint(.accentInk).accessibilityIdentifier("compared")
            }
            Button("It Matches") {
                trust()
                dismiss()
            }
            .buttonStyle(.filled).disabled(changed && !compared).accessibilityIdentifier("trust")
            // Not in a toolbar, whose text stays small.
            Button("Cancel") { dismiss() }.buttonStyle(.filled(.quiet, on: .ink))
        }
        .foregroundStyle(Color.ink)
        .background(Color.surface.ignoresSafeArea())
        .tint(.accentInk)
    }
}

/// All of it, always, and read out character by character.
struct Fingerprint: View {
    let value: String
    init(_ value: String) { self.value = value }

    var body: some View {
        // It may break anywhere: a word this long would be cut off at the larger sizes.
        Text(verbatim: value.map(String.init).joined(separator: "\u{200B}")).font(.body.monospaced())
            .accessibilityLabel(Text(verbatim: value).speechSpellsOutCharacters())
    }
}

struct PublicKey: View {
    let key: DeviceKey
    @State private var copied = false

    var body: some View {
        Button(copied ? "Copied" : "Copy Key") {
            UIPasteboard.general.string = key.publicKey
            copied = true
        }
        .frame(minHeight: 44)
        Text(verbatim: key.publicKey.map(String.init).joined(separator: "\u{200B}")).accessibilityLabel(key.publicKey).font(.footnote.monospaced()).foregroundStyle(Color.ink).accessibilityIdentifier("public-key")
    }
}

/// A column that scrolls once the text is too large for the screen.
struct Page<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) { content }
                .frame(maxWidth: 560, alignment: .leading)
                .padding(24)
                .frame(maxWidth: .infinity)
        }
    }
}

struct FilledButton: ButtonStyle {
    let fill: Color, text: Color
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.headline).multilineTextAlignment(.center)
            .foregroundStyle(enabled ? text : .dim)
            .padding(.horizontal, 20).padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(enabled ? fill : .quiet, in: .rect(cornerRadius: 14))
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}

extension ButtonStyle where Self == FilledButton {
    static var filled: FilledButton { FilledButton(fill: .accentInk, text: .onAccent) }
    static func filled(_ fill: Color, on text: Color) -> FilledButton { FilledButton(fill: fill, text: text) }
}
