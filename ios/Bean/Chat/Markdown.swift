import SwiftUI

/// A message's Markdown as blocks to draw. Nothing in it is ever fetched: an image is its words and, on the web, a link; HTML stays text.
nonisolated struct Markdown: Equatable, Sendable {
    enum Kind: Equatable, Sendable { case paragraph, heading(Int), code, table([[AttributedString]]), rule }

    struct Block: Equatable, Identifiable, Sendable {
        let id: Int
        var kind: Kind
        var text = AttributedString()
        /// How many lists it is in.
        var depth = 0
        /// Before the first block of a list's item.
        var marker: String?
        var isQuote = false
    }

    private(set) var blocks: [Block] = []

    init(_ source: String) {
        guard let parsed = try? AttributedString(markdown: source, options: .init(interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)) else {
            blocks = [Block(id: 0, kind: .paragraph, text: AttributedString(source))]
            return
        }
        var last: Int?, items: Set<Int> = [], cell: Int?
        for run in parsed.runs {
            let text = Self.inline(parsed[run.range], run), parts = run.presentationIntent?.components ?? [] // innermost first
            if let table = parts.first(where: { if case .table = $0.kind { true } else { false } }) {
                add(text, to: table.identity, cell: parts[0].identity, row: parts.count > 1 ? parts[1].identity : 0, after: &last, &cell)
                continue
            }
            let id = parts.first?.identity ?? -1
            if id == last, !blocks.isEmpty {
                blocks[blocks.count - 1].text += text
                continue
            }
            last = id
            var block = Block(id: blocks.count, kind: .paragraph, text: text)
            for (at, part) in parts.enumerated() {
                switch part.kind {
                case .header(let level): block.kind = .heading(level)
                case .codeBlock: block.kind = .code
                case .thematicBreak: (block.kind, block.text) = (.rule, AttributedString())
                case .blockQuote: block.isQuote = true
                case .listItem(let ordinal):
                    // The innermost item's, once.
                    guard block.depth == 0, items.insert(part.identity).inserted, at + 1 < parts.count else { continue }
                    block.marker = parts[at + 1].kind == .orderedList ? "\(ordinal)." : "•"
                case .orderedList, .unorderedList: block.depth += 1
                default: break
                }
            }
            blocks.append(block)
        }
        for at in blocks.indices where blocks[at].kind == .code {
            // The fence's own last line end.
            while let end = blocks[at].text.characters.last, end.isNewline { blocks[at].text.characters.removeLast() }
        }
    }

    private var lastRow: Int?

    private mutating func add(_ text: AttributedString, to table: Int, cell: Int, row: Int, after last: inout Int?, _ lastCell: inout Int?) {
        if last != table {
            blocks.append(Block(id: blocks.count, kind: .table([])))
            (last, lastRow, lastCell) = (table, nil, nil)
        }
        guard case .table(var rows) = blocks[blocks.count - 1].kind else { return }
        if lastRow != row { rows.append([]) }
        if lastCell == cell, lastRow == row, !rows[rows.count - 1].isEmpty { rows[rows.count - 1][rows[rows.count - 1].count - 1] += text } else { rows[rows.count - 1].append(text) }
        (lastRow, lastCell) = (row, cell)
        blocks[blocks.count - 1].kind = .table(rows)
    }

    private static func inline(_ part: AttributedSubstring, _ run: AttributedString.Runs.Run) -> AttributedString {
        var text = AttributedString(part)
        let intent = run.inlinePresentationIntent ?? []
        // As on the desktop, each line stays a line.
        if intent.contains(.softBreak) || intent.contains(.lineBreak) { return AttributedString("\n") }
        if let image = run.imageURL {
            text.imageURL = nil
            if text.characters.isEmpty || String(text.characters) == "\u{FFFC}" { text = AttributedString(image.absoluteString) }
            text.link = isWeb(image) ? image : nil
        } else if run.link != nil, String(text.characters).hasPrefix("http"), text.characters.contains(where: { !$0.isASCII }) {
            // The parser's own link of a bare address, which takes the words right after it too.
            text.link = nil
            linkAddresses(in: &text)
        } else if run.link == nil, !intent.contains(.code), run.presentationIntent?.components.contains(where: { if case .codeBlock = $0.kind { true } else { false } }) != true {
            linkAddresses(in: &text)
        }
        return text
    }

    static func isWeb(_ url: URL) -> Bool { ["http", "https"].contains(url.scheme?.lowercased()) }

    /// Bare web addresses, up to the first letter that isn't ASCII, as on the desktop.
    private static func linkAddresses(in text: inout AttributedString) {
        let plain = String(text.characters)
        guard plain.contains("://") else { return }
        for match in plain.matches(of: /https?:\/\/[!-~]+/.ignoresCase()) {
            var address = String(match.output)
            while let end = address.last, ".,;:!?'\"*_~<>".contains(end) || end == ")" && address.count(where: { $0 == ")" }) > address.count(where: { $0 == "(" }) { address.removeLast() }
            guard let url = URL(string: address), url.host() != nil else { continue }
            let start = text.characters.index(text.startIndex, offsetBy: plain.distance(from: plain.startIndex, to: match.range.lowerBound))
            text[start..<text.characters.index(start, offsetBy: address.count)].link = url
        }
    }

    // MARK: spoken

    /// Nothing in it has to be reached on its own: no link, heading or table.
    var isPlain: Bool { blocks.allSatisfy { ($0.kind == .paragraph || $0.kind == .code) && $0.text.runs.allSatisfy { $0.link == nil } } }
    var words: String { blocks.map { String($0.text.characters) }.joined(separator: "\n") }

    /// Its first words, for a list. Cut only after the parse, so that no mark is left without its end.
    var preview: String {
        let lines = blocks.flatMap { block in
            guard case .table(let rows) = block.kind else { return [String(block.text.characters)] }
            return rows.map { $0.map { String($0.characters) }.filter { !$0.isEmpty }.joined(separator: " · ") }
        }
        return String(lines.filter { !$0.isEmpty }.joined(separator: "\n").prefix(200))
    }

    // MARK: links

    enum Tap: Equatable { case web(URL), onMac(path: String), nothing }

    /// Only the web leaves the app. A file is on the Mac: its path, as it stands there.
    static func tap(_ url: URL) -> Tap {
        switch url.scheme?.lowercased() {
        case "http", "https", "mailto": .web(url)
        case "file" where ["", "localhost"].contains(url.host()?.lowercased() ?? ""): .onMac(path: url.path(percentEncoded: false))
        case nil where !url.path().isEmpty: .onMac(path: url.path(percentEncoded: false))
        default: .nothing
        }
    }

    // MARK: kept

    private final class Kept: Sendable {
        let it: Markdown
        init(_ it: Markdown) { self.it = it }
    }
    private nonisolated(unsafe) static let kept: NSCache<NSString, Kept> = { // which is safe on every thread
        let cache = NSCache<NSString, Kept>()
        cache.countLimit = 300
        return cache
    }()

    /// Scrolling back asks for the same ones again and again.
    static func of(_ source: String) -> Markdown {
        if let there = kept.object(forKey: source as NSString) { return there.it }
        let made = Markdown(source)
        kept.setObject(Kept(made), forKey: source as NSString)
        return made
    }
}

