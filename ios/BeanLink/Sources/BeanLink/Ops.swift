import Foundation

// The core's ops a phone uses (`REMOTE_OPS` in packages/host/src/remote.ts), typed. packages/host/__test__/fixtures/wire/frames.txt has a call and an answer
// of each, which both sides check. Every one throws `Unsupported` when this core doesn't have it, else as `call` does.

/// Home is in the list only once something in it was saved.
public struct ChatListing: Decodable, Equatable, Sendable {
    public var id: String, title: String, updatedAt: String
    public var agents: [String]
    public var starred: Bool
    public var groupName: String?
    public var home: Bool?
    /// The Discord thread it is linked to, by title; "" = unknown.
    public var linkedTo: String?
    public var activity: ChatActivity?
}

/// What goes on in a chat: `working` = something runs, `live` = an agent session is open, `awaiting` = a card or a plan waits for an answer.
public struct ChatActivity: Decodable, Equatable, Sendable { public var working: Bool, live: Bool, awaiting: Bool }

/// What an event of kind `threads` says of the list (`RoomListChange`).
public enum ChatListChange: Decodable, Equatable, Sendable {
    case upsert(ChatListing)
    case delete(id: String)
    /// Ask for the list again.
    case refresh

    private enum Key: String, CodingKey { case kind, row, id }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "upsert": self = .upsert(try c.decode(ChatListing.self, forKey: .row))
        case "delete": self = .delete(id: try c.decode(String.self, forKey: .id))
        default: self = .refresh
        }
    }
}

public struct ChatHit: Decodable, Equatable, Sendable { public var id: String, excerpt: String }

public enum ChatDeleted: Decodable, Equatable, Sendable {
    case deleted
    /// These computers have it open: ask the person, then delete with `force`.
    case openOn([String])
    case running(String)

    private enum Key: String, CodingKey { case openOn, running, reason }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        if let devices = try c.decodeIfPresent([String].self, forKey: .openOn) { self = .openOn(devices) }
        else if c.contains(.running) { self = .running(try c.decode(String.self, forKey: .reason)) }
        else { self = .deleted }
    }
}

/// A chat an op opened. `missing` = it is gone.
public struct OpenedChat: Decodable, Equatable, Sendable {
    public var id: String?
    public var title: String?
    public var missing: Bool?
}

public struct SyncedChat: Decodable, Equatable, Sendable {
    public var surface: String, conversationId: String, kind: String, title: String, updatedAt: String
    public var live: Bool
    public var liveCli: String?
    public var resumable: Bool, archived: Bool
    public var archivedFrom: String?
    /// It opens as a chat of its own (`chatAdopt`).
    public var adoptable: Bool
    /// The chat it is linked to now.
    public var boundDesktopId: String?
}

/// What was said in one: `role` is `user`, `bean`, `agent` or `status`.
public struct SyncedRow: Decodable, Equatable, Sendable {
    public var role: String, text: String
    /// Who, when it wasn't the owner.
    public var name: String?
    public var agent: String?
}

public struct FilePreview: Decodable, Equatable, Sendable {
    public struct Lines: Decodable, Equatable, Sendable { public var start: Int, end: Int }
    /// `text` has `content`, `image` a `dataUrl`, `binary` a `reason`, `error` a `message`.
    public var kind: String
    public var path: String?, name: String?, ext: String?
    public var size: Int?
    public var content: String?
    public var truncated: Bool?
    public var lineRange: Lines?
    public var dataUrl: String?
    public var reason: String?
    public var message: String?
}

public struct SkillInfo: Decodable, Equatable, Sendable {
    public var name: String, description: String
    public var enabled: Bool?
    /// `chat` = Bean runs it itself.
    public var target: String?
    /// The whole file, which a message that runs it is made of.
    public var body: String?
}

public struct ProjectInfo: Decodable, Equatable, Sendable {
    public var name: String, path: String
    public var skills: [String]?
}

/// What a chat's work has of its last plan, also when the chat itself lost it in a restart.
public struct PlanProgress: Decodable, Equatable, Sendable {
    /// `who` = its agent, or `command`.
    public struct Step: Decodable, Equatable, Sendable { public var id: String, who: String }
    public var planId: String
    public var steps: [Step], statuses: [String], rounds: [Int]
    /// The step it is at, or was at last, from 0.
    public var current: Int
    public var state: String
    public var expired: Bool?
}

public struct ModelInfo: Decodable, Equatable, Sendable {
    public struct Efforts: Decodable, Equatable, Sendable {
        public var efforts: [String]
        public var defaultEffort: String?
    }
    public var id: String, label: String
    /// The CLIs that run it.
    public var availableOn: [String]
    public var effortsByCli: [String: Efforts]?
}

