import BeanLink
import SwiftUI

/// The selected Mac's notes that aren't archived.
struct NotesScreen: View {
    let shell: Shell
    let mac: Mac
    let navigator: Navigator
    let desk: Desk
    let isAlone: Bool
    @State private var query = ""
    @State private var problem: String?
    @FocusState private var isSearching: Bool

    private var words: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// The newest first, and the starred before the others.
    static func found(_ words: String, in notes: [Note]) -> (starred: [Note], others: [Note]) {
        let found = notes.filter { note in words.isEmpty || [note.title, note.body, note.project ?? ""].contains { $0.localizedCaseInsensitiveContains(words) } }.sorted { $0.updated > $1.updated }
        return (found.filter(\.starred), found.filter { !$0.starred })
    }

    var body: some View {
        TimelineView(.everyMinute) { _ in list(now: .now) }
            .scrollContentBackground(.hidden)
            .background(Color.ground.ignoresSafeArea())
            .safeAreaInset(edge: .top, spacing: 0) {
                VStack(spacing: 0) {
                    ListTop(shell: shell, mac: mac, navigator: navigator, isAlone: isAlone, tab: .notes, query: $query, isSearching: $isSearching) {
                        Button { desk.editing = desk.editing ?? NoteEdit() } label: { Image(systemName: "square.and.pencil").font(.title3).frame(minWidth: 44, minHeight: 44).contentShape(.rect) }
                            .buttonStyle(.plain).foregroundStyle(shell.state == .live ? Color.accentInk : .dim).disabled(shell.state != .live).accessibilityLabel("New note").accessibilityIdentifier("new-note")
                    }
                    if isAlone { Offline(shell: shell, mac: mac) }
                }
                .background(Color.ground)
            }
            .onChange(of: navigator.note) { isSearching = false }
            .alert("That didn't work", isPresented: Binding { problem != nil } set: { if !$0 { problem = nil } }, presenting: problem) { _ in } message: { Text($0) }
    }

    private func list(now: Date) -> some View {
        let (starred, others) = Self.found(words, in: desk.live)
        return List {
            Group {
                if let problem = desk.notesProblem { Text(verbatim: problem).foregroundStyle(Color.problem) }
                if desk.notes != nil {
                    if !starred.isEmpty { Section { ForEach(starred, id: \.slug) { row($0, now: now) } } header: { Text("Starred").font(.footnote.bold()).foregroundStyle(Color.dim).textCase(nil) } }
                    if !others.isEmpty { Section { ForEach(others, id: \.slug) { row($0, now: now) } } }
                    if starred.isEmpty, others.isEmpty { Text(words.isEmpty ? "No notes yet." : "Nothing found.") }
                } else if shell.state != .live, shell.state != .connecting { Text("Connect to \(mac.name) to see its notes.") }
            }
            .listRowBackground(Color.cell)
        }
        .foregroundStyle(Color.ink)
        .listStyle(.insetGrouped)
        .refreshable { await desk.askNotes() }
        .accessibilityIdentifier("note-list")
        .overlay { if desk.notes == nil, desk.notesProblem == nil, shell.state == .live || shell.state == .connecting { ProgressView().accessibilityLabel("Getting the notes") } }
    }

    private func row(_ note: Note, now: Date) -> some View {
        let isOpen = navigator.note == note.slug && !isAlone
        let more = [note.project, note.openCount > 0 ? "\(note.openCount) to do" : nil].compactMap { $0 }.joined(separator: " · ")
        return Button {
            isSearching = false
            navigator.openNote(note.slug)
        } label: { Words(title: note.title, more: more.isEmpty ? nil : more, time: WireRow.date(note.updated).map { ChatList.time($0, now: now) }, isStarred: note.starred, isUnread: false) }
            .buttonStyle(.plain).listRowBackground(isOpen ? Color.tint : .cell).accessibilityAddTraits(isOpen ? .isSelected : []).accessibilityIdentifier("note-\(note.slug)")
            .swipeActions(edge: .leading) { star(note) }
            .contextMenu { star(note) }
    }

    private func star(_ note: Note) -> some View {
        Button(note.starred ? "Unstar" : "Star", systemImage: note.starred ? "star.slash" : "star") { Task { do { try await desk.star(note) } catch { problem = shell.words(error) } } }
            .tint(.star).disabled(shell.state != .live)
    }
}
