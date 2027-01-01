import BeanLink
import SwiftUI

/// Where the core says the chat's plan is (`RoomMeta.plan`), and what can be pressed there. A press names what was seen, and the core refuses it once the plan moved on.
nonisolated struct PlanAt: Equatable {
    enum Paused { case exhausted, failed, command, other }
    struct Button: Equatable { let title: String, ask: RoomPlanDo }

    let card: String, plan: String?, state: String, generation: Int, step: String?, index: Int?, total: Int, expiresAt: Date?

    /// nil = no plan is on.
    init?(_ meta: JSON?) {
        guard let it = meta?["plan"], let card = it["cardId"]?.text, let state = it["state"]?.text, !Plan.isOver(state) else { return nil }
        (self.card, self.state, plan, step) = (card, state, it["planId"]?.text, it["stepId"]?.text)
        (generation, index, total) = (Int(it["generation"]?.number ?? 0), it["stepIndex"]?.number.map { Int($0) }, Int(it["totalSteps"]?.number ?? 0))
        expiresAt = it["expiresAt"]?.number.map { Date(timeIntervalSince1970: $0 / 1000) }
    }

    /// Why it is paused, as its card has it; nil = the card isn't here yet, and nobody knows what a press would repeat.
    func paused(_ card: Plan?) -> Paused? {
        guard state == "paused", let card, let run = card.run else { return nil }
        guard let at = run.at, card.steps.indices.contains(at), run.steps.indices.contains(at) else { return .other }
        return run.isExhausted ? .exhausted : run.steps[at].status == "failed" ? .failed : card.steps[at].cli == nil ? .command : .other
    }

    func buttons(_ card: Plan?) -> [Button] {
        guard let plan, state != "starting" else { return [Button(title: "Stop", ask: plan.map { .stop(planId: $0) } ?? .stopCard(cardId: self.card))] }
        let stop = Button(title: "Stop", ask: .stop(planId: plan))
        func go(_ title: String, _ what: RoomPlanDo.Go) -> Button { Button(title: title, ask: .go(what, planId: plan, generation: generation)) }
        switch state {
        case "running": return [Button(title: "Pause", ask: .pause(planId: plan, generation: generation, state: state, stepId: step)), stop]
        case "checkpoint": return (step.map { [Button(title: "Continue", ask: .approve(planId: plan, stepId: $0, generation: generation))] } ?? []) + [stop]
        default: break
        }
        switch paused(card) {
        case .exhausted: return [go("One more", .oneMore), go("Skip", .skip), Button(title: "End", ask: .stop(planId: plan))]
        // The desktop says `resume` for all three: the step runs again.
        case .failed: return [go("Retry", .resume), go("Skip", .skip), stop]
        case .command: return [go("Run again", .resume), go("Skip", .skip), stop]
        case .other: return [go("Resume", .resume), go("Skip", .skip), stop]
        case nil: return [stop]
        }
    }

    func words(_ card: Plan?, bean: String) -> String {
        if state == "starting" { return "Starting the plan…" }
        let at = index ?? card?.run?.at ?? 0, step = card.flatMap { $0.steps.indices.contains(at) ? $0.steps[at] : nil }
        let what: String
        switch state {
        case "running":
            switch card?.run?.active {
            case "delegate": what = "\(Names().of(card?.run?.agent)) working"
            case "command": what = "Running a check"
            case "review": what = "\(bean) is reviewing"
            case "note": what = "Writing the note"
            default: what = step?.cli.map { "\(Names().of($0)) working" } ?? "Working"
            }
        case "checkpoint": what = "Waiting for approval"
        default:
            let kind = paused(card)
            what = (card?.run?.reason ?? (kind == .exhausted ? "Out of rounds" : "Paused")) + (kind == .command ? " — the check may have finished meanwhile; Run again repeats it" : "")
        }
        return "Step \(at + 1) of \(total) · \(what)"
    }

    /// The agents that can take the paused step over.
    func others(_ card: Plan?, _ clis: [String]) -> [String] {
        guard let kind = paused(card), kind != .exhausted, let card, card.run?.isReassignable == true, plan != nil, step != nil, let index, card.steps.indices.contains(index), let mine = card.steps[index].cli else { return [] }
        return Agents.all.filter { clis.contains($0) && $0 != mine }
    }
    func reassign(to cli: String) -> RoomPlanDo? { plan.flatMap { plan in step.map { .reassign(planId: plan, stepId: $0, cli: cli, generation: generation) } } }

    /// What to confirm first: the swap, and the steps `cli` already did.
    func question(_ card: Plan, to cli: String) -> String {
        let at = index ?? 0, names = Names(), from = names.of(card.steps[at].cli)
        let did = card.steps.enumerated().filter { one in one.offset != at && one.element.cli == cli && card.run?.steps.contains { $0.id == one.element.id && $0.rounds > 0 } == true }.map { String($0.offset + 1) }
        let list = did.count > 1 ? "steps \(did.dropLast().joined(separator: ", ")) and \(did.last!)" : "step \(did.first ?? "")"
        return "Run step \(at + 1) with \(names.of(cli)) instead of \(from)? \(from) may have left partial changes in the project." + (did.isEmpty ? "" : " \(names.of(cli)) also did \(list).")
    }
}

