import SwiftUI

/// A message being written. Kept per chat, so leaving one loses nothing.
struct Draft {
    struct Photo: Identifiable {
        let id = UUID()
        let data: Data
        let mimeType: String
        let thumbnail: UIImage
    }
    static let maxPhotos = 4
    var text = ""
    var photos: [Photo] = []
    var quote: Reply?
    struct Reply: Hashable { let row: Row.ID; let shown: Row.Quote }
    var isEmpty: Bool { text.allSatisfy(\.isWhitespace) && photos.isEmpty }
}

/// What the chat screen remembers that the page doesn't: drafts, translations, what is open.
@MainActor @Observable
final class ChatModel {
    enum Translation { case working, done(String), failed(String) }

    let shell: Shell
    private var drafts: [String: Draft] = [:]
    private(set) var translations: [Row.ID: Translation] = [:]
    /// Why the last send was refused, over the composer.
    var hint: String?
    var pickingProject = false
    var card: SheetRow?
    var photo: OpenPhoto?
    private(set) var sends = 0
    /// Goes up when the composer should take the keyboard (a reply, a skill).
    private(set) var focusRequests = 0

    struct SheetRow: Identifiable { let id: Row.ID }
    struct OpenPhoto: Identifiable {
        let images: [String]
        let index: Int
        let id: String
    }

    init(_ shell: Shell) { self.shell = shell }

    var draft: Draft {
        get { self[shell.chat?.mountId ?? ""] }
        set { self[shell.chat?.mountId ?? ""] = newValue }
    }
    subscript(chat: String) -> Draft {
        get { drafts[chat] ?? Draft() }
        set { drafts[chat] = newValue }
    }

    func send() {
        guard let chat = shell.chat?.mountId, !draft.isEmpty else { return }
        // Pinyin still being composed is part of the message.
        UIApplication.shared.sendAction(#selector(UITextView.unmarkText), to: nil, from: nil, for: nil)
        let sent = draft
        sends += 1
        draft = Draft()
        hint = nil
        var args: [String: Any] = ["text": sent.text.trimmingCharacters(in: .whitespacesAndNewlines)]
        if !sent.photos.isEmpty { args["images"] = sent.photos.map { ["data": $0.data.base64EncodedString(), "mimeType": $0.mimeType] } }
        if let quote = sent.quote { args["quote"] = quote.row }
        Task {
            do {
                let result: SendResult = try await shell.ask("send", args)
                guard result.kind == "held" else { return }
                restore(sent, in: chat)
                hint = result.hint
                pickingProject = result.pickProject == true
            } catch {
                restore(sent, in: chat)
                hint = error.localizedDescription
            }
        }
    }

    /// Puts a refused message back, before whatever was typed since.
    private func restore(_ sent: Draft, in chat: String) {
        var back = sent
        let now = drafts[chat] ?? Draft()
        if !now.text.isEmpty { back.text += "\n" + now.text }
        back.photos = Array((back.photos + now.photos).prefix(Draft.maxPhotos))
        back.quote = back.quote ?? now.quote
        drafts[chat] = back
    }

    func reply(to row: Row) {
        draft.quote = quote(row)
        focusRequests += 1
    }

    private func quote(_ row: Row) -> Draft.Reply {
        .init(row: row.id, shown: .init(who: row.kind == "me" ? "You" : speaker(row), text: String((row.text ?? "").prefix(500))))
    }

    /// The page hands a message back: it goes above what is being written.
    func take(_ refill: Refill) {
        shell.refill = nil
        let photos = (refill.images ?? []).compactMap { Data(base64Encoded: $0.data).flatMap(Draft.Photo.init(original:)) }
        let quoted = shell.rows.first { $0.id == refill.quote }.map(quote)
        restore(Draft(text: refill.text, photos: photos, quote: quoted), in: refill.mountId)
    }

    func use(skill: String) {
        let rest = draft.text.hasPrefix("/") ? "" : draft.text
        draft.text = "/\(skill) \(rest)"
        focusRequests += 1
    }

    func saveNote(_ text: String) {
        let first = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? "Note"
        let title = first.trimmingCharacters(in: CharacterSet(charactersIn: "#*->` ").union(.whitespaces))
        Task {
            do {
                let _: SaveNoteResult = try await shell.ask("saveNote", ["title": String((title.isEmpty ? "Note" : title).prefix(80)), "body": text])
                shell.notice = "Saved to notes"
            } catch { shell.notice = error.localizedDescription }
        }
    }

    func translate(_ row: Row) {
        translations[row.id] = .working
        Task {
            do { translations[row.id] = .done(try await shell.ask("translate", ["text": row.text ?? ""])) }
            catch { translations[row.id] = .failed(error.localizedDescription) }
        }
    }

    func hideTranslation(_ row: Row) { translations[row.id] = nil }

    /// The name a bubble is read out under.
    func speaker(_ row: Row) -> String {
        if let via = row.via, !via.isEmpty { return via }
        return row.who == .bean ? shell.chat?.beanName ?? "Bean" : (row.who ?? .bean).name
    }
}
