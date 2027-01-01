import BeanLink
import SwiftUI

/// What a chat's rows look like, one after the other. Pure: the same rules as the desktop's ChatPanel.tsx.
nonisolated enum Line: Equatable, Identifiable {
    /// Before a row that came 3 hours or more after all before it.
    case time(row: String, Date)
    /// `opens` = the first of its speaker's in a row.
    case row(WireRow, opens: Bool)
    /// Posts that came in together.
    case batch(String, count: Int, [Line])

    var id: String {
        switch self {
        case .time(let row, _): "time:\(row)"
        case .row(let row, _): row.id
        case .batch(let id, _, _): "batch:\(id)"
        }
    }

    /// The post that ends it.
    var post: String? {
        switch self {
        case .time: nil
        case .row(let row, _): row.text("postId")
        case .batch(_, _, let lines): lines.last?.post
        }
    }

    /// Whether the row is drawn in it.
    func holds(_ row: String) -> Bool {
        switch self {
        case .time: false
        case .row(let mine, _): mine.id == row
        case .batch(_, _, let lines): lines.contains { $0.holds(row) }
        }
    }

    static let gap: TimeInterval = 3 * 60 * 60

    static func all(_ rows: [WireRow], newestAtBefore: String?) -> [Line] {
        let batches = Dictionary(grouping: rows.filter { $0.batch != nil }, by: { $0.batch! })
        var lines: [Line] = [], times: [String: Date] = [:], newest = newestAtBefore.flatMap(WireRow.date), speaker: String?
        for row in rows {
            guard let time = row.time else { continue }
            if let newest, time.timeIntervalSince(newest) >= gap { times[row.id] = time }
            newest = max(newest ?? time, time)
        }
        for row in rows {
            if let batch = row.batch, let posts = batches[batch], posts.count > 1 {
                guard posts[0].id == row.id else { continue } // drawn with the first
                if let time = times[row.id] { lines.append(.time(row: row.id, time)) }
                lines.append(.batch(batch, count: posts.count, posts.enumerated().flatMap { at, post in
                    (at > 0 ? times[post.id].map { [Line.time(row: post.id, $0)] } ?? [] : []) + [.row(post, opens: true)]
                }))
                speaker = nil
                continue
            }
            if let time = times[row.id] { lines.append(.time(row: row.id, time)) }
            if row.isOutcome { continue }
            let now = row.speaker
            lines.append(.row(row, opens: now == nil || now != speaker))
            speaker = now
        }
        return lines
    }
}

nonisolated extension WireRow {
    /// What a notification calls `item`: in Home first a post by its own id, which isn't its row's; else a row.
    static func named(_ item: String, in rows: [WireRow], isHome: Bool) -> WireRow? {
        (isHome ? rows.first { $0.text("postId") == item } : nil) ?? rows.first { $0.id == item }
    }
    func text(_ field: String) -> String? { fields[field]?.text }
    func isOn(_ field: String) -> Bool { fields[field] == .bool(true) }
    var batch: String? { kind == "post" ? text("batch") : nil }
    /// Whose bubble it is, of those that say so.
    var speaker: String? { kind == "reply" || kind == "working" ? text("agent") ?? "bean" : nil }
    /// Bean's own turn about a run that ended; the run's card says it already.
    var isOutcome: Bool { kind == "user" && (text("display").map { $0.hasPrefix("📦 Delegate ") || $0.hasPrefix("🌱 Sprout \"") } ?? false) }
}

/// Who and where, for the words of a row.
nonisolated struct Names: Equatable {
    var bean = "Bean", mac = "your Mac", device = "iPhone"

    func of(_ agent: String?) -> String {
        switch agent {
        case nil, "bean": bean
        case "claude": "Claude Code"
        case "codex": "Codex"
        case "agy": "Antigravity"
        case let other?: other
        }
    }
}

