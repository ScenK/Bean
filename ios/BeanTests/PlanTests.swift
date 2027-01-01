import XCTest
@testable import Bean
@testable import BeanLink

@MainActor
final class PlanTests: XCTestCase {
    private func json(_ text: String) -> JSON { try! JSONDecoder().decode(JSON.self, from: Data(text.utf8)) }
    /// Check, fix by Claude with two rounds, push with a question, and a note.
    private let steps = """
        {"projectPath":"/demo","noteFinale":{"title":"Trip"},"steps":[{"kind":"command","id":"s1","command":"pnpm test"},\
        {"kind":"delegate","id":"s2","cli":"claude","instruction":"Fix it","gate":{"onFail":{"goto":"s1","maxRounds":2}}},\
        {"kind":"command","id":"s3","command":"git push","checkpoint":"push","gate":{"onFail":"stop"}}]}
        """
    private func row(_ state: String = "started", run: String? = nil, plan: String? = nil, id: String = "c", _ more: [String: JSON] = ["planId": .string("p1")]) -> WireRow {
        WireRow(id: id, kind: "plan", ["plan": json(plan ?? steps), "state": .string(state)].merging(run.map { ["run": json($0)] } ?? [:]) { $1 }.merging(more) { $1 })
    }
    private func run(_ state: String, at: Int? = 1, _ statuses: [String] = ["passed", "running", "pending"], rounds: [Int] = [1, 0, 0], more: String = "") -> String {
        let all = zip(statuses, rounds).enumerated().map { "{\"id\":\"s\($0 + 1)\",\"status\":\"\($1.0)\",\"rounds\":\($1.1)}" }.joined(separator: ",")
        return "{\"generation\":4,\"cause\":\"user\",\"state\":\"\(state)\",\"stepIndex\":\(at.map(String.init) ?? "null"),\"steps\":[\(all)]\(more)}"
    }
    private func at(_ state: String, _ index: Int? = 1, plan: String? = "p1") -> JSON {
        var it: [String: JSON] = ["cardId": .string("c"), "state": .string(state), "generation": .int(4), "totalSteps": .int(3)]
        if let plan { it["planId"] = .string(plan) }
        if let index { (it["stepIndex"], it["stepId"]) = (.int(index), .string("s\(index + 1)")) }
        guard case .object(let saved) = Sample.saved else { return .null }
        return .object(saved.merging(["plan": .object(it)]) { $1 })
    }
    private func progress(_ state: String = "interrupted", current: Int = 2, _ statuses: [String] = ["passed", "passed", "pending"], expired: Bool? = nil) -> PlanProgress {
        PlanProgress(planId: "p1", steps: [.init(id: "s1", who: "command"), .init(id: "s2", who: "claude"), .init(id: "s3", who: "command")], statuses: statuses, rounds: [1, 1, 0], current: current, state: state, expired: expired)
    }

    // MARK: the rules