public struct Persona: Decodable, Equatable, Sendable { public var name: String, tags: [String] }

public struct Sprout: Codable, Equatable, Sendable {
    public var name: String
    public var description: String?
    public var enabled: Bool
    public var cron: String?
    /// Another sprout starts it.
    public var triggered: Bool?
    public var todoDriven: Bool?
    public var schedulePending: Bool?
    public var projects: [String]?
    /// The steps and the watch as written.
    public var steps: [JSON]
    public var watch: JSON?
}

public struct SproutRun: Codable, Equatable, Sendable {
    public var id: String?
    public var startedAt: String, finishedAt: String
    /// `ok`, `failed` or `needs-attention`.
    public var status: String
    public var digest: String
    public var quiet: String?
    public var stopped: Bool?
}

public struct SproutState: Codable, Equatable, Sendable {
    public struct Queue: Codable, Equatable, Sendable { public var pending: Int, running: Int }
    public struct Ended: Codable, Equatable, Sendable { public var archived: Bool, text: String }
    public struct Once: Codable, Equatable, Sendable { public var at: String }
    /// Where it stands now, in the core's words.
    public struct Standing: Codable, Equatable, Sendable { public var kind: String, text: String }
    public struct Unreadable: Codable, Equatable, Sendable { public var file: String, error: String }
    public var running: Bool
    public var runningCount: Int
    /// Newest first.
    public var history: [SproutRun]
    public var lastRun: String?
    public var missed: Bool?
    public var queue: Queue?
    public var pollError: String?
    public var seeded: Bool?
    public var ended: Ended?
    public var pausedUntil: String?
    public var runOnce: Once?
    public var sinkProblems: [String]?
    public var standing: Standing?
    /// Not a sprout but a file that doesn't load: its key starts with "/".
    public var unreadable: Unreadable?
}

public struct SproutAdmission: Decodable, Equatable, Sendable {
    public var started: Bool
    public var reason: String?
}

public struct StepAttempt: Decodable, Equatable, Sendable {
    public var stepIndex: Int
    public var stepId: String?
    public var round: Int
    public var kind: String
    public var cli: String?
    public var todoId: String?
    public var ok: Bool
    public var verdict: String?
    public var output: String
    public var truncated: Bool?
}

public struct Note: Codable, Equatable, Sendable {
    public var slug: String, title: String, body: String
    public var project: String?
    public var updated: String
    public var created: String?
    public var version: Int
    public var source: String
    public var openCount: Int
    public var starred: Bool
    public var archivedAt: String?
}

public struct NoteDraft: Equatable, Sendable {
    public var title: String, body: String
    public var project: String?
    /// The note it changes; nil = a new one. `expectedVersion` = the one it was written on: the core refuses the save when the note moved on.
    public var slug: String?
    public var expectedVersion: Int?
    /// `manual` or `chat`: who wrote it first.
    public var source: String

    public init(title: String, body: String, project: String? = nil, slug: String? = nil, expectedVersion: Int? = nil, source: String = "manual") {
        self.title = title
        self.body = body
        self.project = project
        self.slug = slug
        self.expectedVersion = expectedVersion
        self.source = source
    }

    var json: JSON {
        .fields([
            "title": .string(title), "body": .string(body), "project": project.map(JSON.string), "source": .string(source), "slug": slug.map(JSON.string),
            "expectedVersion": expectedVersion.map(JSON.int),
        ])
    }
}

// Rooms and turns.
extension Attachment {
    /// A chat's view on this connection, on `mountId`, or on a new mount when the core has let go of that one (it says so only on the next
    /// call): keep the one that comes back. Have the replica hold frames from before this on.
    public func openRoom(chatId: UUID, mountId: UUID, since: RoomCursor? = nil, tailLimit: Int? = nil) async throws -> (mountId: UUID, answer: RoomSubscribed) {
        try await chatAttach(mountId: mountId)
        do {
            return (mountId, try await roomSubscribe(chatId: chatId, mountId: mountId, since: since, tailLimit: tailLimit))
        } catch let failed as CallFailed where failed.message == "unknown chat session" {
            let fresh = UUID()
            try await chatAttach(mountId: fresh)
            return (fresh, try await roomSubscribe(chatId: chatId, mountId: fresh, since: since, tailLimit: tailLimit))
        }
    }

