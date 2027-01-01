import BeanLink
import UIKit

/// One Mac's Sprouts and Notes: what this device kept of them at once, and the core's as it comes. The core tells of no change in either, so the page that
/// shows them asks.
@Observable
final class Desk {
    let mac: UUID
    private weak let shell: Shell?
    private let library: Library

    /// nil = neither kept nor heard of. Only in memory are the archived ones among them.
    private(set) var notes: [Note]?
    private(set) var notesProblem: String?
    private(set) var isAskingNotes = false
    private(set) var sprouts: Sprouts?
    private(set) var sproutsProblem: String?
    /// The note that is being written. Here, so that it outlives a look at another Mac.
    var editing: NoteEdit?

    /// One more with each time the notes are asked for and each change made here: an answer from before that is old.
    @ObservationIgnored private var asked = 0
    /// Pictures come one after the other.
    @ObservationIgnored private var imaging: Task<Void, Never>?

    init(mac: UUID, shell: Shell, library: Library) {
        (self.mac, self.shell, self.library) = (mac, shell, library)
    }

    /// Never another Mac, which may be the selected one by now.
    private func ask<Answer: Sendable>(_ question: (any Wire) async throws -> Answer) async throws -> Answer {
        guard let shell, shell.store.selected?.id == mac else { throw LinkEnd(.closed) }
        return try await shell.ask(question)
    }

    /// What was kept, unless the core was heard already. Not while the device is locked: then the next time.
    func read() async {
        if notes == nil, let kept = try? await library.notes(), notes == nil { notes = kept }
        if sprouts == nil, let kept = try? await library.sprouts(), sprouts == nil { sprouts = kept }
    }

    // MARK: notes

    var live: [Note] { (notes ?? []).filter { $0.archivedAt == nil } }
    func note(_ slug: String) -> Note? { notes?.first { $0.slug == slug } }

    func askNotes() async {
        asked += 1
        let mine = asked
        isAskingNotes = true
        defer { if mine == asked { isAskingNotes = false } }
        do {
            let all = try await ask { try await $0.listNotes(includeArchived: true) }
            guard mine == asked else { return }
            (notes, notesProblem) = (all, nil)
            await keep()
        } catch { if mine == asked, !(error is LinkEnd), !(error is CancellationError) { notesProblem = error.localizedDescription } }
    }

    /// The thumbnails of a note that is archived or gone go with it.
    private func keep() async { try? await library.save(notes: live) }

    /// The core has taken a change: shown at once, and asked about after.
    private func changed(_ slug: String, _ how: (inout Note) -> Void) async {
        asked += 1
        if let at = notes?.firstIndex(where: { $0.slug == slug }) { how(&notes![at]) }
        await keep()
        Task { await askNotes() }
    }

    func star(_ note: Note) async throws {
        try await ask { try await $0.starNote(slug: note.slug, !note.starred) }
        await changed(note.slug) { $0.starred = !note.starred }
    }

    func archive(_ note: Note) async throws {
        try await ask { try await $0.archiveNote(slug: note.slug) }
        await changed(note.slug) { $0.archivedAt = Date.now.formatted(.iso8601) }
    }

    /// Returns its slug.
    @discardableResult
    private func save(_ draft: NoteDraft) async throws -> String {
        let slug = try await ask { try await $0.saveNote(draft) }
        if let was = draft.expectedVersion {
            await changed(slug) { ($0.title, $0.body, $0.version) = (draft.title.trimmingCharacters(in: .whitespacesAndNewlines), draft.body, was + 1) }
        } else { await askNotes() }
        return slug
    }

    /// Ticks an item of a checklist, or takes the tick off.
    func tick(_ line: Int, of note: Note) async throws {
        guard let body = NoteBlock.ticked(note.body, line: line) else { return }
        do { try await save(NoteDraft(title: note.title, body: body, project: note.project, slug: note.slug, expectedVersion: note.version, source: note.source)) } catch {
            guard let conflict = NoteConflict(error) else { throw error }
            await askNotes()
            throw Shell.Refused(why: conflict == .changed ? "This note changed meanwhile. It shows the latest now: try again." : conflict.words)
        }
    }

