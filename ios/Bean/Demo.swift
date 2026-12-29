#if DEBUG
import UIKit

/// A stand-in for the page: canned chats with every kind of row, answering what a test or a screenshot needs.
/// `-demo YES`; `-demoRows 200` puts that many older messages above; `-demoState busy` shows a connection problem,
/// `newPosts` posts that wait.
@MainActor
final class Demo {
    static let macs = [
        Mac(id: UUID(uuidString: "00000000-0000-4000-8000-00000000000A")!, name: "MacBook Pro", host: "macbook.local", user: "sam"),
        Mac(id: UUID(uuidString: "00000000-0000-4000-8000-00000000000B")!, name: "Mac Studio", host: "100.64.0.7", user: "sam"),
    ]

    private unowned let shell: Shell
    private var view: ChatView
    private var rows: [Row] = []
    private var chats = Demo.list
    private var sent = 0
    private var answering: Task<Void, Never>?

    init(_ shell: Shell) {
        self.shell = shell
        view = Self.home
    }

    func start() {
        view = Self.home
        chats = Self.list
        rows = Self.older(UserDefaults.standard.integer(forKey: "demoRows")) + Self.homeRows
        if let state = UserDefaults.standard.string(forKey: "demoState") {
            if state == "newPosts" { view.newPosts = true } else { shell.pretend(state) }
        }
        publish()
        post("chats", ["list": chats])
    }

    // MARK: To the screen, as JSON like the page's

    private func publish(changed: [Row]? = nil) {
        post("chat", ["view": view, "order": rows.map(\.id), "rows": changed ?? rows])
    }
    private func post(_ type: String, _ parts: [String: any Encodable]) {
        _ = shell.show(type, parts.mapValues { try! JSONSerialization.jsonObject(with: JSONEncoder().encode($0), options: .fragmentsAllowed) })
    }
    private func change(_ id: String, _ edit: (inout Row) -> Void) {
        guard let i = rows.firstIndex(where: { $0.id == id }) else { return }
        edit(&rows[i])
        publish(changed: [rows[i]])
    }

    // MARK: Asks

    func answer(_ name: String, _ a: [String: Any]) async throws -> Any? {
        let id = a["id"] as? String, row = a["row"] as? String
        switch name {
        case "send": return try send(a)
        case "stop": answering?.cancel(); finish()
        case "pickAgent":
            view.mode = Who(rawValue: a["who"] as! String)!
            view.project = view.mode == .bean ? nil : Self.project
            publish()
        case "stopAgent": view.open = view.open.map { var o = $0; if o.who.rawValue == a["who"] as? String { o.busy = false }; return o }; publish()
        case "endAgent": view.open.removeAll { $0.who.rawValue == a["who"] as? String }; publish()
        case "pick":
            let value = a["value"] as! String
            switch a["field"] as? String {
            case "model": view.model.value = value
            case "effort": view.effort?.value = value
            default: view.project?.value = value
            }
            publish()
        case "toggleIncognito": view.incognito.toggle(); publish()
        case "attachDocument": view.document = .init(name: a["name"] as! String, sent: false); publish()
        case "removeDocument": view.document = nil; publish()
        case "react":
            let r = a["reaction"] as! String
            change(row!) { $0.reactions = $0.reactions?.contains(r) == true ? $0.reactions?.filter { $0 != r } : ($0.reactions ?? []) + [r] }
        case "translate":
            try await Task.sleep(for: .milliseconds(600))
            return "它单独运行能通过，但在登出测试之后运行就会失败。旧的会话 cookie 还在。"
        case "cardFields":
            var fields = rows.first { $0.id == row }?.card?.fields ?? []
            let values = a["values"] as! [String: String]
            for i in fields.indices { fields[i].value = values[fields[i].id] ?? fields[i].value }
            if values["cli"] == "codex", let i = fields.firstIndex(where: { $0.id == "model" }) {
                fields[i].options = [.init(id: "", label: "Default"), .init(id: "large", label: "Codex Large")]
                if !["", "large"].contains(fields[i].value) { fields[i].value = "" }
            }
            return try JSONSerialization.jsonObject(with: JSONEncoder().encode(fields))
        case "cardAction":
            change(row!) { r in
                guard var card = r.card else { return }
                (card.state, card.stateText) = a["action"] as? String == "dismiss" ? ("over", "Dismissed")
                    : card.icon == "note" ? ("done", "Saved") : card.state == "busy" ? ("failed", "Stopped") : ("busy", "Running")
                card.actions = card.state == "busy" ? [Action(id: "stop", label: "Stop", style: "danger")] : []
                r.card = card
            }
        case "rowAction": rows.removeAll { $0.id == row }; publish()
        case "viewAction": (view.mountId, view.readOnly) = ("back again", nil); publish() // a chat that comes back has a new mount
        case "homePosts": view.newPosts = false; publish()
        case "newChat": open("new", [])
        case "openHome": view = Self.home; rows = Self.homeRows; publish()
        case "openChat": open(id!, Self.shortRows)
        case "searchChats": return [["id": "s1", "title": "Database move", "snippet": "…the \(a["query"] ?? "") we talked about on Monday…"]]
        case "starChat": edit(id!) { $0.starred = a["on"] as! Bool }
        case "renameChat": edit(id!) { $0.title = a["title"] as! String }
        case "groupChat": edit(id!) { $0.group = a["group"] as? String }
        case "deleteChat":
            for i in chats.sections.indices { chats.sections[i].rows.removeAll { $0.id == id } }
            post("chats", ["list": chats])
        case "takeOver", "takeBack": shell.pretend("attached")
        case "saveNote": return ["kind": "saved", "slug": "a-note", "version": 1]
        default: throw Shell.PageError(errorDescription: "The demo can't do “\(name)”.")
        }
        return nil
    }

