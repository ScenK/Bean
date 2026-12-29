import Foundation
import Observation
import SwiftUI

/// One list from the Mac: the last answer stays, on screen and on disk, until a newer one arrives.
@MainActor @Observable
final class Shelf<Value: Codable & Sendable> {
    private struct Saved: Codable { var at: Date; var value: Value }
    private(set) var value: Value?
    private(set) var at: Date?
    private(set) var problem: String?
    @ObservationIgnored private let file: URL?
    /// Only the latest load may answer, so a slow old list never undoes a newer change.
    @ObservationIgnored private var latest = 0

    init(file: URL?) { self.file = file }

    func open() {
        guard value == nil, let file, let data = try? Data(contentsOf: file), let saved = try? JSONDecoder().decode(Saved.self, from: data) else { return }
        value = saved.value
        at = saved.at
    }

    func load(_ ask: () async throws -> Value) async {
        latest += 1
        let mine = latest
        do {
            let fresh = try await ask()
            guard mine == latest else { return }
            let saved = Saved(at: .now, value: fresh)
            value = fresh
            at = saved.at
            problem = nil
            guard let file else { return }
            Task.detached(priority: .utility) { try? JSONEncoder().encode(saved).write(to: file, options: [.atomic, .completeFileProtection]) }
        } catch {
            if mine == latest { problem = error.localizedDescription }
        }
    }

    /// Shows a change before the Mac has it.
    func change(_ edit: (inout Value) -> Void) {
        latest += 1
        if value != nil { edit(&value!) }
    }
}

/// What the Sprouts and Notes tabs read, kept per Mac, and which reports were read on this phone.
@MainActor @Observable
final class Library {
    let shell: Shell
    let reports: Shelf<Reports>
    let notes: Shelf<[NoteRow]>
    /// nil until this Mac's reports were seen once.
    private var marks: Set<String>?
    var read: Set<String> { marks ?? [] }
    /// Away for longer than a blink; set by `KeepsFresh`.
    fileprivate(set) var offline = false
    var failure: String?
    @ObservationIgnored private let mac: String
    @ObservationIgnored private let folder: URL
    #if DEBUG
    @ObservationIgnored let demo = UserDefaults.standard.bool(forKey: "demo") ? DemoLibrary() : nil
    #endif

    init(shell: Shell) {
        self.shell = shell
        mac = shell.macId?.uuidString ?? ""
        folder = URL.cachesDirectory.appending(path: "library").appending(path: mac)
        var files: URL? = folder
        #if DEBUG
        if demo != nil { files = nil }
        #endif
        reports = Shelf(file: files?.appending(path: "reports.json"))
        notes = Shelf(file: files?.appending(path: "notes.json"))
    }

