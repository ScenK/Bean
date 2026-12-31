import SwiftUI

/// Which Mac this is, and the way to the others.
struct MacPill: View {
    let connection: Connection
    let mac: Mac
    let manage: () -> Void
    @State private var problem: String?

    var body: some View {
        Menu {
            ForEach(connection.store.macs) { other in
                Button {
                    do { try connection.select(other.id) } catch { problem = error.localizedDescription }
                } label: {
                    if other.id == mac.id { Label(other.name, systemImage: "checkmark") } else { Text(other.name) }
                }
            }
            Divider()
            Button("Macs…", systemImage: "desktopcomputer", action: manage)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: icon).foregroundStyle(connection.state == .live ? Color.good : .dim)
                Text(mac.name).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption)
            }
            .foregroundStyle(Color.ink)
            .padding(.horizontal, 14)
            .frame(minWidth: 44, minHeight: 44)
            .background(Color.cell, in: .capsule)
            .contentShape(.rect)
        }
        .accessibilityLabel("\(mac.name), \(status)")
        .accessibilityHint("Switches to another Mac")
        .accessibilityIdentifier("mac-pill")
        .alert("Couldn't switch", isPresented: Binding { problem != nil } set: { if !$0 { problem = nil } }) {} message: { Text(problem ?? "") }
    }

    private var icon: String {
        switch connection.state {
        case .live: "checkmark.circle.fill"
        case .connecting: "ellipsis.circle"
        case .idle, .ended: "exclamationmark.circle"
        }
    }

    private var status: String {
        switch connection.state {
        case .live: "connected"
        case .connecting: "connecting"
        case .idle, .ended: "not connected"
        }
    }
}