    private func edit(_ id: String, _ change: (inout ChatList.Entry) -> Void) {
        for i in chats.sections.indices { for j in chats.sections[i].rows.indices where chats.sections[i].rows[j].id == id { change(&chats.sections[i].rows[j]) } }
        post("chats", ["list": chats])
    }

    private func open(_ id: String, _ new: [Row]) {
        view = Self.home
        (view.mountId, view.draftKey, view.home, view.newPosts, view.open, view.document) = (id, id, false, false, [], nil)
        if id == "g2" {
            view.document = .init(name: "Screens for the iPhone app.pdf", sent: true)
            (view.incognito, view.mode, view.project) = (true, .claude, Self.project)
        }
        if id == "g6" { view.readOnly = .init(text: "This chat lives in Discord. Reply there, or continue it here.", actions: [.init(id: "adopt", label: "Continue here", style: "primary")]) }
        rows = new
        publish()
        for i in chats.sections.indices { for j in chats.sections[i].rows.indices { chats.sections[i].rows[j].active = chats.sections[i].rows[j].id == id } }
        chats.homeActive = false
        post("chats", ["list": chats])
    }

    /// "refuse" is held; "to the mac" moves the chat there; an agent without a project asks for one; anything else streams an answer.
    private func send(_ a: [String: Any]) throws -> Any {
        let text = a["text"] as! String
        if text == "to the mac" {
            view.readOnly = .init(text: "Open on your Mac.", actions: [.init(id: "away", label: "Take back")])
            publish()
            return ["kind": "held"]
        }
        if text == "refuse" { return ["kind": "held", "hint": "Bean is still finishing the last answer."] }
        if view.mode != .bean, view.project?.value == "?" { return ["kind": "held", "hint": "Pick a project for \(view.mode.name) first.", "pickProject": true] }
        sent += 1
        let images = (a["images"] as? [[String: String]])?.map { "data:\($0["mimeType"]!);base64,\($0["data"]!)" }
        let quoted = rows.first { $0.id == a["quote"] as? String }
        rows.append(Row(id: "me-\(sent)", kind: "me", text: text, quote: quoted.map { .init(who: $0.kind == "me" ? "You" : $0.who?.name ?? "Bean", text: $0.text ?? "") },
                        images: images, to: view.mode == .bean ? nil : [view.mode]))
        let id = "say-\(sent)", who = view.mode
        rows.append(Row(id: id, kind: "working", who: who, text: "Thinking"))
        (view.busy, view.stop) = (true, .init(label: "Stop"))
        publish()
        answering = Task {
            try? await Task.sleep(for: .milliseconds(700))
            var said = ""
            for word in Self.reply.split(separator: " ", omittingEmptySubsequences: false) {
                if Task.isCancelled { return }
                said += (said.isEmpty ? "" : " ") + word
                let now = said
                change(id) { $0.kind = "say"; $0.text = now; $0.streaming = who == .bean ? nil : true; $0.steps = who == .bean ? nil : ["Read login.test.ts", "Editing session.ts"]; $0.stepCount = 7 }
                try? await Task.sleep(for: .milliseconds(30))
            }
            change(id) { $0.streaming = nil; $0.reactable = Self.reactable; $0.footer = who == .bean ? nil : "7 steps · 1 min" }
            finish()
        }
        return ["kind": "sent"]
    }

