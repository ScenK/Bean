import BeanLink
import SwiftUI

/// One note, to read and to tick.
struct NotePage: View {
    let shell: Shell
    let mac: Mac
    let navigator: Navigator
    let desk: Desk
    let slug: String
    @State private var isBusy = false
    @State private var isArchiving = false
    @State private var problem: String?

    private var isLive: Bool { shell.state == .live }

    var body: some View {
        VStack(spacing: 0) {
            Offline(shell: shell, mac: mac)
            Page {
                if let note = desk.note(slug) { page(note) }
                else if let problem = desk.notesProblem { Text(verbatim: problem).foregroundStyle(Color.problem) }
                else if !isLive, shell.state != .connecting { Text("Connect to \(mac.name) to see this note.") }
                else if desk.notes == nil || desk.isAskingNotes { Text("Opening the note…") }
                else { Text("This note isn't there any more.") }
            }
        }
        .foregroundStyle(Color.ink)
        .modifier(Links(mac: mac.name))
        .alert("Archive this note?", isPresented: $isArchiving) {
            Button("Archive") {
                guard let note = desk.note(slug) else { return }
                act {
                    try await desk.archive(note)
                    navigator.closeNote(slug)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { Text("You can restore it on your Mac.") }
    }

    @ViewBuilder private func page(_ note: Note) -> some View {
        let isArchived = note.archivedAt != nil
        HStack(alignment: .firstTextBaseline) {
            Text(verbatim: note.title).font(.title2.bold()).accessibilityAddTraits(.isHeader).accessibilityIdentifier("note-name").frame(maxWidth: .infinity, alignment: .leading)
            if !isArchived {
                Button { act { try await desk.star(note) } } label: { Image(systemName: note.starred ? "star.fill" : "star").frame(width: 44, height: 44).contentShape(.rect) }
                    .buttonStyle(.plain).foregroundStyle(note.starred ? Color.star : .dim).disabled(!isLive || isBusy).accessibilityLabel(note.starred ? "Unstar" : "Star").accessibilityIdentifier("star-note")
            }
        }
        Text(verbatim: [note.project, WireRow.date(note.updated).map { "Changed \($0.formatted(date: .abbreviated, time: .shortened))" }, "Version \(note.version)"].compactMap { $0 }.joined(separator: " · "))
            .font(.footnote).foregroundStyle(Color.dim)
        if isArchived { Text("Archived. You can restore it on your Mac.").font(.footnote) } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 20) { buttons(note) }
                VStack(alignment: .leading, spacing: 0) { buttons(note) }
            }
        }
        if let problem { Text(verbatim: problem).font(.footnote).foregroundStyle(Color.problem).accessibilityIdentifier("note-problem") }
        NoteBlocks(desk: desk, note: note, isLive: isLive, tick: isLive && !isBusy && !isArchived ? { line in act { try await desk.tick(line, of: note) } } : nil)
    }

    /// Not of an archived note: the core gives a chat none of it.
    @ViewBuilder private func buttons(_ note: Note) -> some View {
        LinkButton(title: "Edit") { desk.editing = NoteEdit(note) }.disabled(!isLive || isBusy).accessibilityIdentifier("edit-note")
        Menu {
            Button("In a New Chat", systemImage: "square.and.pencil") { ask(note, here: false) }.accessibilityIdentifier("ask-new")
            if navigator.blank == nil, !shell.hasEnded(navigator.chat) {
                let title = navigator.chat == homeChat ? shell.bean : shell.title(of: navigator.chat) ?? ""
                Button(title.isEmpty ? "In the Open Chat" : "In “\(title)”", systemImage: "bubble.left") { ask(note, here: true) }.disabled(!shell.isCurrent(navigator.chat)).accessibilityIdentifier("ask-here")
            }
        } label: { Text("Ask \(shell.bean)").bold().frame(minWidth: 44, minHeight: 44).contentShape(.rect) }
            .buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityIdentifier("ask-bean")
        LinkButton(title: "Archive") { isArchiving = true }.disabled(!isLive || isBusy).accessibilityIdentifier("archive-note")
    }

    private func ask(_ note: Note, here: Bool) { act { try await navigator.ask(about: note, in: shell, here: here) } }

    private func act(_ what: @escaping () async throws -> Void) {
        (isBusy, problem) = (true, nil)
        Task {
            defer { isBusy = false }
            do { try await what() } catch { problem = shell.words(error) }
        }
    }
}