/// Over the composer while a plan is on.
struct PlanBar: View {
    let shell: Shell
    let chat: UUID
    let acts: CardActs
    /// Who is to take the step over, for the pause it was picked at.
    @State private var pick: (cli: String, generation: Int)?
    /// What went wrong with a press is said here, not on the card.
    static let id = "plan-bar"

    var body: some View {
        if let now = PlanAt(shell.view(of: chat)?.meta) {
            let card = acts.plan(now.card), others = now.others(card, shell.clis ?? [])
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: now.words(card, bean: shell.bean)).foregroundStyle(Color.ink).padding(.top, 6).accessibilityIdentifier("plan-where")
                if let at = now.expiresAt { PlanExpiry(at: at) }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 16) { buttons(now, card, others) }.fixedSize()
                    VStack(alignment: .leading, spacing: 0) { buttons(now, card, others) }
                }
                if let news = acts.news[Self.id] { Text(verbatim: news).foregroundStyle(Color.dim).padding(.bottom, 6) }
                if let problem = acts.problems[Self.id] { Text(verbatim: problem).foregroundStyle(Color.problem).padding(.bottom, 6).accessibilityIdentifier("plan-problem") }
            }
            .font(.footnote).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 16).frame(maxWidth: 784, alignment: .leading).frame(maxWidth: .infinity)
            .accessibilityElement(children: .contain).accessibilityIdentifier("plan-bar")
            .onChange(of: now) { acts.forget(Self.id) }
            // A paused plan's card may be further up than the rows held: what a press repeats is on it.
            .task(id: now.state == "paused" && card == nil && shell.isCurrent(chat) ? shell.view(of: chat)?.rows.first?.id : nil) {
                if now.state == "paused", card == nil, shell.isCurrent(chat), shell.older(than: chat) == .more { shell.loadOlder(chat) }
            }
            .alert("Use another agent", isPresented: Binding { asked(now, others) != nil } set: { if !$0 { pick = nil } }, presenting: asked(now, others)) { cli in
                Button("Run with \(Names().of(cli))") { if let ask = now.reassign(to: cli) { acts.plan(ask, for: Self.id) } }
                Button("Cancel", role: .cancel) {}
            } message: { cli in if let card { Text(verbatim: now.question(card, to: cli)) } }
        }
    }

    private func asked(_ now: PlanAt, _ others: [String]) -> String? { pick.flatMap { $0.generation == now.generation && others.contains($0.cli) ? $0.cli : nil } }

    @ViewBuilder private func buttons(_ now: PlanAt, _ card: Plan?, _ others: [String]) -> some View {
        ForEach(now.buttons(card), id: \.title) { one in
            LinkButton(title: one.title) { acts.plan(one.ask, for: Self.id) }.disabled(acts.blocked(one.ask) != nil || acts.going.contains(Self.id)).accessibilityIdentifier("plan-\(one.title.lowercased())")
        }
        if !others.isEmpty {
            PickMenu(title: "Use another agent") { ForEach(others, id: \.self) { cli in Button(Names().of(cli)) { pick = (cli, now.generation) } } }.disabled(acts.blocked != nil || acts.going.contains(Self.id))
        }
    }
}