/// How a row is drawn.
nonisolated enum Look: Equatable {
    enum Tone: Equatable { case info, done, error }

    case user, reply, working, post, dm
    case line(String, Tone, details: [String])
    /// A line with one thing to press.
    case taskLink(String, chat: UUID?)
    case continued(String, conversation: String?)
    case card
    /// A kind this app can't draw: what it says and maybe what to do, nothing to press.
    case inert(String, hint: String?)

    init(_ row: WireRow, _ names: Names) {
        func line(_ text: String, _ tone: Tone) -> Look { .line(text, tone, details: []) }
        let state = row.text("state")
        switch row.kind {
        case "user": self = .user
        case "reply": self = .reply
        case "working": self = .working
        case "status":
            let text = row.text("text") ?? "", tone: Tone = switch row.text("tone") { case "error": .error; case "done": .done; default: .info }
            self = .line(text == Self.trimmed("Bean") ? Self.trimmed(names.bean) : text, tone, details: (row.fields["details"]?.list ?? []).compactMap(\.text))
        case "memory":
            let facts = (row.fields["saved"]?.list ?? []).compactMap { fact in fact["text"]?.text.map { text in fact["category"]?.text.map { "\(text) (\($0))" } ?? text } }.joined(separator: "; ")
            self = state == "undone" ? line("Forgot: \(facts)", .info) : line("Remembered: \(facts)", .done)
        case "forgot":
            let text = row.text("text") ?? ""
            self = switch state {
            case "restored": line("Restored — \(text)", .info)
            case "error": line("Forgot — \(text) · Couldn't restore: \(row.text("error") ?? "unknown error")", .error)
            default: line("Forgot — \(text)", .done)
            }
        case "post": self = .post
        case "dm": self = row.text("role") == "status" ? line("\(row.text("text") ?? "") · \(Self.via(row))", .info) : .dm
        case "task-link": self = .taskLink("Moved to a task chat · \(row.text("title") ?? "")", chat: row.text("threadId").flatMap(UUID.init))
        case "continued": self = .continued("Continued in Discord · \(row.text("title") ?? "")", conversation: row.text("conversationId"))
        default:
            if Card(row) != nil || Plan(row) != nil {
                self = .card
                return
            }
            // Whatever has a state is a card.
            let hint = state == nil ? "Update Bean on this \(names.device)" : state == "pending" ? "Answer it on \(names.mac)." : nil
            self = .inert(row.fallbackText ?? "", hint: hint)
        }
    }

    static func via(_ row: WireRow) -> String { "via \(row.text("via") == "teams" ? "Teams" : "Discord")" }
    /// The core's fixed line over a chat it cut (`TRIM_NOTICE`).
    private static func trimmed(_ bean: String) -> String { "Older messages aren't kept here — \(bean) remembers what mattered." }
}

/// What a person opened, or closed where it starts open. A reply that goes on changes nothing of it.
@Observable
final class Folds {
    private var toggled: Set<String> = []
    func isOpen(_ key: String, startsOpen: Bool) -> Bool { startsOpen != toggled.contains(key) }
    func toggle(_ key: String) { toggled.formSymmetricDifference([key]) }
}

/// Where the person is in a chat.
@Observable
final class Reading {
    /// The last line as they left the end; nil = the end is followed.
    fileprivate(set) var lastSeen: String?
    fileprivate(set) var isNearTop = false
    /// The newest post in Home that was read: its end is on the screen, which is at rest.
    fileprivate(set) var post: String?
    @ObservationIgnored fileprivate var toEnd: () -> Void = {}
}

/// The rows, which stay where they are while older ones come in above and newer ones below.
struct TranscriptView: View {
    let shell: Shell
    let chat: UUID
    let view: RoomReplica.View
    let aim: Navigator.Aim?
    let context: RowContext
    @State private var reading = Reading()

    /// Whatever may be a reason to get the page above.
    private struct Need: Equatable { let first: String?, isNearTop: Bool, isLive: Bool }

    var body: some View {
        let lines = Line.all(view.rows, newestAtBefore: view.newestAtBefore)
        Rows(lines: lines, target: target(in: lines), context: context, reading: reading) { [shell, chat] in OlderRow(shell: shell, chat: chat, mac: context.names.mac) }
            .ignoresSafeArea(edges: .bottom)
            .onChange(of: Need(first: view.rows.first?.id, isNearTop: reading.isNearTop, isLive: context.isLive), initial: true) { _, need in
                if need.isNearTop, need.isLive, shell.older(than: chat) == .more { shell.loadOlder(chat) }
            }
            // nil = none is on the screen, or these are only the rows that were kept.
            .onChange(of: chat == homeChat && context.isLive ? reading.post : nil, initial: true) { _, post in
                shell.homeShows(post: post, of: context.mac)
            }
            .overlay(alignment: .bottom) {
                if let seen = reading.lastSeen, seen != lines.last?.id {
                    Button { reading.toEnd() } label: {
                        Label("New messages", systemImage: "arrow.down").font(.subheadline.bold()).foregroundStyle(Color.onAccent)
                            .padding(.horizontal, 16).frame(minHeight: 44).background(Color.accentInk, in: .capsule)
                    }
                    .buttonStyle(.plain).padding(.bottom, 12).accessibilityIdentifier("new-messages")
                }
            }
    }

