import BeanLink
import SwiftUI

/// What the rows of one chat need beside themselves.
struct RowContext {
    let names: Names
    let mac: UUID, chat: UUID
    let incarnation: String
    let isLive: Bool
    let pictures: Pictures
    let folds: Folds
    let openChat: (UUID) -> Void
    let openThread: (DiscordThread) -> Void
    /// What can be done with a row; nil = it is only to read.
    var acts: RowActs?
    var cards: CardActs?
    /// Off the record now: then nothing of it may be planted.
    var isPrivate = false
    /// The row that offers Bean's turn again.
    var retry: String?

    /// Draws every row the same.
    func isSame(_ other: RowContext) -> Bool { (names, mac, chat, incarnation, isLive) == (other.names, other.mac, other.chat, other.incarnation, other.isLive) && (isPrivate, retry) == (other.isPrivate, other.retry) }
}

struct LineView: View {
    let line: Line
    let context: RowContext

    var body: some View {
        switch line {
        case .time(_, let time):
            Text(Self.label(time)).font(.caption).foregroundStyle(Color.dim).padding(.vertical, 6).accessibilityIdentifier("time-divider")
        case .batch(let id, let count, let lines):
            Fold(title: "While you were away · \(count)", key: "batch:\(id)", startsOpen: true, folds: context.folds) {
                ForEach(lines) { LineView(line: $0, context: context) }
            }
            .font(.footnote).foregroundStyle(Color.dim).frame(maxWidth: .infinity, alignment: .leading)
        case .row(let row, let opens): RowView(row: row, opens: opens, context: context)
        }
    }

    /// "Thu, Nov 20 · 9:12 AM", never "yesterday".
    static func label(_ time: Date) -> String {
        "\(time.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())) · \(time.formatted(date: .omitted, time: .shortened))"
    }
}

private struct RowView: View {
    let row: WireRow
    let opens: Bool
    let context: RowContext

    var body: some View {
        let look = Look(row, context.names)
        switch look {
        case .user: mine.modifier(BubbleMenu(row: row, context: context))
        case .reply: reply.modifier(BubbleMenu(row: row, context: context))
        case .working: Bubble(speaker: speaker(row.text("agent"))) { Text(verbatim: "\(row.text("text") ?? "")…") }
        case .post: post.modifier(BubbleMenu(row: row, context: context))
        case .dm: dm.modifier(BubbleMenu(row: row, context: context))
        case .card:
            if let card = context.cards?.card(row) ?? Card(row) {
                VStack(alignment: .leading, spacing: 8) {
                    CardView(card: card, acts: context.cards, folds: context.folds, rows: context.acts)
                    pictures
                }
            } else if let plan = context.cards?.plan(row) ?? Plan(row) { PlanCard(plan: plan, acts: context.cards) }
        default: StatusRow(look: look, row: row, context: context)
        }
    }

    private var said: String { row.text("display") ?? row.text("text") ?? "" }

    /// Bean's own bubbles need no name; the first of an agent's does.
    private func speaker(_ agent: String?) -> Speaker? { opens && agent != nil && agent != "bean" ? Speaker(name: context.names.of(agent), agent: agent!) : nil }

    private var mine: some View {
        Bubble(isMine: true) {
            QuoteBox(quote: row.fields["quote"], names: context.names)
            if let to = Recipients.text(row, context.names) { Text(verbatim: to.shown).font(.caption).accessibilityLabel(to.spoken) }
            if let name = row.text("name") { Text(verbatim: name).font(.footnote.bold()) }
            Text(verbatim: said).accessibilityHint(row.text("name") == nil ? "From you" : "")
            if let document = row.fields["pdf"], let name = document["name"]?.text {
                Text(verbatim: "📄 \(name) · \(Int64(document["size"]?.number ?? 0).formatted(.byteCount(style: .file)))").font(.footnote)
            }
            if let count = row.fields["imageCount"]?.number, count > 0 { Text(verbatim: "🖼 \(Int(count)) image\(count == 1 ? "" : "s")").font(.footnote) }
            Clock(row: row, isMine: true)
        }
    }

    private var reply: some View {
        Bubble(speaker: speaker(row.text("agent"))) {
            if row.isOn("streaming") { Text("Working…").foregroundStyle(Color.dim) }
            if !said.isEmpty { MarkdownText(said) }
            if let steps = Steps(row) {
                Fold(title: steps.title, key: row.id, folds: context.folds) {
                    Text(verbatim: steps.lines).font(.caption.monospaced()).foregroundStyle(Color.ink).textSelection(.enabled)
                }
                .font(.footnote).foregroundStyle(Color.dim)
            }
            if let footer = row.text("footer") { Text(verbatim: footer).font(.caption).foregroundStyle(Color.dim) }
            pictures
            Clock(row: row)
        }
    }

