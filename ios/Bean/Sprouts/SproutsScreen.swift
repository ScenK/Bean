import BeanLink
import SwiftUI

/// The selected Mac's sprouts.
struct SproutsScreen: View {
    let shell: Shell
    let mac: Mac
    let navigator: Navigator
    let desk: Desk
    let isAlone: Bool
    @State private var query = ""
    @FocusState private var isSearching: Bool
    @Environment(\.dynamicTypeSize) private var size

    private var words: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        TimelineView(.everyMinute) { _ in list(now: .now) }
            .scrollContentBackground(.hidden)
            .background(Color.ground.ignoresSafeArea())
            .safeAreaInset(edge: .top, spacing: 0) {
                VStack(spacing: 0) {
                    ListTop(shell: shell, mac: mac, navigator: navigator, isAlone: isAlone, tab: .sprouts, query: $query, isSearching: $isSearching) {}
                    if isAlone { Offline(shell: shell, mac: mac) }
                }
                .background(Color.ground)
            }
            .onChange(of: navigator.sprout) { isSearching = false }
    }

    private func list(now: Date) -> some View {
        let groups = desk.sprouts?.groups(words) ?? []
        return List {
            Group {
                if let problem = desk.sproutsProblem { Text(verbatim: problem).foregroundStyle(Color.problem) }
                if let sprouts = desk.sprouts {
                    ForEach(groups) { group in
                        Section { ForEach(group.sprouts, id: \.name) { row($0, in: sprouts, now: now) } } header: { Text(group.title).font(.footnote.bold()).foregroundStyle(Color.dim).textCase(nil) }
                    }
                    if groups.isEmpty { Text(words.isEmpty ? "No sprouts yet. Make one on your Mac." : "Nothing found.") }
                    if words.isEmpty {
                        ForEach(sprouts.unreadable, id: \.file) { one in
                            Text(verbatim: "\(one.file.split(separator: "/").last ?? "") can't be read: \(one.error)").font(.footnote).foregroundStyle(Color.problem)
                        }
                    }
                } else if shell.state != .live, shell.state != .connecting { Text("Connect to \(mac.name) to see its sprouts.") }
            }
            .listRowBackground(Color.cell)
        }
        .foregroundStyle(Color.ink)
        .listStyle(.insetGrouped)
        .refreshable { await desk.askSprouts() }
        .accessibilityIdentifier("sprout-list")
        .overlay { if desk.sprouts == nil, desk.sproutsProblem == nil, shell.state == .live || shell.state == .connecting { ProgressView().accessibilityLabel("Getting the sprouts") } }
    }

    private func row(_ one: Sprout, in sprouts: Sprouts, now: Date) -> some View {
        let isOpen = navigator.sprout == one.name && !isAlone, time = sprouts.reports(of: one.name).first?.date.map { ChatList.time($0, now: now) }
        return Button {
            isSearching = false
            navigator.openSprout(one.name)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                SproutDot(dot: sprouts.dot(one))
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: one.name)
                    Text(verbatim: sprouts.status(one)).font(.footnote).foregroundStyle(Color.dim)
                    if size.isAccessibilitySize, let time { Text(verbatim: time).font(.footnote).foregroundStyle(Color.dim) }
                }
                Spacer(minLength: 4)
                if !size.isAccessibilitySize, let time { Text(verbatim: time).font(.footnote).foregroundStyle(Color.dim) }
            }
            .multilineTextAlignment(.leading).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel([one.name, time].compactMap { $0 }.joined(separator: ", "))
            .accessibilityValue([sprouts.dot(one) == .failed ? "Problem" : nil, sprouts.status(one)].compactMap { $0 }.joined(separator: ", "))
        }
        .buttonStyle(.plain).listRowBackground(isOpen ? Color.tint : .cell).accessibilityAddTraits(isOpen ? .isSelected : []).accessibilityIdentifier("sprout-\(one.name)")
    }
}

/// How a sprout is. Each kind has a form of its own, for whoever can't tell the colors; the words beside it say it too.
struct SproutDot: View {
    let dot: Sprouts.Dot

    var body: some View {
        let (symbol, color): (String, Color) = switch dot {
        case .running: ("ellipsis.circle.fill", .accentInk)
        case .failed: ("exclamationmark.circle.fill", .problem)
        case .on: ("circle.fill", .good)
        case .waiting: ("clock", .good)
        case .demand: ("circle", .good)
        case .off: ("pause.circle", .dim)
        }
        Image(systemName: symbol).font(.footnote).foregroundStyle(color).accessibilityHidden(true)
    }
}
