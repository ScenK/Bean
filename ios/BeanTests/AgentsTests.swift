import XCTest
@testable import Bean
@testable import BeanLink

@MainActor
final class AgentsTests: XCTestCase {
    private let names = Names(bean: "Mocha", mac: "Studio")
    private func row(_ id: String, _ kind: String, _ more: [String: JSON] = [:]) -> WireRow { WireRow(id: id, kind: kind, more) }
    private func texts(_ all: String...) -> JSON { .array(all.map(JSON.string)) }
    private func meta(_ json: String, over base: JSON = Sample.saved) throws -> JSON {
        guard case .object(let mine) = base, case .object(let more) = try JSONDecoder().decode(JSON.self, from: Data(json.utf8)) else { throw CancellationError() }
        return .object(mine.merging(more) { $1 })
    }

    // MARK: the rules

    /// The desktop's own cases (mentions.test.ts).
    func testWhoAMessageNames() {
        func parse(_ text: String) -> [String] { let it = Mentions.parse(text); return it.recipients + [it.ask] }
        XCTAssertEqual(parse("@claude fix it"), ["claude", "fix it"])
        XCTAssertEqual(parse("  ＠Codex"), ["codex", ""])
        XCTAssertEqual(parse("@bean, @claude: look"), ["bean", "claude", "look"])
        XCTAssertEqual(parse("look at this @agy @agy"), ["agy", "look at this"])
        XCTAssertEqual(parse("ask @claude and @codex to race"), ["claude", "codex", "ask @claude and @codex to race"])
        XCTAssertEqual(parse("请@claude看一下"), ["claude", "请@claude看一下"])
        XCTAssertEqual(parse("@claude keep \\@codex"), ["claude", "keep @codex"])
        for text in ["@claudette", "@codex/x", "@claude-x", "me@claude.ai", "@claude.ai", "`@claude`", "> @claude", "```\n@claude\n```", "~~~\n@claude", "``a ` @claude``", "a `@claude", "", "@"] { XCTAssertEqual(Mentions.parse(text).recipients, [], text) }
        XCTAssertEqual(parse("```\nx\n```\n@claude go"), ["claude", "```\nx\n```\n@claude go"])
        XCTAssertEqual(Agents.route("go on", to: "codex"), .init(to: ["codex"], ask: "go on", isNamed: false))
        XCTAssertEqual(Agents.route("@bean go on", to: "codex"), .init(to: ["bean"], ask: "go on", isNamed: true))
        // What goes back to Bean's composer names nobody new.
        for text in ["ask @claude", "> quoted\nask @codex now", "`@agy` and @agy"] {
            let again = Mentions.parse(Mentions.forBean(text))
            XCTAssertEqual(again.recipients, ["bean"], text)
            XCTAssertEqual(again.ask, text)
        }
        XCTAssertEqual(Mentions.forBean("plain"), "plain")
    }

    func testTheNameBeingTyped() {
        XCTAssertEqual(["@", "hi @co", "hi@co", "`@co", "@claude ", "x"].map(Mentions.token), ["@", "@co", nil, nil, nil, nil])
        XCTAssertEqual(Mentions.adding("codex", to: "hi @co"), "hi @codex ")
        XCTAssertEqual(Mentions.adding("codex", to: "hi"), "hi @codex ")
        XCTAssertEqual(AgentStrip.offered(["codex", "claude"], token: nil, names), ["bean", "claude", "codex"])
        XCTAssertEqual(AgentStrip.offered(["codex", "claude"], token: "@c", names), ["claude", "codex"])
        XCTAssertEqual(AgentStrip.offered(["codex"], token: "@mo", names), ["bean"])
    }

