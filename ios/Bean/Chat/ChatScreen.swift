import BeanLink
import SwiftUI

/// One chat of the selected Mac: what this device kept of it at once, and the core's as it comes.
struct ChatScreen: View {
    let shell: Shell
    let mac: Mac
    let chat: UUID
    /// The core doesn't know it yet.
    let isBlank: Bool
    let aim: Navigator.Aim?
    let show: (UUID) -> Void
    let read: (DiscordThread) -> Void
    let openNote: (String) -> Void
    @State private var pictures: Pictures
    @State private var folds = Folds()
    @State private var acts: RowActs
    @State private var cards: CardActs
    /// The person closed a chat that had ended.
    let close: () -> Void

    init(shell: Shell, mac: Mac, chat: UUID, isBlank: Bool, aim: Navigator.Aim?, close: @escaping () -> Void, show: @escaping (UUID) -> Void, read: @escaping (DiscordThread) -> Void, openNote: @escaping (String) -> Void) {
        self.shell = shell
        self.mac = mac
        self.chat = chat
        self.isBlank = isBlank
        self.aim = aim
        self.show = show
        self.read = read
        self.openNote = openNote
        self.close = close
        _acts = State(initialValue: RowActs(shell: shell, chat: chat))
        _cards = State(initialValue: CardActs(shell: shell, chat: chat))
        _pictures = State(initialValue: Pictures(shell: shell))
    }

    var body: some View {
        VStack(spacing: 0) {
            if shell.hasEnded(chat) {
                VStack(spacing: 0) {
                    Banner(text: PrivateWords.ended, isProblem: false).accessibilityIdentifier("private-ended")
                    LinkButton(title: "Close", act: close).font(.footnote)
                }
            } else if case .ended(let end) = shell.state {
                VStack(spacing: 0) {
                    if shell.isPrivate(chat), shell.view(of: chat) != nil {
                        TimelineView(.everyMinute) { _ in Banner(text: privately.unreachable(shell.grace() ?? PrivateChat.grace)).accessibilityIdentifier("trouble") }
                    } else { Banner(text: end.message(host: mac.name)).accessibilityIdentifier("trouble") }
                    again { shell.connect() }.accessibilityIdentifier("try-again")
                }
            }
            if let view = shell.view(of: chat) {
                RoomNotices(meta: view.meta, isLive: shell.isCurrent(chat)) { acts.intend(.retrySave, for: "save") }
                if let problem = acts.problems["save"] { Banner(text: problem) }
                TranscriptView(shell: shell, chat: chat, view: view, aim: aim, context: RowContext(
                    names: Names(bean: shell.bean, mac: mac.name, device: DeviceKind.here.name), mac: mac.id, chat: chat, incarnation: view.cursor.incarnation,
                    isLive: shell.isCurrent(chat), pictures: pictures, folds: folds, openChat: show, openThread: read,
                    acts: shell.hasEnded(chat) ? nil : acts, cards: shell.hasEnded(chat) ? nil : cards, isPrivate: view.meta["incognito"] != .bool(false), retry: RowActs.retry(view.rows)?.row.id))
                .overlay(alignment: .top) { if isCatchingUp { Pill(text: "Reconnecting…").accessibilityIdentifier("reconnecting") } }
            } else if isBlank {
                Page {
                    Text(shell.isPrivate(chat) ? "New private chat" : "New chat").font(.title2.bold()).accessibilityAddTraits(.isHeader)
                    Text(shell.isPrivate(chat) ? privately.start : "Say something to \(shell.bean).").accessibilityIdentifier("blank-chat")
                }
                .foregroundStyle(Color.ink)
            } else if let gone = shell.gone(chat) {
                Page { Text(Self.words(gone, title: shell.title(of: chat))).foregroundStyle(Color.ink).accessibilityIdentifier("gone") }
            } else if shell.refusal(of: chat) == nil {
                ProgressView().accessibilityLabel("Opening the chat").frame(maxWidth: .infinity, maxHeight: .infinity)
            } else { Spacer() }
            if !shell.hasEnded(chat), let slug = shell.view(of: chat)?.meta["noteSlug"]?.text {
                NoteChip(shell: shell, chat: chat, slug: slug, cards: cards, open: openNote) { acts.intend(.setNote(slug: nil), for: "note") }
                if let problem = acts.problems["note"] { Banner(text: problem) }
            } else if isBlank, shell.view(of: chat) == nil { NoteToBe(talk: shell.talk(in: chat)) }
            if !shell.hasEnded(chat) {
                if let local = cards.local {
                    ScrollView {
                        Group {
                            if let card = cards.card(local) { CardView(card: card, acts: cards, folds: folds) } else if let plan = Plan(local) { PlanCard(plan: plan, acts: cards) }
                        }
                        .padding(.horizontal, 12).frame(maxWidth: 784)
                    }
                    .frame(maxHeight: 360).fixedSize(horizontal: false, vertical: true)
                }
                PlanBar(shell: shell, chat: chat, acts: cards)
                AgentsBar(shell: shell, chat: chat, acts: acts)
            }
            if !shell.hasEnded(chat) { Composer(shell: shell, mac: mac, chat: chat, talk: shell.talk(in: chat)) }
        }
        .modifier(Links(mac: mac.name))
        .sheet(item: $cards.editing) { one in CardSheet(acts: cards, id: one.id) { cards.editing = nil } }
        .alert("Save as Sprout", isPresented: Binding { cards.naming != nil } set: { if !$0 { cards.naming = nil } }, presenting: cards.naming) { one in
            TextField("Sprout name", text: $cards.sproutName)
            Button("Save sprout") { cards.graduate(one.id) }
            Button("Cancel", role: .cancel) {}
        } message: { one in Text(verbatim: cards.plan(one.id)?.disclosure ?? "") }
        .task(id: cards.progressKey) { await cards.readProgress() }
        .onChange(of: cards.waiting) { cards.settle($0, $1) }
        .sensoryFeedback(.impact(weight: .light), trigger: cards.losses)
        .onChange(of: cards.losses) { Spoken.say(cards.loss) }
        .onChange(of: Spoken.Replies(shell.view(of: chat)?.rows ?? [], isCurrent: shell.isCurrent(chat))) { old, now in
            guard let id = now.new(since: old), let row = shell.view(of: chat)?.rows.first(where: { $0.id == id }) else { return }
            Spoken.say("\(Names(bean: shell.bean).of(row.text("agent"))) has replied.")
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if let refusal = shell.refusal(of: chat), !shell.isCurrent(chat) {
                VStack(spacing: 0) {
                    Banner(text: refusal)
                    again { shell.reopen(chat) }
                }
            }
        }
    }