    /// What an agent made.
    private var pictures: some View {
        ForEach(AgentImages.paths(of: row), id: \.self) { path in
            PictureTile(key: Pictures.Key(mac: context.mac, chat: context.chat, incarnation: context.incarnation, row: row.id, path: path),
                        pictures: context.pictures, mac: context.names.mac, isLive: context.isLive)
        }
    }

    @ViewBuilder private var post: some View {
        let kind = row.text("postKind")
        Bubble {
            if kind != "pulse", kind != "reminder" { Text(verbatim: "🌱 \(row.text("sprout") ?? "")").font(.footnote.bold()).foregroundStyle(Color.dim) }
            MarkdownText(said)
            if kind == "pulse" { Text(verbatim: "\(context.names.bean) noticed").font(.caption).foregroundStyle(Color.dim) }
            Clock(row: row)
        }
    }

    @ViewBuilder private var dm: some View {
        if row.text("role") == "user" {
            VStack(alignment: .trailing, spacing: 2) {
                mine
                Text(Look.via(row)).font(.caption).foregroundStyle(Color.dim)
            }
        } else {
            Bubble(speaker: speaker(row.text("role") == "agent" ? row.text("agent") : nil)) {
                Text(Look.via(row)).font(.caption).foregroundStyle(Color.dim)
                MarkdownText(said)
                Clock(row: row)
            }
        }
    }
}

/// The tool steps of a reply: how many there were, and the last of them.
nonisolated struct Steps: Equatable {
    let title: String, lines: String

    init?(_ row: WireRow) {
        let tail = (row.fields["tail"]?.list ?? []).compactMap(\.text)
        guard !tail.isEmpty else { return nil }
        let total = row.fields["stepCount"]?.number.map { Int($0) } ?? tail.count, earlier = total - tail.count
        title = "\(total) step\(total == 1 ? "" : "s")"
        lines = ((earlier > 0 ? ["… \(earlier) earlier step\(earlier == 1 ? "" : "s")"] : []) + tail).joined(separator: "\n")
    }
}

/// Who a message went to, when not only to Bean, and who hasn't read it.
nonisolated enum Recipients {
    static func text(_ row: WireRow, _ names: Names) -> (shown: String, spoken: String)? {
        let targets = row.fields["targets"]?.list?.compactMap(\.text) ?? row.text("to").map { [$0] } ?? ["bean"]
        func waits(_ agent: String) -> Bool { agent == "bean" ? row.isOn("beanQueued") : row.fields["pending"]?[agent] != nil }
        if targets == ["bean"] { return waits("bean") ? ("Not read yet", "Not read yet") : nil }
        return ("→ " + targets.map { "\(names.of($0))\(waits($0) ? " · not read yet" : $0 == "bean" ? "" : " ✓")" }.joined(separator: ", "),
                "to " + targets.map { "\(names.of($0))\(waits($0) ? ", not read yet" : "")" }.joined(separator: ", "))
    }
}

private struct Speaker { let name: String, agent: String }

private struct Bubble<Content: View>: View {
    var isMine = false
    var speaker: Speaker?
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let speaker {
                HStack(spacing: 6) {
                    if Agents.all.contains(speaker.agent) { AgentIcon(agent: speaker.agent) }
                    Text(verbatim: speaker.name).font(.footnote.bold()).foregroundStyle(Color.dim)
                }
                .padding(.leading, 4)
            }
            VStack(alignment: .leading, spacing: 6) { content }
                .foregroundStyle(Color.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(isMine ? Color.mine : .theirs, in: .rect(cornerRadius: 18))
        }
        .padding(isMine ? .leading : .trailing, 32)
        .frame(maxWidth: .infinity, alignment: isMine ? .trailing : .leading)
    }
}

private struct QuoteBox: View {
    let quote: JSON?
    let names: Names

    var body: some View {
        if let quote, let text = quote["text"]?.text {
            let from = quote["from"]?.text, who = from == "seed" ? "🌱 About a seed" : from == "user" ? "You" : names.of(from)
            HStack(spacing: 8) {
                Rectangle().fill(Color.dim).frame(width: 2)
                VStack(alignment: .leading) {
                    Text(verbatim: who).bold()
                    Text(verbatim: text).lineLimit(3)
                }
            }
            .font(.footnote).fixedSize(horizontal: false, vertical: true)
            .accessibilityElement().accessibilityLabel("\(from == "seed" ? "" : "Replying to ")\(who): \(text)").accessibilityAddTraits(.isStaticText)
        }
    }
}

private struct Clock: View {
    let row: WireRow
    var isMine = false

    var body: some View {
        if let at = row.text("at").flatMap(WireRow.date) { Text(at.formatted(date: .omitted, time: .shortened)).font(.caption2).foregroundStyle(isMine ? Color.ink : .dim) }
    }
}
