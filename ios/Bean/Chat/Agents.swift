import BeanLink
import Foundation

// The rules for the chat's live agents, the desktop's (mentions.ts, agent-mode.ts, fan-out.ts): change both sides together.

nonisolated enum Agents {
    static let all = ["claude", "codex", "opencode", "agy"]

    /// Who a message goes to, and the words that go out. `to` = who the chat's messages go to when it names nobody.
    struct Route: Equatable {
        var to: [String], ask: String, isNamed: Bool
        var agents: [String] { to.filter { $0 != "bean" } }
        var hasBean: Bool { to.contains("bean") }
    }
    static func route(_ text: String, to: String) -> Route {
        let found = Mentions.parse(text)
        return found.recipients.isEmpty ? Route(to: [to], ask: text.trimmingCharacters(in: .whitespacesAndNewlines), isNamed: false) : Route(to: found.recipients, ask: found.ask, isNamed: true)
    }

    /// "Claude Code and Codex"
    static func names(_ agents: [String], _ names: Names) -> String { agents.map { names.of($0) }.formatted(.list(type: .and).locale(Locale(identifier: "en_US"))) }

    enum Gate: Equatable { case ready(String?), pick }
    /// Where a message's agents work. An agent never starts in a folder the person wasn't shown: `pick` asks. `projects` nil = not known yet. A chat whose agents
    /// run is held to their folder, which the core knows; "" = Bean's scratch workspace.
    static func gate(_ meta: JSON?, projects: [ProjectInfo]?) -> Gate {
        let path = meta?["project"]?["path"]?.text
        if !Live.all(meta).isEmpty { return .ready(path) }
        if let path, path.isEmpty || projects?.contains(where: { $0.path == path }) != false { return .ready(path) }
        return projects?.isEmpty == true ? .ready("") : .pick
    }

    /// The message as the core takes it. `labels` = the numbers its photos were staged under; `held` = every staged image of this chat, by number.
    static func request(_ send: RoomSend, _ route: Route, skill: (name: String, rest: String)?, labels: [Int], held: [Int: String], project: String?, pick: [String: RoomAgentSend.Pick], incarnation: String?) -> RoomAgentSend {
        let marks = labels.map { "[Image #\($0)]" }.joined(separator: " ")
        func marked(_ words: String) -> String { [words, marks].filter { !$0.isEmpty }.joined(separator: "\n\n") }
        // With Bean or a skill the row keeps the person's words alone, and only the agents read the numbers.
        let isApart = !marks.isEmpty && (route.hasBean || skill != nil)
        var request = RoomAgentSend(chatId: send.chatId, mountId: send.mountId, clientMsgId: send.clientMsgId, message: isApart ? route.ask.isEmpty ? Say.image : route.ask : marked(route.ask),
                                    to: route.agents, incarnation: incarnation, bean: route.hasBean ? true : nil, create: send.create)
        if isApart { request.agentText = marked(skill?.rest ?? route.ask) }
        request.skill = skill.map { .init(name: $0.name, rest: $0.rest) }
        request.projectPath = project
        request.picks = pick.filter { route.agents.contains($0.key) }
        request.quote = send.quote
        if route.hasBean { request.images = send.images }
        // Only what the person's own words name: never a number that stands in a quote or in the skill.
        request.staged = ImageLabels.all(in: marked(skill?.rest ?? route.ask)).sorted().compactMap { label in held[label].map { .init(id: $0, label: label) } }
        return request
    }

    /// An agent that reads this message late sees what the others said to it meanwhile.
    static func retryWarning(_ rows: [WireRow], row: String, agent: String, _ names: Names) -> String {
        guard agent != "bean", let at = rows.firstIndex(where: { $0.id == row }), rows[at].kind == "user" else { return "" }
        let replied = (rows[at].fields["targets"]?.list?.compactMap(\.text) ?? []).filter { other in
            other != "bean" && other != agent && rows[(at + 1)...].contains { $0.kind == "reply" && $0.text("agent") == other && !$0.isOn("streaming") }
        }
        return replied.isEmpty ? "" : " — \(names.of(agent)) will see \(self.names(replied, names))'s reply"
    }

    /// The agent whose session a row can open again, when it isn't open already.
    static func continues(_ row: WireRow, clis: [String], live: [Live]) -> String? {
        guard row.kind == "delegate" || row.kind == "status", row.text("exiting") == nil, row.fields["receipt"]?["sessionId"]?.text != nil,
              let agent = row.fields["receipt"]?["agent"]?.text, clis.contains(agent), !live.contains(where: { $0.agent == agent }) else { return nil }
        return agent
    }

    /// `RoomMeta.relay`, only to read.
    static func relay(_ meta: JSON?) -> String? {
        guard let relay = meta?["relay"], relay["enabled"] == .bool(true) else { return nil }
        return relay["paused"] == .bool(true) ? "Let them talk · paused. Send a message to go on." : "Let them talk · \(Int(relay["passed"]?.number ?? 0)) of \(Int(relay["max"]?.number ?? 0))"
    }
}