    private var privately: PrivateWords { PrivateWords(mac: mac.name, device: DeviceKind.here.name) }

    private var isCatchingUp: Bool {
        if case .ended = shell.state { return false }
        return !shell.isCurrent(chat) && !shell.hasEnded(chat) && shell.refusal(of: chat) == nil
    }

    private func again(_ act: @escaping () -> Void) -> some View {
        Button(action: act) { Text("Try Again").font(.footnote.bold()).frame(minWidth: 88, minHeight: 44).contentShape(.rect) }.buttonStyle(.plain).foregroundStyle(Color.accentInk)
    }

    /// Why the chat `title` isn't here any more.
    static func words(_ gone: RoomReplica.Gone, title: String?) -> String {
        let chat = title.map { $0.isEmpty ? "This chat" : "“\($0)”" } ?? "This chat"
        guard let reason = gone.reason else { return "\(chat) isn't there any more." }
        return "\(chat) \(reason == "private" ? "went off the record" : "was deleted")\(gone.device.map { " on \(device($0))" } ?? "")."
    }

    /// The core says "a Mac" or the name of its own.
    static func device(_ name: String) -> String { ["mac": "a Mac", "windows": "a Windows PC", "ios": "an iPhone", "ipad": "an iPad"][name] ?? name }
}

/// What a tap on a link in a row does.
struct Links: ViewModifier {
    let mac: String
    /// A file there.
    @State private var path: String?

    func body(content: Content) -> some View {
        content
            .environment(\.openURL, OpenURLAction { url in
                switch Markdown.tap(url) {
                case .web(let url): return .systemAction(url)
                case .onMac(let there): path = there
                case .nothing: break
                }
                return .handled
            })
            .alert("This file is on \(mac).", isPresented: Binding { path != nil } set: { if !$0 { path = nil } }, presenting: path) { path in
                Button("Copy Path") { UIPasteboard.general.string = path }
                Button("OK", role: .cancel) {}
            } message: { Text(verbatim: $0) }
    }
}

struct Pill: View {
    let text: String
    var body: some View {
        Text(text).font(.footnote).foregroundStyle(Color.ink).padding(.horizontal, 14).padding(.vertical, 8).background(Color.cell, in: .capsule)
            .overlay { Capsule().stroke(Color.line) }.padding(.top, 6)
    }
}

/// Says of every touch that there was one, and takes part in nothing: it gives up at once.
struct TouchWatch: UIGestureRecognizerRepresentable {
    let touched: () -> Void

    final class Watcher: UIGestureRecognizer {
        var touched: (() -> Void)?
        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            touched?()
            state = .failed
        }
    }

    func makeUIGestureRecognizer(context: Context) -> Watcher {
        let watcher = Watcher()
        watcher.touched = touched
        watcher.cancelsTouchesInView = false
        watcher.delaysTouchesEnded = false
        return watcher
    }
}

/// A swipe from the left edge, as the system's own way back, which goes with the navigation bar. Whatever scrolls or selects under it waits until it is
/// none, and that is at once for a touch that doesn't start at the edge.
struct EdgeSwipe: UIGestureRecognizerRepresentable {
    let isOn: Bool
    let swiped: () -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizer(_ edge: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool { true }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIScreenEdgePanGestureRecognizer {
        let edge = UIScreenEdgePanGestureRecognizer()
        edge.edges = .left
        edge.delegate = context.coordinator
        edge.isEnabled = isOn
        return edge
    }

    func updateUIGestureRecognizer(_ edge: UIScreenEdgePanGestureRecognizer, context: Context) { edge.isEnabled = isOn }

    func handleUIGestureRecognizerAction(_ edge: UIScreenEdgePanGestureRecognizer, context: Context) { if edge.state == .began { swiped() } }
}
