import SwiftUI

struct NotesScreen: View {
    let library: Library
    let openBean: () -> Void
    /// Slugs.
    @State private var path: [String] = []
    @State private var query = ""
    @State private var writing = false
    @State private var archiving: String?
    @Environment(\.dynamicTypeSize) private var size

    private struct Group: Identifiable { var id: String; var label: String; var notes: [NoteRow] }

    private var groups: [Group] {
        let all = (library.notes.value ?? []).filter { query.isEmpty || $0.title.localizedStandardContains(query) || $0.body.localizedStandardContains(query) }
        let rest = Dictionary(grouping: all.filter { !$0.starred }) { $0.project ?? "" }
        return [Group(id: "pinned", label: "Pinned", notes: all.filter(\.starred))].filter { !$0.notes.isEmpty }
            + rest.keys.sorted { ($0.isEmpty ? 1 : 0, $0.lowercased()) < ($1.isEmpty ? 1 : 0, $1.lowercased()) }
            .map { Group(id: "project \($0)", label: $0.isEmpty ? "Everything else" : $0, notes: rest[$0]!) }
    }

    var body: some View {
        NavigationStack(path: $path) {
            let groups = groups
            List {
                if library.notes.value != nil { StaleHint(text: library.hint(library.notes.at, library.notes.problem)) }
                ForEach(groups) { group in
                    Section { ForEach(group.notes) { row($0) } } header: { ListHeader(group.label) }
                }
            }
            .listStyle(.insetGrouped).listSectionSpacing(16).contentMargins(.top, 4, for: .scrollContent)
            .scrollContentBackground(.hidden).background(Color.ground)
            .overlay { if groups.isEmpty { empty } }
            .refreshable { await library.loadNotes() }
            .navigationTitle("Notes").toolbarTitleDisplayMode(.inlineLarge)
            .navigationDestination(for: String.self) { NotePage(library: library, slug: $0, openBean: openBean) }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search notes")
            .toolbar { Button("New note", systemImage: "square.and.pencil") { writing = true }.tint(.ink) }
            .onAppear { if library.attached { Task { await library.loadNotes() } } }
            .sheet(isPresented: $writing) { NoteEditor(library: library, slug: nil, start: Library.Draft()) { path = [$0.slug] } }
        }
    }

    private func row(_ note: NoteRow) -> some View {
        let big = size.isAccessibilitySize
        let open = Text(note.open > 0 ? "\(note.open) open" : "").font(.footnote.weight(.semibold)).foregroundStyle(Color.accentInk)
        return NavigationLink(value: note.slug) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(note.title).font(.headline).foregroundStyle(Color.ink).lineLimit(big ? 3 : 1).frame(maxWidth: .infinity, alignment: .leading)
                    if !big { open.layoutPriority(1) }
                }
                if big, note.open > 0 { open }
                Text("\(note.updated.date.brief)  \(note.preview)").font(.subheadline).foregroundStyle(Color.dim).lineLimit(big ? 3 : 1)
            }
            .padding(.vertical, 1)
            .accessibilityElement(children: .combine)
        }
        .navigationLinkIndicatorVisibility(.hidden)
        .listRowBackground(Color.cell)
        .swipeActions(edge: .leading) {
            Button(note.starred ? "Unpin" : "Pin", systemImage: note.starred ? "pin.slash" : "pin") { library.star(note, !note.starred) }.tint(.star)
        }
        .swipeActions(edge: .trailing) {
            // Not destructive-role: that one takes the row away before the question is answered.
            Button("Archive", systemImage: "archivebox") { archiving = note.slug }.tint(.problem)
        }
        .confirmationDialog("Archive “\(note.title)”?", isPresented: Binding(get: { archiving == note.slug }, set: { if !$0 { archiving = nil } }), titleVisibility: .visible) {
            Button("Archive", role: .destructive) { library.archive(note) }
        } message: { Text("You can restore it from Notes on your Mac.") }
    }

    @ViewBuilder private var empty: some View {
        if !query.isEmpty { ContentUnavailableView.search(text: query) } else if library.notes.value != nil {
            ContentUnavailableView("No notes yet", systemImage: "note.text", description: Text("Write one here, or save one from a chat or a report."))
        } else if let hint = library.hint(nil, library.notes.problem) {
            ContentUnavailableView(hint, systemImage: "wifi.slash", description: Text(library.notes.problem ?? "Your notes show up once your Mac answers."))
        } else { ProgressView() }
    }
}
