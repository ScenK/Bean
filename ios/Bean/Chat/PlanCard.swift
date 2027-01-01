import BeanLink
import SwiftUI

/// A plan that Bean proposed, and how it goes. Pure: the words and rules of the desktop's PlanCard.tsx and of core's chat-transcript-cards.ts; change both sides together.
nonisolated struct Plan: Equatable, Identifiable {
    /// What happens when a step fails; `goto` goes round at most `max` times when it goes back.
    enum OnFail: Equatable { case stop, goto(String, max: Int) }
    struct Step: Equatable {
        /// `cli` nil = a command.
        let id: String, cli: String?, text: String, asks: Bool, continues: String?, onFail: OnFail?
    }
    struct Went: Equatable { let id: String, status: String, rounds: Int }
    struct Run: Equatable {
        var generation = 0, state = "running"
        var at: Int?, steps: [Went] = [], expiresAt: Date?, reason: String?
        /// The step it waited at for too long, and whether it can be picked up there.
        var expired: Int?, isContinuable = false
        var isExhausted = false, isReassignable = false
        /// By step, whose it was first.
        var reassigned: [String: String] = [:]
        /// What it does just now: `delegate`, `command`, `review` or `note`.
        var active: String?, agent: String?
        /// The note it saved.
        var note: Int?
        var isOver: Bool { Plan.isOver(state) }
    }
    /// What `again` offers: a new card, and nothing starts by it.
    struct Again: Equatable { let plan: JSON, label: String, note: String, newNote: String }

    let row: WireRow, state: String, steps: [Step], projectPath: String, finale: String?
    private(set) var run: Run?

    var id: String { row.id }
    var planId: String? { row.text("planId") }
    var isPending: Bool { state == "pending" }
    static func isOver(_ state: String) -> Bool { ["done", "stopped", "failed", "interrupted"].contains(state) }

    /// nil = not one. `progress` says where it really ended, when the chat lost it in a restart of the core.
    init?(_ row: WireRow, _ progress: PlanProgress? = nil) {
        guard row.kind == "plan", let state = row.text("state"), let plan = row.fields["plan"], let steps = plan["steps"]?.list else { return nil }
        self.row = row
        self.steps = steps.map { step in
            let onFail = step["gate"]?["onFail"]
            return Step(
                id: step["id"]?.text ?? "", cli: step["kind"]?.text == "command" ? nil : step["cli"]?.text ?? "", text: step["instruction"]?.text ?? step["command"]?.text ?? "",
                asks: step["checkpoint"]?.text == "push", continues: step["continues"]?.text,
                // 3 = core's DEFAULT_GATE_ROUNDS.
                onFail: onFail?["goto"]?.text.map { .goto($0, max: onFail?["maxRounds"]?.number.map { Int($0) } ?? 3) } ?? (onFail == nil ? nil : .stop))
        }
        (projectPath, finale) = (plan["projectPath"]?.text ?? "", plan["noteFinale"]?["title"]?.text)
        var run = row.fields["run"].flatMap(Self.run)
        let isEnded = progress.map { row.text("planId") == nil && row.text("ranAs") == $0.planId && Self.isOver($0.state) } ?? false
        if isEnded, let progress {
            run = run ?? Run()
            (run!.state, run!.at, run!.active, run!.isContinuable) = (progress.state, nil, nil, false)
            run!.steps = progress.steps.enumerated().map { at, step in
                Went(id: step.id, status: progress.statuses.indices.contains(at) ? progress.statuses[at] : "pending", rounds: progress.rounds.indices.contains(at) ? progress.rounds[at] : 0)
            }
            if progress.expired == true { run!.expired = progress.current }
            else if progress.state == "interrupted" { run!.reason = "Interrupted at step \(progress.current + 1) of \(progress.steps.count). Nothing is running." }
        }
        self.state = isEnded ? "started" : state
        self.run = run
    }

    private static func run(_ run: JSON) -> Run? {
        guard let state = run["state"]?.text else { return nil }
        let int = { (value: JSON?) in value?.number.map { Int($0) } }
        return Run(
            generation: int(run["generation"]) ?? 0, state: state, at: int(run["stepIndex"]),
            steps: (run["steps"]?.list ?? []).map { Went(id: $0["id"]?.text ?? "", status: $0["status"]?.text ?? "", rounds: int($0["rounds"]) ?? 0) },
            expiresAt: run["expiresAt"]?.number.map { Date(timeIntervalSince1970: $0 / 1000) }, reason: run["reason"]?.text,
            expired: int(run["expired"]?["stepIndex"]), isContinuable: run["continuable"] == .bool(true), isExhausted: run["exhausted"] == .bool(true), isReassignable: run["reassignable"] == .bool(true),
            reassigned: Dictionary((run["reassigned"]?.list ?? []).compactMap { one in one["stepId"]?.text.flatMap { id in one["from"]?.text.map { (id, $0) } } }) { $1 },
            active: run["active"]?["kind"]?.text, agent: run["active"]?["agent"]?.text, note: int(run["note"]?["version"]))
    }

    // MARK: what it says

    var title: String { "Plan · \(steps.count) step\(steps.count == 1 ? "" : "s")" }

    var status: (text: String, tone: Look.Tone)? {
        switch state {
        case "pending": return nil
        case "starting": return ("Starting…", .info)
        case "cancelled": return ("Cancelled", .info)
        case "expired": return ("Expired", .info)
        default: break
        }
        switch run?.state ?? "running" {
        case "running": return ("Running", .info)
        case "paused": return ("Paused", .info)
        case "checkpoint": return ("Waiting for you", .info)
        // The steps finished, and the note wasn't written.
        case "done": return run?.reason == nil ? ("Finished", .done) : ("Finished — no note", .info)
        case "failed": return ("Failed", .error)
        case "stopped": return ("Stopped", .info)
        case "interrupted": return (run?.expired == nil ? "Interrupted" : "Expired", .info)
        case let other: return (other.capitalized, .info)
        }
    }

    var isEnded: Bool { !isPending && state != "starting" && (state != "started" || run?.isOver ?? true) }

    func label(_ step: Step) -> String {
        guard let cli = step.cli else { return "Check" }
        return Names().of(cli) + (run?.reassigned[step.id].map { " (was \(Names().of($0)))" } ?? "")
    }

    /// What a step does when it fails.
    func failLine(_ step: Step) -> String? {
        switch step.onFail {
        case nil: return step.cli == nil ? "if it fails, the plan stops" : nil
        case .stop: return "if it fails, the plan stops"
        case .goto(let id, let max):
            // Only one that goes back can go round.
            let to = index(id), at = index(step.id)
            return to < at ? "if it fails, back to \(to + 1) · max \(max)" : "if it fails, skip to \(to + 1)"
        }
    }

    func word(_ step: Step) -> String {
        guard let went = run?.steps.first(where: { $0.id == step.id }) else { return "" }
        if went.status == "running", case .goto(_, let max) = step.onFail, went.rounds > 0, went.rounds < max { return "round \(went.rounds + 1)/\(max)" }
        return ["pending": "", "waiting": "waiting for you", "passed": "done"][went.status] ?? went.status
    }
    private func index(_ id: String) -> Int { steps.firstIndex { $0.id == id } ?? -1 }

    /// What saving it as a sprout changes, before it does.
    var disclosure: String {
        let pushes = steps.filter(\.asks).count
        return [
            "Runs in the background, on demand until you pick a schedule in Sprouts.",
            finale == nil ? "" : "Each run updates one living note.",
            "It notifies you when a run fails too.",
            pushes == 0 ? "" : "It won't ask before \(pushes == 1 ? "the step that asks for approval here" : "the \(pushes) steps that ask for approval here") — a sprout runs them unattended.",
        ].filter { !$0.isEmpty }.joined(separator: " ")
    }

    /// core's HOME_PLAN_REFUSED and PLAN_UNSAVED, before it has to say them.
    static func refusal(isHome: Bool, isPrivate: Bool) -> String? {
        isHome ? "Plans run in a task chat, not in Home — start a task chat for this." : isPrivate ? "Plans run in a saved task chat — this one isn't saved (or is off the record)." : nil
    }

    /// When a plan that waits ends by itself: in its last hour how long there is yet.
    static func expiry(_ at: Date, now: Date, calendar: Calendar = .current) -> (text: String, isSoon: Bool) {
        let left = at.timeIntervalSince(now)
        if left <= 3600 { return ("expires in \(max(1, Int((left / 60).rounded(.up)))) min", true) }
        let time = calendar.dateComponents([.hour, .minute], from: at), minute = time.minute ?? 0
        return ("expires \(calendar.isDate(at, inSameDayAs: now) ? "today" : "tomorrow") \(time.hour ?? 0):\(minute < 10 ? "0" : "")\(minute)", false)
    }

    /// Another device was first with the same press.
    static func did(_ what: RoomPlanDo, on device: String) -> String {
        let done = switch what {
        case .approve: "Approved"
        case .go(.resume, _, _): "Resumed"
        case .go(.skip, _, _): "Skipped"
        case .go(.oneMore, _, _): "Continued"
        case .reassign: "Reassigned"
        default: "Done"
        }
        return "\(done) on \(Card.device(device))"
    }

    // MARK: how it goes on

    /// The core still holds the expired plan, and takes it up where it waited.
    var isOffered: Bool { planId != nil && run?.isContinuable == true }
    var continuing: (title: String, ask: RoomPlanDo)? {
        guard isOffered, let planId, let run else { return nil }
        return ("Continue from step \((run.expired ?? 0) + 1)…", .go(.continueExpired, planId: planId, generation: run.generation))
    }
    var undo: RoomPlanDo? { planId.flatMap { id in run?.note.map { .undoNote(planId: id, version: $0) } } }
    var canGraduate: Bool { planId != nil && run?.state == "done" && row.text("sprout") == nil }

    /// core's `planAgain`, which decides once more at Start: a plan that was cut off, and that the core can't pick up, goes on as a new card. Only the chat's last.
    func again(in rows: [WireRow], _ progress: PlanProgress?) -> Again? {
        guard let progress, !isOffered, (planId ?? row.text("ranAs")) == progress.planId, progress.state == "interrupted" || progress.state == "failed", steps.indices.contains(progress.current),
              progress.steps.map(\.id) == steps.map(\.id), progress.steps.map(\.who) == steps.map({ $0.cli ?? "command" }), progress.statuses.count == steps.count, progress.rounds.count == steps.count,
              let plan = row.fields["plan"], case .object(var rest) = plan, let all = plan["steps"]?.list else { return nil }
        let later = rows.drop { $0.id != id }.dropFirst()
        if later.contains(where: { $0.kind == "plan" && !["cancelled", "expired"].contains($0.text("state")) }) { return nil }
        let from = progress.current, why = whole(from)
        if why == nil { rest["steps"] = .array(Array(all.dropFirst(from))) }
        // One that only waited for approval never ran.
        func note(_ step: Int) -> String { [why, progress.statuses[from] == "pending" ? nil : "Step \(step) may already have done some of this."].compactMap { $0 }.joined(separator: " ") }
        return Again(plan: .object(rest), label: why == nil ? "Continue from step \(from + 1)" : "Run the whole plan again", note: note(from + 1), newNote: note(why == nil ? 1 : from + 1))
    }

    /// Why what is left from step `from` on can't run without the steps before.
    private func whole(_ from: Int) -> String? {
        for (at, step) in steps.enumerated().dropFirst(from) {
            if case .goto(let id, _) = step.onFail, index(id) < from { return "Step \(at + 1) goes back to step \(index(id) + 1) when it fails, so the plan can only run again as a whole." }
            if let before = step.continues, index(before) < from { return "Step \(at + 1) continues step \(index(before) + 1)'s session, so the plan can only run again as a whole." }
        }
        return nil
    }

    /// The card `again` adds, which only this device has until Start.
    static func card(_ again: Again, from: String, id: String) -> WireRow {
        WireRow(id: id, kind: "plan", ["plan": again.plan, "state": .string("pending"), "fromCardId": .string(from)].merging(again.newNote.isEmpty ? [:] : ["note": .string(again.newNote)]) { $1 })
    }
}