    private func finish() { (view.busy, view.stop) = (false, nil); publish(changed: []) }
}

// MARK: The canned content

private extension Demo {
    static let reactable = ["thumbs_up", "heart", "thumbs_down", "seedling", "check"]
    static let project = Field(id: "project", label: "Project", kind: "pick", value: "?",
                               options: [.init(id: "?", label: "Choose project"), .init(id: "/my-app", label: "my-app"), .init(id: "/side", label: "side-project"), .init(id: "", label: "No project")])
    static let models = [FieldOption(id: "", label: "Default"), .init(id: "opus", label: "Opus", detail: "Best for hard work"), .init(id: "haiku", label: "Haiku", detail: "Fast")]
    static let efforts = ["Low", "Medium", "High"].map { FieldOption(id: $0.lowercased(), label: $0) }

    static let home = ChatView(
        mountId: "home", draftKey: "home", home: true, beanName: "Bean", incognito: false, canIncognito: true, mode: .bean,
        agents: [.init(who: .bean, name: "Bean", open: false), .init(who: .claude, name: "Claude Code", open: true), .init(who: .codex, name: "Codex", open: false),
                 .init(who: .opencode, name: "opencode", open: false), .init(who: .agy, name: "Antigravity", open: false)],
        open: [.init(who: .claude, busy: true, stopping: false, model: "Opus", project: "my-app")],
        busy: false, model: Field(id: "model", label: "Model", kind: "pick", value: "", options: models),
        effort: Field(id: "effort", label: "Effort", kind: "pick", value: "medium", options: efforts),
        skills: [.init(name: "release-notes", description: "Writes them from the merged work"), .init(name: "summarize", description: "A page or a file in five lines")],
        newPosts: false)

    static let reply = """
    I looked at **both runs**. The order is what matters:

    1. `logout.test.ts` leaves its cookie behind
    2. `login.test.ts` then starts signed in

    So clearing it in `beforeEach` is enough. 顺便说一句，旧的 cookie 只在并行运行时出现。

    ```ts
    beforeEach(() => cookies.clear());
    ```

    That's all. End of answer.
    """

    static let long = """
    ## What I found

    The page asks for **every invoice at once**, see [the pull request](https://example.com/pull/12).

    - [x] Read `invoices.ts`
    - [x] Time the first request
    - [ ] Load 50 at a time
      - keep the total for the footer
      - 滚动到底部时再加载下一页

    ```swift
    func load(page: Int, size: Int = 50) async throws -> [Invoice] {
        try await api.get("/invoices", query: ["page": page, "size": size, "sort": "newest-first"])
    }
    ```

    | Run | Rows | Time | What happened on the second try |
    |:----|-----:|-----:|---|
    | before | 12,480 | 31.2 s | timed out |
    | after | 50 | 0.4 s | passed twice in a row, also with the cache cleared |

    > The test only waits 30 seconds, see https://example.com/runs/12（日志）and ![the chart](https://example.com/chart.png).

    ---

    Shall I go on?
    """

    static func older(_ n: Int) -> [Row] {
        (0..<n).map { i in
            i % 3 == 0 ? Row(id: "old-\(i)", kind: "me", text: "Older question \(i), 第 \(i) 个问题")
                : Row(id: "old-\(i)", kind: "say", who: i % 3 == 1 ? .bean : .codex, text: i % 9 == 1 ? long : "Older answer \(i). " + String(repeating: "It passes on its own and fails after the `logout` test. ", count: i % 5 + 1), reactable: reactable)
        }
    }

