import BeanLink
import SwiftUI

/// A note's text in the parts that are drawn in ways of their own. Pure; the lines that can be ticked are the desktop's (NotesPanel.tsx).
nonisolated enum NoteBlock: Equatable {
    case text(String)
    /// `line` = of the whole text, from 0.
    case task(line: Int, isDone: Bool, depth: Int, text: String)
    case image(id: String, alt: String)

    /// Each line as it is: "\r\n" is one `Character`, which a split at "\n" would miss.
    private static func lines(_ body: String) -> [String] { body.utf8.split(separator: 10, omittingEmptySubsequences: false).map { String(Substring($0)) } }
    private static func task(_ line: String) -> (indent: Int, isDone: Bool, text: String)? {
        line.prefixMatch(of: /(\s*)[-*]\s+\[([ xX])\]/).map { ($0.1.count, $0.2 != " ", String(line[$0.range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)) }
    }
    /// Three or more of ` or ~ that open or close a block of code.
    private static func fence(_ line: String) -> (mark: String, isBare: Bool)? { line.prefixMatch(of: /[ ]{0,3}(`{3,}|~{3,})(.*)/).map { (String($0.1), $0.2.allSatisfy(\.isWhitespace)) } }

    static func all(_ body: String) -> [NoteBlock] {
        var blocks: [NoteBlock] = [], held: [String] = [], open: String?
        func flush() {
            let text = held.joined(separator: "\n")
            if !text.allSatisfy(\.isWhitespace) { blocks.append(.text(text)) }
            held = []
        }
        for (at, line) in lines(body).enumerated() {
            if let fence = fence(line) {
                if let mark = open { if fence.isBare, fence.mark.hasPrefix(mark) { open = nil } } else { open = fence.mark }
                held.append(line)
            } else if open != nil { held.append(line) } else if let task = task(line) {
                flush()
                let (text, images) = split(task.text)
                blocks.append(.task(line: at, isDone: task.isDone, depth: min(task.indent / 2, 4), text: text.joined()))
                blocks += images
            } else if held.isEmpty, case .task(let line0, let isDone, let depth, let said)? = blocks.last, line.first == " " || line.first == "\t", !line.allSatisfy(\.isWhitespace), !line.contains(reference) {
                // It goes on with the item. On its own it would be read as code.
                blocks[blocks.count - 1] = .task(line: line0, isDone: isDone, depth: depth, text: said + "\n" + line.trimmingCharacters(in: .whitespacesAndNewlines))
            } else {
                let (text, images) = split(line)
                held.append(text[0])
                for (image, after) in zip(images, text.dropFirst()) {
                    flush()
                    blocks.append(image)
                    held.append(after)
                }
            }
        }
        flush()
        return blocks
    }

    private static var reference: Regex<(Substring, Substring, Substring)> { /!\[([^\]]*)\]\(bean-image:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/ }
    /// The words around the pictures in a line: one more than there are pictures.
    private static func split(_ line: String) -> (text: [String], images: [NoteBlock]) {
        var text: [String] = [], images: [NoteBlock] = [], from = line.startIndex
        for match in line.matches(of: reference) {
            text.append(String(line[from..<match.range.lowerBound]))
            images.append(.image(id: String(match.2), alt: String(match.1)))
            from = match.range.upperBound
        }
        return (text + [String(line[from...])], images)
    }

    /// nil = that line can't be ticked.
    static func ticked(_ body: String, line at: Int) -> String? {
        var all = lines(body)
        guard all.indices.contains(at), let task = task(all[at]), let box = all[at].firstRange(of: /\[[ xX]\]/) else { return nil }
        all[at].replaceSubrange(box, with: task.isDone ? "[ ]" : "[x]")
        return all.joined(separator: "\n")
    }

    static func adding(image id: String, to body: String) -> String { body + (body.isEmpty ? "" : body.hasSuffix("\n") ? "\n" : "\n\n") + "![image](bean-image:\(id))\n" }
}

/// What a note says, with boxes to tick.
struct NoteBlocks: View {
    let desk: Desk
    let note: Note
    let isLive: Bool
    /// nil = only to read.
    let tick: ((Int) -> Void)?

    var body: some View {
        ForEach(Array(NoteBlock.all(note.body).enumerated()), id: \.offset) { _, block in
            switch block {
            case .text(let text): MarkdownText(text)
            case .task(let line, let isDone, let depth, let text):
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Button { tick?(line) } label: { Image(systemName: isDone ? "checkmark.square.fill" : "square").font(.title3).frame(width: 44, height: 44).contentShape(.rect) }
                        .buttonStyle(.plain).foregroundStyle(tick == nil ? Color.dim : .accentInk).disabled(tick == nil)
                        .accessibilityLabel(text.isEmpty ? "Item" : Markdown.of(text).words).accessibilityValue(isDone ? "Done" : "Not done").accessibilityIdentifier("task-\(line)")
                    MarkdownText(text).foregroundStyle(isDone ? Color.dim : .ink).accessibilityHidden(Markdown.of(text).isPlain) // the box says it
                }
                .padding(.leading, CGFloat(depth) * 14)
            case .image(let id, let alt): NoteImage(desk: desk, slug: note.slug, id: id, alt: alt, isLive: isLive).id(id)
            }
        }
    }
}

private struct NoteImage: View {
    let desk: Desk
    let slug: String, id: String, alt: String
    let isLive: Bool
    @State private var picture = Desk.Picture.loading
    @State private var isTapped = false

    private struct Ask: Equatable { let isLive: Bool, isTapped: Bool }

    var body: some View {
        content
            .font(.footnote).foregroundStyle(Color.ink)
            .task(id: Ask(isLive: isLive, isTapped: isTapped)) {
                if case .shown = picture { return }
                picture = .loading
                let got = await desk.picture(id, of: slug, tapped: isTapped)
                if !Task.isCancelled { picture = got }
            }
    }

    @ViewBuilder private var content: some View {
        switch picture {
        case .shown(let image):
            Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: 480, maxHeight: 420, alignment: .leading).clipShape(.rect(cornerRadius: 10))
                .accessibilityLabel(alt.isEmpty ? "Image" : alt).accessibilityIdentifier("note-image")
        case .loading: ProgressView().frame(width: 44, height: 44).accessibilityLabel("Loading image")
        case .tapToLoad:
            Button { isTapped = true } label: { Label("Tap to load", systemImage: "photo").frame(minHeight: 44).contentShape(.rect) }.buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityHint(alt)
        case .offline: line("Connect to your Mac to see this image")
        case .unavailable: line("Image unavailable")
        case .failed(let why): line(why)
        }
    }

    private func line(_ text: String) -> some View {
        Label { Text(verbatim: alt.isEmpty ? text : "\(text): \(alt)") } icon: { Image(systemName: "photo") }.fixedSize(horizontal: false, vertical: true)
    }
}
