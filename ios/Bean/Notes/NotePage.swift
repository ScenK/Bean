import SwiftUI

/// One note while it is open: ticks show at once and are written one save after another.
@MainActor @Observable
final class OpenNote {
    private(set) var row: NoteRow
    private(set) var body: String
    private(set) var saving = false
    @ObservationIgnored private let library: Library

    init(_ row: NoteRow, library: Library) {
        self.row = row
        body = row.body
        self.library = library
    }

    /// The Mac's copy, unless a tick is still on its way or this one is newer.
    func take(_ fresh: NoteRow) {
        guard !saving, fresh.version >= row.version else { return }
        row = fresh
        body = fresh.body
    }

    func toggle(_ line: Int) {
        body = NoteBlock.toggle(body, line: line)
        guard !saving else { return }
        saving = true
        Task {
            while body != row.body {
                let text = body
                do {
                    let result = try await library.save(slug: row.slug, version: row.version, title: row.title, body: text)
                    if let version = result.version { row.body = text; row.version = version; continue }
                    library.failure = result.why
                } catch { library.failure = error.localizedDescription }
                body = row.body
            }
            saving = false
            await library.loadNotes()
            // The page only hears of a list that changed, and one read while saving was turned down above.
            if let fresh = library.notes.value?.first(where: { $0.slug == row.slug }) { take(fresh) }
        }
    }
}

struct NotePage: View {
    let library: Library
    let slug: String
    let openBean: () -> Void
    @State private var note: OpenNote?
    @State private var looked = false

    private var fresh: NoteRow? { library.notes.value?.first { $0.slug == slug } }

    var body: some View {
        Group {
            if let note { NoteBody(library: library, note: note, openBean: openBean) } else if looked {
                ContentUnavailableView("Couldn't open this note", systemImage: "note.text", description: Text(library.notes.problem ?? "It isn't among your notes any more."))
            } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .background(Color.surface)
        .navigationBarTitleDisplayMode(.inline).toolbar(removing: .title).toolbar(.hidden, for: .tabBar)
        .onChange(of: fresh, initial: true) { _, fresh in
            guard let fresh else { return }
            if let note { note.take(fresh) } else { note = OpenNote(fresh, library: library) }
        }
        .task {
            if library.attached { await library.loadNotes() }
            looked = true
        }
    }
}

private struct NoteBody: View {
    let library: Library
    let note: OpenNote
    let openBean: () -> Void
    @State private var editing = false

    var body: some View {
        let blocks = NoteBlock.parse(note.body)
        let open = blocks.count { if case .task(_, false, _, _) = $0 { true } else { false } }
        let edited = "Edited \(note.row.updated.date.dayAndClock(inSentence: true))"
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                PageTitle(note.row.title, under: open > 0 ? "\(edited) · \(open) open" : edited)
                ForEach(Array(blocks.enumerated()), id: \.offset) { i, block in
                    switch block {
                    case .text(let text): Markdown(text)
                    case .task(let line, let done, let text, let depth):
                        TaskRow(done: done, text: text) { note.toggle(line) }.padding(.leading, CGFloat(min(depth, 6)) * 22)
                            // Checkboxes sit 44 pt apart by themselves.
                            .padding(.top, i > 0 && blocks[i - 1].isTask ? -12 : -4)
                    case .image(let id, let alt): NoteImage(library: library, id: id, alt: alt)
                    }
                }
            }
            .padding(.horizontal, 20).padding(.bottom, 20)
            .frame(maxWidth: 700, alignment: .leading).frame(maxWidth: .infinity)
        }
        .foregroundStyle(Color.ink).scrollDismissesKeyboard(.interactively)
        .refreshable { await library.loadNotes() }
        .safeAreaBar(edge: .bottom) {
            AskBar(shell: library.shell, prompt: "Ask about or change this note", quoteTitle: "My note “\(note.row.title)”", quote: note.body, sent: openBean)
        }
        .navigationTitle(note.row.title)
        .toolbar {
            Button(note.row.starred ? "Unpin" : "Pin", systemImage: note.row.starred ? "pin.fill" : "pin") { library.star(note.row, !note.row.starred) }
                .tint(note.row.starred ? .accentInk : .ink)
            ShareLink(item: note.body, subject: Text(note.row.title), preview: SharePreview(note.row.title)).tint(.ink)
            Button("Edit", systemImage: "square.and.pencil") { editing = true }.disabled(note.saving).tint(.ink)
        }
        .sheet(isPresented: $editing) {
            NoteEditor(library: library, slug: note.row.slug, start: Library.Draft(title: note.row.title, body: note.body, version: note.row.version)) { saved in
                var row = note.row
                (row.title, row.body, row.version, row.updated) = (saved.title, saved.body, saved.version, Date.now.formatted(.iso8601))
                if saved.slug == row.slug { note.take(row) }
            }
        }
    }
}

private extension NoteBlock {
    var isTask: Bool { if case .task = self { true } else { false } }
}

private struct TaskRow: View {
    let done: Bool
    let text: String
    let toggle: () -> Void
    @ScaledMetric(relativeTo: .title2) private var box = 44.0

    var body: some View {
        let words = (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            Button(action: toggle) {
                Image(systemName: done ? "checkmark.circle.fill" : "circle").font(.title2)
                    .foregroundStyle(done ? Color.onAccent : .dim, Color.accentFill)
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: max(box, 44), height: max(box, 44)).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(String(words.characters)).accessibilityValue(done ? "Done" : "Not done").accessibilityAddTraits(.isToggle)
            Text(words).strikethrough(done).foregroundStyle(done ? Color.dim : .ink)
                .accessibilityHidden(!words.runs.contains { $0.link != nil }) // the button says it, but can't open a link
        }
        .padding(.leading, -(max(box, 44) - 24) / 2)
        .sensoryFeedback(.selection, trigger: done)
    }
}

private struct NoteImage: View {
    let library: Library
    let id: String
    let alt: String
    @State private var image: UIImage?
    @State private var missing = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFit().clipShape(.rect(cornerRadius: 12)).frame(maxHeight: 420).accessibilityLabel(alt.isEmpty ? "Image" : alt)
            } else if missing { Label(alt.isEmpty ? "Image unavailable" : alt, systemImage: "photo").font(.footnote).foregroundStyle(Color.dim) } else {
                ProgressView().frame(maxWidth: .infinity, minHeight: 120)
            }
        }
        .task(id: library.attached) {
            guard image == nil else { return }
            let url: String? = (try? await library.ask("noteImage", ["path": id])) ?? nil
            let data = url.flatMap { $0.firstIndex(of: ",").map { comma in String(url![url!.index(after: comma)...]) } }.flatMap { Data(base64Encoded: $0) }
            image = data.flatMap(UIImage.init(data:))
            missing = image == nil
        }
    }
}
