import SwiftUI

/// Where the person is in the app, for the pages and the keyboard's shortcuts alike.
@Observable
final class Navigator {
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
    /// Why the chat that was open isn't.
    var notice: String?
    /// The chat to open once its Mac is the selected one.
    private var next: UUID?

    func open(_ chat: UUID) {
        if chat != self.chat { self.chat = chat }
        notice = nil
        side = .detail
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
        let side = side
        open(homeChat)
        self.side = side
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

    /// Another Mac is selected.
    func moved() {
        managing = false
        (new, newPrivate) = (nil, nil)
        open(next ?? homeChat)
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
            Button("Search Chats") { navigator.search() }.keyboardShortcut("f").disabled(isOff)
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
