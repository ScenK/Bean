import BeanLink
import SwiftUI

/// A card that waits for a yes or a no, or what became of it. Pure: the words and rules of the desktop's cards (NoteCard.tsx and those beside it).
nonisolated struct Card: Equatable, Identifiable {
    enum Kind: String, CaseIterable { case proposal, note, skill, send, todo, sprout, routine, coordination }
    enum Press: Equatable { case confirm, asNew, queue, force }
    struct Action: Equatable { let title: String, press: Press }

    /// What is on it, from the top.
    enum Part: Equatable {
        case text(String), quiet(String), problem(String)
        case lines(String, [String])
        /// `+ …` and `- …`.
        case changed([String])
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

    var id: String { row.id }

    /// nil = not one of these.
    init?(_ row: WireRow, typed: CardEdit? = nil, skills: [String] = [], linked: Note? = nil) {
        guard let kind = Kind(rawValue: row.kind), let state = row.text("state") else { return nil }
        // A run for a terminal is from an older Bean: nothing here can start it.
        if kind == .proposal, row.fields["run"]?["target"]?.text != "chat" { return nil }
        (self.row, self.kind, self.state) = (row, kind, state)
        self.linked = linked?.slug == row.fields["note"]?["slug"]?.text ? linked : nil
        let shown = Self.edit(row, kind), isOpen = state == "pending"
        edit = isOpen ? typed ?? shown : shown
        lost = isOpen || typed == shown ? nil : typed.flatMap(Self.words)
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
        default: nil
        }
    }

    private static func words(_ edit: CardEdit) -> String? {
        switch edit {
        case .note(let title, let body), .skill(let title, let body): "\(title)\n\n\(body)"
        default: nil
        }
    }
    private static func trimmed(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var isPending: Bool { state == "pending" }
    /// There is something to press yet: a queued task can still run past a hold.
    var isOpen: Bool { isPending || (kind == .todo && state == "queued" && canForce) }

    private var data: JSON? { row.fields[["proposal": "run", "sprout": "plan", "send": "card", "routine": "card", "coordination": "card"][row.kind] ?? row.kind] }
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
        }
    }

    var status: (text: String, tone: Look.Tone)? {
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
        }
        if !isPending, let result = row.text("result"), result.lowercased() != status?.text.lowercased() { all.append(.quiet(result)) }
        return all.filter { $0 != .text("") && $0 != .quiet("") }
    }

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
        }
    }
    var refusal: String? { isPending ? [.note, .skill, .todo].contains(kind) ? "Dismiss" : "Cancel" : nil }
    var canEdit: Bool { isPending && (kind == .note || kind == .skill) }
    /// Pictures of the chat that go into the note.
    var pictures: Int { kind == .note && isPending ? Int(row.fields["imageCount"]?.number ?? 0) : 0 }

    /// Why it can't be confirmed as it is.
    func problem(isPrivate: Bool, isBusy: Bool, bean: String) -> String? {
        switch kind {
        case .proposal where isBusy: "\(bean) is still answering."
        case .todo where isPrivate: "This chat is off the record, so it can't queue tasks. Ask in a new chat."
        case .send where chosen == nil: "Pick a conversation first."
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
    private(set) var copied: Set<String> = []
    private var withoutPictures: Set<String> = []
    /// How often another device was first.
    private(set) var losses = 0
    /// Answered from here, or already counted.
    private var told: Set<String> = []
    /// The chat's note, once it is here.
    var linked: Note?
    /// The one that is open to be changed.
    var editing: Editing?

    init(shell: Shell, chat: UUID) { (self.shell, self.chat) = (shell, chat) }

    func card(_ row: WireRow) -> Card? { Card(row, typed: typed[row.id], skills: shell.skills.map(\.name), linked: linked) }
    /// As the chat has it now.
    func card(_ id: String) -> Card? { shell.view(of: chat)?.rows.first { $0.id == id }.flatMap(card) }

    /// Why nothing can be pressed now, or why it can't be confirmed (`problem`).
    var blocked: String? {
        let mac = shell.store.selected?.name ?? "your Mac", meta = shell.view(of: chat)?.meta
        if !shell.isCurrent(chat) {
            if case .ended = shell.state { return "Not connected to \(mac). This may have been answered there." }
            return "Connecting to \(mac)…"
        }
        return meta?["readOnly"] == .bool(true) || meta?["unreadable"] == .bool(true) ? "This chat is read-only for now." : nil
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
            if card.kind == .proposal { try await shell.run(card.row, in: chat) }
            else { try await shell.answer(card.id, ask.tap, edits: ask.edits, asNew: ask.asNew, includeImages: ask.includeImages, in: chat) }
        }
    }

    func dismiss(_ card: Card) { act(on: card, answers: true) { [shell, chat] in try await shell.intend(.cardDismiss(cardId: card.id), in: chat) } }

    func edit(_ card: Card) { editing = Editing(id: card.id) }
    func type(_ edit: CardEdit, into id: String) { typed[id] = edit }

    /// What was typed goes onto the card, for every device. When it can't, it stays here, and goes with the confirm.
    func keep(_ id: String) {
        guard let card = card(id), card.isPending, let edit = typed[id] else { return }
        if edit == Card.edit(card.row, card.kind) { return typed[id] = nil }
        act(on: card) { [shell, chat] in try await shell.intend(.cardEdit(cardId: id, edit), in: chat) }
    }

    func copy(_ card: Card) {
        UIPasteboard.general.string = card.lost
        copied.insert(card.id)
    }

    /// Another device was first.
    func lose(_ id: String) { if told.insert(id).inserted { losses += 1 } }

    /// The cards that wait for an answer; nil = the core hasn't said yet, and what was answered before this chat was opened is no news.
    var waiting: Set<String>? {
        guard shell.isCurrent(chat), let rows = shell.view(of: chat)?.rows else { return nil }
        return Set(rows.filter { card($0)?.isPending == true }.map(\.id))
    }
    /// One that the person only looks at was answered elsewhere.
    func settle(_ old: Set<String>?, _ new: Set<String>?) {
        guard let old, let new else { return }
        told.subtract(new.subtracting(old)) // it waits again
        for id in old.subtracting(new) where card(id)?.row.text("actedBy") != nil { lose(id) }
    }

    /// The name to look up among the skills there are.
    func skill(of card: Card) -> String? { card.kind == .skill && card.isPending && blocked == nil ? card.row.fields["skill"]?["name"]?.text : nil }
    func askSkills() { shell.askSkills() }

    private func act(on card: Card, answers: Bool = false, _ what: @escaping () async throws -> Void) {
        let id = card.id, mine = typed[id]
        guard going.insert(id).inserted else { return }
        problems[id] = nil
        if answers { told.insert(id) }
        Task {
            defer { going.remove(id) }
            do {
                try await what()
                if typed[id] == mine { typed[id] = nil }
            } catch is LinkEnd {
                // Nobody knows: the card says that there is no connection, and then what became of it.
            } catch {
                let by = (error as? Shell.Refused)?.by, isBehind = self.card(id)?.state == card.state
                if answers { told.remove(id) }
                if by != nil || !isBehind { lose(id) }
                if isBehind { problems[id] = by.map { "Already answered on \(Card.device($0))." } ?? error.localizedDescription }
            }
        }
    }
}

struct CardView: View {
    let card: Card
    /// nil = it is only to read.
    let acts: CardActs?
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            head
            CardAnswer(card: card, acts: acts)
            if card.kind == .send, card.isPending, let acts { destination(acts) }
            ForEach(Array(card.parts.enumerated()), id: \.offset) { part($0.element) }
            if let acts, card.isOpen { foot(acts) }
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
            Text(verbatim: card.title).font(.headline).accessibilityAddTraits(.isHeader)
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
        }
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
                if at == 0 {
                    Button { acts.press(action.press, card) } label: {
                        Text(verbatim: action.title).bold().foregroundStyle(isOn ? Color.onAccent : .dim).padding(.horizontal, 16).padding(.vertical, 8).frame(minHeight: 44)
                            .background(isOn ? Color.accentInk : .quiet, in: .rect(cornerRadius: 22)).contentShape(.rect)
                    }
                    .buttonStyle(.plain).disabled(!isOn)
                } else { LinkButton(title: action.title) { acts.press(action.press, card) }.disabled(!isOn) }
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
