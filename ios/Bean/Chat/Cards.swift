import BeanLink
import SwiftUI

/// A card that waits for a yes or a no, or what became of it. Pure: the words and rules of the desktop's cards (NoteCard.tsx and those beside it).
nonisolated struct Card: Equatable, Identifiable {
    enum Kind: String, CaseIterable { case proposal, note, skill, send, todo, sprout, routine, coordination, delegate, offer }
    enum Press: Equatable { case confirm, asNew, queue, force }
    struct Action: Equatable { let title: String, press: Press }

    /// What is on it, from the top.
    enum Part: Equatable {
        case text(String), quiet(String), problem(String)
        case lines(String, [String])
        /// `+ …` and `- …`.
        case changed([String])
        /// Shown with a tap.
        case fold(String, String)
    }
    /// What an agent can be started with, as far as it is known here.
    struct Choices: Equatable {
        var projects: [ProjectInfo]?, clis: [String]?, models: [ModelInfo] = []
        /// The skills that use the person's browser.
        var browsing: Set<String> = []
        /// The card whose agent goes on without asking, and the one whose run can be asked for again.
        var granted: String?, runAgain: String?
    }

    let row: WireRow, kind: Kind, state: String
    /// Its text or its destination, as a confirm sends it: what was typed here, while it waits.
    let edit: CardEdit?
    /// What was typed here into a card that went on without it.
    let lost: String?
    /// A skill of this name is there already.
    let updates: Bool
    /// The chat's own note, when this changes it: the card doesn't say which one that is.
    private let linked: Note?
    let choices: Choices

    var id: String { row.id }

    /// nil = not one of these.
    init?(_ row: WireRow, typed: CardEdit? = nil, skills: [String] = [], linked: Note? = nil, choices: Choices = Choices()) {
        guard let kind = Kind(rawValue: row.kind), let state = row.text("state") else { return nil }
        // A run for a terminal is from an older Bean: nothing here can start it.
        if kind == .proposal, row.fields["run"]?["target"]?.text != "chat" { return nil }
        (self.row, self.kind, self.state, self.choices) = (row, kind, state, choices)
        self.linked = linked?.slug == row.fields["note"]?["slug"]?.text ? linked : nil
        let shown = Self.edit(row, kind), isOpen = state == "pending"
        edit = isOpen ? kind == .offer ? Self.offer(row, typed, choices) : typed ?? shown : shown
        // Of a run only the words can be lost: what else was picked isn't worth a copy.
        lost = isOpen || typed == shown || (kind == .delegate && typed.flatMap(Self.words) == shown.flatMap(Self.words)) ? nil : typed.flatMap(Self.words)
        if case .skill(let name, _)? = edit {
            let name = Self.trimmed(name)
            // A Mac's disk takes `Plan` and `plan` for one file.
            updates = skills.contains { $0.caseInsensitiveCompare(name) == .orderedSame } || (name == row.fields["skill"]?["name"]?.text && row.fields["skill"]?["updating"] == .bool(true))
        } else { updates = false }
    }

    /// What of a card can be changed here.
    static func edit(_ row: WireRow, _ kind: Kind) -> CardEdit? {
        switch kind {
        case .note: .note(title: row.fields["note"]?["title"]?.text ?? "", body: row.fields["note"]?["body"]?.text ?? "")
        case .skill: .skill(name: row.fields["skill"]?["name"]?.text ?? "", body: row.fields["skill"]?["body"]?.text ?? "")
        case .send: row.fields["card"]?["pick"]?.text.map { .send(pick: $0) }
        case .delegate:
            .delegate(prompt: row.fields["proposal"]?["composedPrompt"]?.text ?? "", projectPath: row.fields["proposal"]?["projectPath"]?.text ?? "", cli: row.fields["proposal"]?["cli"]?.text,
                      model: row.fields["proposal"]?["model"]?.text, effort: row.text("effort"))
        default: nil
        }
    }

    /// What an offer starts: what was picked, else what Bean named as far as it is there, else the first agent that is. nil = none is turned on, or nobody knows yet.
    private static func offer(_ row: WireRow, _ typed: CardEdit?, _ choices: Choices) -> CardEdit? {
        if case .offer? = typed { return typed }
        let offer = row.fields["offer"], clis = choices.clis ?? [], named = offer?["cli"]?.text, path = offer?["projectPath"]?.text ?? ""
        guard let cli = [named, "claude"].compactMap({ $0 }).first(where: clis.contains) ?? clis.first else { return nil }
        return .offer(cli: cli, projectPath: choices.projects?.contains { $0.path == path } == true ? path : "", model: cli == named ? offer?["model"]?.text : nil)
    }

    /// core's `runAgainCardId`: the last run of the chat, when it ended without success and Bean isn't busy with it. One that may be done is never run again.
    static func runAgain(_ rows: [WireRow], isBusy: Bool) -> String? {
        guard !isBusy, let last = rows.last(where: { $0.kind == "delegate" }), !last.isOn("completionUnconfirmed"), ["failed", "cancelled", "interrupted", "expired"].contains(last.text("state")) else { return nil }
        return last.id
    }

    private static func words(_ edit: CardEdit) -> String? {
        switch edit {
        case .note(let title, let body), .skill(let title, let body): "\(title)\n\n\(body)"
        case .delegate(let prompt, _, _, _, _): prompt
        default: nil
        }
    }
    private static func trimmed(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var isPending: Bool { state == "pending" }
    /// There is something to press yet: a queued task can still run past a hold.
    var isOpen: Bool { isPending || (kind == .todo && state == "queued" && canForce) }

    private var data: JSON? { row.fields[["proposal": "run", "sprout": "plan", "send": "card", "routine": "card", "coordination": "card", "delegate": "proposal"][row.kind] ?? row.kind] }
    private func has(_ field: String) -> String? { data?[field]?.text }
    private func lines(_ field: String) -> [String] { (data?[field]?.list ?? []).compactMap(\.text) }
    private var canForce: Bool { data?["held"]?["canForce"] == .bool(true) && data?["once"] == nil }
    private var isUpdate: Bool { kind == .note ? has("slug") != nil : updates }
    private var isCheck: Bool { has("action") == "check" }

    // MARK: what it says

    var title: String {
        switch kind {
        case .proposal: has("skillName") ?? ""
        case .note: isUpdate ? "Update note" : "Draft note"
        case .skill: isUpdate ? "Update skill" : "Draft skill"
        case .send: "Send a message"
        case .todo: "Sprout \"\(has("routine") ?? "")\""
        case .sprout: "Sprout \"\(has("routine") ?? "")\""
        case .routine: "Sprout \"\(has("name") ?? "")\""
        case .coordination: has("title") ?? ""
        case .delegate:
            row.isOn("continued") ? data?["followUp"]?.number.map { "↻ following up (\(Int($0))/2)" } ?? "↻ continuing" : has("skillName") ?? (isPending ? "Delegate" : "Background agent")
        case .offer: "Hand over this chat?"
        }
    }

    var note: String? {
        switch kind {
        case .proposal: "runs in chat"
        case .note: has("project").map { "project · \($0)" } ?? "general"
        case .skill: isUpdate ? "replaces existing" : nil
        case .send: nil
        case .todo: "todo"
        case .sprout: data?["paused"] == .bool(true) ? "On demand · runs once" : nil
        case .routine: "draft"
        case .coordination: has("kind") == "signal" ? "signal" : "sprout group"
        case .delegate: isPending ? "background agent" : "\(has("cli").map { Names().of($0) } ?? "Agent") · \(project(has("projectPath")))"
        case .offer: nil
        }
    }

    /// What a press starts: where, who, and with what.
    var launch: (path: String, cli: String?, model: String?, effort: String?) {
        switch edit {
        case .delegate(_, let path, let cli, let model, let effort): (path, cli, model, effort)
        case .offer(let cli, let path, let model, let effort): (path, cli, model, effort)
        default: ("", nil, nil, nil)
        }
    }
    /// What a project is called here.
    func project(_ path: String?) -> String {
        guard let path, !path.isEmpty else { return "scratch" }
        return choices.projects?.first { $0.path == path }?.name ?? path.split(separator: "/").last.map(String.init) ?? path
    }
    /// It may have been done all the same, so nothing here calls it failed.
    private var isUnsure: Bool { kind == .delegate && row.isOn("completionUnconfirmed") && (state == "failed" || state == "interrupted") }

    var status: (text: String, tone: Look.Tone)? {
        if isUnsure { return ("Unconfirmed", .info) }
        switch (kind, state) {
        case (.delegate, "running"): return ("Working", .info)
        case (.delegate, "done"): return ("Finished", .done)
        case (.delegate, "failed"): return ("Failed", .error)
        case (.delegate, "dismissed"): return ("Dismissed", .info)
        case (.offer, "starting"): return ("Starting…", .info)
        case (.offer, "started"): return ("Started", .done)
        case (.offer, "dismissed"): return ("Not now", .info)
        default: break
        }
        switch state {
        case "pending": return nil
        case "expired": return ("Expired", .info)
        case "unknown": return ("Outcome unknown", .info)
        case "dismissed", "cancelled": return ([.note, .skill, .todo].contains(kind) ? "Dismissed" : "Cancelled", .info)
        case "confirmed": return ("Running in chat", .done)
        case "saving": return ("Saving", .info)
        case "saved": return ("Saved", .done)
        case "sent": return ("Queued", .done)
        case "queued": return ("Queued", .done)
        case "scheduled": return ("Scheduled", .done)
        case "running": return ("Running", .info)
        case "failed": return ("Not changed", .error)
        case "sending":
            return (kind == .routine ? "Saving" : kind == .sprout ? data?["once"] != nil ? "Scheduling" : isCheck ? "Checking" : "Starting" : "Sending", .info)
        case "done": return kind == .coordination ? (verbs.done, .done) : ended
        default: return (state.capitalized, .info)
        }
    }

    /// How a sprout's or a task's run went: core's `sproutOutcome`.
    private var ended: (text: String, tone: Look.Tone) {
        let result = row.text("result") ?? "", line = result.lowercased()
        if result == "Started — see the Dashboard for how it went" || result == "May have been scheduled, check Sprouts" { return ("Outcome unknown", .info) }
        if kind == .sprout {
            if isCheck { return row.isOn("failed") ? ("Failed", .error) : ("Checked", .done) }
            if row.text("jobId") == nil { return ("Didn't start", .info) }
        }
        if line.hasPrefix("finished") || line.hasSuffix("finished ✓") { return ("Finished", .done) }
        return line.contains("needs attention") ? ("Needs attention", .error) : line.contains("interrupted") ? ("Interrupted", .info) : ("Failed", .error)
    }

    private var verbs: (verb: String, done: String) {
        switch has("action") {
        case "clear": ("Clear", "Cleared")
        case "pause": ("Pause", "Paused")
        case "resume": ("Resume", "Resumed")
        default: ("Set", "Set")
        }
    }

    /// Who answered it, when the core says so.
    var answered: String? {
        guard !isPending, let by = row.text("actedBy") else { return nil }
        return "\(isRefused ? "Dismissed" : lost == nil ? "Confirmed" : "Already started") on \(Self.device(by))"
    }
    private var isRefused: Bool { state == "dismissed" || state == "cancelled" }
    /// What a tap takes what was typed along with.
    var copy: String? {
        guard lost != nil else { return nil }
        return isRefused || state == "expired" ? "Copy my edits" : "Already started on \(Self.device(row.text("actedBy"))) · Copy my edits"
    }

    /// core's DEVICES.
    static func device(_ kind: String?) -> String { kind.flatMap { ["mac": "Mac", "windows": "Windows", "ios": "iPhone", "ipad": "iPad"][$0] } ?? "another device" }

    var parts: [Part] {
        var all: [Part] = []
        if state == "unknown" {
            let place = switch kind { case .note: "Notes"; case .skill: "Skills"; case .send: "the channel"; case .coordination: "Signals"; default: "Sprouts" }
            all.append(.quiet("May have gone through — check \(place)."))
        }
        let held = data?["held"]?["text"]?.text.map { Part.quiet("On hold: \($0)") }
        switch kind {
        case .proposal: all.append(.text(has("composedPrompt") ?? ""))
        case .note:
            if isUpdate {
                let version = (data?["baseVersion"]?.number.map { Int($0) } ?? linked?.version).map { "v\($0) → v\($0 + 1)" }
                all.append(.quiet([(has("originalTitle") ?? linked?.title ?? has("slug")).map { "\"\($0)\"" }, version].compactMap { $0 }.joined(separator: " · ")))
            }
            all += changed(data)
            if case .note(let title, let body)? = edit { all += [.lines(title, [body])] }
        case .skill:
            if case .skill(let name, let body)? = edit {
                if Self.usesBrowser(body) { all.append(.quiet("🌐 uses your browser (and computer on codex)")) }
                all.append(.lines(name, [body]))
                if isPending, let problem = Self.nameProblem(name) { all.append(.problem(problem)) }
                // The core lists no hidden skills, so nobody here can rule it out.
                else if isPending, !updates { all.append(.quiet("If a skill of this name exists, saving replaces it.")) }
            }
        case .send:
            if let option = chosen { all.append(.lines(option.label, [[Self.platform(option.surface), option.detail].filter { !$0.isEmpty }.joined(separator: " · ")])) }
            all.append(.text(has("body") ?? ""))
            if isPending { all += [.quiet("Posts as Bean"), .quiet("Missing one? Name it in Settings → ChatOps.")] }
        case .todo:
            all.append(.text(has("text") ?? ""))
            if isPending {
                let ahead = data?["ahead"]?.number.map { " · Queue: \($0 == 0 ? "nothing" : String(Int($0))) ahead in queue" }
                all.append(.quiet("\(canForce ? "Run 1 task anyway" : "Run now") runs only this task\(ahead ?? "")"))
                if let held { all.append(held) }
            }
        case .sprout where isPending:
            all.append(.text(has("actionLine") ?? ""))
            all += lines("notes").map(Part.quiet)
            if let once = data?["once"]?["when"]?.text { all.append(.quiet("Runs once, \(once)")) }
            if let held { all.append(held) }
            if case let next = lines("thenTargets"), !next.isEmpty { all.append(.quiet("Then hands off to: \(next.joined(separator: ", "))")) }
            all.append(.quiet("Results go to \(has("resultsTo") ?? "")"))
        case .sprout: break
        case .routine:
            let name = has("name") ?? ""
            switch has("replaces") {
            case "archived": all.append(.quiet("Replaces archived «\(name)»"))
            case "paused": all.append(.quiet("Replaces «\(name)» and turns it back on"))
            case "live": all.append(.quiet("Replaces «\(name)»"))
            default: break
            }
            if let problem = has("problem") {
                all.append(.problem("Can't save: \(problem)"))
                break
            }
            if let changes = data?["changes"]?.list {
                all.append(.lines("What changes", []))
                for change in changes {
                    let label = change["label"]?.text ?? "", text = changed(change)
                    all += text.isEmpty ? [.text("\(label): \(change["from"]?.text ?? "not set") → \(change["to"]?.text ?? "removed")")] : [.text("\(label):")] + text
                }
                all.append(.quiet(changes.isEmpty ? "Nothing changes." : "Nothing else changes."))
            }
            if let ask = has("ask") { all.append(.lines(data?["commitment"] == .bool(true) ? "Watch for" : "About", [ask])) }
            all += [.lines("How", lines("how")), .lines("Tell you", lines("tellYou"))]
            if let stops = has("stops") { all.append(.lines("Stops", [stops])) }
        case .coordination:
            if let notice = row.text("notice") { all.append(.quiet(notice)) }
            all.append(.text(has("change") ?? ""))
            all += lines("lines").map(Part.quiet)
        case .delegate: return run.filter { $0 != .text("") }
        case .offer:
            if case .offer(let cli, let path, _, _)? = edit { all.append(.text("This looks like a job for \(Names().of(cli)) in \(project(path)).")) }
            else if isPending { all.append(.text("This looks like a job for a coding agent\(choices.clis?.isEmpty == true ? ", but none is turned on in Settings" : "").")) }
            all.append(.quiet(has("instruction") ?? ""))
            if isPending, let error = row.text("error") { all.append(.problem("Didn't start: \(error.replacing(/[.\s]+$/, with: "")).")) }
        }
        if !isPending, let result = row.text("result"), result.lowercased() != status?.text.lowercased() { all.append(.quiet(result)) }
        return all.filter { $0 != .text("") && $0 != .quiet("") }
    }

    /// A background agent's run, from the top.
    private var run: [Part] {
        var all: [Part] = []
        let asked = has("instruction") ?? "", prompt = has("composedPrompt") ?? "", skill = has("skillName") ?? ""
        if row.isOn("continued") { all.append(.text(asked)) }
        else if isPending {
            // "skill — rest": the title names the skill.
            if asked != prompt, asked != skill { all.append(.text(!skill.isEmpty && asked.hasPrefix("\(skill) — ") ? String(asked.dropFirst(skill.count + 3)) : asked)) }
            if case .delegate(let words, _, _, _, _)? = edit { all.append(asked == prompt || words != prompt ? .text(words) : .fold("Prompt", words)) }
            if choices.browsing.contains(skill) { all.append(.quiet("🌐 uses your browser (and computer on codex)")) }
        }
        let tail = (row.fields["tail"]?.list ?? []).compactMap(\.text)
        if state == "running", !tail.isEmpty { all.append(.fold("Output (\(tail.count))", tail.joined(separator: "\n"))) }
        if state == "done", let result = row.text("result"), !result.isEmpty { all.append(.fold("Result", result)) }
        if state == "failed" || state == "cancelled", let final = row.text("final"), !final.isEmpty { all.append(.fold("Reply", final)) }
        if state == "failed", let error = row.text("error") { all.append(isUnsure ? .text(error) : .problem(error)) }
        else if isUnsure { all.append(.text("Unconfirmed: Bean restarted as this was starting. It may have run, so check the project first.")) }
        if !isPending, choices.granted == id { all.append(.quiet("Follow-ups continue this session without asking, until 30 minutes pass without one.")) }
        return all
    }
    /// Whose picture it has.
    var agent: String? { (launch.cli ?? (kind == .offer ? has("cli") : nil)).flatMap { Agents.all.contains($0) ? $0 : nil } }
    /// The run that can be stopped.
    var task: String? { kind == .delegate && state == "running" ? row.text("taskId") : nil }
    /// It can be asked for once more, on a card of its own.
    var again: String? { choices.runAgain == id && kind == .delegate ? state == "expired" ? "Start again" : "Run again" : nil }
    /// What opens the run's session by hand, on the Mac.
    var resume: String? { kind == .delegate && !isPending ? row.fields["receipt"]?["command"]?.text : nil }

    private func changed(_ from: JSON?) -> [Part] {
        func all(_ field: String, _ sign: String) -> [String] { (from?[field]?.list ?? []).compactMap(\.text).map { "\(sign) \($0)" } }
        let lines = all("removed", "-") + all("added", "+")
        return lines.isEmpty ? [] : [.changed(lines)]
    }

    // MARK: what it takes

    /// The first is what it is for. `No` is beside them: `refusal`.
    var actions: [Action] {
        guard isOpen else { return [] }
        let confirm = { (title: String) in Action(title: title, press: .confirm) }
        switch kind {
        case .proposal: return [confirm("Confirm & run")]
        case .note: return [confirm(isUpdate ? "Update note" : "Save note")] + (isUpdate ? [Action(title: "Save as new note", press: .asNew)] : [])
        case .skill: return [confirm(isUpdate ? "Update skill" : "Save skill")]
        case .send: return [confirm("Send")]
        case .todo:
            let run = canForce ? Action(title: "Run 1 task anyway", press: .force) : confirm("Run now")
            return isPending ? [run, Action(title: "Queue", press: .queue)] : [run]
        case .sprout:
            if data?["once"] != nil { return [confirm("Schedule")] }
            if canForce { return [Action(title: isCheck ? "Check anyway" : data?["todoDriven"] == .bool(true) ? "Run 1 task anyway" : "Run anyway", press: .force)] }
            return [confirm(isCheck ? "Check now" : "Run")]
        case .routine: return has("problem") == nil ? [confirm("Save")] : []
        case .coordination: return [confirm(verbs.verb)]
        case .delegate: return [confirm("Delegate")]
        case .offer: return [confirm("Start")]
        }
    }
    var refusal: String? { isPending ? kind == .offer ? "Not now" : [.note, .skill, .todo, .delegate].contains(kind) ? "Dismiss" : "Cancel" : nil }
    var canEdit: Bool { isPending && (kind == .note || kind == .skill || kind == .delegate) }
    /// Pictures of the chat that go into the note.
    var pictures: Int { kind == .note && isPending ? Int(row.fields["imageCount"]?.number ?? 0) : 0 }

    /// Why it can't be confirmed as it is.
    func problem(isPrivate: Bool, isBusy: Bool, bean: String) -> String? {
        switch kind {
        case .proposal where isBusy: "\(bean) is still answering."
        case .todo where isPrivate: "This chat is off the record, so it can't queue tasks. Ask in a new chat."
        case .send where chosen == nil: "Pick a conversation first."
        case .delegate where choices.clis?.isEmpty == true: "No agent is turned on in Settings."
        case .offer where edit == nil: choices.clis == nil ? "Getting the agents…" : "Turn an agent on in Settings first."
        case .skill: if case .skill(let name, _)? = edit { Self.nameProblem(name) } else { nil }
        default: nil
        }
    }
    static func nameProblem(_ name: String) -> String? {
        let name = trimmed(name)
        return name.isEmpty ? "Name is required" : name.contains { "/\\".contains($0) } || name.contains("..") ? "Name can't contain / \\ or .." : nil
    }

    /// The request a press makes; a proposal's is a message.
    func request(_ press: Press, pictures: Bool) -> (tap: RoomCard.Tap, edits: CardEdit?, asNew: Bool?, includeImages: Bool?) {
        var edits = edit
        if case .skill(let name, let body)? = edit { edits = .skill(name: Self.trimmed(name), body: body) }
        return (press == .queue ? .queue : press == .force ? .force : .confirm, edits, press == .asNew ? true : nil, self.pictures > 0 && pictures ? true : nil)
    }

    /// `browser: true` in what comes before its text, read as core's `parseFrontmatter` does: the last one counts, and only once `---` closes it.
    static func usesBrowser(_ body: String) -> Bool {
        guard let head = trimmed(body).prefixMatch(of: /---\n((?s).*?)\n---/)?.1 else { return false }
        let values = head.split(separator: "\n").compactMap { line -> String? in
            let pair = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map { trimmed(String($0)) }
            return pair.count == 2 && pair[0] == "browser" ? pair[1] : nil
        }
        return values.last?.wholeMatch(of: /(?i)(["']?)true\1/) != nil
    }

    struct Option: Equatable { let id: String, surface: String, label: String, detail: String }
    var options: [Option] {
        (kind == .send ? data?["options"]?.list ?? [] : []).map { Option(id: $0["id"]?.text ?? "", surface: $0["surface"]?.text ?? "", label: $0["label"]?.text ?? "", detail: $0["detail"]?.text ?? "") }
    }
    var chosen: Option? { if case .send(let pick)? = edit { options.first { $0.id == pick } } else { nil } }
    var destination: String { has("destination") ?? "" }
    static func platform(_ surface: String) -> String { surface == "teams" ? "Teams" : "Discord" }
}

/// What the person does with the cards of one chat. What was typed is in memory, and on the core once the sheet is closed.
@Observable
final class CardActs {
    struct Editing: Identifiable { let id: String }

    private let shell: Shell
    private let chat: UUID
    /// By card, as all of these.
    private var typed: [String: CardEdit] = [:]
    private(set) var going: Set<String> = []
    private(set) var problems: [String: String] = [:]
    /// What another device did first.
    private(set) var news: [String: String] = [:]
    private(set) var copied: Set<String> = []
    private var withoutPictures: Set<String> = []
    /// How often another device was first.
    private(set) var losses = 0
    /// The last time, in words.
    private(set) var loss = ""
    /// Answered from here, or already counted.
    private var told: Set<String> = []
    /// The chat's note, once it is here.
    var linked: Note?
    /// The one that is open to be changed.
    var editing: Editing?
    /// How far the chat's last plan got, by the chat's work.
    private(set) var progress: PlanProgress?
    /// The finished plan that is to be a sprout, and what the sprout is to be called.
    var naming: Editing?
    var sproutName = ""

    init(shell: Shell, chat: UUID) { (self.shell, self.chat) = (shell, chat) }

    func card(_ row: WireRow) -> Card? { Card(row, typed: row.id == local?.id ? shell.talk(in: chat).cardEdit : typed[row.id], skills: shell.skills.map(\.name), linked: linked, choices: row.kind == "delegate" || row.kind == "offer" ? choices : Card.Choices()) }
    /// As the chat has it now.
    func card(_ id: String) -> Card? { row(id).flatMap(card) }
    private func row(_ id: String) -> WireRow? { shell.view(of: chat)?.rows.first { $0.id == id } ?? (local?.id == id ? local : nil) }
    /// A card that only this device has yet.
    var local: WireRow? { shell.talk(in: chat).card }
    private var choices: Card.Choices {
        let view = shell.view(of: chat), meta = view?.meta
        return Card.Choices(
            projects: shell.projects, clis: shell.clis, models: shell.models, browsing: Set(shell.skills.filter { Card.usesBrowser($0.body ?? "") }.map(\.name)),
            granted: meta?["grantCardId"]?.text, runAgain: Card.runAgain(view?.rows ?? [], isBusy: meta?["turn"] != nil || meta?["queue"]?.list?.isEmpty == false))
    }

    /// Why nothing can be pressed now, or why it can't be confirmed (`problem`).
    var blocked: String? {
        let meta = shell.view(of: chat)?.meta
        return unreachable ?? (meta?["readOnly"] == .bool(true) || meta?["unreadable"] == .bool(true) ? "This chat is read-only for now." : nil)
    }
    private var unreachable: String? {
        let mac = shell.store.selected?.name ?? "your Mac"
        // A new chat the core doesn't know yet has nothing to wait for.
        if !shell.isCurrent(chat), shell.state != .live || shell.view(of: chat) != nil || local == nil {
            if case .ended = shell.state { return "Not connected to \(mac). This may have been answered there." }
            return "Connecting to \(mac)…"
        }
        return nil
    }
    func problem(_ card: Card) -> String? { card.problem(isPrivate: shell.isPrivate(chat), isBusy: shell.view(of: chat)?.meta["turn"] != nil, bean: shell.bean) }

    func takesPictures(_ card: Card) -> Bool { !withoutPictures.contains(card.id) }
    func takePictures(_ card: Card, _ on: Bool) { if on { withoutPictures.remove(card.id) } else { withoutPictures.insert(card.id) } }

    func press(_ press: Card.Press, _ card: Card) {
        guard blocked == nil, problem(card) == nil else { return }
        let ask = card.request(press, pictures: takesPictures(card))
        act(on: card, answers: true) { [shell, chat] in
            if card.kind == .skill, !card.updates {
                // Another device may have given it the name of one there is, and a save replaces that one.
                try await shell.loadSkills()
                if Card(card.row, typed: card.edit, skills: shell.skills.map(\.name))?.updates == true { throw Shell.Refused(why: "There is a skill of this name already. Saving replaces it.") }
            }
            if card.id == shell.talk(in: chat).card?.id { try await shell.start(card.row, edits: ask.edits, in: chat) }
            else if card.kind == .proposal { try await shell.run(card.row, in: chat) }
            else { try await shell.answer(card.id, ask.tap, edits: ask.edits, asNew: ask.asNew, includeImages: ask.includeImages, in: chat) }
        }
    }

    func dismiss(_ card: Card) {
        if card.id == local?.id { return shell.talk(in: chat).card = nil } // nobody else knows it
        act(on: card, answers: true) { [shell, chat] in try await shell.intend(.cardDismiss(cardId: card.id), in: chat) }
    }
    func stop(_ card: Card) { if let task = card.task { act(on: card) { [shell, chat] in try await shell.stop(.task(task), in: chat) } } }
    /// A new card that waits, as the old one was.
    func again(_ card: Card) { act(on: card) { [shell, chat] in try await shell.intend(.delegateRetry(cardId: card.id, newCardId: UUID().wire), in: chat) } }
    func copyResume(_ card: Card) {
        UIPasteboard.general.string = card.resume
        copied.insert(card.id)
    }
    func pick(_ edit: CardEdit, on card: Card) {
        type(edit, into: card.id)
        keep(card.id)
    }

    func edit(_ card: Card) { editing = Editing(id: card.id) }
    func type(_ edit: CardEdit, into id: String) { if id == local?.id { shell.talk(in: chat).cardEdit = edit } else { typed[id] = edit } }

    /// What was typed goes onto the card, for every device. When it can't, it stays here, and goes with the confirm.
    func keep(_ id: String) {
        guard let card = card(id), card.isPending, id != local?.id, let edit = typed[id] else { return }
        if edit == Card.edit(card.row, card.kind) { return typed[id] = nil }
        act(on: card) { [shell, chat] in try await shell.intend(.cardEdit(cardId: id, edit), in: chat) }
    }

    func copy(_ card: Card) {
        UIPasteboard.general.string = card.lost
        copied.insert(card.id)
    }

    /// Another device was first.
    func lose(_ id: String, to by: String? = nil) {
        guard told.insert(id).inserted else { return }
        losses += 1
        loss = (by ?? row(id)?.text("actedBy")).map { "Already answered on \(Card.device($0))." } ?? "This card can't be answered any more."
    }

    /// The cards that wait for an answer; nil = the core hasn't said yet, and what was answered before this chat was opened is no news.
    var waiting: Set<String>? {
        guard shell.isCurrent(chat), let rows = shell.view(of: chat)?.rows else { return nil }
        return Set(rows.filter { card($0)?.isPending ?? ($0.kind == "plan" && $0.text("state") == "pending") }.map(\.id))
    }
    /// One that the person only looks at was answered elsewhere.
    func settle(_ old: Set<String>?, _ new: Set<String>?) {
        guard let old, let new else { return }
        told.subtract(new.subtracting(old)) // it waits again
        for id in old.subtracting(new) where row(id)?.text("actedBy") != nil { lose(id) }
    }

    /// The name to look up among the skills there are.
    func skill(of card: Card) -> String? { card.isPending && blocked == nil ? card.row.fields["skill"]?["name"]?.text ?? card.row.fields["proposal"]?["skillName"]?.text : nil }
    func askSkills() { shell.askSkills() }

    // MARK: plans

    var bean: String { shell.bean }
    func project(_ path: String) -> String { shell.projects?.first { $0.path == path }?.name ?? path }
    func plan(_ row: WireRow) -> Plan? { Plan(row, progress) }
    func plan(_ id: String) -> Plan? { row(id).flatMap(plan) }
    /// Why no plan can start in this chat.
    var refusal: String? { Plan.refusal(isHome: chat == homeChat, isPrivate: shell.isPrivate(chat)) }
    /// Stop and Pause go through also where nothing can be written.
    func blocked(_ ask: RoomPlanDo) -> String? { switch ask { case .stop, .stopCard, .pause: unreachable; default: blocked } }

    func start(_ plan: Plan) {
        guard blocked == nil, refusal == nil else { return }
        act(on: plan.id, was: plan.state, answers: true) { [shell, chat, weak self] in
            let talk = shell.talk(in: chat)
            guard plan.id == talk.card?.id else { return try await shell.answer(plan.id, .confirm, in: chat) }
            do { try await shell.start(plan.row, edits: nil, in: chat) } catch let no where !(no is LinkEnd) {
                // What it was to go on from has moved on: the card is no use any more.
                if talk.card?.id == plan.id { talk.card = nil }
                talk.problem = no.localizedDescription
                await self?.readProgress()
            }
        }
    }
    func cancel(_ plan: Plan) {
        if plan.id == local?.id { return shell.talk(in: chat).card = nil }
        act(on: plan.id, was: plan.state, answers: true) { [shell, chat] in try await shell.intend(.planCancel(cardId: plan.id), in: chat) }
    }

    /// `key` = the card, or the bar: where it says what went wrong.
    func plan(_ ask: RoomPlanDo, for key: String) {
        guard blocked(ask) == nil, going.insert(key).inserted else { return }
        forget(key)
        Task {
            defer { going.remove(key) }
            do { try await shell.plan(ask, in: chat) } catch is LinkEnd {
                // Nobody knows: the chat says where the plan is, once there is a connection.
            } catch {
                if let by = (error as? Shell.Refused)?.by { news[key] = Plan.did(ask, on: by) } else { problems[key] = error.localizedDescription }
                // What is shown was behind. The core may hold the plan no more: then its card can go on as a new one.
                switch ask {
                case .pause(let id, _, _, _), .approve(let id, _, _), .go(_, let id, _), .reassign(let id, _, _, _): try? await shell.plan(.status(planId: id), in: chat)
                default: break
                }
                await readProgress()
            }
        }
    }
    func forget(_ key: String) { (problems[key], news[key]) = (nil, nil) }

    func again(_ plan: Plan) -> Plan.Again? { plan.again(in: (shell.view(of: chat)?.rows ?? []) + (local.map { [$0] } ?? []), progress) }
    /// Puts what is left of a plan over the composer, as a card that only this device has.
    func add(_ again: Plan.Again, from plan: Plan) {
        forget(plan.id)
        let talk = shell.talk(in: chat)
        guard talk.card == nil else { return problems[plan.id] = "Start or dismiss the card above the message field first." }
        (talk.problem, talk.card) = (nil, Plan.card(again, from: plan.id, id: UUID().wire))
    }

    func name(_ plan: Plan) { (sproutName, naming) = (plan.finale ?? "", Editing(id: plan.id)) }
    func graduate(_ id: String) {
        let name = sproutName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, let plan = plan(id)?.planId else { return }
        self.plan(.graduate(planId: plan, name: name), for: id)
    }

    /// Changes whenever there may be other progress to read; nil = there is none.
    var progressKey: [JSON]? {
        guard shell.isCurrent(chat), refusal == nil, let view = shell.view(of: chat), let last = view.rows.last(where: { $0.kind == "plan" }) else { return nil }
        return [view.meta["plan"] ?? .null, .string(last.id), last.fields["state"] ?? .null, last.fields["run"]?["state"] ?? .null]
    }
    func readProgress() async {
        guard progressKey != nil else { return progress = nil }
        // Without an answer the card only offers nothing.
        if let got = try? await shell.progress(of: chat), !Task.isCancelled { progress = got }
    }

    private func act(on card: Card, answers: Bool = false, _ what: @escaping () async throws -> Void) { act(on: card.id, was: card.state, keeps: card.kind == .offer, answers: answers, what) }
    private func act(on id: String, was: String, keeps: Bool = false, answers: Bool = false, _ what: @escaping () async throws -> Void) {
        let mine = typed[id]
        guard going.insert(id).inserted else { return }
        problems[id] = nil
        if answers { told.insert(id) }
        Task {
            defer { going.remove(id) }
            do {
                try await what()
                // The core's card has no place for an offer's effort: what was picked stays here until Start takes it along.
                if typed[id] == mine, answers || !keeps { typed[id] = nil }
            } catch is LinkEnd where local?.id == id {
                problems[id] = "The connection was lost. Press it again: it never runs twice."
            } catch is LinkEnd {
                // Nobody knows: the card says that there is no connection, and then what became of it.
            } catch {
                let by = (error as? Shell.Refused)?.by, isBehind = row(id)?.text("state") == was
                if answers { told.remove(id) }
                if by != nil || !isBehind { lose(id, to: by) }
                if isBehind { problems[id] = by.map { "Already answered on \(Card.device($0))." } ?? error.localizedDescription }
            }
        }
    }
}

struct CardView: View {
    let card: Card
    /// nil = it is only to read.
    let acts: CardActs?
    var folds: Folds?
    /// What a run's session can do yet.
    var rows: RowActs?
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            head
            CardAnswer(card: card, acts: acts)
            if card.kind == .send, card.isPending, let acts { destination(acts) }
            ForEach(Array(card.parts.enumerated()), id: \.offset) { part($0.element) }
            if card.kind == .delegate || card.kind == .offer, card.isPending, let acts { LaunchPicks(card: card, acts: acts) }
            if let acts, card.isOpen { foot(acts) }
            if card.kind == .delegate, !card.isPending, let acts { after(acts) }
        }
        .foregroundStyle(Color.ink)
        .fixedSize(horizontal: false, vertical: true)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.cell, in: .rect(cornerRadius: 18))
        .overlay { RoundedRectangle(cornerRadius: 18).stroke(Color.line) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("card-\(card.kind.rawValue)")
        .task(id: acts?.skill(of: card)) { if let acts, acts.skill(of: card) != nil { acts.askSkills() } }
    }

    private var head: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                if let agent = card.agent { AgentIcon(agent: agent) }
                Text(verbatim: card.title).font(.headline).accessibilityAddTraits(.isHeader)
            }
            if let note = card.note { Text(verbatim: note).font(.footnote).foregroundStyle(Color.dim) }
            if let status = card.status { Text(verbatim: status.text).font(.footnote.bold()).foregroundStyle(Self.color(status.tone)).accessibilityIdentifier("card-status") }
        }
    }

    @ViewBuilder private func part(_ part: Card.Part) -> some View {
        switch part {
        case .text(let text): Text(verbatim: text)
        case .quiet(let text): Text(verbatim: text).font(.footnote).foregroundStyle(Color.dim)
        case .problem(let text): Text(verbatim: text).font(.footnote).foregroundStyle(Color.problem)
        case .lines(let title, let lines):
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: title).bold()
                ForEach(Array(lines.enumerated()), id: \.offset) { Text(verbatim: $0.element) }
            }
        case .changed(let lines):
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(lines.enumerated()), id: \.offset) { Text(verbatim: $0.element).foregroundStyle($0.element.hasPrefix("+") ? Color.good : .problem) }
            }
            .font(.footnote.monospaced())
        case .fold(let title, let text):
            if let folds {
                Fold(title: title, key: title == "Prompt" ? "prompt:\(card.id)" : card.id, folds: folds) { Text(verbatim: text).font(.footnote).textSelection(.enabled) }.font(.footnote.bold()).foregroundStyle(Color.accentInk)
            } else { Text(verbatim: text).font(.footnote) }
        }
    }

    /// What can be done with a run that began, or is over.
    @ViewBuilder private func after(_ acts: CardActs) -> some View {
        let isOff = acts.blocked != nil || acts.going.contains(card.id)
        if let problem = acts.problems[card.id] ?? rows?.problems[card.id] { Text(verbatim: problem).font(.footnote).foregroundStyle(Color.problem).accessibilityIdentifier("card-problem") }
        if card.task != nil { LinkButton(title: card.row.isOn("continued") ? "Stop" : "Cancel") { acts.stop(card) }.disabled(isOff) }
        if let again = card.again { LinkButton(title: again) { acts.again(card) }.disabled(isOff).accessibilityIdentifier("run-again") }
        if let rows, rows.continues(card.row) != nil { LinkButton(title: "Continue live") { rows.live(.resume(rowId: card.id), for: card.id) }.disabled(isOff || rows.going.contains(card.id)) }
        if card.resume != nil { LinkButton(title: acts.copied.contains(card.id) ? "Copied" : "Copy resume command") { acts.copyResume(card) } }
    }

    private func destination(_ acts: CardActs) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: "To \"\(card.destination)\"").font(.footnote).foregroundStyle(Color.dim)
            if card.options.isEmpty { Text("No named conversations yet") } else {
                Menu {
                    ForEach(["discord", "teams"], id: \.self) { surface in
                        Section(Card.platform(surface)) {
                            ForEach(card.options.filter { $0.surface == surface }, id: \.id) { option in
                                Button(option.label) {
                                    acts.type(.send(pick: option.id), into: card.id)
                                    acts.keep(card.id)
                                }
                            }
                        }
                    }
                } label: {
                    Text(verbatim: card.chosen == nil ? "Pick a conversation…" : "Change").bold().frame(minWidth: 44, minHeight: 44, alignment: .leading).contentShape(.rect)
                }
                .buttonStyle(.plain).foregroundStyle(acts.blocked == nil ? Color.accentInk : .dim).disabled(acts.blocked != nil).accessibilityIdentifier("card-destination")
            }
        }
    }

    @ViewBuilder private func foot(_ acts: CardActs) -> some View {
        let blocked = acts.blocked, problem = acts.problem(card), isGoing = acts.going.contains(card.id)
        if card.pictures > 0 {
            Toggle(isOn: Binding { acts.takesPictures(card) } set: { acts.takePictures(card, $0) }) { Text("\(card.pictures) image\(card.pictures == 1 ? "" : "s") attached") }.tint(.accentInk).frame(minHeight: 44)
        }
        // A skill's name says it where it is.
        if let why = blocked ?? (card.kind == .skill ? nil : problem) { Text(verbatim: why).font(.footnote).foregroundStyle(Color.dim).accessibilityIdentifier("card-blocked") }
        if let problem = acts.problems[card.id] { Text(verbatim: problem).font(.footnote).foregroundStyle(Color.problem).accessibilityIdentifier("card-problem") }
        let buttons = Group {
            ForEach(Array(card.actions.enumerated()), id: \.element.title) { at, action in
                let isOn = blocked == nil && problem == nil && !isGoing
                if at == 0 { MainButton(title: action.title, isOn: isOn) { acts.press(action.press, card) } } else { LinkButton(title: action.title) { acts.press(action.press, card) }.disabled(!isOn) }
            }
            if card.canEdit { LinkButton(title: "Edit") { acts.edit(card) }.disabled(isGoing) }
            if let no = card.refusal { LinkButton(title: no) { acts.dismiss(card) }.disabled(blocked != nil || isGoing) }
        }
        if size.isAccessibilitySize { VStack(alignment: .leading, spacing: 8) { buttons } } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) { buttons }.fixedSize()
                VStack(alignment: .leading, spacing: 4) { buttons }
            }
        }
    }

    static func color(_ tone: Look.Tone) -> Color { switch tone { case .info: .dim; case .done: .good; case .error: .problem } }
}

/// What a card is for.
struct MainButton: View {
    let title: String
    let isOn: Bool
    let act: () -> Void

    var body: some View {
        Button(action: act) {
            Text(verbatim: title).bold().foregroundStyle(isOn ? Color.onAccent : .dim).padding(.horizontal, 16).padding(.vertical, 8).frame(minHeight: 44)
                .background(isOn ? Color.accentInk : .quiet, in: .rect(cornerRadius: 22)).contentShape(.rect)
        }
        .buttonStyle(.plain).disabled(!isOn)
    }
}

/// Who answered a card, and the way to what was typed here meanwhile.
struct CardAnswer: View {
    let card: Card
    let acts: CardActs?

    var body: some View {
        // With "Copy my edits" the button says it.
        if let answered = card.answered, card.copy == nil || card.copy == "Copy my edits" { Text(verbatim: answered).font(.footnote).foregroundStyle(Color.dim).accessibilityIdentifier("card-answered") }
        if let copy = card.copy, let acts {
            LinkButton(title: acts.copied.contains(card.id) ? "Copied" : copy) { acts.copy(card) }.font(.footnote).accessibilityIdentifier("copy-edits")
        }
    }
}