    func testWhatItsCardSays() throws {
        let plan = try XCTUnwrap(Plan(row(run: run("running", ["passed", "running", "pending"], rounds: [1, 1, 0], more: #","reassigned":[{"stepId":"s2","from":"codex","cli":"claude"}]"#))))
        XCTAssertEqual(plan.title, "Plan · 3 steps")
        XCTAssertEqual(plan.steps.map(plan.label), ["Check", "Claude Code (was Codex)", "Check"])
        XCTAssertEqual(plan.steps.map(plan.word), ["done", "round 2/2", ""])
        XCTAssertEqual(plan.steps.map(plan.failLine), ["if it fails, the plan stops", "if it fails, back to 1 · max 2", "if it fails, the plan stops"])
        XCTAssertEqual(plan.steps.map(\.asks), [false, false, true])
        XCTAssertEqual(plan.disclosure, "Runs in the background, on demand until you pick a schedule in Sprouts. Each run updates one living note. It notifies you when a run fails too. "
            + "It won't ask before the step that asks for approval here — a sprout runs them unattended.")
        XCTAssertNil(Plan(row("pending", [:]))?.status)
        for (state, words) in [("starting", "Starting…"), ("cancelled", "Cancelled"), ("expired", "Expired")] { XCTAssertEqual(Plan(row(state, [:]))?.status?.text, words) }
        for (state, words) in [("running", "Running"), ("paused", "Paused"), ("checkpoint", "Waiting for you"), ("done", "Finished"), ("failed", "Failed"), ("stopped", "Stopped"), ("interrupted", "Interrupted")] {
            XCTAssertEqual(Plan(row(run: run(state)))?.status?.text, words)
        }
        XCTAssertEqual(Plan(row(run: run("done", at: nil, more: #","reason":"No note""#)))?.status?.text, "Finished — no note")
        XCTAssertEqual(Plan(row(run: run("interrupted", at: nil, more: #","expired":{"stepIndex":2}"#)))?.status?.text, "Expired")
    }

    func testItIsDrawnNativelyAndOnlyWhatIsNoPlanIsnt() {
        XCTAssertEqual(Look(row("pending", [:]), Names()), .card)
        XCTAssertEqual(Look(WireRow(id: "x", kind: "plan", ["state": .string("pending")]), Names(mac: "Studio")), .inert("", hint: "Answer it on Studio."))
    }

    /// The desktop's `planAsk` and `pausedKind`.
    func testWhatEachPressAsks() throws {
        func presses(_ state: String, _ card: String?, index: Int? = 1, plan: String? = "p1") throws -> [PlanAt.Button] { try XCTUnwrap(PlanAt(at(state, index, plan: plan))).buttons(card.flatMap { Plan(row(run: $0)) }) }
        func button(_ title: String, _ ask: RoomPlanDo) -> PlanAt.Button { .init(title: title, ask: ask) }
        func go(_ title: String, _ what: RoomPlanDo.Go) -> PlanAt.Button { button(title, .go(what, planId: "p1", generation: 4)) }
        let stop = button("Stop", .stop(planId: "p1"))
        XCTAssertEqual(try presses("starting", nil, index: nil, plan: nil), [button("Stop", .stopCard(cardId: "c"))])
        XCTAssertEqual(try presses("running", run("running")), [button("Pause", .pause(planId: "p1", generation: 4, state: "running", stepId: "s2")), stop])
        XCTAssertEqual(try presses("running", nil, index: nil).first, button("Pause", .pause(planId: "p1", generation: 4, state: "running", stepId: nil)))
        XCTAssertEqual(try presses("checkpoint", nil, index: 2), [button("Continue", .approve(planId: "p1", stepId: "s3", generation: 4)), stop])
        XCTAssertEqual(try presses("paused", run("paused")), [go("Resume", .resume), go("Skip", .skip), stop])
        XCTAssertEqual(try presses("paused", run("paused", ["passed", "failed", "pending"])), [go("Retry", .resume), go("Skip", .skip), stop])
        XCTAssertEqual(try presses("paused", run("paused", at: 2)), [go("Run again", .resume), go("Skip", .skip), stop])
        XCTAssertEqual(try presses("paused", run("paused", ["passed", "failed", "pending"], more: #","exhausted":true"#)), [go("One more", .oneMore), go("Skip", .skip), button("End", .stop(planId: "p1"))])
        XCTAssertEqual(try presses("paused", nil), [stop]) // its card isn't here yet
        XCTAssertNil(PlanAt(Sample.saved))
        XCTAssertNil(PlanAt(at("done")))

        let note = try XCTUnwrap(Plan(row(run: run("done", at: nil, more: #","note":{"slug":"trip","title":"Trip","version":3}"#))))
        XCTAssertEqual(note.undo, .undoNote(planId: "p1", version: 3))
        XCTAssertTrue(note.canGraduate)
        XCTAssertEqual(Plan(row(run: run("done", at: nil), ["planId": .string("p1"), "sprout": .string("trip")]))?.canGraduate, false)
    }

    /// As the core reads them (`RoomPlanDo`), and a card's cancel.
    func testWhatGoesOverTheWire() {
        func same(_ what: RoomPlanDo, _ expected: String, line: UInt = #line) { XCTAssertEqual(JSON.fields(what.fields), json(expected), line: line) }
        same(.stop(planId: "p1"), #"{"do":"stop","planId":"p1"}"#)
        same(.stopCard(cardId: "c"), #"{"do":"stop","cardId":"c"}"#)
        same(.pause(planId: "p1", generation: 4, state: "checkpoint", stepId: "s3"), #"{"do":"pause","planId":"p1","generation":4,"state":"checkpoint","stepId":"s3"}"#)
        same(.pause(planId: "p1", generation: 4, state: "running", stepId: nil), #"{"do":"pause","planId":"p1","generation":4,"state":"running","stepId":null}"#)
        same(.approve(planId: "p1", stepId: "s3", generation: 4), #"{"do":"approve","planId":"p1","stepId":"s3","generation":4}"#)
        for go in ["resume", "retry", "skip", "oneMore", "continueExpired"] { same(.go(.init(rawValue: go)!, planId: "p1", generation: 4), #"{"do":"\#(go)","planId":"p1","generation":4}"#) }
        same(.reassign(planId: "p1", stepId: "s2", cli: "codex", generation: 4), #"{"do":"reassign","planId":"p1","stepId":"s2","cli":"codex","generation":4}"#)
        same(.graduate(planId: "p1", name: "trip"), #"{"do":"graduate","planId":"p1","name":"trip"}"#)
        same(.undoNote(planId: "p1", version: 3), #"{"do":"undoNote","planId":"p1","version":3}"#)
        same(.status(planId: "p1"), #"{"do":"status","planId":"p1"}"#)
    }

    func testWhatTheBarSays() throws {
        func words(_ state: String, _ card: String?, index: Int? = 1) throws -> String { try XCTUnwrap(PlanAt(at(state, index))).words(card.flatMap { Plan(row(run: $0)) }, bean: "Mocha") }
        XCTAssertEqual(try words("starting", nil), "Starting the plan…")
        XCTAssertEqual(try words("running", run("running")), "Step 2 of 3 · Claude Code working")
        XCTAssertEqual(try words("running", run("running", more: #","active":{"kind":"review"}"#)), "Step 2 of 3 · Mocha is reviewing")
        XCTAssertEqual(try words("running", nil), "Step 2 of 3 · Working")
        XCTAssertEqual(try words("checkpoint", run("checkpoint", at: 2), index: 2), "Step 3 of 3 · Waiting for approval")
        XCTAssertEqual(try words("paused", run("paused", at: 2, more: #","reason":"Paused by you.""#), index: 2), "Step 3 of 3 · Paused by you. — the check may have finished meanwhile; Run again repeats it")
        XCTAssertEqual(try words("paused", run("paused", more: #","exhausted":true"#)), "Step 2 of 3 · Out of rounds")
    }

    func testAPausedStepCanGoToAnotherAgent() throws {
        let now = try XCTUnwrap(PlanAt(at("paused"))), card = try XCTUnwrap(Plan(row(run: run("paused", ["passed", "failed", "pending"], more: #","reassignable":true"#))))
        XCTAssertEqual(now.others(card, ["claude", "codex"]), ["codex"])
        XCTAssertEqual(now.others(Plan(row(run: run("paused"))), ["claude", "codex"]), [])
        XCTAssertEqual(now.reassign(to: "codex"), .reassign(planId: "p1", stepId: "s2", cli: "codex", generation: 4))
        XCTAssertEqual(now.question(card, to: "codex"), "Run step 2 with Codex instead of Claude Code? Claude Code may have left partial changes in the project.")
    }

    func testWhenItEndsByItself() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let now = Date(timeIntervalSince1970: 1_798_675_200) // midnight
        func expiry(_ minutes: Double) -> String { let it = Plan.expiry(now.addingTimeInterval(minutes * 60), now: now, calendar: calendar); return it.text + (it.isSoon ? "!" : "") }
        XCTAssertEqual([61, 60, 41.5, 0.2, -3].map(expiry), ["expires today 1:01", "expires in 60 min!", "expires in 42 min!", "expires in 1 min!", "expires in 1 min!"])
        XCTAssertEqual(expiry(24 * 60 + 65), "expires tomorrow 1:05")
    }

    /// core's `planAgain` and `restOfPlan`.
    func testWhatIsLeftOfAPlan() throws {
        let cut = row(run: run("interrupted", at: nil))
        func again(_ card: WireRow, _ progress: PlanProgress?, later: [WireRow] = []) -> Plan.Again? { Plan(card, progress)?.again(in: [card] + later, progress) }
        let waited = try XCTUnwrap(again(cut, progress()))
        XCTAssertEqual([waited.label, waited.note, waited.newNote], ["Continue from step 3", "", ""])
        XCTAssertEqual(waited.plan["steps"]?.list?.compactMap { $0["id"]?.text }, ["s3"])
        XCTAssertEqual(waited.plan["noteFinale"]?["title"]?.text, "Trip")
        let whole = try XCTUnwrap(again(cut, progress(current: 1, ["passed", "interrupted", "pending"])))
        XCTAssertEqual(whole.label, "Run the whole plan again")
        XCTAssertEqual(whole.note, "Step 2 goes back to step 1 when it fails, so the plan can only run again as a whole. Step 2 may already have done some of this.")
        XCTAssertEqual(whole.plan, json(steps))
        XCTAssertEqual(again(cut, progress("interrupted", ["passed", "passed", "interrupted"]))?.newNote, "Step 1 may already have done some of this.")

        XCTAssertNil(again(cut, nil))
        XCTAssertNil(again(cut, progress("done")))
        XCTAssertNil(again(cut, progress(), later: [row("pending", id: "d", [:])]))
        XCTAssertNotNil(again(cut, progress(), later: [row("cancelled", id: "d", [:])]))
        XCTAssertNil(again(row(run: run("interrupted", at: nil), ["planId": .string("other")]), progress()))
    }

    func testTheTwoWaysOnNeverShareACard() throws {
        let held = row(run: run("interrupted", at: nil, ["passed", "passed", "pending"], more: #","expired":{"stepIndex":2},"continuable":true"#)), plan = try XCTUnwrap(Plan(held, progress(expired: true)))
        XCTAssertEqual(plan.continuing?.title, "Continue from step 3…")
        XCTAssertEqual(plan.continuing?.ask, .go(.continueExpired, planId: "p1", generation: 4))
        XCTAssertNil(plan.again(in: [held], progress(expired: true)))
        // The core restarted: it holds the plan no more.
        let lost = row(run: run("checkpoint", at: 2, more: #","continuable":true"#), ["ranAs": .string("p1")]), after = try XCTUnwrap(Plan(lost, progress(expired: true)))
        XCTAssertEqual(after.status?.text, "Expired")
        XCTAssertNil(after.continuing)
        XCTAssertEqual(after.again(in: [lost], progress(expired: true))?.label, "Continue from step 3")
        XCTAssertEqual(Plan(lost, progress())?.run?.reason, "Interrupted at step 3 of 3. Nothing is running.")
    }

    // MARK: with the core

    private func start(_ rows: [WireRow], meta: JSON = Sample.saved, chat: UUID = UUID(), progress: PlanProgress? = nil) async throws -> (shell: Shell, acts: CardActs, wire: FakeWire, chat: UUID) {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString), store = MacStore(root: root), wire = FakeWire()
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        try store.add(Mac(name: "Studio", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:one"))
        await wire.shows(rows, meta: meta)
        await wire.hasPlan(progress: progress)
        let shell = Shell(store: store, dial: { _ in Shell.Dialed(wire: wire) {} }, clear: { _ in }, pause: { _ in .seconds(60) })
        shell.resume()
        shell.open(chat)
        try await until { shell.isCurrent(chat) }
        let acts = CardActs(shell: shell, chat: chat)
        await acts.readProgress()
        return (shell, acts, wire, chat)
    }
    private func until(line: UInt = #line, _ ok: () async throws -> Bool) async throws {
        for _ in 0..<500 {
            if try await ok() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("never", line: line)
        throw CancellationError()
    }

    func testStartAndCancelNameTheCard() async throws {
        let (_, acts, wire, _) = try await start([row("pending", [:])]), plan = try XCTUnwrap(acts.plan("c"))
        XCTAssertEqual(acts.waiting, ["c"])
        acts.start(plan)
        acts.start(plan) // a double tap
        try await until { await wire.tapped.count == 1 && acts.going.isEmpty }
        let tap = await wire.tapped[0]
        XCTAssertEqual([tap.cardId, tap.tap.rawValue, tap.incarnation], ["c", "confirm", "i"])
        XCTAssertNil(tap.local)
        acts.cancel(plan)
        try await until { await wire.did.contains("\(RoomIntent.planCancel(cardId: "c"))") }
    }

    func testNoPlanStartsInHomeOrOffTheRecord() async throws {
        for (chat, meta, why) in [(homeChat, Sample.saved, "Plans run in a task chat, not in Home — start a task chat for this."),
                                  (UUID(), Sample.incognito, "Plans run in a saved task chat — this one isn't saved (or is off the record)."), (UUID(), Sample.sticky, "Plans run in a saved task chat — this one isn't saved (or is off the record).")] {
            let (_, acts, wire, _) = try await start([row("pending", [:])], meta: meta, chat: chat)
            XCTAssertEqual(acts.refusal, why)
            acts.start(try XCTUnwrap(acts.plan("c")))
            XCTAssertEqual(acts.going, [])
            let tapped = await wire.tapped
            XCTAssertEqual(tapped, [])
        }
    }

    func testAPressThatCameTooLateSaysSoAndAsksWhereThePlanIs() async throws {
        let (_, acts, wire, _) = try await start([row(run: run("checkpoint", at: 2))], meta: at("checkpoint", 2)), approve = RoomPlanDo.approve(planId: "p1", stepId: "s3", generation: 4)
        await wire.hasPlan([.success(.refused("The plan moved on.", actedBy: "mac")), .success(.done), .success(.refused("The plan moved on."))])
        acts.plan(approve, for: PlanBar.id)
        try await until { acts.going.isEmpty }
        XCTAssertEqual(acts.news[PlanBar.id], "Approved on Mac")
        XCTAssertNil(acts.problems[PlanBar.id])
        acts.plan(approve, for: PlanBar.id)
        try await until { acts.going.isEmpty }
        XCTAssertEqual(acts.problems[PlanBar.id], "The plan moved on.")
        let planned = await wire.planned
        XCTAssertEqual(planned, [approve, .status(planId: "p1"), approve, .status(planId: "p1")])
    }

    func testAReadOnlyChatCanStillStopItsPlan() async throws {
        guard case .object(let now) = at("running") else { return XCTFail() }
        let (_, acts, _, _) = try await start([row(run: run("running"))], meta: .object(now.merging(["readOnly": .bool(true)]) { $1 }))
        XCTAssertNil(acts.blocked(.stop(planId: "p1")))
        XCTAssertNotNil(acts.blocked(.go(.skip, planId: "p1", generation: 4)))
    }

    func testWhatIsLeftWaitsHereUntilStart() async throws {
        let (shell, acts, wire, chat) = try await start([row(run: run("interrupted", at: nil))], progress: progress()), plan = try XCTUnwrap(acts.plan("c"))
        acts.add(try XCTUnwrap(acts.again(plan)), from: plan)
        let rest = try XCTUnwrap(acts.local.flatMap { Plan($0) })
        XCTAssertEqual([rest.state, rest.steps[0].id], ["pending", "s3"])
        XCTAssertNil(acts.again(plan)) // once
        var tapped = await wire.tapped
        XCTAssertEqual(tapped, [])

        await wire.taps([.failure(LinkEnd(.lost("gone")))])
        acts.start(rest)
        try await until { acts.going.isEmpty }
        XCTAssertEqual(acts.local?.id, rest.id) // nobody knows
        XCTAssertNotNil(acts.problems[rest.id])

        await wire.taps([.success(.refused("That plan can't go on from here any more — ask Bean for a new one.", actedBy: nil))])
        acts.start(rest)
        try await until { acts.going.isEmpty }
        XCTAssertNil(acts.local)
        XCTAssertEqual(shell.talk(in: chat).problem, "That plan can't go on from here any more — ask Bean for a new one.")
        tapped = await wire.tapped
        XCTAssertEqual(tapped.map(\.cardId), [rest.id, rest.id])
        XCTAssertEqual(tapped.map(\.local), [.restOfPlan(cardId: "c"), .restOfPlan(cardId: "c")])
        XCTAssertEqual(tapped.map(\.incarnation), ["i", "i"])
        XCTAssertNotNil(acts.again(plan))
    }

    func testARestThatStartedAfterAllGoesFromHere() async throws {
        let (shell, _, wire, chat) = try await start([row(run: run("interrupted", at: nil))])
        shell.talk(in: chat).card = row("pending", id: "new", ["fromCardId": .string("c")])
        await wire.shows([row(run: run("interrupted", at: nil)), row("starting", id: "new", [:])])
        shell.connect()
        try await until { shell.isCurrent(chat) }
        XCTAssertNil(shell.talk(in: chat).card)
    }

    func testAFinishedPlanBecomesASprout() async throws {
        let (_, acts, wire, _) = try await start([row(run: run("done", at: nil))])
        acts.name(try XCTUnwrap(acts.plan("c")))
        XCTAssertEqual(acts.sproutName, "Trip")
        acts.sproutName = "  Trip check "
        acts.graduate("c")
        try await until { await wire.planned == [.graduate(planId: "p1", name: "Trip check")] }
    }
}
