import SwiftUI

/// A card in the chat: one line, its first action, everything else a tap away.
struct CardRow: View {
    let model: ChatModel
    let id: Row.ID
    let card: Card
    @State private var acting = false
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // Side by side there is no room for large text.
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10)) : AnyLayout(HStackLayout(spacing: 12))
        layout {
            Button { model.card = .init(id: id) } label: {
                HStack(spacing: 12) {
                    CardIcon(icon: card.icon, tile: Color.ink.opacity(0.06))
                    VStack(alignment: .leading, spacing: 1) {
                        Text(card.title).font(.callout.weight(.semibold)).foregroundStyle(Color.ink).lineLimit(2)
                        if let sub = card.sub { Text(sub).font(.footnote).foregroundStyle(Color.dim).lineLimit(typeSize.isAccessibilitySize ? 2 : 1) }
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain).accessibilityHint("Opens the card").accessibilityIdentifier("card-\(id)")
            trailing
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .background(Color.theirs, in: .rect(cornerRadius: 22, style: .continuous))
        .opacity(card.state == "over" ? 0.6 : 1)
        .animation(.spring(duration: 0.3), value: card.state)
        .sensoryFeedback(.success, trigger: card.state) { was, now in was == "asks" && now != "over" }
    }

    @ViewBuilder private var trailing: some View {
        if card.state == "asks", let action = card.actions.first {
            Button(opensSheet(action) ? "Review" : action.label) {
                if opensSheet(action) { return model.card = .init(id: id) }
                acting = true
                Task {
                    do { try await model.shell.run("cardAction", ["row": id, "action": action.id, "values": card.values]) } catch { model.shell.notice = error.localizedDescription }
                    acting = false
                }
            }
            .buttonStyle(PillButton(primary: action.style == "primary" && card.agent != nil)).disabled(acting)
        } else {
            CardState(card: card)
        }
    }

    /// What an agent, a new sprout or a message elsewhere will do is read first; so is what can't be tapped or undone.
    private func opensSheet(_ action: Action) -> Bool {
        action.blocked != nil || action.style == "danger" || (card.agent != nil || card.icon == "plan" || card.icon == "send") && card.fields?.isEmpty == false
    }
}

extension Card {
    var agent: Who? { Who(rawValue: icon) }
    var values: [String: String] { Dictionary((fields ?? []).map { ($0.id, $0.value) }) { $1 } }
}

struct CardState: View {
    let card: Card
    var body: some View {
        HStack(spacing: 5) {
            switch card.state {
            case "busy": ProgressView().controlSize(.small)
            case "done": Image(systemName: "checkmark").foregroundStyle(Color.good).accessibilityHidden(true)
            case "failed": Image(systemName: "exclamationmark.triangle").foregroundStyle(Color.problem).accessibilityHidden(true)
            default: EmptyView()
            }
            if let text = card.stateText { Text(text).foregroundStyle(card.state == "failed" ? Color.problem : .dim).lineLimit(1) }
        }
        .font(.footnote.weight(.medium)).accessibilityElement(children: .combine)
    }
}

struct CardIcon: View {
    let icon: String
    var tile: Color
    @ScaledMetric(relativeTo: .body) private var unit = 1.0

    var body: some View {
        Group {
            if let who = Who(rawValue: icon) { Avatar(who: who, size: 22) } else {
                Image(systemName: Self.symbols[icon] ?? "square.text.square").font(.system(size: 18 * unit, weight: .medium)).foregroundStyle(Color.accentInk)
            }
        }
        .frame(width: 40 * unit, height: 40 * unit)
        .background(Who(rawValue: icon) == nil ? Color.tint : tile, in: .rect(cornerRadius: 12 * unit, style: .continuous))
        .accessibilityHidden(true)
    }

    private static let symbols = ["note": "note.text", "skill": "bolt", "todo": "checklist", "sprout": "leaf", "send": "paperplane", "signal": "waveform.path.ecg", "plan": "list.bullet.clipboard"]
}
