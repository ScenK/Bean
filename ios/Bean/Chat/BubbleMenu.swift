import BeanLink
import SwiftUI

/// What can be done with a message: on a long press, or as VoiceOver's actions. What came of it stands below the bubble.
struct BubbleMenu: ViewModifier {
    let row: WireRow
    let context: RowContext

    func body(content: Content) -> some View {
        if let acts = context.acts, let words = Said.words(row) {
            VStack(alignment: row.kind == "user" ? .trailing : .leading, spacing: 4) {
                Group { if Said.isWhole(row) { content.accessibilityElement(children: .combine) } else { content } }
                    .accessibilityActions { spoken(acts, words) }
                    .contextMenu { menu(acts, words) }
                let picks = Reactions.picked(row)
                if !picks.isEmpty {
                    Text(picks.map(\.sign).joined(separator: " ")).font(.footnote).padding(.horizontal, 4)
                        .accessibilityLabel("Your reaction: \(picks.map(\.label).joined(separator: ", "))").accessibilityIdentifier("reactions")
                }
                switch acts.translations[row.id] {
                case .working: note("Translating…")
                case .done(let text, let of) where of == words:
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Translation").font(.caption.bold()).foregroundStyle(Color.dim)
                        Text(verbatim: text).font(.callout).foregroundStyle(Color.ink).accessibilityIdentifier("translation")
                    }
                    .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 14).padding(.vertical, 8).overlay { RoundedRectangle(cornerRadius: 14).stroke(Color.line) }
                case .done, nil: EmptyView()
                }
                if let problem = acts.problems[row.id] { note(problem, .problem) }
            }
            .frame(maxWidth: .infinity, alignment: row.kind == "user" ? .trailing : .leading)
        } else { content }
    }

    private func note(_ text: String, _ color: Color = .dim) -> some View {
        Text(verbatim: text).font(.footnote).foregroundStyle(color).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 4)
    }

    @ViewBuilder private func menu(_ acts: RowActs, _ words: String) -> some View {
        Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = words }
        if let quote = Said.quote(row) { Button("Reply", systemImage: "arrowshape.turn.up.left") { acts.reply(quote) } }
        let offered = Reactions.offered(row, isPrivate: context.isPrivate)
        if !offered.isEmpty {
            Menu("React", systemImage: "face.smiling") {
                ForEach(offered, id: \.name) { one in
                    let isPicked = Reactions.picked(row).contains { $0.name == one.name }
                    Button("\(one.sign) \(isPicked ? "Take Back " : "")\(one.label)") { acts.react(row, one, isPicked: isPicked) }.disabled(isPicked && !one.toggles)
                }
            }
            .disabled(!context.isLive)
        }
        if case .done(_, words)? = acts.translations[row.id] { Button("Hide Translation", systemImage: "translate") { acts.translations[row.id] = nil } }
        else { Button("Translate", systemImage: "translate") { acts.translate(row, words) }.disabled(!context.isLive) }
    }

    /// VoiceOver's actions: the two most used at once. The rest is in the menu, which it opens too.
    @ViewBuilder private func spoken(_ acts: RowActs, _ words: String) -> some View {
        Button("Copy") { UIPasteboard.general.string = words }
        if let quote = Said.quote(row) { Button("Reply") { acts.reply(quote) } }
    }
}