    private func target(in lines: [Line]) -> RowTarget? {
        guard let aim, aim.chat == chat, let row = WireRow.named(aim.item, in: view.rows, isHome: chat == homeChat), let line = lines.first(where: { $0.holds(row.id) }) else { return nil }
        return RowTarget(line: line.id, step: aim.step)
    }
}

/// Over the first row.
private struct OlderRow: View {
    let shell: Shell
    let chat: UUID
    let mac: String

    var body: some View {
        Group {
            switch shell.older(than: chat) {
            case .start: Text("Start of chat").accessibilityIdentifier("start-of-chat")
            case .loading: ProgressView().accessibilityLabel("Loading older messages")
            case .more where !shell.isCurrent(chat): Text("Connect to \(mac) to see older messages.")
            case .more: button("Load older messages")
            case .failed: button("Couldn't load older messages. Try again")
            }
        }
        .font(.footnote).foregroundStyle(Color.dim).multilineTextAlignment(.center).frame(maxWidth: .infinity, minHeight: 44)
    }

    private func button(_ title: String) -> some View {
        Button { shell.loadOlder(chat) } label: { Text(title).frame(minHeight: 44).contentShape(.rect) }.buttonStyle(.plain).foregroundStyle(Color.accentInk)
    }
}

/// The line to go to, once for each `step`.
struct RowTarget: Equatable { let line: String, step: Int }

/// A table of SwiftUI rows. Not a `LazyVStack`: with rows many screens tall that one opened at an end it had only guessed, on an empty page.
struct Rows<Top: View>: UIViewRepresentable {
    let lines: [Line]
    var target: RowTarget?
    let context: RowContext
    let reading: Reading
    @ViewBuilder let top: () -> Top
    @Environment(\.openURL) private var openURL

    static var topId: String { "older" }

    func makeUIView(context: Context) -> RowTable {
        let table = RowTable(frame: .zero, style: .plain)
        context.coordinator.start(table)
        return table
    }

    func updateUIView(_ table: RowTable, context: Context) { 
        context.coordinator.show(self, openURL, in: table)
        context.coordinator.go(to: target, in: table)
    }
    func makeCoordinator() -> Coordinator { Coordinator(reading: reading) }

    final class Coordinator: NSObject, UITableViewDelegate {
        private let reading: Reading
        private var source: UITableViewDiffableDataSource<Int, String>!
        private var rows: Rows?
        private var openURL: OpenURLAction?
        private var byId: [String: Line] = [:]
        /// As they were last drawn.
        private var heights: [String: CGFloat] = [:]
        private var target: RowTarget?

        init(reading: Reading) { self.reading = reading }

        func start(_ table: RowTable) {
            table.register(UITableViewCell.self, forCellReuseIdentifier: "row")
            source = UITableViewDiffableDataSource(tableView: table) { [weak self] table, at, id in
                let cell = table.dequeueReusableCell(withIdentifier: "row", for: at)
                self?.fill(cell, id)
                return cell
            }
            source.defaultRowAnimation = .none
            table.delegate = self
            table.moved = { [weak self, weak table] in if let table { self?.moved(table) } }
            reading.toEnd = { [weak self, weak table] in
                table?.followsEnd = true
                self?.reading.lastSeen = nil
            }
        }

        private func fill(_ cell: UITableViewCell, _ id: String) {
            guard let rows, let openURL else { return }
            cell.selectionStyle = .none
            cell.backgroundConfiguration = .clear()
            cell.contentConfiguration = UIHostingConfiguration {
                Group { if let line = byId[id] { LineView(line: line, context: rows.context) } else { rows.top() } }
                    .id(id)
                    .frame(maxWidth: 760)
                    .frame(maxWidth: .infinity)
                    .tint(.accentInk)
                    .environment(\.openURL, openURL)
            }
            .margins(.horizontal, 12).margins(.vertical, 5).minSize(height: 0)
        }