    func testTheNumberOfAnImage() {
        let rows = [row("a", "user", ["text": .string("[Image #3] and [Image #12]")]), row("b", "user", ["text": .string("x"), "display": .string("[Image #14]")]), row("c", "reply", ["text": .string("[Image #99]")])]
        XCTAssertEqual(ImageLabels.next([], draft: "", held: []), 1)
        XCTAssertEqual(ImageLabels.next(rows, draft: "", held: []), 15)
        XCTAssertEqual(ImageLabels.next(rows, draft: "[Image #20]", held: [7]), 21)
        XCTAssertEqual(ImageLabels.next(rows, draft: "", held: [30]), 31)
        XCTAssertEqual(ImageLabels.next([], draft: "[Image #999999999]", held: []), ImageLabels.most)
        XCTAssertEqual(ImageLabels.all(in: "[Image #0] [Image #1234567890] [image #2] [Image #5]"), [5])
    }

    func testWhatEachOneGets() {
        let image = ImageData(data: Data([1]), mimeType: "image/jpeg"), chat = UUID()
        func request(_ text: String, skill: (String, String)? = nil, labels: [Int] = [4], images: [ImageData]? = nil) -> JSON {
            let send = RoomSend(chatId: chat, mountId: chat, clientMsgId: chat, message: text, quote: RoomQuote(id: "q", from: "user", text: "[Image #2]"), images: images ?? [image])
            return Agents.request(send, Agents.route(text, to: "bean"), skill: skill, labels: labels, held: [2: "two", 3: "three", 4: "four"], project: "/p", pick: ["claude": .init(model: "m"), "agy": .init()], incarnation: "i").json
        }
        // Bean sees the pictures, the agents read their numbers; the row has the person's own words.
        let both = request("@bean @claude see [Image #3]")
        XCTAssertEqual(both["message"], .string("see [Image #3]"))
        XCTAssertEqual(both["agentText"], .string("see [Image #3]\n\n[Image #4]"))
        XCTAssertEqual(both["bean"], .bool(true))
        XCTAssertEqual(both["to"], texts("claude"))
        XCTAssertEqual(both["images"]?.list?.count, 1)
        XCTAssertEqual(both["staged"]?.list?.map { $0["id"] }, [.string("three"), .string("four")], "never the quote's")
        XCTAssertEqual(both["picks"], .object(["claude": .object(["model": .string("m")])]))
        XCTAssertEqual(both["projectPath"], .string("/p"))
        let alone = request("@claude see")
        XCTAssertEqual(alone["message"], .string("see\n\n[Image #4]"))
        XCTAssertNil(alone["agentText"])
        XCTAssertNil(alone["images"])
        XCTAssertNil(alone["bean"])
        XCTAssertEqual(request("@claude")["message"], .string("[Image #4]"))
        XCTAssertEqual(request("@bean @claude")["message"], .string("(image)"))
        let skill = request("@claude /draft-reply now", skill: ("Draft reply", "now"))
        XCTAssertEqual(skill["message"], .string("/draft-reply now"))
        XCTAssertEqual(skill["agentText"], .string("now\n\n[Image #4]"))
        XCTAssertEqual(skill["skill"], .object(["name": .string("Draft reply"), "rest": .string("now")]))
        XCTAssertNil(request("@claude hi", labels: [], images: [])["staged"])
    }

