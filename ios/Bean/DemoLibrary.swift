#if DEBUG
import Foundation

/// `-demo YES`: invented reports and notes in place of a Mac, for screenshots and the UI tests.
/// `-demoSave fail` refuses every save, `-demoSave stale` answers as if the note had changed elsewhere.
@MainActor
final class DemoLibrary {
    private var reports: [Report] = []
    private var notes: [NoteRow] = []

    init() {
        NoteBlock.check()
        let today = Calendar.current.startOfDay(for: .now)
        func iso(_ daysAgo: Int, _ hour: Double) -> String {
            // Never in the future, whatever the time of the run.
            min(today.addingTimeInterval(Double(-daysAgo) * 86_400 + hour * 3600), .now.addingTimeInterval((hour - 24) * 60)).formatted(.iso8601)
        }
        func report(_ sprout: String, _ topic: String, _ at: String, _ text: String, _ status: String = "ok", preview: String? = nil) {
            reports.append(Report(id: "\(sprout) \(at)", sprout: sprout, topic: topic, at: at, status: status, text: text, preview: preview ?? text))
        }
        report("Morning digest", "News", iso(0, 8), "Three things today: the design review moved to 14:00, two invoices are due, and it rains after 17:00.")
        report("Nightly build", "Code", iso(0, 6.5), """
        Two tests failed after the upgrade, both in checkout. The rest is green.

        ## What broke

        - `cart.test.ts` expects the old date format
        - `invoice.test.ts` times out on the first request

        ## What I’d do

        Update the date in the first test. The second one looks like a real slowdown, so I’d check it before the release.
        """, "attention", preview: "Two tests failed after the upgrade, both in checkout. The rest is green.")
        report("Dependency check", "Code", iso(0, 6), "4 updates are safe to take. One is a major version and changes the date format.")
        report("Price watch", "Money", iso(1, 21.2), "The headphones dropped to 249, the lowest in 90 days.")
        report("Watering plan", "Home", iso(1, 18), "No rain until Friday, so water the tomatoes tonight.")
        for hour in [17.2, 13.2, 9.2] { report("Price watch", "Money", iso(1, hour), "The headphones are at 279, no change.") }
        report("Nightly build", "Code", iso(1, 6.5), "All green, 412 tests")
        report("Backup check", "Home", iso(3, 2), "The backup disk was not connected.", "failed")
        report("支付流程周报", "Code", iso(4, 9), "本周合并了三个改动，退款流程已经单独拆出来。")

        func note(_ title: String, _ updated: String, _ body: String, _ preview: String, project: String? = nil, starred: Bool = false) {
            notes.append(NoteRow(slug: UUID().uuidString, title: title, preview: preview, body: body, version: 1, updated: updated, project: project,
                                 starred: starred, open: body.components(separatedBy: "- [ ]").count - 1))
        }
        note("Trip to the coast", iso(0, 9.3), """
        Four days, leaving on the 14th. The early train connects with the ferry, the later one does not.

        ## To do

        - [ ] Book the ferry before Thursday
        - [ ] Ask about parking
        - [ ] Find a place with a kitchen
        - [x] Check the train times

        ## Places

        - The lighthouse walk, two hours
        - Fish market, mornings only
        - Rainy day: the map museum
        """, "Four days, leaving on the 14th.", starred: true)
        note("Things to ask Bean", iso(3, 10), "Compare the two phone plans", "Compare the two phone plans", starred: true)
        note("Login test: stale cookie", iso(0, 9.7), "The old session cookie is still there after the redirect.", "The old session cookie is still there", project: "my-app")
        note("Release checklist", iso(1, 15), "Freeze on Wednesday, ship on Friday\n\n- [ ] Changelog\n- [ ] Tag", "Freeze on Wednesday, ship on Friday", project: "my-app")
        note("支付流程的想法", iso(4, 9), "先把退款单独拆出来", "先把退款单独拆出来", project: "my-app")
        note("Books to read", iso(5, 9), "Two from the train article", "Two from the train article")
        note("Tomato varieties", iso(16, 9), "The small yellow ones did best", "The small yellow ones did best")
    }

    func answer<T: Decodable>(_ name: String, _ args: [String: Any]) async throws -> T {
        try await Task.sleep(for: .milliseconds(150))
        if let value = try answer(name, args) as? T { return value }
        return try JSONDecoder().decode(T.self, from: Data("null".utf8))
    }

    private func answer(_ name: String, _ args: [String: Any]) throws -> Any? {
        let at = notes.firstIndex { $0.slug == args["slug"] as? String }
        switch name {
        case "reports":
            let sorted = reports.sorted { $0.at.date > $1.at.date }
            return Reports(topics: sorted.reduce(into: []) { if !$0.contains($1.topic) { $0.append($1.topic) } }, reports: sorted)
        case "listNotes": return notes.sorted { $0.updated.date > $1.updated.date }
        case "starNote": if let at { notes[at].starred = args["on"] as? Bool ?? false }
        case "archiveNote": if let at { notes.remove(at: at) }
        case "saveNote":
            let (title, body) = (args["title"] as? String ?? "", args["body"] as? String ?? "")
            switch UserDefaults.standard.string(forKey: "demoSave") {
            case "fail": throw Shell.PageError(errorDescription: "Not connected to my-mac — reconnecting.")
            case "stale" where at != nil: return SaveNoteResult(kind: "stale", why: "This note was changed somewhere else since you opened it.")
            default: break
            }
            let old = at.map { notes.remove(at: $0) }
            let row = NoteRow(slug: old?.slug ?? UUID().uuidString, title: title, preview: String(body.prefix { $0 != "\n" }), body: body, version: (old?.version ?? 0) + 1,
                              updated: Date.now.formatted(.iso8601), project: old?.project, starred: old?.starred ?? false, open: body.components(separatedBy: "- [ ]").count - 1)
            notes.append(row)
            return SaveNoteResult(kind: "saved", slug: row.slug, version: row.version)
        default: break
        }
        return nil
    }
}
#endif