        func show(_ next: Rows, _ openURL: OpenURLAction, in table: RowTable) {
            let was = byId, had = rows?.context
            rows = next
            self.openURL = openURL
            byId = Dictionary(next.lines.map { ($0.id, $0) }) { a, _ in a }
            var seen: Set<String> = []
            let ids = [Rows.topId] + next.lines.map(\.id).filter { seen.insert($0).inserted }
            let isOther = had?.isSame(next.context) != true
            let changed = ids.filter { was[$0] != nil && (isOther || was[$0] != byId[$0]) }
            let old = source.snapshot().itemIdentifiers
            guard ids != old || !changed.isEmpty else { return }
            table.holding(anchor(in: table, among: byId)) {
                var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
                snapshot.appendSections([0])
                snapshot.appendItems(ids)
                snapshot.reconfigureItems(changed)
                source.apply(snapshot, animatingDifferences: false)
            } at: { [source] in source?.indexPath(for: $0) }
        }

        func go(to target: RowTarget?, in table: RowTable) {
            guard let target, target != self.target else { return }
            self.target = target
            table.target = { [weak self] in self?.source.indexPath(for: target.line) }
        }

        /// The first row on the screen that stays, and how far down it is.
        private func anchor(in table: RowTable, among kept: [String: Line]) -> (String, CGFloat)? {
            for at in table.indexPathsForVisibleRows ?? [] {
                if let id = source.itemIdentifier(for: at), kept[id] != nil { return (id, table.rectForRow(at: at).minY - table.contentOffset.y) }
            }
            return nil
        }

        private func moved(_ table: RowTable) {
            let last = rows?.lines.last?.id
            // Not now: it may be in the middle of an update of SwiftUI's.
            Task { [weak self, reading] in
                if table.followsEnd { if reading.lastSeen != nil { reading.lastSeen = nil } } else if reading.lastSeen == nil { reading.lastSeen = last }
                if reading.isNearTop != table.isNearTop { reading.isNearTop = table.isNearTop }
                // Not those that only go by.
                if let self, !table.isDragging, !table.isDecelerating, case let post = newestPost(in: table), reading.post != post { reading.post = post }
            }
        }

        private func newestPost(in table: RowTable) -> String? {
            table.rowsWithTheirEndInSight.reversed().lazy.compactMap { [source, byId] in source?.itemIdentifier(for: $0).flatMap { byId[$0]?.post } }.first
        }

        func scrollViewDidScroll(_ view: UIScrollView) { (view as? RowTable)?.didScroll() }
        func scrollViewWillBeginDragging(_ view: UIScrollView) { (view as? RowTable)?.followsEnd = false }
        func scrollViewShouldScrollToTop(_ view: UIScrollView) -> Bool {
            (view as? RowTable)?.followsEnd = false
            return true
        }
        func scrollViewDidEndDragging(_ view: UIScrollView, willDecelerate: Bool) { if !willDecelerate { (view as? RowTable)?.settled() } }
        func scrollViewDidEndDecelerating(_ view: UIScrollView) { (view as? RowTable)?.settled() }
        func scrollViewDidScrollToTop(_ view: UIScrollView) { (view as? RowTable)?.settled() }
        func scrollViewDidEndScrollingAnimation(_ view: UIScrollView) { (view as? RowTable)?.settled() }

        func tableView(_ table: UITableView, didEndDisplaying cell: UITableViewCell, forRowAt at: IndexPath) { note(cell, at) }
        func tableView(_ table: UITableView, willDisplay cell: UITableViewCell, forRowAt at: IndexPath) { note(cell, at) }
        private func note(_ cell: UITableViewCell, _ at: IndexPath) { if let id = source.itemIdentifier(for: at) { heights[id] = cell.frame.height } }

        func tableView(_ table: UITableView, estimatedHeightForRowAt at: IndexPath) -> CGFloat {
            guard let id = source.itemIdentifier(for: at) else { return 60 }
            if let height = heights[id] { return max(height, 1) }
            guard case .row(let row, _)? = byId[id], let text = row.text("display") ?? row.text("text") else { return 60 }
            return 60 + CGFloat(text.utf16.count) / max(20, min(table.bounds.width, 760) / 9) * 22
        }
    }
}