    func testWhereAgentsWork() throws {
        let demo = [ProjectInfo(name: "demo", path: "/demo")], here = try meta(#"{"project":{"path":"/demo","name":"demo","pinned":false}}"#)
        XCTAssertEqual(Agents.gate(nil, projects: nil), .pick)
        XCTAssertEqual(Agents.gate(Sample.saved, projects: demo), .pick)
        XCTAssertEqual(Agents.gate(nil, projects: []), .ready(""), "there is nothing to pick")
        XCTAssertEqual(Agents.gate(here, projects: demo), .ready("/demo"))
        XCTAssertEqual(Agents.gate(here, projects: [ProjectInfo(name: "x", path: "/x")]), .pick, "it isn't configured any more")
        XCTAssertEqual(Agents.gate(try meta(#"{"project":{"path":"","name":"scratch","pinned":false}}"#), projects: demo), .ready(""))
        XCTAssertEqual(Agents.gate(try meta(#"{"live":[{"agent":"claude","sessionId":"s","state":"open","turns":1}]}"#), projects: demo), .ready(nil))
        XCTAssertEqual(ProjectSheet.sorted(demo + [ProjectInfo(name: "x", path: "/x")], last: "/x").map(\.name), ["x", "demo"])
    }

    func testWhatIsSaidOfAgents() throws {
        XCTAssertNil(Agents.relay(Sample.saved))
        XCTAssertEqual(Agents.relay(try meta(#"{"relay":{"enabled":true,"passed":2,"max":6}}"#)), "Let them talk · 2 of 6")
        XCTAssertEqual(Agents.relay(try meta(#"{"relay":{"enabled":true,"passed":6,"max":6,"paused":true}}"#)), "Let them talk · paused. Send a message to go on.")
        let live = Live.all(try meta(#"{"live":[{"agent":"claude","sessionId":"s","projectName":"demo","model":"m","state":"busy","turns":3},{"agent":"codex","sessionId":"t","state":"stopping","turns":0}]}"#))
        XCTAssertEqual(live.map(\.words), ["Working…", "Stopping…"])
        XCTAssertEqual(live[0].detail, "demo · m")
        XCTAssertEqual(live[0].turns, 3)

        let held = try XCTUnwrap(BotHeld(try meta(#"{"botHeld":{"agent":"claude"},"binding":{"generation":"g"}}"#))), ended = try XCTUnwrap(BotHeld(try meta(#"{"botHeld":{"agent":"claude","ended":true}}"#)))
        func route(_ text: String) -> Agents.Route { Agents.route(text, to: "bean") }
        XCTAssertEqual(held.words(names), "Claude Code · running in Discord bot")
        XCTAssertEqual(ended.words(names), "Claude Code · ended")
        XCTAssertTrue(held.takes(route("@claude hi")))
        XCTAssertNil(held.refusal(route("@claude hi"), hasMore: false, names))
        XCTAssertNil(held.refusal(route("hi"), hasMore: false, names), "Bean answers all the same")
        XCTAssertEqual(held.refusal(route("@claude hi"), hasMore: true, names), "Only words can go to Claude Code while it runs in the Discord bot.")
        for text in ["@codex hi", "@bean @claude hi"] { XCTAssertTrue(held.refusal(route(text), hasMore: false, names)!.hasPrefix("Claude Code · running in Discord bot. "), text) }
        XCTAssertFalse(ended.takes(route("@claude hi")))
        XCTAssertNil(ended.refusal(route("@codex hi"), hasMore: true, names))
    }

    func testWhatARowOffers() {
        let receipt: JSON = .object(["agent": .string("claude"), "sessionId": .string("s")]), open = [Live(agent: "claude", id: "s", state: "open", turns: 1)]
        XCTAssertEqual(Agents.continues(row("e", "status", ["receipt": receipt]), clis: ["claude"], live: []), "claude")
        XCTAssertNil(Agents.continues(row("e", "status", ["receipt": receipt, "exiting": .string("s")]), clis: ["claude"], live: []))
        XCTAssertNil(Agents.continues(row("e", "delegate", ["receipt": receipt]), clis: ["codex"], live: []))
        XCTAssertNil(Agents.continues(row("e", "delegate", ["receipt": receipt]), clis: ["claude"], live: open))
        let rows = [row("u", "user", ["targets": texts("bean", "claude", "codex")]), row("r", "reply", ["agent": .string("claude")])]
        XCTAssertEqual(Agents.retryWarning(rows, row: "u", agent: "codex", names), " — Codex will see Claude Code's reply")
        XCTAssertEqual(Agents.retryWarning(rows, row: "u", agent: "bean", names), "")
        XCTAssertEqual(Agents.retryWarning(rows, row: "u", agent: "claude", names), "")
    }

    // MARK: their cards

    private let proposal = JSON.object(["projectPath": .string("/demo"), "instruction": .string("Fix it"), "composedPrompt": .string("Fix it, please"), "cli": .string("claude")])
    private let choices = Card.Choices(projects: [ProjectInfo(name: "demo", path: "/demo")], clis: ["codex", "claude"])

    func testTheCardOfABackgroundAgent() throws {
        func card(_ state: String, _ more: [String: JSON] = [:], typed: CardEdit? = nil, _ choices: Card.Choices? = nil) -> Card {
            Card(row("d", "delegate", ["state": .string(state), "proposal": proposal].merging(more) { $1 }), typed: typed, choices: choices ?? self.choices)!
        }
        let pending = card("pending")
        XCTAssertEqual(pending.parts, [.text("Fix it"), .fold("Prompt", "Fix it, please")])
        XCTAssertEqual([pending.title, pending.note, pending.actions.first?.title, pending.refusal], ["Delegate", "background agent", "Delegate", "Dismiss"])
        XCTAssertEqual(pending.request(.confirm, pictures: false).edits, .delegate(prompt: "Fix it, please", projectPath: "/demo", cli: "claude"))
        let mine = CardEdit.delegate(prompt: "Mine", projectPath: "", cli: "codex", model: "m", effort: "high")
        XCTAssertEqual(card("pending", typed: mine).parts, [.text("Fix it"), .text("Mine")], "what was changed is shown")
        XCTAssertEqual(card("pending", typed: mine).request(.confirm, pictures: false).edits, mine)
        XCTAssertEqual(card("running", typed: mine).lost, "Mine")
        XCTAssertNil(card("running", typed: .delegate(prompt: "Fix it, please", projectPath: "", cli: nil)).lost)
        XCTAssertEqual(card("pending", [:], .init(clis: [])).problem(isPrivate: false, isBusy: false, bean: "Mocha"), "No agent is turned on in Settings.")

        let running = card("running", ["tail": texts("bash: ls"), "taskId": .string("t")])
        XCTAssertEqual(running.parts, [.fold("Output (1)", "bash: ls")])
        XCTAssertEqual(running.task, "t")
        XCTAssertEqual(running.note, "Claude Code · demo")
        XCTAssertEqual(card("done", ["result": .string("All good"), "tail": texts("x")]).parts, [.fold("Result", "All good")])
        XCTAssertEqual(card("failed", ["error": .string("No"), "final": .string("Half")]).parts, [.fold("Reply", "Half"), .problem("No")])
        for state in ["failed", "interrupted"] { XCTAssertEqual(card(state, ["completionUnconfirmed": .bool(true)]).status?.text, "Unconfirmed") }
        XCTAssertEqual(card("done", ["continued": .bool(true)]).title, "↻ continuing")
        XCTAssertTrue(card("done", [:], .init(granted: "d")).parts.contains(.quiet("Follow-ups continue this session without asking, until 30 minutes pass without one.")))
    }

    func testWhenARunCanBeAskedForAgain() {
        func again(_ states: [String], unsure: Bool = false, isBusy: Bool = false) -> String? {
            Card.runAgain(states.enumerated().map { row("d\($0)", "delegate", ["state": .string($1), "completionUnconfirmed": .bool(unsure)]) } + [row("u", "user")], isBusy: isBusy)
        }
        for state in ["failed", "cancelled", "interrupted", "expired"] { XCTAssertEqual(again(["done", state]), "d1", state) }
        for state in ["pending", "starting", "running", "done", "dismissed"] { XCTAssertNil(again(["failed", state]), "only the latest: \(state)") }
        XCTAssertNil(again(["failed"], unsure: true))
        XCTAssertNil(again(["failed"], isBusy: true))
        XCTAssertNil(again([]))
        func title(_ state: String, _ id: String) -> String? { Card(row("d", "delegate", ["state": .string(state)]), choices: .init(runAgain: id))!.again }
        XCTAssertEqual(title("failed", "d"), "Run again")
        XCTAssertEqual(title("expired", "d"), "Start again")
        XCTAssertNil(title("failed", "other"))
    }

    func testAnOffer() {
        func card(_ offer: String, state: String = "pending", typed: CardEdit? = nil, _ choices: Card.Choices) -> Card {
            Card(row("o", "offer", ["state": .string(state), "offer": try! JSONDecoder().decode(JSON.self, from: Data(offer.utf8)), "error": .string("No room.")]), typed: typed, choices: choices)!
        }
        let named = card(#"{"projectPath":"/demo","instruction":"Fix it","cli":"codex","model":"m"}"#, choices)
        XCTAssertEqual(named.edit, .offer(cli: "codex", projectPath: "/demo", model: "m"))
        XCTAssertEqual(named.parts, [.text("This looks like a job for Codex in demo."), .quiet("Fix it"), .problem("Didn't start: No room.")])
        XCTAssertEqual([named.actions.first?.title, named.refusal], ["Start", "Not now"])
        XCTAssertEqual(card(#"{"projectPath":"/gone","cli":"agy","model":"m"}"#, choices).edit, .offer(cli: "claude", projectPath: ""), "what isn't there is never started")
        XCTAssertEqual(card("{}", typed: .offer(cli: "codex", projectPath: "/demo", effort: "low"), choices).edit, .offer(cli: "codex", projectPath: "/demo", effort: "low"))
        let none = card("{}", .init(clis: []))
        XCTAssertNil(none.edit)
        XCTAssertNotNil(none.problem(isPrivate: false, isBusy: false, bean: "Mocha"))
        XCTAssertEqual(card("{}", state: "dismissed", choices).status?.text, "Not now")
    }

    // MARK: on a core

    private func start(_ rows: [WireRow] = [], meta: JSON = Sample.saved, cold: Bool = false) async throws -> (shell: Shell, wire: FakeWire, chat: UUID, talk: Talk) {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString), store = MacStore(root: root), wire = FakeWire(), chat = UUID()
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        try store.add(Mac(name: "Studio", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:one"))
        await wire.shows(rows, meta: meta)
        let shell = Shell(store: store, dial: { _ in Shell.Dialed(wire: wire) {} }, clear: { _ in }, pause: { _ in .seconds(60) })
        shell.resume()
        if !cold { shell.open(chat) }
        shell.askSkills()
        try await until { shell.projects != nil && (cold || shell.isCurrent(chat)) }
        return (shell, wire, chat, shell.talk(in: chat))
    }
    private func until(line: UInt = #line, _ ok: () async throws -> Bool) async throws {
        for _ in 0..<500 {
            if try await ok() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("never", line: line)
        throw CancellationError()
    }
    private func photo() -> Photo { Photo(image: ImageData(data: Data([1]), mimeType: "image/jpeg")) }

    func testAMessageToAnAgentAsksForItsProjectFirst() async throws {
        let (shell, wire, chat, talk) = try await start([row("u", "user", ["text": .string("[Image #8]")])])
        talk.text = "@claude fix it"
        talk.photos = [photo(), photo()]
        talk.picks = ["claude": .init(model: "m")]
        XCTAssertNil(shell.blocked(chat))
        XCTAssertTrue(shell.needsProject(chat))
        shell.send(in: chat)
        XCTAssertEqual(talk.text, "@claude fix it", "nothing went out")
        shell.send(in: chat, project: "/demo")
        XCTAssertTrue(talk.isEmpty)
        try await until { talk.sent.isEmpty }
        let sent = await wire.toAgents, images = await wire.images, toBean = await wire.sent
        XCTAssertEqual(sent.count, 1)
        XCTAssertTrue(toBean.isEmpty)
        XCTAssertEqual(sent[0].message, "fix it\n\n[Image #9] [Image #10]")
        XCTAssertEqual(sent[0].staged, [.init(id: "image 1", label: 9), .init(id: "image 2", label: 10)])
        XCTAssertEqual([sent[0].projectPath, sent[0].incarnation, sent[0].picks["claude"]?.model], ["/demo", "i", "m"])
        XCTAssertEqual(images.map(\.incarnation), ["i", "i"])
        for image in images { XCTAssertEqual(image.json["chatId"], .string(chat.uuidString.lowercased())) }
        XCTAssertEqual(talk.to, "claude", "it goes on with the agent")
        // A number in the person's words still names its image.
        talk.text = "again [Image #9]"
        shell.send(in: chat, project: "/demo")
        try await until { await wire.toAgents.count == 2 }
        let next = await wire.toAgents[1]
        XCTAssertEqual(next.staged, [.init(id: "image 1", label: 9)])
    }

    func testARefusedMessageToAgentsComesBack() async throws {
        let (shell, wire, chat, talk) = try await start(cold: true)
        await wire.answers(agents: [.success(.refused("Already working in x.", code: "project", actedBy: nil))])
        talk.text = "@claude fix it"
        talk.photos = [photo()]
        shell.send(in: chat, project: "/demo")
        try await until { talk.problem == "Not sent: Already working in x." }
        XCTAssertEqual(talk.text, "@claude fix it")
        XCTAssertEqual(talk.photos.count, 1)
        XCTAssertTrue(talk.staged.isEmpty)
        XCTAssertNil(shell.view(of: chat))
        let first = await (wire.images[0], wire.toAgents[0])
        XCTAssertEqual(first.0.mountId, first.1.mountId, "the core holds the image for that mount")
        XCTAssertNil(first.0.incarnation)
        XCTAssertEqual(first.1.create, RoomCreate())
        try await until { await wire.released.contains(first.0.mountId) }
        XCTAssertNotEqual(talk.mount, first.0.mountId)
        shell.send(in: chat, project: "/demo")
        try await until { shell.view(of: chat) != nil && talk.sent.isEmpty }
    }

    func testAnImageThatComesTooLateIsNoOnes() async throws {
        // The chat went off the record meanwhile.
        let (shell, wire, chat, talk) = try await start(cold: true)
        await wire.answers(holdingImages: true)
        (talk.text, talk.photos) = ("@claude look", [photo()])
        shell.send(in: chat, project: "")
        try await until { await wire.images.count == 1 }
        shell.startPrivate(chat)
        await wire.release()
        try await until { talk.problem == "Not sent: \(ImageLabels.refused)" }
        var sent = await wire.toAgents
        XCTAssertTrue(sent.isEmpty && talk.staged.isEmpty)
        XCTAssertEqual(shell.blocked(chat), ImageLabels.refused)

        // The connection ended.
        let (other, late, there, said) = try await start()
        await late.answers(holdingImages: true)
        (said.text, said.photos) = ("@claude look", [photo()])
        other.send(in: there, project: "")
        try await until { await late.images.count == 1 }
        other.close()
        await late.release()
        try await until { said.problem == "Not sent: the connection was lost." }
        sent = await late.toAgents
        XCTAssertTrue(sent.isEmpty && said.staged.isEmpty)
        XCTAssertEqual(said.photos.count, 1)
    }

    func testImagesForAgentsStayOutOfAPrivateChat() async throws {
        for meta in [Sample.incognito, Sample.sticky] {
            let (shell, wire, chat, talk) = try await start(meta: meta)
            (talk.text, talk.photos) = ("@claude look", [photo()])
            XCTAssertEqual(shell.blocked(chat), ImageLabels.refused)
            shell.send(in: chat, project: "")
            talk.text = "look"
            XCTAssertNil(shell.blocked(chat), "Bean may see them")
            (talk.text, talk.photos) = ("@claude look", [])
            XCTAssertNil(shell.blocked(chat))
            let images = await wire.images
            XCTAssertTrue(images.isEmpty)
        }
        // A new one that had some already.
        let (shell, wire, chat, talk) = try await start(cold: true)
        talk.hold("x", as: 1, in: nil)
        shell.startPrivate(chat)
        try await until { await wire.images.count == 1 }
        let asked = await wire.images[0]
        XCTAssertEqual(asked.what, .invalidate(stickyPrivate: true))
        XCTAssertNil(asked.incarnation)
        XCTAssertTrue(talk.staged.isEmpty)
    }

    func testWhatKeepsAMessageFromAnAgent() async throws {
        let (shell, _, chat, talk) = try await start()
        for (text, why) in [("@claude", "Add a message to send to Claude Code."), ("@agy hi", "Antigravity isn't installed or turned off in Settings."), ("@claude hi", nil), ("@bean hi", nil)] {
            talk.text = text
            XCTAssertEqual(shell.blocked(chat), why, text)
        }
    }

    func testOnlyTheOneThatMissedItIsAskedAgain() async throws {
        let (shell, wire, chat, _) = try await start(), missed = row("s", "status", ["deliveryRetry": .object(["rowId": .string("u1"), "agent": .string("codex")])])
        try await shell.retryLeg(missed, in: chat)
        try await shell.retryLeg(missed, in: chat)
        let legs = await wire.legs, sent = await wire.toAgents
        XCTAssertTrue(sent.isEmpty)
        XCTAssertEqual(legs.map(\.rowId), ["u1", "u1"])
        XCTAssertEqual(legs.map(\.agent), ["codex", "codex"])
        XCTAssertEqual(legs.map(\.incarnation), ["i", "i"])
        XCTAssertNotEqual(legs[0].clientMsgId, legs[1].clientMsgId)
        await wire.answers(agents: [.success(.refused("It is gone.", code: "gone", actedBy: nil))])
        do { try await shell.retryLeg(missed, in: chat); XCTFail("not refused") } catch { XCTAssertEqual(error.localizedDescription, "It is gone.") }
    }

    func testWordsToTheAgentTheBotHas() async throws {
        let (shell, wire, chat, talk) = try await start(meta: try meta(#"{"botHeld":{"agent":"claude"},"binding":{"generation":"g"}}"#))
        talk.text = "@claude go on"
        XCTAssertFalse(shell.needsProject(chat))
        shell.send(in: chat)
        try await until { await wire.lived == [.botSteer(text: "go on", generation: "g")] }
        await wire.answers(refusing: "It ended.")
        talk.text = "more"
        shell.send(in: chat)
        try await until { talk.problem == "Not sent: It ended." }
        XCTAssertEqual(talk.text, "more")
    }

    func testWhoTheChatTalksToFollowsItsAgents() async throws {
        let ended = row("e", "status", ["receipt": .object(["agent": .string("codex"), "sessionId": .string("t")])])
        let (shell, wire, chat, talk) = try await start([ended], meta: try meta(#"{"live":[{"agent":"claude","sessionId":"s","state":"open","turns":1},{"agent":"codex","sessionId":"t","state":"open","turns":1}]}"#))
        func refused(_ what: RoomLiveDo) async { do { try await shell.live(what, in: chat); XCTFail("not refused") } catch { XCTAssertEqual(error.localizedDescription, "No.") } }
        await wire.answers(refusing: "No.")
        await refused(.resume(rowId: "e"))
        XCTAssertEqual(talk.to, "bean")
        await wire.answers()
        try await shell.live(.resume(rowId: "e"), in: chat)
        XCTAssertEqual(talk.to, "codex")
        await wire.answers(refusing: "No.")
        await refused(.end(sessionIds: ["t"]))
        XCTAssertEqual(talk.to, "codex")
        await wire.answers()
        try await shell.live(.end(sessionIds: ["s"]), in: chat)
        XCTAssertEqual(talk.to, "codex", "another one ended")
        try await shell.live(.end(sessionIds: ["s", "t"]), in: chat)
        XCTAssertEqual(talk.to, "bean")
    }

    func testARefusedOfferLeavesTheChatWithWhomItWas() async throws {
        let (shell, wire, chat, talk) = try await start([row("o", "offer", ["state": .string("pending"), "offer": .object([:])])])
        await wire.taps([.success(.refused("No.", actedBy: nil))])
        do { try await shell.answer("o", .confirm, edits: .offer(cli: "codex", projectPath: ""), in: chat); XCTFail("not refused") } catch { XCTAssertEqual(talk.to, "bean") }
    }

    func testASkillForABackgroundAgentWaitsForATap() async throws {
        let (shell, wire, chat, talk) = try await start(cold: true)
        var cards = CardActs(shell: shell, chat: chat)
        await wire.hasSkill("review-pr", target: nil)
        try await shell.loadSkills()
        talk.text = "/review-pr 7 — now"
        shell.send(in: chat)
        XCTAssertEqual(talk.text, "")
        var card = try XCTUnwrap(cards.local.flatMap(cards.card))
        XCTAssertNil(cards.blocked)
        var tapped = await wire.tapped
        XCTAssertTrue(tapped.isEmpty)
        talk.text = "/review-pr 8"
        XCTAssertEqual(shell.blocked(chat), "Start or dismiss the card above first.")
        shell.send(in: chat)
        XCTAssertEqual(talk.card?.id, card.id, "the first one still waits")
        talk.text = ""
        cards.pick(.delegate(prompt: "P", projectPath: "/demo", cli: "codex"), on: card)
        // The person looks at another chat, and comes back.
        cards = CardActs(shell: shell, chat: chat)
        card = try XCTUnwrap(cards.card(card.id))
        XCTAssertEqual(card.edit, .delegate(prompt: "P", projectPath: "/demo", cli: "codex"))
        cards.press(.confirm, card)
        try await until { talk.card == nil && shell.view(of: chat) != nil }
        tapped = await wire.tapped
        XCTAssertEqual(tapped.map(\.cardId), [card.id])
        XCTAssertEqual(tapped[0].local, .skill(name: "review-pr", rest: "7 — now"))
        XCTAssertEqual(tapped[0].edits, .delegate(prompt: "P", projectPath: "/demo", cli: "codex"))
        XCTAssertEqual(tapped[0].create, RoomCreate())
        let did = await wire.did, opened = await wire.opened
        XCTAssertEqual(did, [], "the core knows nothing of it before the tap")
        XCTAssertEqual(opened.last?.mount, tapped[0].mountId)
    }

    func testARunIsStoppedAndAskedForAgain() async throws {
        let (shell, wire, chat, _) = try await start([row("d", "delegate", ["state": .string("running"), "taskId": .string("t"), "proposal": proposal])])
        let cards = CardActs(shell: shell, chat: chat)
        cards.stop(try XCTUnwrap(cards.card("d")))
        try await until { cards.going.isEmpty }
        cards.again(try XCTUnwrap(cards.card("d")))
        try await until { cards.going.isEmpty }
        let did = await wire.did
        XCTAssertEqual(did.first, "stop task(\"t\")")
        XCTAssertTrue(did.last!.hasPrefix("delegateRetry(cardId: \"d\", newCardId: \""))
    }

    /// The card on the core has no place for it.
    func testAnOffersEffortIsKeptUntilItStarts() async throws {
        let (shell, wire, chat, talk) = try await start([row("o", "offer", ["state": .string("pending"), "offer": .object(["projectPath": .string("/demo"), "instruction": .string("x")])])])
        let cards = CardActs(shell: shell, chat: chat), mine = CardEdit.offer(cli: "codex", projectPath: "/demo", model: "m", effort: "high")
        cards.pick(mine, on: try XCTUnwrap(cards.card("o")))
        try await until { cards.going.isEmpty }
        XCTAssertEqual(talk.to, "bean")
        cards.press(.confirm, try XCTUnwrap(cards.card("o")))
        try await until { cards.going.isEmpty }
        XCTAssertEqual(talk.to, "codex", "the person talks to the agent it starts")
        let did = await wire.did, tapped = await wire.tapped
        XCTAssertEqual(did, ["\(RoomIntent.cardEdit(cardId: "o", mine))"])
        XCTAssertEqual(tapped.map(\.edits), [mine])
        XCTAssertEqual(tapped.map(\.incarnation), ["i"])
    }
}
