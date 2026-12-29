import UIKit

/// A message being written.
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
    /// The row it replies to.
    var quote: Row.ID?
    var isEmpty: Bool { text.allSatisfy(\.isWhitespace) && photos.isEmpty }
}

/// The messages being written, one per chat. A chat is known here by a number that stays the same while its
/// mount or its draft key changes, one at a time: the screen, the keyboard and the draft hang on it.
@MainActor @Observable
final class Drafts {
    private var drafts: [Int: Draft] = [:]
    @ObservationIgnored private var byKey: [String: Int] = [:]
    @ObservationIgnored private var byMount: [String: Int] = [:]
    /// Handed back for a chat this run hasn't shown yet.
    @ObservationIgnored private var waiting: [String: [Refill]] = [:]
    @ObservationIgnored private var count = 0
    @ObservationIgnored private let file: URL?

    init(file: URL?) {
        self.file = file
        guard let file, let data = try? Data(contentsOf: file), let texts = try? JSONDecoder().decode([String: String].self, from: data) else { return }
        for (key, text) in texts { drafts[number(key)] = Draft(text: text) }
    }

    subscript(chat: Int) -> Draft {
        get { drafts[chat] ?? Draft() }
        set { drafts[chat] = newValue }
    }

    private func number(_ key: String) -> Int {
        if let known = byKey[key] { return known }
        count += 1
        byKey[key] = count
        return count
    }

    /// The number of the chat the page shows now. `was` = the view before it; its key is given up when the same mount got a new one.
    func show(_ view: ChatView, was: ChatView?, mac: Mac.ID?) -> Int {
        let key = { (v: ChatView) in "\(mac?.uuidString ?? "")/\(v.draftKey)" }
        if let was, was.mountId == view.mountId, was.draftKey != view.draftKey, byKey[key(view)] == nil {
            byKey[key(view)] = byKey.removeValue(forKey: key(was))
        }
        let chat = number(key(view))
        byMount[view.mountId] = chat
        for refill in waiting.removeValue(forKey: view.mountId) ?? [] { take(refill) }
        return chat
    }

    /// The page hands a message back: it goes above what is being written.
    func take(_ refill: Refill) {
        guard let chat = byMount[refill.mountId] else { return waiting[refill.mountId, default: []].append(refill) }
        let photos = (refill.images ?? []).compactMap { Data(base64Encoded: $0.data).flatMap(Draft.Photo.init(original:)) }
        restore(Draft(text: refill.text, photos: photos, quote: refill.quote), in: chat)
    }

    /// Puts a message back, before whatever was typed since.
    func restore(_ sent: Draft, in chat: Int) {
        var back = sent
        let now = self[chat]
        if !now.text.isEmpty { back.text += "\n" + now.text }
        back.photos = Array((back.photos + now.photos).prefix(Draft.maxPhotos))
        back.quote = back.quote ?? now.quote
        self[chat] = back
    }

    /// The texts outlive the app: iOS ends it in the background without a word.
    func save() {
        guard let file else { return }
        let texts = byKey.compactMapValues { chat in drafts[chat].flatMap { $0.text.isEmpty ? nil : $0.text } }
        try? JSONEncoder().encode(texts).write(to: file, options: [.atomic, .completeFileProtection])
    }
}
