import BeanLink
import Foundation

/// The core's sprouts and where each stands, by its name. Pure; by the rules of the desktop's RoutinesPanel.tsx: change both sides together.
nonisolated struct Sprouts: Codable, Equatable, Sendable {
    var list: [Sprout]
    var states: [String: SproutState]

    struct Group: Identifiable, Equatable {
        let title: String, sprouts: [Sprout]
        var id: String { title }
    }

    /// What a run that ended has to tell.
    struct Report: Identifiable, Equatable {
        let run: SproutRun
        /// Runs of long ago have no id.
        var id: String { run.id ?? run.startedAt }
        /// What the core calls it in `activeReportId`, where it takes nothing but a UUID.
        var active: UUID? { run.id.flatMap(UUID.init) }
        var date: Date? { WireRow.date(run.finishedAt) }
        var status: String { run.stopped == true ? "Stopped" : ["ok": "Done", "needs-attention": "Needs attention"][run.status] ?? "Failed" }
        var isProblem: Bool { run.status != "ok" && run.stopped != true }

        /// As the desktop names the file it attaches to a chat (report-file.ts): by that form a chat knows that it was a report.
        func file(of sprout: String, in zone: TimeZone = .current) -> String {
            let started = WireRow.date(run.startedAt) ?? .now
            let time = started.formatted(Date.VerbatimFormatStyle(
                format: "\(year: .defaultDigits)-\(month: .twoDigits)-\(day: .twoDigits) \(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased))-\(minute: .twoDigits)",
                locale: Locale(identifier: "en_US_POSIX"), timeZone: zone, calendar: Calendar(identifier: .gregorian)))
            let name = sprout.replacing(/[<>:"\/\\|?*\p{Cc}\u{2028}\u{2029}]+/, with: "-")
            return "\(name) report \(time).md"
        }
    }

    enum Dot { case running, failed, on, waiting, demand, off }

    subscript(_ name: String) -> Sprout? { list.first { $0.name == name } }
    var isRunning: Bool { states.values.contains(where: \.running) }

    /// The automatic ones, those on demand, and the paused.
    func groups(_ query: String = "") -> [Group] {
        let found = list.filter { one in query.isEmpty || [one.name, one.description ?? ""].contains { $0.localizedCaseInsensitiveContains(query) } }
        func group(_ one: Sprout) -> String {
            if states[one.name]?.ended?.archived == true { return "Archived" }
            return one.enabled ? "Automatic" : one.watch != nil || one.triggered == true || states[one.name]?.ended != nil ? "Paused" : "On demand"
        }
        return ["Automatic", "On demand", "Paused", "Archived"].map { title in Group(title: title, sprouts: found.filter { group($0) == title }) }.filter { !$0.sprouts.isEmpty }
    }

    /// The files in the sprouts' folder that don't load.
    var unreadable: [SproutState.Unreadable] { states.values.compactMap(\.unreadable).sorted { $0.file < $1.file } }

    /// Newest first. Not those that had nothing to say: a run that ended quiet, unless it went wrong after that.
    func reports(of name: String) -> [Report] { (states[name]?.history ?? []).filter { $0.quiet == nil || $0.status != "ok" }.map(Report.init) }

    /// The run with this id, if it is still kept and has something to tell.
    func report(of run: UUID) -> (sprout: String, report: Report)? {
        list.lazy.compactMap { one in reports(of: one.name).first { $0.active == run }.map { (one.name, $0) } }.first
    }

    /// The one that is picked, or the newest.
    func shown(of name: String, picked: String?) -> Report? {
        let all = reports(of: name)
        return all.first { $0.id == picked } ?? all.first
    }

    func dot(_ one: Sprout) -> Dot {
        let state = states[one.name]
        if state?.running == true { return .running }
        if !one.enabled, one.watch != nil || one.triggered == true || state?.ended != nil { return .off }
        if one.watch != nil, state?.pollError != nil { return .failed }
        if one.enabled && state?.missed == true || state?.history.first.map({ $0.status != "ok" }) == true { return .failed }
        if one.enabled, state?.pausedUntil != nil || ["group", "blocked"].contains(state?.standing?.kind) { return .waiting }
        return one.enabled ? .on : .demand
    }

    func status(_ one: Sprout) -> String {
        let state = states[one.name]
        if state?.running == true { return (state?.runningCount ?? 0) > 1 ? "Running · \(state!.runningCount) runs" : "Running" }
        return state?.standing?.text ?? state?.ended?.text ?? (one.enabled ? "On" : one.watch != nil || one.triggered == true ? "Paused" : "On demand")
    }

    /// What is wrong with it, beside its last run.
    func problems(of name: String) -> [String] { (states[name]?.sinkProblems ?? []) + [states[name]?.pollError].compactMap { $0 } }
}
