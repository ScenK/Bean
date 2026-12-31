import BeanLink
import SwiftUI

/// A Discord thread a chat went on in, by its conversation there.
nonisolated struct DiscordThread: Identifiable, Equatable {
    let id: String, title: String

    /// The core has them without times or ids; as rows of a chat they are drawn as one.
    static func rows(_ said: [SyncedRow]) -> [WireRow] {
        said.enumerated().map { at, one in
            let kind = switch one.role { case "user": "user"; case "status": "status"; default: "reply" }
            var more: [String: JSON] = ["text": .string(one.text)]
            more["name"] = one.name.map(JSON.string)
            more["agent"] = one.agent.map(JSON.string)
            return WireRow(id: "thread:\(at)", kind: kind, more)
        }
    }

    static func words(_ error: Error, host: String) -> String {
        if let end = error as? LinkEnd { return end.message(host: host) }
        // synced-chats.ts, and what ChatWindow.tsx makes of it.
        return error.localizedDescription == "not a synced chat" ? "That Discord thread can't be shown. Check that the Discord bot's owner is still you." : "Couldn't load this thread: \(error.localizedDescription)"
    }
}

/// What was said in it when it was opened, to read only.
struct ThreadScreen: View {
    let shell: Shell
    let mac: Mac
    /// The chat it was opened from.
    let chat: UUID
    let thread: DiscordThread
    let done: () -> Void
    @State private var rows: [WireRow]?
    @State private var problem: String?
    @State private var tries = 0
    @State private var reading = Reading()
    @State private var folds = Folds()
    @State private var pictures: Pictures

    init(shell: Shell, mac: Mac, chat: UUID, thread: DiscordThread, done: @escaping () -> Void) {
        (self.shell, self.mac, self.chat, self.thread, self.done) = (shell, mac, chat, thread, done)
        _pictures = State(initialValue: Pictures(shell: shell))
    }

    var body: some View {
        NavigationStack {
            Group {
                if let rows {
                    Rows(lines: Line.all(rows, newestAtBefore: nil), context: context, reading: reading) {
                        Text(rows.isEmpty ? "Nothing here yet." : "Read only here. Answer in Discord.").font(.footnote).foregroundStyle(Color.dim).multilineTextAlignment(.center).frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .ignoresSafeArea(edges: .bottom)
                } else if let problem {
                    Page {
                        Text(verbatim: problem).foregroundStyle(Color.problem).accessibilityIdentifier("thread-problem")
                        Button("Try Again") { tries += 1 }.frame(minHeight: 44)
                    }
                } else { ProgressView().accessibilityLabel("Opening the thread").frame(maxWidth: .infinity, maxHeight: .infinity) }
            }
            .background(Color.ground)
            .modifier(Links(mac: mac.name))
            .navigationTitle(thread.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close, action: done) } }
        }
        .tint(.accentInk)
        .task(id: tries) {
            problem = nil
            do { rows = DiscordThread.rows(try await shell.thread(thread.id, from: chat)) } catch { problem = DiscordThread.words(error, host: mac.name) }
        }
    }

    private var context: RowContext {
        RowContext(names: Names(bean: shell.bean, mac: mac.name, device: DeviceKind.here.name), mac: mac.id, chat: chat, incarnation: "", isLive: false,
                   pictures: pictures, folds: folds, openChat: { _ in }, openThread: { _ in })
    }
}
