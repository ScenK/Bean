import Foundation

/// A Markdown text as the blocks `Markdown` draws.
indirect enum MarkdownBlock: Hashable {
    struct Item: Hashable {
        var marker: Int?
        /// A task's box: ticked or not; nil = a plain item.
        var done: Bool?
        var blocks: [MarkdownBlock]
    }
    enum Side { case leading, center, trailing }

    case paragraph(AttributedString)
    case heading(Int, AttributedString)
    case code(String, language: String?)
    case quote([MarkdownBlock])
    case list([Item])
    /// The first row is the header.
    case table([[AttributedString]], sides: [Side])
    case rule

    static func parse(_ text: String) -> [MarkdownBlock] {
        if let hit = cache.object(forKey: text as NSString) { return hit.blocks }
        let blocks = build(text)
        cache.setObject(Parsed(blocks), forKey: text as NSString)
        return blocks
    }

    /// A streaming reply leaves a parse per tick behind; the limit drops them.
    private static let cache: NSCache<NSString, Parsed> = {
        let c = NSCache<NSString, Parsed>()
        c.countLimit = 400
        return c
    }()
    private final class Parsed {
        let blocks: [MarkdownBlock]
        init(_ blocks: [MarkdownBlock]) { self.blocks = blocks }
    }
}

/// Foundation hands out flat runs, each naming the blocks it sits in; this puts the tree back together.
private final class Node {
    let kind: PresentationIntent.Kind?
    let identity: Int
    var children: [Node] = []
    var text = AttributedString()
    init(_ kind: PresentationIntent.Kind?, _ identity: Int) { self.kind = kind; self.identity = identity }

    func child(_ kind: PresentationIntent.Kind, _ identity: Int) -> Node {
        if let last = children.last, last.identity == identity { return last }
        children.append(Node(kind, identity))
        return children[children.count - 1]
    }

    var blocks: [MarkdownBlock] { children.compactMap(\.block) }

    private var block: MarkdownBlock? {
        switch kind {
        case .header(let level): return .heading(level, text)
        case .codeBlock(let hint):
            var code = String(text.characters)
            if code.hasSuffix("\n") { code.removeLast() }
            return .code(code, language: hint.flatMap { $0.isEmpty || $0 == "<none>" ? nil : $0 })
        case .thematicBreak: return .rule
        case .blockQuote: return .quote(blocks)
        case .orderedList, .unorderedList:
            var ordered = false
            if case .orderedList = kind { ordered = true }
            return .list(children.map { $0.item(ordered: ordered) })
        case .table(let columns):
            let rows = children.map { row in
                var cells = Array(repeating: AttributedString(), count: columns.count)
                for cell in row.children { if case .tableCell(let i) = cell.kind, cells.indices.contains(i) { cells[i] = cell.text } }
                return cells
            }
            return .table(rows, sides: columns.map { $0.alignment == .right ? .trailing : $0.alignment == .center ? .center : .leading })
        // Raw HTML has no block of its own: shown as it was typed.
        default: return .paragraph(text.trimmed)
        }
    }

    private func item(ordered: Bool) -> MarkdownBlock.Item {
        var item = MarkdownBlock.Item(blocks: blocks)
        if ordered, case .listItem(let n) = kind { item.marker = n }
        if case .paragraph(let p)? = item.blocks.first {
            let start = String(p.characters.prefix(4)).lowercased()
            if start.hasPrefix("[ ] ") || start.hasPrefix("[x] ") {
                item.done = start.hasPrefix("[x]")
                item.blocks[0] = .paragraph(AttributedString(p[p.characters.index(p.startIndex, offsetBy: 4)...]))
            }
        }
        return item
    }
}

private func build(_ text: String) -> [MarkdownBlock] {
    let options = AttributedString.MarkdownParsingOptions(allowsExtendedAttributes: false, interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
    guard let parsed = try? AttributedString(markdown: text, options: options) else { return [.paragraph(AttributedString(text))] }
    let root = Node(nil, 0)
    for run in parsed.runs {
        // Innermost first; raw HTML has none.
        let path = run.presentationIntent?.components.reversed() ?? []
        var node = path.isEmpty ? root.child(.paragraph, -1) : root
        for part in path { node = node.child(part.kind, part.identity) }
        node.text += inline(parsed, run)
    }
    return root.blocks
}

/// One run with only what a screen may use: line breaks as typed, safe links, no image.
private func inline(_ s: AttributedString, _ run: AttributedString.Runs.Run) -> AttributedString {
    let intent = run.inlinePresentationIntent ?? []
    if intent.contains(.softBreak) || intent.contains(.lineBreak) { return AttributedString("\n") }
    var out = AttributedString(String(s[run.range].characters))
    out.inlinePresentationIntent = run.inlinePresentationIntent
    guard var link = run.link ?? run.imageURL, ["http", "https", "mailto"].contains(link.scheme?.lowercased() ?? "") else { return out }
    // A bare address runs on into the Chinese text after it.
    let typed = String(out.characters)
    if typed.hasPrefix("http"), let end = typed.firstIndex(where: { !$0.isASCII }) {
        guard let short = URL(string: String(typed[..<end])) else { return out }
        link = short
        var head = AttributedString(String(typed[..<end]))
        head.link = link
        return head + AttributedString(String(typed[end...]))
    }
    out.link = link
    return out
}

private extension AttributedString {
    var trimmed: AttributedString {
        var s = self
        while let last = s.characters.last, last.isNewline { s.characters.removeLast() }
        return s
    }
}

extension AttributedString {
    /// Plain text with its web addresses tappable.
    init(linking text: String) {
        self.init(text)
        guard text.contains("http"), let finder = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return }
        for match in finder.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let url = match.url, ["http", "https"].contains(url.scheme), let range = Range(match.range, in: text),
                  let from = AttributedString.Index(range.lowerBound, within: self), let to = AttributedString.Index(range.upperBound, within: self) else { continue }
            self[from..<to].link = url
        }
    }
}