    /// Sends a message to Bean; the answer says whether it runs, waits or was refused.
    public func roomSend(_ request: RoomSend) async throws -> RoomSendReply { try await run("roomSend", [request.json]).answer() }

    /// `limit` = 1 to 500.
    public func roomLoadOlder(_ cursor: RoomCursor, before rowId: String, limit: Int) async throws -> RoomPage {
        let at = JSON.fields(["chatId": .string(cursor.chatId), "incarnation": .string(cursor.incarnation), "rev": .int(cursor.rev)])
        return try await run("roomLoadOlder", [at, .string(rowId), .int(limit)]).answer()
    }

    public func roomUnsubscribe(chatId: UUID, incarnation: String, mountId: UUID) async throws {
        try await run("roomUnsubscribe", [.fields(["chatId": .id(chatId), "incarnation": .string(incarnation)]), .id(mountId)])
    }

    public func roomCard(_ request: RoomCard) async throws -> RoomCardReply { try await run("roomCard", [request.json]).answer() }

    public func roomIntent(_ intent: RoomIntent, at cursor: RoomCursor, clientMsgId: UUID) async throws -> RoomIntentReply {
        try await run("roomIntent", [.fields([
            "chatId": .string(cursor.chatId), "incarnation": .string(cursor.incarnation), "rev": .int(cursor.rev), "clientMsgId": .id(clientMsgId), "intent": intent.json,
        ])]).answer()
    }

    public func roomAgentSend(_ request: RoomAgentSend) async throws -> RoomAgentSendReply { try await run("roomAgentSend", [request.json]).answer() }
    public func roomAgentSend(retry: RoomLegRetry) async throws -> RoomAgentSendReply { try await run("roomAgentSend", [retry.json]).answer() }

    public func roomLive(_ what: RoomLiveDo, chatId: UUID, incarnation: String, mountId: UUID, clientMsgId: UUID) async throws -> RoomDone {
        try await run("roomLive", [control(what.fields, chatId, incarnation, mountId, clientMsgId)]).answer()
    }

    public func roomPlan(_ what: RoomPlanDo, chatId: UUID, incarnation: String, mountId: UUID, clientMsgId: UUID) async throws -> RoomDone {
        try await run("roomPlan", [control(what.fields, chatId, incarnation, mountId, clientMsgId)]).answer()
    }

    private func control(_ what: [String: JSON?], _ chatId: UUID, _ incarnation: String, _ mountId: UUID, _ clientMsgId: UUID) -> JSON {
        JSON.fields(["chatId": .id(chatId), "incarnation": .string(incarnation), "mountId": .id(mountId), "clientMsgId": .id(clientMsgId)]).adding(what)
    }

    public func roomStageImage(_ request: RoomStageImage) async throws -> RoomStageImageReply { try await run("roomStageImage", [request.json]).answer() }

    public func roomStop(chatId: UUID, _ what: RoomStop) async throws -> RoomDone {
        let one: [String: JSON?] = switch what {
        case .turn(let id): ["turnId": .string(id)]
        case .task(let id): ["taskId": .string(id)]
        }
        return try await run("roomStop", [JSON.fields(["chatId": .id(chatId)]).adding(one)]).answer()
    }

    public func roomQueue(chatId: UUID, id: String, _ what: RoomQueueDo) async throws -> RoomDone {
        try await run("roomQueue", [.fields(["chatId": .id(chatId), "id": .string(id), "do": .string(what.rawValue)])]).answer()
    }

    /// The document Bean reads with each message; nil takes it off.
    public func roomDocument(chatId: UUID, mountId: UUID, pin: (data: Data, filename: String)?) async throws -> RoomDocumentReply {
        let file: JSON = pin.map { .fields(["data": .string($0.data.base64EncodedString()), "filename": .string($0.filename)]) } ?? .null
        return try await run("roomDocument", [.fields(["chatId": .id(chatId), "mountId": .id(mountId), "pin": file])]).answer()
    }

    /// `path` = as it stands in the chat.
    public func chatPreviewFile(_ path: String, mountId: UUID) async throws -> FilePreview { try await run("chatPreviewFile", [.string(path), .id(mountId)]).answer() }

    /// Returns how many posts nobody has seen are left.
    @discardableResult
    public func homeMarkSeen(upTo postId: String) async throws -> Int {
        struct Seen: Decodable { var pending: Int }
        let seen: Seen = try await run("homeMarkSeen", [.string(postId)]).answer()
        return seen.pending
    }

    public func homePending() async throws -> Int { try await run("homePending").answer() }

    /// The mount is over for good.
    public func chatRelease(mountId: UUID) async throws { try await run("chatRelease", [.id(mountId)]) }

