import SwiftUI

/// The chat's rows. Opens at the end and stays there while it grows or the keyboard moves; once the owner
/// scrolls up it holds still.
struct Transcript: View {
    let model: ChatModel
    let view: ChatView
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var atEnd = true

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                ForEach(Entry.all(model.shell.rows)) { entry in
                    RowView(model: model, row: entry.row, first: entry.first)
                        .equatable()
                        .padding(.top, entry.gap)
                }
            }
            .frame(maxWidth: 760).frame(maxWidth: .infinity)
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 14)
        }
        .defaultScrollAnchor(.bottom)
        .scrollPosition($position)
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .all)
        .onScrollGeometryChange(for: Bool.self) { g in
            g.visibleRect.maxY - g.contentInsets.bottom >= g.contentSize.height - 40
        } action: { atEnd = $1 }
        // What the owner just sent is worth seeing, wherever they had scrolled to.
        .onChange(of: model.shell.rows.last { $0.kind == "me" }?.id) { was, _ in
            if was != nil { withAnimation { position.scrollTo(edge: .bottom) } } // nil: the chat has only just loaded
        }
        .accessibilityIdentifier("transcript")
        .overlay(alignment: .bottomTrailing) {
            if !atEnd || view.newPosts { jump }
        }
        .animation(.spring(duration: 0.3), value: atEnd || view.newPosts)
        .sensoryFeedback(.impact(weight: .light), trigger: view.busy) { was, now in was && !now }
    }

    private var jump: some View {
        Button {
            if view.newPosts { model.shell.tellPage("homePosts") }
            withAnimation { position.scrollTo(edge: .bottom) }
        } label: {
            Image(systemName: "arrow.down").font(.body.weight(.semibold)).foregroundStyle(Color.ink).frame(width: 44, height: 44)
                .glassEffect(.regular, in: .circle).contentShape(.circle)
        }
        .buttonStyle(.plain)
        .overlay(alignment: .topTrailing) {
            if view.newPosts { Circle().fill(Color.accentFill).frame(width: 11, height: 11).overlay { Circle().stroke(Color.surface, lineWidth: 2) } }
        }
        .padding(.trailing, 16).padding(.bottom, 10)
        .transition(.scale(scale: 0.6).combined(with: .opacity))
        .accessibilityLabel(view.newPosts ? "New posts, jump to latest" : "Jump to latest").accessibilityIdentifier("jump")
    }
}

/// A row with what depends on the one before it: whether its speaker just started, and the space above.
private struct Entry: Identifiable {
    let row: Row
    let first: Bool
    let gap: CGFloat
    var id: Row.ID { row.id }

    static func all(_ rows: [Row]) -> [Entry] {
        var before: Row?
        return rows.map { row in
            defer { before = row }
            let same = before.map { $0.speaks && row.speaks && $0.who == row.who && $0.via == row.via } ?? false
            let gap: CGFloat = before == nil ? 0 : same || before?.kind == "card" && row.kind == "card" ? 8 : before?.reactions?.isEmpty == false ? 24 : 16
            return Entry(row: row, first: !same, gap: gap)
        }
    }
}

private extension Row {
    var speaks: Bool { kind == "say" || kind == "working" || kind == "me" }
}

struct RowView: View, Equatable {
    let model: ChatModel
    let row: Row
    let first: Bool

    nonisolated static func == (a: RowView, b: RowView) -> Bool { a.row == b.row && a.first == b.first }

    var body: some View {
        Group {
            switch row.kind {
            case "me": MineRow(model: model, row: row, first: first)
            case "say": SayRow(model: model, row: row, first: first)
            case "working": WorkingRow(row: row, first: first)
            case "card": if let card = row.card { CardRow(model: model, id: row.id, card: card) }
            case "divider": Text(row.text ?? "").font(.footnote).foregroundStyle(Color.dim).multilineTextAlignment(.center).frame(maxWidth: .infinity)
            default: StatusRow(model: model, row: row)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("row-\(row.kind)")
    }
}
