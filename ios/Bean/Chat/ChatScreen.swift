import BeanLink
import SwiftUI

/// One chat of the selected Mac: what this device kept of it at once, and the core's as it comes.
struct ChatScreen: View {
    let shell: Shell
    let mac: Mac
    let chat: UUID
    let show: (UUID) -> Void
    @State private var pictures: Pictures
    @State private var folds = Folds()
    @State private var notice: Notice?

    private struct Notice {
        let title: String
        var path: String?
    }

    init(shell: Shell, mac: Mac, chat: UUID, show: @escaping (UUID) -> Void) {
        self.shell = shell
        self.mac = mac
        self.chat = chat
        self.show = show
        _pictures = State(initialValue: Pictures(shell: shell))
    }

    var body: some View {
        VStack(spacing: 0) {
            if case .ended(let end) = shell.state {
                VStack(spacing: 0) {
                    Banner(text: end.message(host: mac.name)).accessibilityIdentifier("trouble")
                    again { shell.connect() }.accessibilityIdentifier("try-again")
                }
            }
            if let view = shell.view(of: chat) {
                RoomNotices(meta: view.meta)
                TranscriptView(shell: shell, chat: chat, view: view, context: RowContext(
                    names: Names(bean: shell.bean, mac: mac.name, device: DeviceKind.here.name), mac: mac.id, chat: chat, incarnation: view.cursor.incarnation,
                    isLive: shell.isCurrent(chat), pictures: pictures, folds: folds, openChat: show, openThread: openThread))
                .overlay(alignment: .top) { if isCatchingUp { Pill(text: "Reconnecting…").accessibilityIdentifier("reconnecting") } }
            } else if let gone = shell.gone(chat) {
                Page { Text(Self.words(gone)).foregroundStyle(Color.ink).accessibilityIdentifier("gone") }
            } else if shell.refusal(of: chat) == nil {
                ProgressView().accessibilityLabel("Opening the chat").frame(maxWidth: .infinity, maxHeight: .infinity)
            } else { Spacer() }
        }
        .environment(\.openURL, OpenURLAction { url in
            switch Markdown.tap(url) {
            case .web(let url): return .systemAction(url)
            case .onMac(let path): notice = Notice(title: "This file is on \(mac.name).", path: path)
            case .nothing: break
            }
            return .handled
        })
        .alert(notice?.title ?? "", isPresented: Binding { notice != nil } set: { if !$0 { notice = nil } }, presenting: notice) { notice in
            if let path = notice.path { Button("Copy Path") { UIPasteboard.general.string = path } }
            Button("OK", role: .cancel) {}
        } message: { Text(verbatim: $0.path ?? "") }
        .safeAreaInset(edge: .top, spacing: 0) {
            if let refusal = shell.refusal(of: chat), !shell.isCurrent(chat) {
                VStack(spacing: 0) {
                    Banner(text: refusal)
                    again { shell.reopen(chat) }
                }
            }
        }
    }

    private var isCatchingUp: Bool {
        if case .ended = shell.state { return false }
        return !shell.isCurrent(chat) && shell.refusal(of: chat) == nil
    }

    private func again(_ act: @escaping () -> Void) -> some View {
        Button(action: act) { Text("Try Again").font(.footnote.bold()).frame(minWidth: 88, minHeight: 44).contentShape(.rect) }.buttonStyle(.plain).foregroundStyle(Color.accentInk)
    }

    private func openThread(_ conversation: String) {
        Task {
            do {
                if let opened = try await shell.openThread(conversation) { show(opened) } else { notice = Notice(title: "This thread can only be read in Discord.") }
            } catch { notice = Notice(title: (error as? LinkEnd)?.message(host: mac.name) ?? error.localizedDescription) }
        }
    }

    static func words(_ gone: RoomReplica.Gone) -> String {
        guard let reason = gone.reason else { return "This chat isn't there any more." }
        let device = gone.device.map { " on \(["mac": "a Mac", "windows": "a Windows PC", "ios": "an iPhone", "ipad": "an iPad"][$0] ?? $0)" } ?? ""
        return (reason == "private" ? "Went off the record" : "Deleted") + device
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
