import BeanLink
import Foundation

/// Why the core didn't take a change to a note, by its words: it has no code for it (note-store.ts, which a test of its own holds to them).
nonisolated enum NoteConflict: Equatable {
    case changed, archived, deleted

    init?(_ error: Error) {
        guard let said = (error as? Attachment.CallFailed)?.message else { return nil }
        if said.contains("changed since Bean read it") { self = .changed }
        else if said.contains(/note \S+ is archived/) { self = .archived }
        else if said.contains(/note \S+ does not exist/) { self = .deleted }
        else { return nil }
    }

    var words: String {
        switch self {
        case .changed: "This note was changed somewhere else while you were writing."
        case .archived: "This note was archived somewhere else."
        case .deleted: "This note was deleted somewhere else."
        }
    }
}

/// A note that is being written. In memory only.
@Observable
final class NoteEdit: Identifiable {
    /// nil = a new one.
    private(set) var slug: String?
    /// The one it is based on.
    private(set) var version: Int?
    private var project: String?
    private var source: String
    private var was: (title: String, body: String)
    var title: String
    var body: String
    var isSaving = false
    var problem: String?
    var conflict: NoteConflict?
    /// Pictures on their way, and those that didn't get there.
    var adding = 0
    var unsent: [Photo] = []

    init(_ note: Note? = nil) {
        (slug, version, project, source) = (note?.slug, note?.version, note?.project, note?.source ?? "manual")
        let was = (title: note?.title ?? "", body: note?.body ?? "")
        (self.was, title, body) = (was, was.title, was.body)
    }

    var draft: NoteDraft { NoteDraft(title: title, body: body, project: project, slug: slug, expectedVersion: version, source: source) }
    var isChanged: Bool { (title, body) != was || !unsent.isEmpty || adding > 0 }
    /// Why it can't be saved yet.
    var blocked: String? {
        if adding > 0 { return "Adding the image…" }
        return title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Give it a title first." : nil
    }

    /// What is written becomes a note of its own, beside the one it was for.
    func asNew() { (slug, version, source, conflict, problem) = (nil, nil, "manual", nil, nil) }
    /// What is written is given up for the note as it is now.
    func take(_ note: Note) {
        was = (note.title, note.body)
        (title, body, version, project, source, conflict, problem) = (note.title, note.body, note.version, note.project, note.source, nil, nil)
    }
}
