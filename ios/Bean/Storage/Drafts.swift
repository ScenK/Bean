import BeanLink
import Foundation

/// A message on its way, kept until its fate is known. Only words: one with pictures isn't kept, nor one that starts a chat off the record.
nonisolated struct Unsent: Codable, Equatable, Sendable {
    let send: RoomSend
    /// What the core knows it by (`OutboxReconciler.sending`). No `sentAt` = it makes the chat.
    let client: Int
    let sentAt: RoomCursor?

    init?(_ send: RoomSend, client: Int, sentAt: RoomCursor?) {
        guard send.images.isEmpty, send.create?.incognito != true, send.create?.notSaved != true else { return nil }
        self.send = send
        self.client = client
        self.sentAt = sentAt
    }
}

/// What the person wrote. It is in the chat's folder and goes with it, but never to make room.
extension Library {
    func save(draft text: String, of chat: UUID, _ pass: Pass) throws { try put(text.isEmpty ? nil : text, in: "draft.json", chat, pass) }
    func draft(of chat: UUID) throws -> String? { try value(at: folder(of: chat).appending(path: "draft.json"), of: chat) }

    /// All of a chat's, in the order they went out.
    func save(outbox: [Unsent], of chat: UUID, _ pass: Pass) throws { try put(outbox.isEmpty ? nil : outbox, in: "outbox.json", chat, pass) }
    func outbox(of chat: UUID) throws -> [Unsent] { try value(at: folder(of: chat).appending(path: "outbox.json"), of: chat) ?? [] }

    private func put(_ value: (some Encodable)?, in name: String, _ chat: UUID, _ pass: Pass) throws {
        let file = folder(of: chat).appending(path: name)
        if let value { try write(JSONEncoder().encode(value), to: file, pass) } else { try remove(file) }
    }
}