    /// Saves what is written. nil = it isn't saved, and `edit` says why, with everything still in it.
    func save(_ edit: NoteEdit) async -> String? {
        guard !edit.isSaving, edit.blocked == nil else { return nil }
        (edit.isSaving, edit.problem, edit.conflict) = (true, nil, nil)
        defer { edit.isSaving = false }
        do {
            let slug = try await save(edit.draft)
            if editing === edit { editing = nil }
            return slug
        } catch {
            if let slug = edit.slug, let conflict = NoteConflict(error) {
                await askNotes()
                // It was this very save, whose answer was lost the first time.
                if conflict == .changed, let now = note(slug), (now.title, now.body) == (edit.draft.title.trimmingCharacters(in: .whitespacesAndNewlines), edit.body) {
                    if editing === edit { editing = nil }
                    return slug
                }
                edit.conflict = conflict
            } else if error is LinkEnd {
                edit.problem = edit.slug == nil ? "The connection was lost. This may have been saved: look in Notes before you save it again." : "The connection was lost. Save it again once it's back."
            } else { edit.problem = error.localizedDescription }
            return nil
        }
    }

    /// Puts a picture into the note that is being written. One that doesn't go up waits in `edit.unsent`; the words are never touched.
    func add(_ photo: Photo, to edit: NoteEdit) async {
        edit.adding += 1
        defer { edit.adding -= 1 }
        do {
            let id = try await ask { try await $0.saveNoteImage(photo.image.data) }
            edit.body = NoteBlock.adding(image: id, to: edit.body)
        } catch { edit.unsent.append(photo) }
    }

    // MARK: the pictures of a note

    enum Picture: Equatable { case loading, shown(UIImage), tapToLoad, offline, unavailable, failed(String) }

    /// `tapped` = also in Low Data Mode.
    func picture(_ id: String, of slug: String, tapped: Bool, isConstrained: @escaping @MainActor () async -> Bool = { await LowData.shared.isOn() }) async -> Picture {
        if let kept = try? await library.thumbnail(id, ofNote: slug), let image = UIImage(data: kept) { return .shown(image) }
        let before = imaging
        let mine = Task { () -> Picture in
            await before?.value
            if Task.isCancelled { return .loading }
            if !tapped, await isConstrained() { return .tapToLoad }
            return await fetch(id, of: slug)
        }
        imaging = Task { _ = await mine.value }
        return await withTaskCancellationHandler { await mine.value } onCancel: { mine.cancel() }
    }

    private func fetch(_ id: String, of slug: String) async -> Picture {
        do {
            guard let url = try await ask({ try await $0.noteImage(id: id) }), let small = await AgentImages.thumbnail(url, most: Photos.mostBytes), let image = UIImage(data: small) else { return .unavailable }
            if let note = note(slug), note.archivedAt == nil { try? await library.save(thumbnail: small, id, ofNote: slug) }
            return .shown(image)
        } catch { return error is LinkEnd ? .offline : error is CancellationError ? .loading : .failed(error.localizedDescription) }
    }

    // MARK: sprouts

    /// False = the core didn't answer.
    @discardableResult
    func askSprouts() async -> Bool {
        do {
            let got = try await ask { wire in Sprouts(list: try await wire.routinesList(), states: try await wire.routinesState()) }
            sproutsProblem = nil
            guard got != sprouts else { return true }
            sprouts = got
            try? await library.save(got)
            return true
        } catch {
            if !(error is LinkEnd), !(error is CancellationError) { sproutsProblem = error.localizedDescription }
            return false
        }
    }

    /// Returns once the core let it in.
    func run(_ sprout: String) async throws {
        let answer = try await ask { try await $0.routinesRunNow(sprout, force: false) }
        await askSprouts()
        if !answer.started { throw Shell.Refused(why: answer.reason ?? "It couldn't start.") }
    }

    func stop(_ sprout: String) async throws {
        try await ask { try await $0.routineStop(sprout, run: nil) }
        await askSprouts()
    }

    func attempts(of run: String) async throws -> [StepAttempt] { try await ask { try await $0.routinesAttempts(runId: run) } }
}

extension Library {
    /// All that are there and not archived.
    func save(notes: [Note]) throws {
        forgetNotes(except: Set(notes.map(\.slug)))
        try save(JSONEncoder().encode(notes), on: .notes)
    }
    func notes() throws -> [Note]? { try data(on: .notes).flatMap { try? JSONDecoder().decode([Note].self, from: $0) } }

    func save(_ sprouts: Sprouts) throws { try save(JSONEncoder().encode(sprouts), on: .sprouts) }
    func sprouts() throws -> Sprouts? { try data(on: .sprouts).flatMap { try? JSONDecoder().decode(Sprouts.self, from: $0) } }
}
