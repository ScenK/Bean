import BeanLink
import SwiftUI

/// The note this chat is about. Until the Notes tab (#2008) it is only read here.
struct NoteChip: View {
    let shell: Shell
    let chat: UUID
    let slug: String
    let cards: CardActs
    let unlink: () -> Void
    @State private var isOpen = false

    /// `saved` = a card may have changed it.
    private struct Asked: Equatable { let slug: String, isLive: Bool, saved: Int }
    private var title: String { cards.linked?.slug == slug ? cards.linked!.title : slug }

    var body: some View {
        let isLive = shell.isCurrent(chat)
        HStack(spacing: 8) {
            Button { isOpen = true } label: {
                Label { Text(verbatim: title).lineLimit(2).foregroundStyle(Color.ink) } icon: { Image(systemName: "note.text").foregroundStyle(Color.dim) }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
            }
            .buttonStyle(.plain).accessibilityHint("The note of this chat").accessibilityIdentifier("note-chip")
            Button(action: unlink) { Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(.rect) }
                .buttonStyle(.plain).foregroundStyle(isLive ? Color.accentInk : .dim).disabled(!isLive).accessibilityLabel("Unlink the note").accessibilityIdentifier("unlink-note")
        }
        .font(.footnote).padding(.leading, 12).background(Color.cell, in: .rect(cornerRadius: 12)).accessibilityElement(children: .contain)
        .padding(.horizontal, 12).padding(.top, 8).frame(maxWidth: 784).frame(maxWidth: .infinity)
        .task(id: Asked(slug: slug, isLive: isLive, saved: shell.view(of: chat)?.rows.count { $0.kind == "note" && $0.text("state") == "saved" } ?? 0)) {
            if isLive, let notes = try? await shell.notes() { cards.linked = notes.first { $0.slug == slug } }
        }
        .sheet(isPresented: $isOpen) { NoteScreen(shell: shell, slug: slug) { isOpen = false } }
    }
}

private struct NoteScreen: View {
    let shell: Shell
    let slug: String
    let done: () -> Void
    @State private var note: Note?
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            Page {
                if let note {
                    Text(verbatim: note.title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
                    Text(verbatim: "Version \(note.version)\(note.archivedAt == nil ? "" : " · archived")").font(.footnote).foregroundStyle(Color.dim)
                    MarkdownText(note.body)
                } else if let problem { Text(verbatim: problem).foregroundStyle(Color.problem) } else { ProgressView().accessibilityLabel("Opening the note") }
            }
            .foregroundStyle(Color.ink).background(Color.ground)
            .modifier(Links(mac: shell.store.selected?.name ?? "your Mac"))
            .navigationTitle("Note").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close, action: done) } }
        }
        .tint(.accentInk)
        .task {
            do {
                note = try await shell.notes().first { $0.slug == slug }
                if note == nil { problem = "This note isn't there any more." }
            } catch { problem = shell.words(error) }
        }
    }
}

/// Every note, for one to be linked.
struct NotePicker: View {
    let shell: Shell
    let pick: (String) -> Void
    let done: () -> Void
    @State private var notes: [Note]?
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            List {
                if let problem { Text(verbatim: problem).foregroundStyle(Color.problem) }
                else if notes?.isEmpty == true { Text("No notes yet.") }
                else if notes == nil { Text("Getting the notes…") }
                ForEach(notes ?? [], id: \.slug) { note in
                    Button { pick(note.slug) } label: { Text(verbatim: note.title).foregroundStyle(Color.ink).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect) }
                        .buttonStyle(.plain).accessibilityIdentifier("note-\(note.slug)")
                }
                .listRowBackground(Color.cell)
            }
            .scrollContentBackground(.hidden).background(Color.ground).foregroundStyle(Color.ink)
            .navigationTitle("Link a note").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close, action: done) } }
        }
        .tint(.accentInk)
        .task { do { notes = try await shell.notes().filter { $0.archivedAt == nil } } catch { problem = shell.words(error) } }
    }
}