    static let homeRows: [Row] = [
        Row(id: "d1", kind: "divider", text: "Today 8:30"),
        Row(id: "r1", kind: "say", who: .bean, text: "Morning. Two tests failed in the nightly build.", via: "Nightly build", reactable: reactable),
        Row(id: "r2", kind: "say", who: .bean, text: "Both are in checkout.", via: "Nightly build", reactions: ["thumbs_up", "seedling"], reactable: reactable),
        Row(id: "d2", kind: "divider", text: "9:41"),
        Row(id: "r3", kind: "me", text: "登录测试又挂了，看看为什么", images: [picture(.systemTeal, 900, 600)]),
        Row(id: "r4", kind: "say", who: .bean, text: "It passes on its own and fails when it runs after the logout test. The old session cookie is still there.\n\nI’d clear it in `beforeEach`. Want Claude Code to do it?", reactable: reactable),
        Row(id: "r5", kind: "me", text: "好，让他们都看看", quote: .init(who: "Bean", text: "I’d clear it in beforeEach. Want Claude Code to do it?"), file: "test-report.pdf", to: [.claude, .codex]),
        Row(id: "s1", kind: "status", text: "Claude Code opened in my-app", tone: "info", details: ["Model: Opus", "Folder: ~/code/my-app"]),
        Row(id: "r6", kind: "say", who: .claude, text: long, footer: "9 steps · 2 min", reactable: reactable),
        Row(id: "r7", kind: "say", who: .codex, text: "Same here. `invoices.ts` has no limit. Loading 50 at a time fixes it.",
            images: [picture(.systemIndigo, 600, 600), picture(.systemOrange, 600, 900), picture(.systemPink, 800, 500)], footer: "6 steps · 1 min", reactable: reactable),
        Row(id: "s2", kind: "status", text: "Remembered: tests run in order, not in parallel", tone: "done", actions: [.init(id: "undo", label: "Undo")]),
        Row(id: "s3", kind: "status", text: "opencode couldn't start: no model is set", tone: "error", actions: [.init(id: "retry", label: "Try again", style: "primary"), .init(id: "hide", label: "Dismiss")]),
        Row(id: "c1", kind: "card", who: .bean, card: Card(icon: "claude", title: "Tidy the settings page", sub: "Claude Code · my-app", state: "busy", stateText: "4 min",
            steps: [.init(text: "Read login.test.ts and logout.test.ts", state: "done"), .init(text: "Clear the session cookie in beforeEach", state: "done"), .init(text: "Run the suite, first time", state: "done"), .init(text: "Run the suite, second time", state: "now")],
            result: "First run is green: the login test passes after logout now. Running everything once more to be sure.", actions: [.init(id: "stop", label: "Stop", style: "danger")])),
        Row(id: "c2", kind: "card", who: .bean, card: Card(icon: "codex", title: "Check the date format", sub: "Codex · side-project", state: "done", stateText: "Done", result: "All **412** tests pass.", images: [picture(.systemGreen, 1200, 700)], actions: [.init(id: "again", label: "Run again")])),
        Row(id: "c3", kind: "card", who: .bean, card: Card(icon: "signal", title: "Watch the build", sub: "Every 10 minutes", state: "failed", stateText: "Failed", error: "The build server didn't answer.", actions: [])),
        Row(id: "c4", kind: "card", who: .bean, card: Card(icon: "sprout", title: "Morning digest", sub: "Weekdays at 8:00", state: "over", stateText: "Expired", actions: [])),
        Row(id: "r8", kind: "me", text: "好，顺便把原因记下来", pending: "Not read yet"),
        Row(id: "c5", kind: "card", who: .bean, card: Card(icon: "claude", title: "Fix the login test", sub: "Claude Code · my-app", state: "asks", fields: [
            .init(id: "task", label: "Task", kind: "long", value: "The login test fails when it runs after the logout test, because the session cookie is left behind. Clear it in beforeEach, then run the suite twice to confirm."),
            .init(id: "cli", label: "Agent", kind: "pick", value: "claude", options: [.init(id: "claude", label: "Claude Code"), .init(id: "codex", label: "Codex")]),
            .init(id: "project", label: "Project", kind: "pick", value: "/my-app", options: [.init(id: "/my-app", label: "my-app"), .init(id: "/side", label: "side-project")]),
            .init(id: "model", label: "Model", kind: "pick", value: "", options: models),
            .init(id: "branch", label: "On its own branch", kind: "toggle", value: "true"),
        ], actions: [.init(id: "start", label: "Start", style: "primary"), .init(id: "dismiss", label: "Not now")])),
        Row(id: "c6", kind: "card", who: .bean, card: Card(icon: "note", title: "Save a note", sub: "Login test: stale cookie", state: "asks", fields: [
            .init(id: "title", label: "Title", kind: "text", value: "Login test: stale cookie"), .init(id: "body", label: "Note", kind: "long", value: "The old session cookie is still there after logout."),
        ], actions: [.init(id: "save", label: "Save", style: "primary"), .init(id: "dismiss", label: "Dismiss", style: "danger")])),
        Row(id: "c7", kind: "card", who: .bean, card: Card(icon: "send", title: "Post to #general", sub: "Discord", state: "asks", body: "The login test is fixed.", actions: [.init(id: "send", label: "Send", style: "primary", blocked: "The Discord bot is off.")])),
        Row(id: "w1", kind: "working", who: .claude, text: "Editing invoices.ts"),
    ]

