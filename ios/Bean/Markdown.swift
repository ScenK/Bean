import SwiftUI

/// A message, report or note as native text. Untrusted: no image is ever fetched, only its link shown.
struct Markdown: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View { Blocks(blocks: MarkdownBlock.parse(text)) }
}

private struct Blocks: View {
    let blocks: [MarkdownBlock]
    var spacing = 8.0
    var body: some View {
        VStack(alignment: .leading, spacing: spacing) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { i, block in
                BlockView(block: block).padding(.top, i > 0 && block.isHeading ? 8 : 0)
            }
        }
    }
}

private extension MarkdownBlock {
    var isHeading: Bool { if case .heading = self { true } else { false } }
}

private struct BlockView: View {
    let block: MarkdownBlock
    var body: some View {
        switch block {
        case .paragraph(let s): Inline(s)
        case .heading(let level, let s):
            Inline(s).font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline).accessibilityAddTraits(.isHeader)
        case .code(let code, let language): CodeBlock(code: code, language: language)
        case .quote(let blocks):
            Blocks(blocks: blocks).foregroundStyle(Color.dim).padding(.leading, 13)
                .overlay(alignment: .leading) { Capsule().fill(Color.accentFill.opacity(0.5)).frame(width: 3) }
        case .list(let items):
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { ItemView(item: $1) }
            }
        case .table(let rows, let sides): TableView(rows: rows, sides: sides)
        case .rule: Rectangle().fill(Color.line).frame(height: 1).padding(.vertical, 4).accessibilityHidden(true)
        }
    }
}

private struct ItemView: View {
    let item: MarkdownBlock.Item
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if let done = item.done {
                Image(systemName: done ? "checkmark.circle.fill" : "circle").foregroundStyle(done ? Color.accentInk : .dim)
                    .accessibilityLabel(done ? "Done" : "To do")
            } else if let n = item.marker {
                Text("\(n).").monospacedDigit().foregroundStyle(Color.dim)
            } else {
                Text("•").foregroundStyle(Color.dim).accessibilityHidden(true)
            }
            if item.done == true {
                Blocks(blocks: item.blocks, spacing: 5).strikethrough().foregroundStyle(Color.dim)
            } else {
                Blocks(blocks: item.blocks, spacing: 5)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct CodeBlock: View {
    let code: String
    let language: String?
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language ?? "Code").font(.caption.weight(.medium)).foregroundStyle(Color.dim)
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                    copied = true
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.footnote).foregroundStyle(copied ? Color.good : .dim)
                        .contentTransition(.symbolEffect(.replace)).frame(width: 44, height: 34).contentShape(.rect)
                }
                .buttonStyle(.plain).accessibilityLabel(copied ? "Copied" : "Copy code")
            }
            .padding(.leading, 12)
            ScrollView(.horizontal) {
                Text(code).font(.system(.footnote, design: .monospaced)).lineSpacing(2).fixedSize()
                    .padding(.horizontal, 12).padding(.bottom, 12)
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal).scrollIndicators(.hidden)
        }
        .background(Color.ink.opacity(0.06), in: .rect(cornerRadius: 12, style: .continuous))
        .sensoryFeedback(.success, trigger: copied) { $1 }
        .task(id: copied) {
            guard copied, (try? await Task.sleep(for: .seconds(2))) != nil else { return }
            copied = false
        }
    }
}

private struct TableView: View {
    let rows: [[AttributedString]]
    let sides: [MarkdownBlock.Side]

    var body: some View {
        ScrollView(.horizontal) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.offset) { r, row in
                    GridRow(alignment: .top) {
                        ForEach(Array(row.enumerated()), id: \.offset) { c, cell in
                            AtMost(width: 220) { Inline(cell) }
                                .fontWeight(r == 0 ? .semibold : nil)
                                .multilineTextAlignment(sides[c] == .trailing ? .trailing : sides[c] == .center ? .center : .leading)
                                .padding(.horizontal, 11).padding(.vertical, 7)
                                .gridColumnAlignment(sides[c] == .trailing ? .trailing : sides[c] == .center ? .center : .leading)
                        }
                    }
                    if r < rows.count - 1 { Rectangle().fill(Color.line).frame(height: 1).gridCellUnsizedAxes(.horizontal) }
                }
            }
            .font(.subheadline)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal).scrollIndicators(.hidden)
        .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.line) }
        .clipShape(.rect(cornerRadius: 12, style: .continuous))
    }
}

/// As wide as its content wants, up to `width`; then it wraps. (A sideways scroll view offers endless room.)
private struct AtMost: Layout {
    let width: CGFloat
    func sizeThatFits(proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
        let ideal = subviews[0].sizeThatFits(.unspecified)
        return ideal.width <= width ? ideal : subviews[0].sizeThatFits(.init(width: width, height: nil))
    }
    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        subviews[0].place(at: bounds.origin, proposal: .init(bounds.size))
    }
}

/// Running text. `code` spans sit on a rounded chip, which an attributed background can't draw.
private struct Inline: View {
    let text: AttributedString
    init(_ text: AttributedString) { self.text = text }

    var body: some View {
        Group {
            if text.runs.contains(where: \.isCode) { withChips } else { Text(text) }
        }
        // Beside a list marker a line would rather be cut short than wrap.
        .tint(.accentInk).fixedSize(horizontal: false, vertical: true)
    }

    private var withChips: some View {
        text.runs.reduce(Text(verbatim: "")) { all, run in
            let part = AttributedString(text[run.range])
            let piece = run.isCode ? Text("\u{2009}\(part)\u{2009}").font(.system(.subheadline, design: .monospaced)).customAttribute(CodeSpan()) : Text(part)
            return Text("\(all)\(piece)")
        }
        .textRenderer(CodeChips())
    }
}

private extension AttributedString.Runs.Run {
    var isCode: Bool { self.inlinePresentationIntent?.contains(.code) == true }
}

private struct CodeSpan: TextAttribute {}

private struct CodeChips: TextRenderer {
    var displayPadding: EdgeInsets { EdgeInsets(top: 2, leading: 3, bottom: 2, trailing: 3) }
    func draw(layout: Text.Layout, in context: inout GraphicsContext) {
        for line in layout {
            // The spaces around a span come as runs of their own: one chip for all that touch.
            var chips: [CGRect] = []
            for run in line where run[CodeSpan.self] != nil {
                let box = run.typographicBounds.rect
                if let last = chips.last, box.minX - last.maxX < 1 { chips[chips.count - 1] = last.union(box) } else { chips.append(box) }
            }
            for chip in chips {
                context.fill(Path(roundedRect: chip.insetBy(dx: 0, dy: -0.5), cornerRadius: 6, style: .continuous), with: .color(.ink.opacity(0.08)))
            }
            context.draw(line)
        }
    }
}
