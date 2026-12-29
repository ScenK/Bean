import SwiftUI

/// A note as plain markdown. The text leaves the screen only once it is saved or thrown away on purpose.
struct NoteEditor: View {
    struct Saved { var slug: String; var version: Int; var title: String; var body: String }
    let library: Library
    /// nil = a new note.
    let slug: String?
    let start: Library.Draft
    let done: (Saved) -> Void
    @State private var draft = Library.Draft()
    @State private var saving = false
    @State private var problem: String?
    /// Set when the note moved on elsewhere: only a copy can be saved.
    @State private var stale: String?
    @State private var discarding = false
    @FocusState private var focus: Field?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase

    private enum Field { case title, body }
    private var dirty: Bool { draft.title != start.title || draft.body != start.body }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 8) {
                if let problem {
                    Label(problem, systemImage: "exclamationmark.circle").font(.footnote).foregroundStyle(Color.problem).padding(.horizontal, 20)
                }
                TextField("Title", text: $draft.title, axis: .vertical).font(.title2.bold()).lineLimit(1...3).padding(.horizontal, 20)
                    .focused($focus, equals: .title).submitLabel(.next)
                    // A vertical field takes Return as text.
                    .onChange(of: draft.title) { _, now in
                        if now.contains(where: \.isNewline) { draft.title = now.filter { !$0.isNewline }; focus = .body }
                    }
                TextEditor(text: $draft.body).font(.body).scrollContentBackground(.hidden).padding(.horizontal, 15)
                    .focused($focus, equals: .body).accessibilityLabel("Note text")
            }
            .padding(.top, 8).foregroundStyle(Color.ink).background(Color.surface)
            .disabled(saving)
            .navigationTitle(slug == nil ? "New note" : "Edit note").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { if dirty { discarding = true } else { dismiss() } }.disabled(saving)
                        .confirmationDialog("Discard your changes?", isPresented: $discarding, titleVisibility: .visible) {
                            Button("Discard", role: .destructive) { library.keep(nil, slug); dismiss() }
                            Button("Keep editing", role: .cancel) {}
                        }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView().accessibilityLabel("Saving") } else {
                        Button("Save") { save(slug) }.disabled(!dirty || draft.title.allSatisfy(\.isWhitespace))
                    }
                }
            }
            .alert("This note moved on", isPresented: Binding(get: { stale != nil }, set: { if !$0 { stale = nil } }), presenting: stale) { _ in
                Button("Save as a new note") { save(nil) }
                Button("Keep editing", role: .cancel) {}
            } message: { Text("\($0) Your text is still here.") }
        }
        .interactiveDismissDisabled(dirty || saving)
        .onAppear {
            draft = library.draft(slug) ?? start
            focus = slug == nil ? .title : .body
        }
        .onChange(of: phase) { _, now in if now != .active, dirty { library.keep(draft, slug) } }
    }

    private func save(_ target: String?) {
        saving = true
        problem = nil
        Task {
            defer { saving = false }
            do {
                let result = try await library.save(slug: target, version: draft.version, title: draft.title, body: draft.body)
                guard let saved = result.slug, let version = result.version else { stale = result.why; return }
                library.keep(nil, slug)
                done(Saved(slug: saved, version: version, title: draft.title.trimmingCharacters(in: .whitespacesAndNewlines), body: draft.body))
                dismiss()
            } catch {
                problem = "Not saved: \(error.localizedDescription)"
                library.keep(draft, slug)
                AccessibilityNotification.Announcement(problem ?? "").post()
            }
        }
    }
}