    static let shortRows: [Row] = [
        Row(id: "b1", kind: "say", who: .bean, text: "It could be the test or the page itself. Shall I ask both agents?", reactable: reactable),
        Row(id: "b2", kind: "me", text: "好，让他们都看看"),
        Row(id: "b3", kind: "say", who: .claude, text: "The page. The first request loads every invoice at once, so the test times out.", footer: "9 steps · 2 min", reactable: reactable),
        Row(id: "b4", kind: "say", who: .codex, text: "Same here. `invoices.ts` has no limit. Loading 50 at a time fixes it.", footer: "6 steps · 1 min", reactable: reactable),
        Row(id: "b5", kind: "me", text: "Claude 来改，Codex 帮忙 review", to: [.claude, .codex]),
        Row(id: "b6", kind: "working", who: .claude, text: "Editing invoices.ts"),
    ]

    static var list: ChatList {
        func chat(_ id: String, _ title: String, _ time: String, _ edit: (inout ChatList.Entry) -> Void = { _ in }) -> ChatList.Entry {
            var e = ChatList.Entry(id: id, title: title, time: time, starred: false, active: false, unread: false, working: false, awaiting: false, live: false, editable: true)
            edit(&e)
            return e
        }
        return ChatList(sections: [
            .init(key: "starred", label: "Starred", rows: [chat("g1", "Garden plan", "9:12") { $0.starred = true; $0.unread = true }, chat("g2", "iPhone app", "Yesterday") { $0.starred = true; $0.live = true }]),
            .init(key: "my-app", label: "my-app", rows: [chat("g3", "Login test", "9:41") { $0.group = "my-app"; $0.unread = true; $0.awaiting = true }, chat("g4", "Release notes 草稿", "Mon") { $0.group = "my-app"; $0.working = true }]),
            .init(key: "rest", label: "Everything else", rows: [chat("g5", "Weekend trip", "Sun"), chat("g6", "general", "Sun") { $0.via = "Discord"; $0.editable = false }, chat("g7", "Reading list", "Sat")]),
        ], groups: ["my-app", "Home"], homeActive: true, homeUnread: true)
    }

    static func picture(_ color: UIColor, _ w: CGFloat, _ h: CGFloat) -> String {
        let size = CGSize(width: w, height: h), format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let data = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.7) { c in
            let colors = [color.cgColor, UIColor.systemYellow.cgColor] as CFArray
            c.cgContext.drawLinearGradient(CGGradient(colorsSpace: nil, colors: colors, locations: nil)!, start: .zero, end: .init(x: w, y: h), options: [])
            UIColor.white.withAlphaComponent(0.8).setFill()
            c.cgContext.fillEllipse(in: CGRect(x: w * 0.3, y: h * 0.25, width: h * 0.4, height: h * 0.4))
        }
        return "data:image/jpeg;base64,\(data.base64EncodedString())"
    }
}
#endif