/// What a row says, for a copy or a quote: the desktop's rules (ChatPanel.tsx).
nonisolated enum Said {
    /// nil = there is nothing to take, or not yet.
    static func words(_ row: WireRow) -> String? {
        switch row.kind {
        case "user", "post": break
        case "reply": if row.isOn("streaming") { return nil }
        case "dm": if row.text("role") == "status" { return nil }
        default: return nil
        }
        let words = (row.text("display") ?? row.text("text") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return words.isEmpty || ["(image)", "(PDF)", "(file)"].contains(words) || words.hasPrefix("[image attached") ? nil : words
    }

    /// VoiceOver reads it as one: nothing in it is to be pressed, or reached on its own.
    static func isWhole(_ row: WireRow) -> Bool {
        let isMine = row.kind == "user" || row.text("role") == "user"
        return isMine || Steps(row) == nil && AgentImages.paths(of: row).isEmpty && Markdown.of(row.text("display") ?? row.text("text") ?? "").isPlain
    }

    static func quote(_ row: WireRow) -> RoomQuote? {
        guard let words = words(row) else { return nil }
        let isMine = row.kind == "user" || row.text("role") == "user"
        let all = Array(words.utf16)
        // The core takes 2000 of them.
        return RoomQuote(id: row.id, from: isMine ? "user" : row.text("agent") ?? "bean", text: all.count > 2000 ? String(decoding: all.prefix(1998), as: UTF16.self) + "…" : words)
    }
}

/// core's `offeredReactions`.
nonisolated enum Reactions {
    struct One: Equatable {
        let name: String, sign: String, label: String
        /// It can be taken back; the others do something.
        var toggles = false
    }

    static let feedback = [One(name: "thumbs_up", sign: "👍", label: "Like", toggles: true), One(name: "heart", sign: "❤️", label: "Love", toggles: true), One(name: "thumbs_down", sign: "👎", label: "Dislike", toggles: true)]
    static let seed = One(name: "seedling", sign: "🌱", label: "Plant a Seed"), check = One(name: "check", sign: "✅", label: "Done"), alarm = One(name: "alarm", sign: "⏰", label: "Snooze 1 h")

    static func offered(_ row: WireRow, isPrivate: Bool) -> [One] {
        let kind = row.text("postKind")
        switch row.kind {
        case "post": break
        case "dm": guard row.text("role") == "bean", row.fields["gen"] == nil else { return [] }
        case "reply": guard row.text("target") != nil, !row.isOn("streaming"), ["bean", nil].contains(row.text("agent")) else { return [] }
        default: return []
        }
        let isReminder = row.kind == "post" && kind == "reminder"
        return (isReminder ? [] : feedback) + (isPrivate ? [] : [seed]) + (row.kind == "post" && kind == "pulse" && row.fields["seed"] != nil ? [check] : []) + (isReminder ? [alarm] : [])
    }

    static func picked(_ row: WireRow) -> [One] {
        let names = (row.fields["reactions"]?.list ?? []).compactMap(\.text)
        return (feedback + [seed, check, alarm]).filter { names.contains($0.name) }
    }
}

/// What the person does with the rows of one chat. Translations are here and nowhere else: they go with the page.
@Observable
final class RowActs {
    enum Translation: Equatable { case working, done(String, of: String) }

    private let shell: Shell
    private let chat: UUID
    /// By row.
    var translations: [String: Translation] = [:]
    private(set) var problems: [String: String] = [:]

    init(shell: Shell, chat: UUID) { (self.shell, self.chat) = (shell, chat) }

    func reply(_ quote: RoomQuote) { shell.talk(in: chat).quote = quote }
    func react(_ row: WireRow, _ one: Reactions.One, isPicked: Bool) { intend(.react(target: row.id, reaction: one.name, removed: isPicked ? true : nil), for: row.id) }

    /// nil = there is nothing to undo; false = it is being undone.
    static func undo(_ row: WireRow) -> Bool? {
        let state = row.text("state")
        switch row.kind {
        case "memory": return state == "undone" || state == "kept" ? nil : state != "undoing"
        case "forgot": return ["saved", "undoing", "error"].contains(state) ? state != "undoing" : nil
        default: return nil
        }
    }
    func undo(_ row: WireRow) { intend(row.kind == "memory" ? .memoryUndo(rowId: row.id) : .forgotUndo(rowId: row.id), for: row.id) }

    /// core's `retryRow`: the last of the person's turns, when it failed or was stopped.
    static func retry(_ rows: [WireRow]) -> (row: WireRow, turn: WireRow)? {
        guard let turn = rows.last(where: { $0.kind == "user" }), let row = rows.last(where: { $0.kind == "status" && $0.fields["retry"]?["turn"]?.text == turn.id }) else { return nil }
        return row.fields["retry"]?["edit"] == .bool(true) && turn.text("source") != "typed" ? nil : (row, turn)
    }
    func edits(_ row: WireRow) -> Bool { row.fields["retry"]?["edit"] == .bool(true) }
    func again(_ row: WireRow) {
        guard let hit = Self.retry(shell.view(of: chat)?.rows ?? []), hit.row.id == row.id else { return }
        if edits(row) {
            shell.talk(in: chat).to = "bean"
            shell.talk(in: chat).refill(Mentions.forBean(hit.turn.text("text") ?? ""))
        } else { shell.tryAgain(row, turn: hit.turn, in: chat) }
    }

    /// `row` = where it says what went wrong.
    func intend(_ intent: RoomIntent, for row: String) {
        problems[row] = nil
        Task { do { try await shell.intend(intent, in: chat) } catch { problems[row] = shell.words(error) } }
    }

    // What the chat's agents take, from a row or from above the composer.
    private(set) var going: Set<String> = []
    private func act(_ id: String, _ what: @escaping () async throws -> Void) {
        guard going.insert(id).inserted else { return }
        problems[id] = nil
        Task {
            defer { going.remove(id) }
            do { try await what() } catch { problems[id] = shell.words(error) }
        }
    }
    func live(_ what: RoomLiveDo, for id: String) { act(id) { [shell, chat] in try await shell.live(what, in: chat) } }
    func retryLeg(_ row: WireRow) { act(row.id) { [shell, chat] in try await shell.retryLeg(row, in: chat) } }
    func retryWarning(_ row: WireRow, _ names: Names) -> String {
        guard let leg = row.fields["deliveryRetry"], let to = leg["rowId"]?.text, let agent = leg["agent"]?.text else { return "" }
        return Agents.retryWarning(shell.view(of: chat)?.rows ?? [], row: to, agent: agent, names)
    }
    /// The agent that goes on in this chat with a tap on `row`.
    func continues(_ row: WireRow) -> String? { row.fields["receipt"] == nil ? nil : Agents.continues(row, clis: shell.clis ?? [], live: Live.all(shell.view(of: chat)?.meta)) }

    func translate(_ row: WireRow, _ words: String) {
        (problems[row.id], translations[row.id]) = (nil, .working)
        Task {
            do { translations[row.id] = .done(try await shell.translate(words), of: words) } catch {
                translations[row.id] = nil
                problems[row.id] = Self.untranslated(error)
            }
        }
    }

    static func untranslated(_ error: Error) -> String {
        let why = error.localizedDescription
        return error is LinkEnd ? "Offline — reconnect to translate." : why.contains("20,000") ? "Too long to translate (20,000 character limit)."
            : why.contains("Too many translations") ? "Too many translations running — try again in a moment." : "Couldn't translate."
    }
}
