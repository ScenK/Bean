import BeanLink
import PhotosUI
import SwiftUI

/// Where a note is written, in Markdown.
struct NoteEditor: View {
    let shell: Shell
    let desk: Desk
    @Bindable var edit: NoteEdit
    let saved: (String) -> Void
    @State private var isPicking = false
    @State private var picked: [PhotosPickerItem] = []
    @State private var isLeaving = false
    @State private var unread = false

    private var isLive: Bool { shell.state == .live }

    var body: some View {
        NavigationStack {
            Page {
                field("Title", $edit.title)
                field("Text", $edit.body)
                if unread { Text(Photos.problem).font(.footnote).foregroundStyle(Color.problem) }
                if !edit.unsent.isEmpty {
                    Button {
                        let photos = edit.unsent
                        edit.unsent = []
                        for photo in photos { Task { await desk.add(photo, to: edit) } }
                    } label: { Text("Image not added · Try again").font(.footnote.bold()).frame(minHeight: 44).contentShape(.rect) }
                        .buttonStyle(.plain).foregroundStyle(isLive ? Color.problem : .dim).disabled(!isLive).accessibilityIdentifier("image-again")
                }
                if let problem = edit.problem { Text(verbatim: problem).font(.footnote).foregroundStyle(Color.problem).accessibilityIdentifier("note-problem") }
                if let why = isLive ? edit.blocked : "Not connected to \(shell.store.selected?.name ?? "your Mac"). What you write stays here until you close it." {
                    Text(verbatim: why).font(.footnote).foregroundStyle(Color.dim)
                }
                LinkButton(title: "Add Image") { isPicking = true }.disabled(!isLive || edit.isSaving)
                Button(edit.isSaving ? "Saving…" : "Save", action: save).buttonStyle(FilledButton(fill: .accentInk, text: .onAccent))
                    .disabled(!isLive || edit.isSaving || edit.blocked != nil).keyboardShortcut("s").accessibilityIdentifier("save-note")
            }
            .foregroundStyle(Color.ink).background(Color.ground)
            .navigationTitle(edit.slug == nil ? "New Note" : "Edit Note").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close) { if edit.isChanged { isLeaving = true } else { desk.editing = nil } } } }
        }
        .tint(.accentInk)
        .interactiveDismissDisabled(edit.isChanged || edit.isSaving)
        .photosPicker(isPresented: $isPicking, selection: $picked, maxSelectionCount: Photos.most, matching: .images)
        .onChange(of: picked) {
            let items = picked
            guard !items.isEmpty else { return }
            (picked, unread) = ([], false)
            for item in items {
                edit.adding += 1
                Task {
                    defer { edit.adding -= 1 }
                    guard let data = try? await item.loadTransferable(type: Data.self), let photo = await Photos.prepare(data) else { return unread = true }
                    await desk.add(photo, to: edit)
                }
            }
        }
        .alert("Discard what you wrote?", isPresented: $isLeaving) {
            Button("Discard", role: .destructive) { desk.editing = nil }
            Button("Keep Editing", role: .cancel) {}
        }
        .sheet(isPresented: Binding { edit.conflict != nil } set: { if !$0 { edit.conflict = nil } }) {
            if let conflict = edit.conflict { ConflictSheet(shell: shell, conflict: conflict, now: edit.slug.flatMap(desk.note), edit: edit, save: save) }
        }
    }

    private func save() { Task { if let slug = await desk.save(edit) { saved(slug) } } }

    private func field(_ name: String, _ text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(name).font(.footnote).foregroundStyle(Color.dim).accessibilityHidden(true)
            TextField(name, text: text, axis: .vertical)
                .padding(12).frame(minHeight: 44).background(Color.cell, in: .rect(cornerRadius: 12)).disabled(edit.isSaving)
                .accessibilityLabel(name).accessibilityIdentifier("note-\(name.lowercased())")
        }
    }
}

/// The note isn't what it was when the person began to write: both are here, and they decide.
private struct ConflictSheet: View {
    let shell: Shell
    let conflict: NoteConflict
    /// As the core has it.
    let now: Note?
    let edit: NoteEdit
    let save: () -> Void

    var body: some View {
        NavigationStack {
            Page {
                Text(conflict.words).font(.headline).accessibilityIdentifier("note-conflict")
                Text("What you wrote is still in the editor. Save it as a new note to keep both.")
                Button("Save as new") {
                    edit.asNew()
                    save()
                }
                .buttonStyle(FilledButton(fill: .accentInk, text: .onAccent)).disabled(shell.state != .live).accessibilityIdentifier("save-as-new")
                if conflict == .changed, let now {
                    LinkButton(title: "Discard mine and edit the latest") { edit.take(now) }
                    Text("The latest").font(.footnote.bold()).foregroundStyle(Color.dim).accessibilityAddTraits(.isHeader)
                    Text(verbatim: now.title).font(.title3.bold())
                    Text(verbatim: now.body).textSelection(.enabled)
                }
            }
            .foregroundStyle(Color.ink).background(Color.ground)
            .navigationTitle("Not saved").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close) { edit.conflict = nil } } }
        }
        .tint(.accentInk)
    }
}
