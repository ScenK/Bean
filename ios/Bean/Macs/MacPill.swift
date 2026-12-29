import SwiftUI

/// Bean and the Mac it runs on, at the top of the chat; tap to change Macs. How the connection is doing takes the
/// Mac's place while it isn't up.
struct MacPill: View {
    let shell: Shell
    @State private var managing: MacsScreen.Start?

    var body: some View {
        Menu {
            Section {
                ForEach(shell.macs) { mac in
                    Toggle(isOn: Binding(get: { mac.id == shell.macId }, set: { _ in if mac.id != shell.macId { shell.open(mac.id) } })) {
                        Label(mac.name, systemImage: "laptopcomputer")
                        Text(mac.id == shell.macId ? shell.stateText : mac.host)
                    }
                }
            }
            Button("Add a Mac", systemImage: "plus") { managing = .add }
            Button("Edit Macs", systemImage: "slider.horizontal.3") { managing = .list }
        } label: {
            HStack(spacing: 8) {
                Avatar(who: .bean, size: 26)
                VStack(alignment: .leading, spacing: 0) {
                    Text(shell.chat?.beanName ?? "Bean").font(.callout.weight(.semibold)).foregroundStyle(Color.ink)
                    HStack(spacing: 4) {
                        if shell.chat?.incognito == true { Image(systemName: "eye.slash").imageScale(.small) }
                        Text(line).contentTransition(.opacity)
                    }
                    .font(.caption).foregroundStyle(Color.dim)
                }
                .lineLimit(1)
                Image(systemName: "chevron.down").font(.caption2.bold()).foregroundStyle(Color.dim)
            }
            .padding(.leading, 10).padding(.trailing, 14).frame(minHeight: 44)
            // By hand: a toolbar takes the glass button style away from its title.
            .glassEffect(.regular.interactive(), in: .capsule).contentShape(.capsule)
        }
        .tint(.ink).buttonStyle(.plain)
        .dynamicTypeSize(...DynamicTypeSize.accessibility1) // the bar's height is the system's
        .animation(.default, value: line)
        .accessibilityLabel("\(shell.chat?.beanName ?? "Bean") on \(shell.mac?.name ?? ""), \(line)").accessibilityHint("Switches Macs").accessibilityIdentifier("macs")
        .sheet(item: $managing) { MacsScreen(shell: shell, start: $0) }
        // Which attach this is and how long it took, for the UI tests.
        .background { Text("#\(shell.attaches) · \(shell.attachSeconds, format: .number.precision(.fractionLength(2))) s").font(.system(size: 1)).opacity(0.01).accessibilityIdentifier("attach-time") }
    }

    private var line: String {
        shell.state != "attached" ? shell.stateText : shell.chat?.incognito == true ? "Off the record" : shell.mac?.name ?? ""
    }
}