struct MarkdownText: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) { ForEach(Markdown.of(text).blocks) { draw($0) } }
    }

    private func draw(_ block: Markdown.Block) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if block.isQuote { Rectangle().fill(Color.dim).frame(width: 2).accessibilityHidden(true) }
            if block.depth > 0 { Text(block.marker ?? "•").opacity(block.marker == nil ? 0 : 1).accessibilityHidden(block.marker == nil) }
            content(block)
        }
        .padding(.leading, CGFloat(max(0, min(block.depth, 4) - 1)) * 14)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private func content(_ block: Markdown.Block) -> some View {
        switch block.kind {
        case .paragraph: Text(block.text)
        case .heading(let level): Text(block.text).font(level == 1 ? .title3.bold() : .headline).accessibilityAddTraits(.isHeader)
        case .code:
            Text(block.text).font(.footnote.monospaced()).padding(8).frame(maxWidth: .infinity, alignment: .leading).background(Color.surface, in: .rect(cornerRadius: 8))
        case .rule: Rectangle().fill(Color.dim).frame(height: 1).accessibilityHidden(true)
        case .table(let rows):
            ScrollView(.horizontal) {
                Grid(alignment: .topLeading, horizontalSpacing: 14, verticalSpacing: 6) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { at, row in
                        GridRow { ForEach(Array(row.enumerated()), id: \.offset) { Text($0.element).fontWeight(at == 0 ? .semibold : nil).frame(maxWidth: 260, alignment: .leading) } }
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
    }
}
