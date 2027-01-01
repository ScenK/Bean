import BeanLink
import Foundation

/// What the person says in one chat: what is in the composer, and the messages the core hasn't shown yet. In memory; the `Shell` keeps the words of a saved chat.
@Observable
final class Talk {
    struct Sent: Identifiable, Equatable {
        var send: RoomSend
        let client: Int
        let sentAt: RoomCursor?
        var id: UUID { send.clientMsgId }
    }

    let chat: UUID
    var text = "" { didSet { if text != oldValue { changed() } } }
    var photos: [Photo] = []
    /// Photos that are being made ready.
    var adding = 0
    var quote: RoomQuote?
    /// Why the last thing didn't work.
    var problem: String?
    /// It starts off the record.
    var startsPrivate = false
    /// Of a chat the core doesn't have yet: its mount, and the PDF that waits there.
    var mount = UUID()
    var document: RoomDocumentReply.Document?
    private(set) var sent: [Sent] = []
    private var outbox = OutboxReconciler()

    /// What was kept of it has been read, and what is in it may be kept.
    @ObservationIgnored var isRead = false
    @ObservationIgnored var isSaved = false { didSet { if isSaved, !oldValue { changed() } } }
    @ObservationIgnored var isChanged = false
    @ObservationIgnored var isKeeping = false
    @ObservationIgnored private let onChange: (Talk) -> Void

    init(chat: UUID, onChange: @escaping (Talk) -> Void = { _ in }) {
        self.chat = chat
        self.onChange = onChange
    }

    private func changed() { onChange(self) }

    var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && photos.isEmpty }
    /// Its first message is on its way, or nobody knows.
    var start: Sent? { sent.first { $0.send.create != nil } }
    func isChecking(_ id: UUID) -> Bool { outbox.status(of: id) == .checking }

    /// What was kept, when the app starts: nobody knows what became of `messages`.
    func read(draft: String?, _ messages: [Unsent]) {
        isRead = true
        for one in messages where !sent.contains(where: { $0.id == one.send.clientMsgId }) { going(one.send, client: one.client, at: one.sentAt) }
        disconnected()
        if text.isEmpty, let draft { text = draft }
    }

    /// Takes what is written out of the composer.
    func take() {
        (text, photos, quote, problem) = ("", [], nil, nil)
    }

    func going(_ send: RoomSend, client: Int, at cursor: RoomCursor?) {
        sent.append(Sent(send: send, client: client, sentAt: cursor))
        outbox.sending(send.clientMsgId, .turn, client: client, at: cursor)
        changed()
    }

    func answered(_ id: UUID, _ answer: RoomSendReply) {
        outbox.answered(id, .turn(answer))
        settle()
    }

    func failed(_ id: UUID, _ error: Error) {
        outbox.failed(id, error)
        settle()
    }

    func disconnected() { outbox.disconnected() }

    /// Returns what goes out again by itself: the core surely knows it, when it has it.
    func reconcile(with replica: RoomReplica, client: Int) -> [RoomSend] {
        let again = outbox.reconcile(with: replica, client: client)
        settle()
        return again.compactMap { id in sent.first { $0.id == id }?.send }
    }

    private func settle() {
        for one in sent {
            switch outbox.status(of: one.id) {
            case .sending, .checking: break
            case .refused(let why, _): giveBack(one.id, because: "Not sent: \(why)")
            default: drop(one.id) // the chat shows it
            }
        }
    }

    /// Back into the composer, before what was written since.
    func giveBack(_ id: UUID, because why: String?) {
        guard let one = sent.first(where: { $0.id == id })?.send else { return }
        drop(id)
        problem = why
        if one.create != nil { (mount, document) = (UUID(), nil) } // the core may have let go of that one
        guard one.retryRowId == nil else { return } // its row has the words
        refill(Say.typed(one))
        photos = Array((one.images.map { Photo(image: $0) } + photos).prefix(Photos.most)) // shortcut: what is over four is let go, until somebody misses it
        quote = quote ?? one.quote
    }

    func drop(_ id: UUID) {
        sent.removeAll { $0.id == id }
        outbox.forget(id)
        changed()
    }

    func refill(_ words: String) {
        if !words.isEmpty { text = text.isEmpty ? words : "\(words)\n\n\(text)" }
    }
}

