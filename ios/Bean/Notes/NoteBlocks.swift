import Foundation

/// A note's body split where the page needs more than text: checkboxes to tap and images from the note store.
enum NoteBlock: Hashable {
    case text(String)
    /// `line` is where it stands in the body; `depth` how far it is nested.
    case task(line: Int, done: Bool, text: String, depth: Int)
    case image(id: String, alt: String)

    // Scalars, not Characters: "\r\n" is one Character, and every other byte of the note must stay as it is.
    private static func lines(_ body: String) -> [String] {
        body.unicodeScalars.split(separator: "\n", omittingEmptySubsequences: false).map { String($0) }
    }

    static func parse(_ body: String) -> [NoteBlock] {
        var out: [NoteBlock] = []
        var text: [String] = []
        var fenced = false
        func flush() {
            defer { text = [] }
            if case .task = out.last, let first = text.first(where: { !$0.allSatisfy(\.isWhitespace) }) {
                // What hangs under a checkbox is indented; four spaces would read as code.
                let indent = first.prefix(while: \.isWhitespace).count
                text = text.map { line in String(line.dropFirst(min(indent, line.prefix(while: \.isWhitespace).count))) }
            }
            let blank = { (line: String) in line.allSatisfy(\.isWhitespace) }
            guard let from = text.firstIndex(where: { !blank($0) }), let to = text.lastIndex(where: { !blank($0) }) else { return }
            out.append(.text(text[from...to].joined(separator: "\n")))
        }
        for (i, raw) in lines(body).enumerated() {
            let line = raw.last == "\r" ? String(raw.dropLast()) : raw
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                fenced.toggle()
            } else if !fenced, let m = line.prefixMatch(of: box) {
                flush()
                out.append(.task(line: i, done: m.2 != " ", text: line[m.range.upperBound...].trimmingCharacters(in: .whitespaces), depth: m.1.count / 2))
                continue
            } else if !fenced, let m = trimmed.wholeMatch(of: #/!\[([^\]]*)\]\(bean-image:([0-9a-f-]+)\)/#) {
                flush()
                out.append(.image(id: String(m.2), alt: String(m.1)))
                continue
            } else if !fenced, text.isEmpty, !trimmed.isEmpty, line.first?.isWhitespace == true, trimmed.prefixMatch(of: #/[-*+>#|]|\d+[.)]/#) == nil,
                      case .task(let at, let done, let start, let depth) = out.last {
                out[out.count - 1] = .task(line: at, done: done, text: "\(start) \(trimmed)", depth: depth)
                continue
            }
            text.append(line)
        }
        flush()
        return out
    }

    private static var box: Regex<(Substring, Substring, Substring)> { #/(\s*)[-*+] \[([ xX])\]/# }

    /// The same note with one checkbox flipped.
    static func toggle(_ body: String, line: Int) -> String {
        var all = lines(body)
        guard all.indices.contains(line), let m = all[line].prefixMatch(of: box) else { return body }
        all[line].replaceSubrange(m.2.startIndex..<m.2.endIndex, with: m.2 == " " ? "x" : " ")
        return all.joined(separator: "\n")
    }

    #if DEBUG
    /// Run by the demo, so the UI tests cover it.
    static func check() {
        let body = "Intro\r\n- [ ] one\r\n  more\r\n- [x] two\n```\n- [ ] code\n```\n![a](bean-image:12ab)\n"
        assert(parse(body) == [
            .text("Intro"), .task(line: 1, done: false, text: "one more", depth: 0), .task(line: 3, done: true, text: "two", depth: 0),
            .text("```\n- [ ] code\n```"), .image(id: "12ab", alt: "a"),
        ], "\(parse(body))")
        assert(Array(toggle(body, line: 1).utf8) == Array("Intro\r\n- [x] one\r\n  more\r\n- [x] two\n```\n- [ ] code\n```\n![a](bean-image:12ab)\n".utf8))
        assert(toggle(toggle(body, line: 3), line: 3) == body && toggle(body, line: 0) == body)
    }
    #endif
}
