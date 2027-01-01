import SwiftUI

/// Which Mac this is, and the way to the others.
struct MacPill: View {
    let shell: Shell
    let mac: Mac
    let manage: () -> Void
    @State private var problem: String?
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        Menu {
            ForEach(shell.store.macs) { other in
                Button {
                    do { try shell.select(other.id) } catch { problem = error.localizedDescription }
                } label: {
                    if other.id == mac.id { Label(other.name, systemImage: "checkmark") } else { Text(other.name) }
                }
            }
            Divider()
            Button("Macs…", systemImage: "desktopcomputer", action: manage)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: icon).foregroundStyle(shell.state == .live ? Color.good : .dim)
                Text(mac.name).lineLimit(size.isAccessibilitySize ? 2 : 1)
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
        switch shell.state {
        case .live: "checkmark.circle.fill"
        case .connecting: "ellipsis.circle"
        case .idle, .ended: "exclamationmark.circle"
        }
    }

    private var status: String {
        switch shell.state {
        case .live: "connected"
        case .connecting: "connecting"
        case .idle, .ended: "not connected"
        }
    }
}