/// An agent's open session in a chat (`RoomMeta.live`).
nonisolated struct Live: Equatable, Identifiable {
    let agent: String, id: String, state: String, turns: Int
    var project: String?, model: String?, effort: String?
    var isBusy: Bool { state == "busy" }

    static func all(_ meta: JSON?) -> [Live] {
        (meta?["live"]?.list ?? []).compactMap { one in
            guard let agent = one["agent"]?.text, let id = one["sessionId"]?.text else { return nil }
            return Live(agent: agent, id: id, state: one["state"]?.text ?? "open", turns: Int(one["turns"]?.number ?? 0), project: one["projectName"]?.text, model: one["model"]?.text, effort: one["effort"]?.text)
        }
    }
    var words: String { ["starting": "Starting…", "busy": "Working…", "stopping": "Stopping…"][state] ?? "Open" }
    var detail: String { [project, model, effort].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ") }
}

/// The Discord bot runs the session of the chat's thread, or did.
nonisolated struct BotHeld: Equatable {
    let agent: String, hasEnded: Bool
    /// Of the link to Discord.
    let generation: String?

    init?(_ meta: JSON?) {
        guard let held = meta?["botHeld"], let agent = held["agent"]?.text else { return nil }
        (self.agent, hasEnded, generation) = (agent, held["ended"] == .bool(true), meta?["binding"]?["generation"]?.text)
    }
    func words(_ names: Names) -> String { "\(names.of(agent)) · \(hasEnded ? "ended" : "running in Discord bot")" }

    /// The words go to that agent, there.
    func takes(_ route: Agents.Route) -> Bool { !hasEnded && route.agents == [agent] && !route.hasBean }
    func refusal(_ route: Agents.Route, hasMore: Bool, _ names: Names) -> String? {
        guard !hasEnded, !route.agents.isEmpty else { return nil }
        if !takes(route) { return "\(words(names)). Once it ends, continue live here to bring other agents into this chat." }
        return hasMore ? "Only words can go to \(names.of(agent)) while it runs in the Discord bot." : generation == nil ? "\(words(names)). Write to it there." : nil
    }
}

/// `[Image #N]`, which is how words name a staged image.
nonisolated enum ImageLabels {
    static let most = 999_999_999
    static let refused = "Images can't be sent to agents in an off-the-record chat — turn off private mode or ask Bean instead."

    static func all(in text: String) -> Set<Int> { Set(text.matches(of: /\[Image #(\d{1,9})\]/).compactMap { Int($0.1) }.filter { $0 > 0 }) }

    /// The lowest number nothing here uses.
    /// shortcut: rows above those held aren't looked at, and the core keeps count only while the chat is open there; page back first if a number is ever seen twice.
    static func next(_ rows: [WireRow], draft: String, held: some Sequence<Int>) -> Int {
        let said = rows.filter { $0.kind == "user" }.flatMap { [$0.text("text"), $0.text("display")] }.compactMap { $0 } + [draft]
        return min(most, max(said.flatMap(all).max() ?? 0, held.max() ?? 0) + 1)
    }
}

/// `@agent` anywhere in what is typed, but for code and quoted lines (mentions.ts).
nonisolated enum Mentions {
    static func isAt(_ c: Character) -> Bool { c == "@" || c == "＠" }
    private static func isCJK(_ c: Character) -> Bool { String(c).contains(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/) }
    private static func isWord(_ c: Character) -> Bool { c == "_" || c.isLetter || c.isNumber }
    private static func opens(_ t: [Character], _ at: Int) -> Bool { at == 0 || (t[at - 1] != "\\" && (!isWord(t[at - 1]) || isCJK(t[at - 1]))) }

    /// The one named behind the `@` at `at`, and where the name ends.
    private static func name(_ t: [Character], _ at: Int) -> (agent: String, end: Int)? {
        let after = String(t[(at + 1)..<min(at + 9, t.count)]).lowercased()
        guard let agent = (["bean"] + Agents.all).first(where: after.hasPrefix), case let end = at + 1 + agent.count else { return nil }
        guard end < t.count else { return (agent, end) }
        if "/-_".contains(t[end]) || (isWord(t[end]) && !isCJK(t[end])) { return nil }
        if t[end] == ".", end + 1 < t.count, t[end + 1].isASCII, t[end + 1].isLetter || t[end + 1].isNumber { return nil }
        return (agent, end)
    }

    /// Three or more of ` or ~ after at most three spaces: which, how many, and the rest of the line.
    private static func fence(_ line: ArraySlice<Character>) -> (mark: Character, count: Int, rest: ArraySlice<Character>)? {
        let text = line.drop { $0 == " " }
        guard line.count - text.count <= 3, let mark = text.first, mark == "`" || mark == "~", case let rest = text.drop(while: { $0 == mark }), text.count - rest.count >= 3 else { return nil }
        return (mark, text.count - rest.count, rest)
    }

    private static func scan(_ t: [Character]) -> (spans: [(range: Range<Int>, agent: String)], escapes: Set<Int>, guarded: [Range<Int>]) {
        var spans: [(range: Range<Int>, agent: String)] = [], escapes: Set<Int> = [], guarded: [Range<Int>] = [], i = 0, startsLine = true
        func lineEnd(_ from: Int) -> Int { t[from...].firstIndex(where: \.isNewline) ?? t.count }
        while i < t.count {
            if startsLine {
                let end = lineEnd(i), line = t[i..<end]
                if let open = fence(line), open.mark == "~" || !open.rest.contains("`") {
                    var last = end // one that nobody closes goes to the end
                    while last < t.count {
                        let next = last + 1
                        last = lineEnd(next)
                        if let close = fence(t[next..<last]), close.mark == open.mark, close.count >= open.count, close.rest.allSatisfy(\.isWhitespace) { break }
                    }
                    guarded.append(i..<last)
                    i = last
                    startsLine = false
                    continue
                }
                if line.first(where: { !$0.isWhitespace }) == ">" {
                    guarded.append(i..<end)
                    i = end
                    startsLine = false
                    continue
                }
            }
            startsLine = t[i].isNewline
            if t[i] == "`" {
                let count = t[i...].prefix { $0 == "`" }.count, end = lineEnd(i)
                var at = i + count, close: Int?
                while close == nil, at < end {
                    let run = t[at..<end].prefix { $0 == "`" }.count
                    if run == count { close = at + run }
                    at += max(run, 1)
                }
                guarded.append(i..<(close ?? t.count))
                i = close ?? t.count
            } else if t[i] == "\\", i + 1 < t.count, isAt(t[i + 1]), opens(t, i), name(t, i + 1) != nil {
                escapes.insert(i)
                i += 2
            } else if isAt(t[i]), opens(t, i), let hit = name(t, i) {
                spans.append((i..<hit.end, hit.agent))
                i = hit.end
            } else { i += 1 }
        }
        return (spans, escapes, guarded)
    }

    /// Whom it names, each once; `ask` = without the names it starts and ends with.
    static func parse(_ text: String) -> (recipients: [String], ask: String) {
        let t = Array(text), (spans, escapes, _) = scan(t)
        func separates(_ c: Character) -> Bool { c.isWhitespace || ",，、;；:：".contains(c) }
        func forward(_ i: Int) -> Int { t[i...].firstIndex { !separates($0) } ?? t.count }
        func back(_ i: Int) -> Int { (t[..<i].lastIndex { !separates($0) } ?? -1) + 1 }
        var from = forward(0), to = back(t.count)
        let first = from, last = to
        while let span = spans.first(where: { $0.range.lowerBound == from }) { from = forward(span.range.upperBound) }
        while let span = spans.first(where: { $0.range.upperBound == to }) { to = back(span.range.lowerBound) }
        let start = from == first ? 0 : from, end = to == last ? t.count : to
        let ask = start < end ? String((start..<end).filter { !escapes.contains($0) }.map { t[$0] }) : ""
        var recipients: [String] = []
        for span in spans where !recipients.contains(span.agent) { recipients.append(span.agent) }
        return (recipients, ask.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// Words of a message to Bean, to go out to Bean again and to nobody they name.
    static func forBean(_ text: String) -> String {
        guard !parse(text).recipients.isEmpty else { return text }
        let head = text.contains(/^\s*(?:>|```|~~~)/) ? "@bean\n" : "@bean ", all = Array(head + text), escaped = Set(scan(all).spans.map(\.range.lowerBound).filter { $0 >= head.count })
        return all.indices.map { escaped.contains($0) ? "\\\(all[$0])" : String(all[$0]) }.joined()
    }

    /// The `@…` that is being typed at the end.
    /// shortcut: one in the middle of the words isn't completed, until the field says where its cursor is.
    static func token(_ text: String) -> String? {
        let t = Array(text)
        guard let at = t.lastIndex(where: isAt), t[(at + 1)...].allSatisfy({ $0.isASCII && $0.isLetter }), opens(t, at), !scan(t).guarded.contains(where: { $0.contains(at) }) else { return nil }
        return String(t[at...])
    }

    /// `agent` named in the words: what is being typed is made whole, or it goes to the end.
    static func adding(_ agent: String, to text: String) -> String {
        let before = token(text).map { String(text.dropLast($0.count)) } ?? (text.isEmpty || text.last!.isWhitespace ? text : text + " ")
        return "\(before)@\(agent) "
    }
}