    private static func fileName(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" }

    func open() {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        reports.open()
        notes.open()
        marks = UserDefaults.standard.stringArray(forKey: "read.\(mac)").map(Set.init)
    }

    func ask<T: Decodable>(_ name: String, _ args: [String: Any] = [:]) async throws -> T {
        #if DEBUG
        if let demo { return try await demo.answer(name, args) }
        #endif
        return try await shell.ask(name, args)
    }

    var attached: Bool {
        #if DEBUG
        if demo != nil { return true }
        #endif
        return shell.state == "attached"
    }

    /// Why a list may be old, once it matters.
    func hint(_ at: Date?, _ problem: String?) -> String? {
        guard offline || problem != nil else { return nil }
        let why = attached ? "Couldn't refresh" : ["connecting", "reconnecting"].contains(shell.state) ? "Not connected" : shell.stateText
        return at.map { "\(why) · updated \($0.dayAndClock(inSentence: true))" } ?? why
    }

    // MARK: Reports

    var unread: [Report] { marks == nil ? [] : (reports.value?.reports ?? []).filter { !read.contains($0.id) } }

    func loadReports() async {
        await reports.load { try await ask("reports") }
        guard let all = reports.value?.reports, reports.problem == nil else { return }
        if marks == nil {
            save(marks: Set(all.filter { $0.at.date < .now.addingTimeInterval(-86_400) }.map(\.id)))
        } else if read.count > all.count + 1_000 {
            save(marks: read.intersection(all.map(\.id))) // bounded, yet a sprout that is briefly unreadable doesn't come back as new
        }
    }

    func mark(_ ids: some Sequence<String>, read now: Bool) {
        save(marks: now ? read.union(ids) : read.subtracting(ids))
        if now { let read = read; AppDelegate.clear { $0.kind == .report && $0.id.map(read.contains) == true } }
    }

    private func save(marks now: Set<String>) {
        marks = now
        #if DEBUG
        if demo != nil { return }
        #endif
        UserDefaults.standard.set(Array(now), forKey: "read.\(mac)")
    }

    // MARK: Notes

    func loadNotes() async { await notes.load { try await ask("listNotes") } }

    func star(_ note: NoteRow, _ on: Bool) {
        write("starNote", ["slug": note.slug, "on": on]) { notes in
            if let i = notes.firstIndex(where: { $0.slug == note.slug }) { notes[i].starred = on }
        }
    }

    func archive(_ note: NoteRow) {
        write("archiveNote", ["slug": note.slug]) { $0.removeAll { $0.slug == note.slug } }
    }

    private struct Done: Decodable { init(from _: Decoder) {} }
    private func write(_ name: String, _ args: [String: Any], _ edit: (inout [NoteRow]) -> Void) {
        let before = notes.value
        withAnimation { notes.change(edit) }
        Task {
            do { let _: Done = try await ask(name, args) } catch {
                failure = error.localizedDescription
                if let before { withAnimation { notes.change { $0 = before } } }
            }
            await loadNotes()
        }
    }

    func save(slug: String? = nil, version: Int? = nil, title: String, body: String) async throws -> SaveNoteResult {
        var args: [String: Any] = ["title": title, "body": body]
        if let slug, let version { args["slug"] = slug; args["version"] = version }
        let result: SaveNoteResult = try await ask("saveNote", args)
        Task { await loadNotes() }
        return result
    }

    // MARK: Unsaved text, kept in case iOS ends the app while it is away

    struct Draft: Codable, Hashable { var title = ""; var body = ""; var version: Int? }
    private func draftFile(_ slug: String?) -> URL { folder.appending(path: "draft-\(Self.fileName(slug ?? "")).json") }
    func draft(_ slug: String?) -> Draft? { (try? Data(contentsOf: draftFile(slug))).flatMap { try? JSONDecoder().decode(Draft.self, from: $0) } }
    func keep(_ draft: Draft?, _ slug: String?) {
        guard let draft else { try? FileManager.default.removeItem(at: draftFile(slug)); return }
        try? JSONEncoder().encode(draft).write(to: draftFile(slug), options: [.atomic, .completeFileProtection])
    }
}

/// Loads both lists on every attach and every return to the app.
struct KeepsFresh: ViewModifier {
    @Bindable var library: Library
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .onChange(of: ObjectIdentifier(library), initial: true) { library.open() }
            .onChange(of: library.shell.attaches, initial: true) { refresh() }
            .onChange(of: phase) { _, now in if now == .active { refresh() } }
            .onChange(of: library.shell.news) { refresh() }
            .task(id: library.attached) {
                if library.attached { library.offline = false } else if (try? await Task.sleep(for: .seconds(3))) != nil { library.offline = true }
            }
            .alert("That didn't work", isPresented: Binding(get: { library.failure != nil }, set: { if !$0 { library.failure = nil } })) {} message: {
                Text(library.failure ?? "")
            }
    }

    private func refresh() {
        guard library.attached else { return }
        Task { await library.loadReports() }
        Task { await library.loadNotes() }
    }
}

/// The quiet line over a list that may be old.
struct StaleHint: View {
    let text: String?
    var body: some View {
        if let text {
            Text(text).font(.footnote).foregroundStyle(Color.dim).frame(maxWidth: .infinity)
                .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
        }
    }
}

// MARK: Times

extension String {
    @MainActor private static var dates: [String: Date] = [:]
    /// An ISO time from the page, parsed once: lists read it on every draw.
    @MainActor var date: Date {
        if let known = Self.dates[self] { return known }
        let date = (try? Date(self, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true))) ?? (try? Date(self, strategy: .iso8601)) ?? .distantPast
        Self.dates[self] = date
        return date
    }
}

extension Date {
    var clock: String { formatted(date: .omitted, time: .shortened) }
    private var lastWeek: Bool { self > Calendar.current.startOfDay(for: .now).addingTimeInterval(-6 * 86_400) && self < .now }
    /// "Today", "Yesterday", "Monday", "12 December".
    var day: String {
        if Calendar.current.isDateInToday(self) { return "Today" }
        if Calendar.current.isDateInYesterday(self) { return "Yesterday" }
        return formatted(lastWeek ? .dateTime.weekday(.wide) : .dateTime.day().month(.wide))
    }
    func dayAndClock(inSentence: Bool = false) -> String {
        let near = Calendar.current.isDateInToday(self) || Calendar.current.isDateInYesterday(self)
        let day = near || lastWeek ? day : formatted(.dateTime.day().month(.abbreviated))
        return "\(near && inSentence ? day.lowercased() : day) \(clock)"
    }
    /// A list row's: the time today, then "Yesterday", "Mon", "12 Dec".
    var brief: String {
        if Calendar.current.isDateInToday(self) { return clock }
        if Calendar.current.isDateInYesterday(self) { return "Yesterday" }
        return formatted(lastWeek ? .dateTime.weekday(.abbreviated) : .dateTime.day().month(.abbreviated))
    }
}