/// The rules for what is typed, the desktop's (slash-commands.ts, mentions.ts).
nonisolated enum Say {
    static let image = "(image)"

    /// It starts with an agent's name. `@bean` is no other than Bean.
    static func isForAgent(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).firstMatch(of: /(?i)^[@＠](?:claude|codex|opencode|agy)(?![\p{L}\p{N}_\/\-])/) != nil
    }

    static func slug(_ name: String) -> String {
        name.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: "-")
    }

    /// Those Bean runs itself.
    static func own(_ skills: [SkillInfo]) -> [SkillInfo] { skills.filter { $0.enabled != false && $0.target == "chat" && $0.body != nil && !slug($0.name).isEmpty } }

    /// What to offer while only `/…` is there; nil = no menu.
    static func menu(_ text: String, _ skills: [SkillInfo]) -> [SkillInfo]? {
        guard text.hasPrefix("/"), !text.contains(where: \.isWhitespace) else { return nil }
        let typed = slug(String(text.dropFirst()))
        return own(skills).filter { typed.isEmpty || slug($0.name).contains(typed) }
    }

    /// The skill a message runs, and what it is to do.
    static func skill(_ text: String, _ skills: [SkillInfo]) -> (skill: SkillInfo, rest: String)? {
        guard let match = text.trimmingCharacters(in: .whitespacesAndNewlines).wholeMatch(of: /\/(?:skill:)?(\S+)(?:\s+([\s\S]*))?/) else { return nil }
        let named = own(skills).filter { slug($0.name) == slug(String(match.1)) }
        guard named.count == 1 else { return nil }
        return (named[0], match.2.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) } ?? "")
    }

    /// core's `composePrompt`.
    static func prompt(_ skill: SkillInfo, _ rest: String) -> String {
        let body = (skill.body ?? "").replacing(/^---\n[\s\S]*?\n---\n?/, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        return rest.isEmpty ? body : "\(body)\n\n## Task\n\(rest)"
    }

    static func display(_ skill: SkillInfo, _ rest: String) -> String { "▶ \(skill.name)\(rest.isEmpty ? "" : " — \(rest)")" }

    /// What the person had written for it.
    static func typed(_ send: RoomSend) -> String {
        if send.source == .skill, let display = send.display, display.hasPrefix("▶ ") {
            let parts = display.dropFirst(2).components(separatedBy: " — ")
            return (["/" + slug(parts[0])] + (parts.count > 1 ? [parts.dropFirst().joined(separator: " — ")] : [])).joined(separator: " ")
        }
        return send.message == image && !send.images.isEmpty ? "" : send.message
    }
}

/// What a chat off the record says of itself.
nonisolated struct PrivateWords {
    let mac: String
    var device = "iPhone"

    var start: String { "This chat won't be remembered or kept in history. It ends if Bean closes on this \(device)." }
    /// `left` = of the time the core keeps it. Once that is over it has probably ended, but only the core can say so.
    func unreachable(_ left: Duration) -> String {
        left > .zero ? "Can't reach \(mac). This private chat ends there in about \(PrivateChat.minutes(left)) min." : "Can't reach \(mac). This private chat may have ended there."
    }
    var another: String { "There is a private chat on \(mac) already. End that one first." }
    static let ended = "This private chat has ended."
    static let endTitle = "End private chat?"
    static func end(agents: [String]) -> String {
        let kept = switch agents.count {
        case 0: ""
        case 1: " \(agents[0]) keeps its own transcript."
        default: " \(agents.formatted(.list(type: .and).locale(Locale(identifier: "en_US")))) keep their own transcripts."
        }
        return "Bean keeps nothing of it." + kept
    }
    var endedOffline: String { "Can't reach \(mac). It ends this chat when Bean reconnects, or within about 30 minutes." }

    /// The agents that took part, by name.
    static func agents(_ rows: [WireRow], _ names: Names) -> [String] {
        var seen: [String] = []
        for row in rows {
            let all = [row.text("agent")] + (row.fields["targets"]?.list?.map(\.text) ?? [])
            for agent in all { if let agent, agent != "bean", !seen.contains(agent) { seen.append(agent) } }
        }
        return seen.map { names.of($0) }
    }
}
