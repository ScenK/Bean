import BeanLink
import SwiftUI

/// Something that is opened with a tap, and stays as the person left it.
struct Fold<Content: View>: View {
    let title: String
    let key: String
    var startsOpen = false
    let folds: Folds
    @ViewBuilder let content: Content

    private var isOpen: Bool { folds.isOpen(key, startsOpen: startsOpen) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { folds.toggle(key) } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").imageScale(.small).rotationEffect(.degrees(isOpen ? 90 : 0)).accessibilityHidden(true)
                    Text(title).multilineTextAlignment(.leading)
                }
                .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
            if isOpen { content }
        }
    }
}

/// A line between the bubbles.
struct StatusRow: View {
    let look: Look
    let row: WireRow
    let context: RowContext

    var body: some View {
        VStack(spacing: 0) {
            switch look {
            case .line(let text, let tone, let details) where details.isEmpty:
                words(text, tone).accessibilityActions { if let acts = context.acts, context.isLive, RowActs.undo(row) == true { Button("Undo") { acts.undo(row) } } }
            case .line(let text, let tone, let details):
                Fold(title: text, key: row.id, startsOpen: row.isOn("open"), folds: context.folds) {
                    ForEach(Array(details.enumerated()), id: \.offset) { Text(verbatim: $0.element).foregroundStyle(Color.dim) }
                }
                .foregroundStyle(color(tone))
            case .taskLink(let text, let chat):
                VStack(spacing: 0) {
                    words(text, .done).accessibilityActions { if let chat { Button("Open") { context.openChat(chat) } } }
                    if let chat { action("Open") { context.openChat(chat) } }
                }
            case .continued(let text, let conversation):
                VStack(spacing: 0) {
                    words(text, .done)
                    if let conversation { action("Open thread") { context.openThread(DiscordThread(id: conversation, title: row.text("title") ?? "")) }.disabled(!context.isLive) }
                }
            case .inert(let text, let hint):
                VStack(spacing: 4) {
                    if !text.isEmpty { Text(verbatim: text).foregroundStyle(Color.ink) }
                    if let hint { Text(verbatim: hint).foregroundStyle(Color.dim) }
                }
            default: EmptyView()
            }
            if let acts = context.acts {
                if let undo = RowActs.undo(row) { action("Undo") { acts.undo(row) }.disabled(!context.isLive || !undo) }
                if context.retry == row.id { action(acts.edits(row) ? "Edit & resend" : "Try again") { acts.again(row) }.disabled(!context.isLive) }
                if row.fields["deliveryRetry"] != nil {
                    if case let warning = acts.retryWarning(row, context.names), !warning.isEmpty { words(String(warning.dropFirst(3)), .info) }
                    action("Retry") { acts.retryLeg(row) }.disabled(!context.isLive || acts.going.contains(row.id)).accessibilityIdentifier("retry-leg")
                }
                if acts.continues(row) != nil { action("Continue live") { acts.live(.resume(rowId: row.id), for: row.id) }.disabled(!context.isLive || acts.going.contains(row.id)) }
                if let problem = acts.problems[row.id] { words(problem, .error) }
            }
        }
        .font(.footnote)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity)
    }

    private func words(_ text: String, _ tone: Look.Tone) -> some View { Text(verbatim: text).foregroundStyle(color(tone)) }
    private func color(_ tone: Look.Tone) -> Color {
        switch tone { case .info: .dim; case .done: .good; case .error: .problem }
    }
    private func action(_ title: String, _ act: @escaping () -> Void) -> some View { LinkButton(title: title, act: act) }
}

/// Words to press, as large a target as any.
struct LinkButton: View {
    let title: String
    let act: () -> Void
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Button(action: act) { Text(title).bold().frame(minWidth: 44, minHeight: 44).contentShape(.rect) }.buttonStyle(.plain).foregroundStyle(enabled ? Color.accentInk : .dim)
    }
}

/// What a chat has to say over its rows, in the desktop's words (RoomNotices.tsx).
struct RoomNotices: View {
    let meta: JSON
    let isLive: Bool
    let saveAgain: () -> Void

    static func texts(_ meta: JSON) -> [(text: String, isProblem: Bool)] {
        var all: [(String, Bool)] = []
        if meta["unreadable"] == .bool(true) { all.append(("This chat couldn't be read", true)) }
        else if meta["readOnly"] == .bool(true) { all.append(("Another Bean may still be running this chat's data, so it's read-only for now.", false)) }
        if let why = meta["saveError"]?.text { all.append(("Couldn't save this chat: \(why)", true)) }
        return all
    }

    var body: some View {
        ForEach(Self.texts(meta), id: \.text) { notice in Banner(text: notice.text, isProblem: notice.isProblem) }
        if meta["saveError"]?.text != nil { LinkButton(title: "Try again", act: saveAgain).font(.footnote).disabled(!isLive).accessibilityIdentifier("save-again") }
    }
}

struct Banner: View {
    let text: String
    var isProblem = true

    var body: some View {
        Text(verbatim: text).font(.footnote).foregroundStyle(isProblem ? Color.problem : .ink).multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 16).padding(.vertical, 8).frame(maxWidth: .infinity)
    }
}
