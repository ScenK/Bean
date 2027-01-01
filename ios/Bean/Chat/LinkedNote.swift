import BeanLink
import SwiftUI

/// The note this chat is about.
struct NoteChip: View {
    let shell: Shell
    let chat: UUID
    let slug: String
    let cards: CardActs
    let open: (String) -> Void
    let unlink: () -> Void
    @Environment(\.dynamicTypeSize) private var size

    /// `saved` = a card may have changed it.
    private struct Asked: Equatable { let slug: String, isLive: Bool, saved: Int }
    private var title: String { cards.linked?.slug == slug ? cards.linked!.title : slug }

    var body: some View {
        let isLive = shell.isCurrent(chat)
        HStack(spacing: 8) {
            Button { open(slug) } label: {
                Label { Text(verbatim: title).lineLimit(size.isAccessibilitySize ? 4 : 2).foregroundStyle(Color.ink) } icon: { Image(systemName: "note.text").foregroundStyle(Color.dim) }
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
    }
}

/// The note a new chat will be about, once something is said in it.
struct NoteToBe: View {
    let talk: Talk
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        if let note = talk.note {
            HStack(spacing: 8) {
                Label { Text(verbatim: note.title).lineLimit(size.isAccessibilitySize ? 4 : 2).foregroundStyle(Color.ink) } icon: { Image(systemName: "note.text").foregroundStyle(Color.dim) }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).accessibilityIdentifier("note-to-be")
                Button { talk.note = nil } label: { Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(.rect) }
                    .buttonStyle(.plain).foregroundStyle(talk.start == nil ? Color.accentInk : .dim).disabled(talk.start != nil).accessibilityLabel("Unlink the note")
            }
            .font(.footnote).padding(.leading, 12).background(Color.cell, in: .rect(cornerRadius: 12)).accessibilityElement(children: .contain)
            .padding(.horizontal, 12).padding(.top, 8).frame(maxWidth: 784).frame(maxWidth: .infinity)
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