final class RowTable: UITableView {
    /// The end stays in sight as rows come in and grow.
    var followsEnd = true {
        didSet {
            if followsEnd, !oldValue { goToEnd() }
            if followsEnd != oldValue { moved() }
        }
    }
    var moved: () -> Void = {}
    /// The row to go to, as soon as there is a layout.
    var target: (() -> IndexPath?)? { didSet { if target != nil { setNeedsLayout() } } }
    var isNearTop: Bool { contentOffset.y + adjustedContentInset.top < 600 }
    /// Under what covers the top, and over what covers the bottom.
    var rowsWithTheirEndInSight: [IndexPath] {
        let top = contentOffset.y + adjustedContentInset.top, bottom = contentOffset.y + bounds.height - adjustedContentInset.bottom
        return (indexPathsForVisibleRows ?? []).filter {
            let end = rectForRow(at: $0).maxY
            return end > top + 30 && end < bottom + 20 // no range of the two: a table that isn't laid out yet has its bottom over its top
        }
    }
    private var laidOut = CGRect.zero
    private var isHolding = false

    override init(frame: CGRect, style: UITableView.Style) {
        super.init(frame: frame, style: style)
        separatorStyle = .none
        backgroundColor = .clear
        allowsSelection = false
        keyboardDismissMode = .interactive
        accessibilityIdentifier = "transcript"
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not from a nib") }

    private var end: CGFloat { max(-adjustedContentInset.top, contentSize.height + adjustedContentInset.bottom - bounds.height) }
    private var isAtEnd: Bool { end - contentOffset.y < 80 }
    /// Same rows, same screen: then what moves is moved by a person.
    private var extent: CGRect { CGRect(x: adjustedContentInset.top, y: adjustedContentInset.bottom, width: contentSize.height, height: bounds.height) }

    override func layoutSubviews() {
        super.layoutSubviews()
        if !isHolding, bounds.height > 0, let target {
            self.target = nil
            if let at = target() { return go(to: at) }
        }
        guard !isHolding, extent != laidOut else { return }
        laidOut = extent
        if followsEnd { goToEnd() }
        moved()
    }

    /// Its start to the top, as far as the rows below it allow. Again until the rows around it have their own heights.
    private func go(to at: IndexPath) {
        followsEnd = false
        isHolding = true
        for _ in 0..<8 {
            let was = contentOffset.y
            scrollToRow(at: at, at: .top, animated: false)
            super.layoutSubviews()
            if abs(contentOffset.y - was) < 1 { break }
        }
        isHolding = false
        laidOut = extent
        settled()
    }

    /// Again until the rows down there have their own heights.
    private func goToEnd() {
        guard bounds.height > 0, numberOfSections > 0, case let count = numberOfRows(inSection: 0), count > 0 else { return }
        isHolding = true
        defer { isHolding = false }
        for _ in 0..<8 {
            scrollToRow(at: IndexPath(row: count - 1, section: 0), at: .bottom, animated: false)
            super.layoutSubviews()
            if abs(contentOffset.y - end) < 1 { break }
            contentOffset.y = end
            super.layoutSubviews()
        }
        laidOut = extent
    }

    /// Changes the rows, and leaves the row `anchor` names as far down as it was.
    func holding(_ anchor: (id: String, down: CGFloat)?, _ change: () -> Void, at place: (String) -> IndexPath?) {
        isHolding = true
        change()
        super.layoutSubviews()
        if !followsEnd, let anchor {
            for _ in 0..<4 {
                guard let at = place(anchor.id) else { break }
                let off = rectForRow(at: at).minY - contentOffset.y - anchor.down
                if abs(off) < 0.5 { break }
                contentOffset.y += off
                super.layoutSubviews()
            }
        }
        isHolding = false
        laidOut = extent
        if followsEnd { goToEnd() }
        moved()
    }

    func didScroll() {
        guard !isHolding else { return }
        if extent == laidOut, !isTracking, !isDecelerating { followsEnd = isAtEnd }
        moved()
    }

    func settled() {
        followsEnd = isAtEnd
        moved()
    }
}