struct PlanCard: View {
    let plan: Plan
    /// nil = it is only to read.
    let acts: CardActs?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: plan.title).font(.headline).accessibilityAddTraits(.isHeader)
                quiet(acts?.project(plan.projectPath) ?? plan.projectPath)
                if let status = plan.status { Text(verbatim: status.text).font(.footnote.bold()).foregroundStyle(CardView.color(status.tone)).accessibilityIdentifier("card-status") }
            }
            ForEach(Array(plan.steps.enumerated()), id: \.offset) { at, step in self.step(at + 1, step) }
            if let finale = plan.finale { Text(verbatim: "Save new note \"\(finale)\"") }
            if plan.isPending {
                if let note = plan.row.text("note") { quiet(note) }
                quiet("Keeps running if you close this app. Waits up to 24 hours at each approval.")
                quiet("Live agents run with permissions bypassed and may edit the repo's scripts before a command runs. To change the plan, reply to \(acts?.bean ?? "Bean").")
            }
            if let reason = plan.run?.reason, plan.isEnded { quiet(reason) }
            if !plan.isPending, let by = plan.row.text("actedBy") { quiet("Started on \(Card.device(by))") }
            if let run = plan.run, let at = run.expiresAt, run.state == "checkpoint" || run.state == "paused" { PlanExpiry(at: at) }
            if let error = plan.row.text("error") { Text(verbatim: error).font(.footnote).foregroundStyle(Color.problem) }
            if let acts { foot(acts) }
        }
        .foregroundStyle(Color.ink)
        .fixedSize(horizontal: false, vertical: true)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.cell, in: .rect(cornerRadius: 18))
        .overlay { RoundedRectangle(cornerRadius: 18).stroke(Color.line) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("card-plan")
    }

    private func step(_ number: Int, _ step: Plan.Step) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) { head(number, step) }.fixedSize()
                VStack(alignment: .leading, spacing: 2) { head(number, step) }
            }
            // In full: a command runs exactly as shown.
            Text(verbatim: step.text).font(step.cli == nil ? .footnote.monospaced() : .body)
            if step.asks { quiet("asks before it runs") }
            if let line = plan.failLine(step) { quiet(line) }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func head(_ number: Int, _ step: Plan.Step) -> some View {
        if let cli = step.cli, Agents.all.contains(cli) { AgentIcon(agent: cli) }
        Text(verbatim: "\(number). \(plan.label(step))").bold()
        if case let word = plan.word(step), !word.isEmpty { quiet(word) }
    }

    @ViewBuilder private func foot(_ acts: CardActs) -> some View {
        let blocked = acts.blocked, isOff = blocked != nil || acts.going.contains(plan.id), again = acts.again(plan)
        if plan.run?.note != nil {
            HStack(spacing: 12) {
                Text("Note saved").font(.footnote.bold()).foregroundStyle(Color.good)
                if let undo = plan.undo { LinkButton(title: "Undo") { acts.plan(undo, for: plan.id) }.disabled(isOff).accessibilityLabel("Undo the note") }
            }
        }
        if let sprout = plan.row.text("sprout") { Text(verbatim: "Saved as the sprout \"\(sprout)\" — on demand until you pick a schedule").font(.footnote).foregroundStyle(Color.good) }
        if plan.isPending {
            let why = blocked ?? acts.refusal
            if let why { quiet(why).accessibilityIdentifier("card-blocked") }
            problem(acts)
            let buttons = Group {
                MainButton(title: "Start", isOn: why == nil && !isOff) { acts.start(plan) }
                LinkButton(title: "Cancel") { acts.cancel(plan) }.disabled(isOff)
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) { buttons }.fixedSize()
                VStack(alignment: .leading, spacing: 4) { buttons }
            }
        } else {
            problem(acts)
            if let go = plan.continuing {
                quiet("The project may have changed since the earlier steps ran.")
                MainButton(title: go.title, isOn: !isOff) { acts.plan(go.ask, for: plan.id) }
            } else if let again {
                if !again.note.isEmpty { quiet(again.note) }
                MainButton(title: again.label, isOn: !isOff) { acts.add(again, from: plan) }
            }
            if plan.canGraduate { LinkButton(title: "Save as Sprout") { acts.name(plan) }.disabled(isOff) }
        }
    }

    @ViewBuilder private func problem(_ acts: CardActs) -> some View {
        if let news = acts.news[plan.id] { quiet(news) }
        if let problem = acts.problems[plan.id] { Text(verbatim: problem).font(.footnote).foregroundStyle(Color.problem).accessibilityIdentifier("card-problem") }
    }
    private func quiet(_ text: String) -> some View { Text(verbatim: text).font(.footnote).foregroundStyle(Color.dim) }
}

/// Redrawn each minute: "tomorrow" becomes "today", and then it counts.
struct PlanExpiry: View {
    let at: Date
    var body: some View {
        TimelineView(.everyMinute) { _ in
            let (text, isSoon) = Plan.expiry(at, now: .now)
            Text(verbatim: text).font(.footnote).foregroundStyle(isSoon ? Color.problem : .dim).accessibilityIdentifier("plan-expiry")
        }
    }
}
