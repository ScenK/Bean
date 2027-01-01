import BeanLink
import SwiftUI

/// Where the person is in the app, for the pages and the keyboard's shortcuts alike.
@Observable
final class Navigator {
    enum Tab: String, CaseIterable {
        case chats, sprouts, notes
        var title: String { rawValue.capitalized }
        var symbol: String { switch self { case .chats: "bubble.left.and.bubble.right"; case .sprouts: "leaf"; case .notes: "note.text" } }
    }

    /// Which list there is, and whose page beside it. The chat stays open behind the others.
    private(set) var tab = Tab.chats
    private(set) var sprout: String?
    /// The run whose report is read (`Sprouts.Report.id`); nil = the newest.
    private(set) var report: String?
    private(set) var note: String?
    private(set) var chat = homeChat
    /// The new chats the core doesn't know yet, one of each kind: whoever goes back to one finds the words.
    private var new: UUID?
    private var newPrivate: UUID?
    /// The chat that is open, when it is one of them.
    var blank: UUID? { chat == new || chat == newPrivate ? chat : nil }
    var unstarted: [UUID] { [new, newPrivate].compactMap { $0 } }
    /// The side of the two that is shown where there is room for one.
    var side = NavigationSplitViewColumn.detail
    var columns = NavigationSplitViewVisibility.all
    /// The Macs are open over it.
    var managing = false
    /// One more = the cursor goes to the search field.
    private(set) var searches = 0
    /// Why the chat that was open isn't, or what else there is to say over the page.
    var notice: String? { didSet { back = nil } }
    /// The Mac the person came from, offered with the notice.
    private(set) var back: Back?
    struct Back: Equatable { let mac: Mac, chat: UUID }
    /// The row a tapped notification is about. Another `step` each time, so that the same row is gone to again.
    private(set) var aim: Aim?
    struct Aim: Equatable { let chat: UUID, item: String, step: Int }
    /// One more each time another page is opened.
    private(set) var steps = 0
    /// One more with each notification that was tapped.
    private(set) var arrivals = 0
    /// The Mac all this is about, once it isn't the first any more.
    private var mac: UUID?
    /// The chat to open once its Mac is the selected one.
    private var next: UUID?

    /// `item` = the row to go to.
    func open(_ chat: UUID, at item: String? = nil) {
        step()
        aim = item.map { Aim(chat: chat, item: $0, step: steps) }
        if chat != self.chat { self.chat = chat }
        notice = nil
        (tab, side) = (.chats, .detail)
    }

    private func step() { (steps, aim) = (steps + 1, nil) }

    func say(_ words: String, back: Back? = nil) {
        notice = words
        self.back = back
    }

    /// Nothing may be over what it opens.
    func arrived() {
        arrivals += 1
        managing = false
    }

    func goBack(in shell: Shell) {
        guard let back, shell.store.macs.contains(where: { $0.id == back.mac.id }) else { return notice = nil }
        do {
            try shell.select(back.mac.id)
            next = back.chat
            moved(to: back.mac.id)
        } catch { notice = error.localizedDescription }
    }

    func show(_ tab: Tab) {
        step()
        (self.tab, side, columns) = (tab, .sidebar, .all)
    }

    func openSprout(_ name: String) {
        step()
        if name != sprout { (sprout, report) = (name, nil) }
        (tab, side) = (.sprouts, .detail)
    }
    func read(_ report: String?) { self.report = report }

    func openNote(_ slug: String) {
        step()
        (note, tab, side) = (slug, .notes, .detail)
    }
    /// Back to the list, if that one is still open.
    func closeNote(_ slug: String) {
        guard note == slug else { return }
        note = nil
        if tab == .notes { side = .sidebar }
    }

    /// A chat about a note: the one that is open, or a new one, which is linked with its first message.
    func ask(about note: Note, in shell: Shell, here: Bool) async throws {
        guard here else {
            try startChat(in: shell).note = (note.slug, note.title)
            return
        }
        let chat = chat
        if shell.view(of: chat)?.meta["noteSlug"]?.text != note.slug { try await shell.intend(.setNote(slug: note.slug), in: chat) }
        open(chat)
    }

    /// A new chat about something. Never the one that was begun about something else.
    func startChat(in shell: Shell) throws -> Talk {
        if let begun = new.map(shell.talk(in:)), !begun.isEmpty || begun.document != nil || begun.note != nil || begun.start != nil {
            throw Shell.Refused(why: "Your new chat already has something in it. Send it or clear it first.")
        }
        newChat()
        return shell.talk(in: chat)
    }

    func newChat() {
        let chat = new ?? UUID()
        new = chat
        open(chat)
    }

    /// One off the record, from its first word on, or the one there is.
    func newPrivateChat(in shell: Shell) {
        let chat = shell.privateChat() ?? newPrivate ?? UUID()
        guard shell.view(of: chat) == nil else { return open(chat) }
        newPrivate = chat
        shell.startPrivate(chat)
        open(chat)
    }

    /// The core has it now, or the person gave it up.
    func started(_ chat: UUID) {
        if new == chat { new = nil }
        if newPrivate == chat { newPrivate = nil }
    }

    func showList() {
        side = .sidebar
        columns = .all
    }

    func search() {
        showList()
        searches += 1
    }

    /// The chat that is open was deleted, or is another device's alone now.
    func left(because words: String) {
        deleted() // whoever is in the list isn't taken out of it
        notice = words
    }

    /// The person deleted the chat that is open, from the list, which stays.
    func deleted() {
        let (tab, side) = (tab, side)
        open(homeChat)
        (self.tab, self.side) = (tab, side)
    }

    /// A chat off the record, which may be another Mac's.
    func open(_ private: PrivateChat, in shell: Shell) throws {
        if `private`.elsewhere != nil {
            next = `private`.id
            do { try shell.select(`private`.mac) } catch {
                next = nil
                throw error
            }
        } else { open(`private`.id) }
    }

    /// Another Mac is selected. Said twice when a notification did it: by that, and by the page.
    func moved(to mac: UUID) {
        guard mac != self.mac else { return }
        self.mac = mac
        managing = false
        (new, newPrivate, sprout, report, note) = (nil, nil, nil, nil, nil)
        let tab = tab
        open(next ?? homeChat)
        if next == nil, tab != .chats { show(tab) }
        next = nil
    }
}

/// In the iPad's menu bar, and for its keyboard.
struct ChatCommands: Commands {
    let shell: Shell
    let navigator: Navigator

    private var isOff: Bool { shell.store.selected == nil || navigator.managing }

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Chat") { navigator.newChat() }.keyboardShortcut("n").disabled(isOff)
            Button("New Private Chat") { navigator.newPrivateChat(in: shell) }.keyboardShortcut("n", modifiers: [.command, .shift]).disabled(isOff)
        }
        CommandMenu("Chats") {
            Button("Search") { navigator.search() }.keyboardShortcut("f").disabled(isOff)
            Button("Home") { navigator.open(homeChat) }.keyboardShortcut("0").disabled(isOff)
        }
        CommandMenu("Macs") {
            ForEach(Array(shell.store.macs.prefix(9).enumerated()), id: \.element.id) { at, mac in
                Button(mac.name) { try? shell.select(mac.id) }.keyboardShortcut(KeyEquivalent(Character("\(at + 1)")))
            }
            Button("Macs…") { navigator.managing = true }.keyboardShortcut("m", modifiers: [.command, .shift]).disabled(isOff)
        }
    }
}