    /// Opens the owner's Discord live thread as a chat, on a mount that has none yet.
    public func chatAdopt(conversationId: String, mountId: UUID) async throws -> OpenedChat { try await run("chatAdopt", [.string(conversationId), .id(mountId)]).answer() }

    public func chatThreadList() async throws -> [ChatListing] { try await run("chatThreadList").answer() }
    public func chatThreadSearch(_ query: String) async throws -> [ChatHit] { try await run("chatThreadSearch", [.string(query)]).answer() }
    /// Returns the chat's `updatedAt`; nil = the chat is gone.
    @discardableResult
    public func chatThreadStar(id: UUID, _ starred: Bool) async throws -> String? { try await run("chatThreadStar", [.id(id), .bool(starred)]).answer() }
    /// Returns the title as kept; nil = the chat is gone.
    @discardableResult
    public func chatThreadRename(id: UUID, title: String) async throws -> String? { try await run("chatThreadRename", [.id(id), .string(title)]).answer() }
    public func chatThreadDelete(id: UUID, force: Bool = false) async throws -> ChatDeleted {
        try await run("chatThreadDelete", [.id(id)] + (force ? [.fields(["force": .bool(true)])] : [])).answer()
    }
    public func syncedChatList() async throws -> [SyncedChat] { try await run("syncedChatList").answer() }
    /// Reads one, and changes nothing. `mountId` = any this connection has.
    public func syncedChatGet(surface: String, conversationId: String, mountId: UUID) async throws -> [SyncedRow] {
        try await run("syncedChatGet", [.string(surface), .string(conversationId), .id(mountId)]).answer()
    }
}

// Push, catalogs, utilities.
extension Attachment {
    public func pushUnregister() async throws { try await run("pushUnregister") }
    public func listSkills() async throws -> [SkillInfo] { try await run("listSkills").answer() }
    public func listProjects() async throws -> [ProjectInfo] { try await run("listProjects").answer() }
    public func availableClis() async throws -> [String] { try await run("availableClis").answer() }
    public func availableModels() async throws -> [ModelInfo] { try await run("availableModels").answer() }
    public func getPersona() async throws -> Persona { try await run("getPersona").answer() }
    public func translate(_ text: String) async throws -> String { try await run("translate", [.string(text)]).answer() }
    /// How far the chat's last plan got; nil = it never had one, or the chat has no work.
    public func planProgress(of chat: UUID) async throws -> PlanProgress? {
        let work: JSON = try await run("workGet", [.id(chat)]).answer()
        return try work["entries"]?.list?.last { $0["kind"]?.text == "plan" }?["payload"]?.decode(PlanProgress.self)
    }
}

// Sprouts and notes.
extension Attachment {
    public func routinesList() async throws -> [Sprout] { try await run("routinesList").answer() }
    /// By the sprout's name.
    public func routinesState() async throws -> [String: SproutState] { try await run("routinesState").answer() }
    /// Answers once it is let in, not when it is over. `force` = past its holds.
    public func routinesRunNow(_ name: String, force: Bool = false) async throws -> SproutAdmission {
        try await run("routinesRunNow", [.string(name)] + (force ? [.bool(true)] : [])).answer()
    }
    /// Every run of it, or only `run`.
    public func routineStop(_ name: String, run id: String? = nil) async throws { try await run("routineStop", [.string(name)] + (id.map { [.string($0)] } ?? [])) }
    public func routinesAttempts(runId: String) async throws -> [StepAttempt] { try await run("routinesAttempts", [.string(runId)]).answer() }

    /// Whole notes: there is no op for one.
    public func listNotes(includeArchived: Bool = false) async throws -> [Note] {
        try await run("listNotes", includeArchived ? [.fields(["includeArchived": .bool(true)])] : []).answer()
    }
    /// Returns its slug.
    @discardableResult
    public func saveNote(_ draft: NoteDraft) async throws -> String { try await run("saveNote", [draft.json]).answer() }
    public func archiveNote(slug: String) async throws { try await run("archiveNote", [.string(slug)]) }
    public func starNote(slug: String, _ starred: Bool) async throws { try await run("starNote", [.string(slug), .bool(starred)]) }
    /// As a `data:` URL; nil = there is none.
    public func noteImage(id: String) async throws -> String? { try await run("noteImage", [.string(id)]).answer() }
    /// Returns its id. At most 10 MB.
    public func saveNoteImage(_ bytes: Data) async throws -> String { try await run("saveNoteImage", [.string(bytes.base64EncodedString())]).answer() }
}
