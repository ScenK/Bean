import SwiftUI

/// Why there is no connection and what to do about it. Quiet while it is only being made: the pill says that.
struct Trouble: View {
    let shell: Shell
    /// Over a chat that is still there to read, or in its place.
    let compact: Bool
    @State private var managing: MacsScreen.Start?

    var body: some View {
        Group {
            if compact {
                if let why {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(title).font(.subheadline.weight(.semibold))
                        Text(why).font(.footnote).foregroundStyle(Color.dim)
                        HStack(spacing: 8) { buttons }
                    }
                    .foregroundStyle(Color.ink).frame(maxWidth: .infinity, alignment: .leading).padding(16)
                    .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 22, style: .continuous))
                    .padding(.horizontal, 16).padding(.vertical, 6)
                    .transition(.move(edge: .top).combined(with: .opacity))
                }
            } else if let why {
                ContentUnavailableView {
                    Label(title, systemImage: "laptopcomputer.trianglebadge.exclamationmark")
                } description: { Text(why) } actions: { VStack(spacing: 12) { buttons } }
            } else {
                VStack(spacing: 14) {
                    Avatar(who: .bean, size: 52).phaseAnimator([1, 1.08]) { $0.scaleEffect($1) } animation: { _ in .easeInOut(duration: 0.9) }
                    Text(shell.state == "attached" ? "Opening the chat…" : shell.stateText).font(.subheadline).foregroundStyle(Color.dim)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .animation(.spring(duration: 0.35), value: shell.state)
        .sheet(item: $managing) { MacsScreen(shell: shell, start: $0) }
    }

    private var title: String {
        switch shell.state {
        case "busy": "Another device is using \(mac)"
        case "revoked": "Another device took over"
        case "mismatch": "This app and \(mac) don't match"
        default: "Can't reach \(mac)"
        }
    }
    private var mac: String { shell.mac?.name ?? "your Mac" }

    private var why: String? {
        switch shell.state {
        case "attached", "connecting": nil
        case "busy": "Bean serves one device at a time. Taking over ends the other one's connection."
        case "revoked": "Bean serves one device at a time, and the other one has it now."
        case "mismatch": shell.message ?? "Update Bean on both, then try again."
        // Only once a try failed: a drop that heals by itself needs no words.
        default: shell.message
        }
    }

    @ViewBuilder private var buttons: some View {
        switch shell.state {
        case "busy":
            Button("Take over") { shell.tellPage("takeOver") }.buttonStyle(PillButton(primary: true))
            Button("Check again") { shell.tellPage("takeBack") }.buttonStyle(PillButton())
        case "revoked": Button("Take back") { shell.tellPage("takeBack") }.buttonStyle(PillButton(primary: true))
        case "mismatch": Button("Try again") { shell.tellPage("takeBack") }.buttonStyle(PillButton(primary: true))
        default:
            Button("Try again") { shell.retry() }.buttonStyle(PillButton(primary: true))
            Button("Edit Mac") { managing = .edit(shell.macId) }.buttonStyle(PillButton())
        }
    }
}
