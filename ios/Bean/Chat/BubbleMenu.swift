import SwiftUI

enum Reaction: String, CaseIterable {
    case up = "thumbs_up", heart, down = "thumbs_down", seed = "seedling", check, alarm
    var emoji: String {
        switch self {
        case .up: "👍"
        case .heart: "❤️"
        case .down: "👎"
        case .seed: "🌱"
        case .check: "✅"
        case .alarm: "⏰"
        }
    }
    var label: String {
        switch self {
        case .up: "Thumbs up"
        case .heart: "Heart"
        case .down: "Thumbs down"
        case .seed: "Seed"
        case .check: "Done"
        case .alarm: "Remind me"
        }
    }
    /// A menu shows pictures, not text, in a row of its own.
    @MainActor static let images: [Reaction: UIImage] = Dictionary(uniqueKeysWithValues: allCases.map { r in
        let text = NSAttributedString(string: r.emoji, attributes: [.font: UIFont.systemFont(ofSize: 26)])
        return (r, UIGraphicsImageRenderer(size: text.size()).image { _ in text.draw(at: .zero) }.withRenderingMode(.alwaysOriginal))
    })
}

extension View {
    /// The long press: reactions in a row, then what else can be done with a message.
    func bubbleMenu(model: ChatModel, row: Row, shape: some Shape) -> some View {
        contentShape(.contextMenuPreview, shape)
            .contextMenu {
                if let offered = row.reactable?.compactMap(Reaction.init), !offered.isEmpty {
                    ControlGroup {
                        ForEach(offered, id: \.self) { r in
                            Toggle(isOn: Binding(get: { row.reactions?.contains(r.rawValue) == true },
                                                 set: { _ in model.shell.tellPage("react", ["row": row.id, "reaction": r.rawValue]) })) {
                                Label { Text(r.label) } icon: { Image(uiImage: Reaction.images[r]!) }
                            }
                        }
                    }
                    .controlGroupStyle(.palette)
                }
                if let text = row.text, !text.isEmpty {
                    Button("Reply", systemImage: "arrowshape.turn.up.left") { model.reply(to: row) }
                    Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
                    Button("Save to notes", systemImage: "note.text.badge.plus") { model.saveNote(text) }
                    Button("Translate", systemImage: "translate") { model.translate(row) }
                }
            }
            .tint(.ink)
    }

    /// Reactions hang on the bubble's lower edge.
    func reactions(_ names: [String]?) -> some View {
        overlay(alignment: .bottomTrailing) {
            let set = (names ?? []).compactMap(Reaction.init)
            if !set.isEmpty {
                HStack(spacing: 3) { ForEach(set, id: \.self) { Text($0.emoji) } }
                    .font(.footnote).padding(.horizontal, 8).padding(.vertical, 3)
                    .background(Color.surface, in: .capsule).overlay { Capsule().strokeBorder(Color.line) }
                    .offset(x: -12, y: 15)
                    .accessibilityElement().accessibilityLabel("Reactions: " + set.map(\.label).formatted(.list(type: .and)))
                    .transition(.scale.combined(with: .opacity))
            }
        }
        .animation(.spring(duration: 0.35, bounce: 0.4), value: names)
    }
}
