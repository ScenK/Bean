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
    @MainActor func picture(on: Bool) -> UIImage {
        let text = NSAttributedString(string: emoji, attributes: [.font: UIFont.systemFont(ofSize: 26)])
        let words = text.size(), side = max(words.width, words.height) + 4
        return UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).image { _ in
            if on {
                UIColor.label.withAlphaComponent(0.15).setFill()
                UIBezierPath(ovalIn: CGRect(x: 0, y: 0, width: side, height: side)).fill()
            }
            text.draw(at: CGPoint(x: (side - words.width) / 2, y: (side - words.height) / 2))
        }.withRenderingMode(.alwaysOriginal)
    }
}

extension View {
    /// The long press: reactions in a row, then what else can be done with a message.
    func bubbleMenu(model: ChatModel, row: Row, shape: some Shape) -> some View {
        let react = { (r: Reaction) in
            let on = row.reactions?.contains(r.rawValue) == true
            return Button { model.shell.tellPage("react", ["row": row.id, "reaction": r.rawValue]) } label: {
                Label { Text(on ? "Remove \(r.label)" : r.label) } icon: { Image(uiImage: r.picture(on: on)) }
            }
        }
        return contentShape(.contextMenuPreview, shape)
            .contextMenu {
                if let offered = row.reactable?.compactMap(Reaction.init), !offered.isEmpty {
                    // Four fit a row. Not a palette: that one stays open after a tap.
                    ControlGroup { ForEach(offered.prefix(4), id: \.self, content: react) }.controlGroupStyle(.compactMenu)
                    ForEach(offered.dropFirst(4), id: \.self, content: react)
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
