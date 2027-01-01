import Foundation

// What the `room*` ops take and answer (packages/host/src/contract.ts). The core refuses a request with a field it doesn't
// know, so each is written out here field by field, and one that isn't set isn't sent.

extension JSON {
    static func fields(_ all: [String: JSON?]) -> JSON { .object(all.compactMapValues { $0 }) }
    static func int(_ n: Int) -> JSON { .number(Double(n)) }
    static func id(_ id: UUID) -> JSON { .string(id.wire) }
    static func texts(_ all: [String]) -> JSON { .array(all.map(JSON.string)) }
    func adding(_ more: [String: JSON?]) -> JSON {
        guard case .object(let mine) = self else { return self }
        return .object(mine.merging(more.compactMapValues { $0 }) { _, new in new })
    }

    public subscript(_ key: String) -> JSON? { if case .object(let o) = self { o[key] } else { nil } }
    public var text: String? { if case .string(let s) = self { s } else { nil } }
    public var number: Double? { if case .number(let n) = self { n } else { nil } }
    public var list: [JSON]? { if case .array(let a) = self { a } else { nil } }
}

/// How a chat that doesn't exist yet starts. Only its first request has one.
public struct RoomCreate: Codable, Equatable, Sendable {
    public var incognito: Bool?
    public var notSaved: Bool?
    public var noteSlug: String?
    public var spinOff: SpinOff?

    public struct SpinOff: Codable, Equatable, Sendable {
        public var title: String?
        public var brief: String?
        public init(title: String? = nil, brief: String? = nil) {
            self.title = title
            self.brief = brief
        }
    }

    public init(incognito: Bool? = nil, notSaved: Bool? = nil, noteSlug: String? = nil, spinOff: SpinOff? = nil) {
        self.incognito = incognito
        self.notSaved = notSaved
        self.noteSlug = noteSlug
        self.spinOff = spinOff
    }

    var json: JSON {
        .fields([
            "incognito": incognito.map(JSON.bool), "notSaved": notSaved.map(JSON.bool), "noteSlug": noteSlug.map(JSON.string),
            "spinOff": spinOff.map { .fields(["title": $0.title.map(JSON.string), "brief": $0.brief.map(JSON.string)]) },
        ])
    }
}

public struct RoomQuote: Codable, Equatable, Sendable {
    public var id: String, from: String, text: String
    public var excerpt: String?
    public init(id: String, from: String, text: String, excerpt: String? = nil) {
        self.id = id
        self.from = from
        self.text = text
        self.excerpt = excerpt
    }

    var json: JSON { .fields(["id": .string(id), "from": .string(from), "text": .string(text), "excerpt": excerpt.map(JSON.string)]) }
}

public struct ImageData: Codable, Equatable, Sendable {
    public var data: Data
    public var mimeType: String
    public init(data: Data, mimeType: String) {
        self.data = data
        self.mimeType = mimeType
    }

    var json: JSON { .fields(["data": .string(data.base64EncodedString()), "mimeType": .string(mimeType)]) }
}

/// A message to Bean alone; one that agents get too is a `RoomAgentSend`. Ask with the same `clientMsgId` and the same words for the same
/// message: the core runs it once.
public struct RoomSend: Codable, Equatable, Sendable {
    public enum Source: String, Codable, Sendable { case typed, skill }

    public var chatId: UUID, mountId: UUID, clientMsgId: UUID
    public var message: String
    public var source: Source
    public var display: String?
    public var quote: RoomQuote?
    public var images: [ImageData]
    public var effort: String?
    public var bindingGeneration: String?
    /// The skill card it runs.
    public var cardId: String?
    /// The row whose Try again this is.
    public var retryRowId: String?
    /// The document the person saw attached.
    public var documentId: String?
    public var create: RoomCreate?

    public init(chatId: UUID, mountId: UUID, clientMsgId: UUID, message: String, source: Source = .typed, display: String? = nil, quote: RoomQuote? = nil, images: [ImageData] = [],
                effort: String? = nil, bindingGeneration: String? = nil, cardId: String? = nil, retryRowId: String? = nil, documentId: String? = nil, create: RoomCreate? = nil) {
        self.chatId = chatId
        self.mountId = mountId
        self.clientMsgId = clientMsgId
        self.message = message
        self.source = source
        self.display = display
        self.quote = quote
        self.images = images
        self.effort = effort
        self.bindingGeneration = bindingGeneration
        self.cardId = cardId
        self.retryRowId = retryRowId
        self.documentId = documentId
        self.create = create
    }

    var json: JSON {
        .fields([
            "chatId": .id(chatId), "mountId": .id(mountId), "clientMsgId": .id(clientMsgId), "message": .string(message), "source": .string(source.rawValue),
            "display": display.map(JSON.string), "quote": quote?.json, "images": images.isEmpty ? nil : .array(images.map(\.json)), "effort": effort.map(JSON.string),
            "bindingGeneration": bindingGeneration.map(JSON.string), "cardId": cardId.map(JSON.string), "retryRowId": retryRowId.map(JSON.string),
            "documentId": documentId.map(JSON.string), "create": create?.json,
        ])
    }

    /// It goes in one frame, pictures and all. One that doesn't ends nothing, but is never sent.
    public var fits: Bool { (try? FrameCodec.encode(.call(id: .max, op: "roomSend", args: [json]))) != nil }
}

public enum RoomSendReply: Decodable, Equatable, Sendable {
    public enum State: String, Decodable, Sendable { case running, queued }
    case admitted(RoomCursor, State)
    /// Why, in the core's words; `actedBy` = the kind of device that used the card first.
    case refused(String, actedBy: String?)

    private enum Key: String, CodingKey { case refused, actedBy, state }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        if let why = try c.decodeIfPresent(String.self, forKey: .refused) {
            self = .refused(why, actedBy: try c.decodeIfPresent(String.self, forKey: .actedBy))
        } else {
            self = .admitted(try RoomCursor(from: decoder), try c.decode(State.self, forKey: .state))
        }
    }
}

/// `{ok: true}`, or why not. `actedBy` = the kind of device that did just this first; `code` = `cap`, `project`, `gone` or `botHeld`.
public enum RoomDone: Decodable, Equatable, Sendable {
    case done
    case refused(String, code: String? = nil, actedBy: String? = nil)

    private enum Key: String, CodingKey { case refused, code, actedBy }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        self = try c.decodeIfPresent(String.self, forKey: .refused).map {
            .refused($0, code: try c.decodeIfPresent(String.self, forKey: .code), actedBy: try c.decodeIfPresent(String.self, forKey: .actedBy))
        } ?? .done
    }
}

/// What the person changed on a card.
public enum CardEdit: Equatable, Sendable {
    case note(title: String, body: String)
    case skill(name: String, body: String)
    case send(pick: String)
    case delegate(prompt: String, projectPath: String, cli: String? = nil, model: String? = nil, effort: String? = nil)
    case offer(cli: String, projectPath: String, model: String? = nil, effort: String? = nil)

    var json: JSON {
        switch self {
        case .note(let title, let body): .fields(["kind": .string("note"), "title": .string(title), "body": .string(body)])
        case .skill(let name, let body): .fields(["kind": .string("skill"), "name": .string(name), "body": .string(body)])
        case .send(let pick): .fields(["kind": .string("send"), "pick": .string(pick)])
        case .delegate(let prompt, let path, let cli, let model, let effort):
            .fields(["kind": .string("delegate"), "prompt": .string(prompt), "projectPath": .string(path), "cli": cli.map(JSON.string), "model": model.map(JSON.string), "effort": effort.map(JSON.string)])
        case .offer(let cli, let path, let model, let effort):
            .fields(["kind": .string("offer"), "cli": .string(cli), "projectPath": .string(path), "model": model.map(JSON.string), "effort": effort.map(JSON.string)])
        }
    }
}

/// A confirm card's tap. An offer's or a plan's must name the `incarnation`.
public struct RoomCard: Equatable, Sendable {
    public enum Tap: String, Sendable { case confirm, queue, force }
    /// A card only this device has yet.
    public enum Local: Equatable, Sendable {
        case skill(name: String, rest: String)
        case restOfPlan(cardId: String)
    }

    public var chatId: UUID, mountId: UUID, clientMsgId: UUID
    public var cardId: String
    public var tap: Tap
    public var incarnation: String?
    public var edits: CardEdit?
    public var asNew: Bool?
    public var includeImages: Bool?
    public var local: Local?
    public var create: RoomCreate?

    public init(chatId: UUID, mountId: UUID, clientMsgId: UUID, cardId: String, tap: Tap, incarnation: String? = nil, edits: CardEdit? = nil, asNew: Bool? = nil,
                includeImages: Bool? = nil, local: Local? = nil, create: RoomCreate? = nil) {
        self.chatId = chatId
        self.mountId = mountId
        self.clientMsgId = clientMsgId
        self.cardId = cardId
        self.tap = tap
        self.incarnation = incarnation
        self.edits = edits
        self.asNew = asNew
        self.includeImages = includeImages
        self.local = local
        self.create = create
    }

    var json: JSON {
        let source: JSON? = switch local {
        case .skill(let name, let rest)?: .fields(["skillName": .string(name), "rest": .string(rest)])
        case .restOfPlan(let from)?: .fields(["fromCardId": .string(from)])
        case nil: nil
        }
        return .fields([
            "chatId": .id(chatId), "mountId": .id(mountId), "clientMsgId": .id(clientMsgId), "cardId": .string(cardId), "do": .string(tap.rawValue),
            "incarnation": incarnation.map(JSON.string), "edits": edits?.json, "asNew": asNew.map(JSON.bool), "includeImages": includeImages.map(JSON.bool),
            "local": source, "create": create?.json,
        ])
    }
}

/// `accepted` = the card is claimed; what came of it is a room change.
public enum RoomCardReply: Decodable, Equatable, Sendable {
    case accepted(RoomCursor)
    case refused(String, actedBy: String?)

    private enum Key: String, CodingKey { case accepted, reason, actedBy }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        self = try c.decode(Bool.self, forKey: .accepted) ? .accepted(try RoomCursor(from: decoder))
            : .refused(try c.decode(String.self, forKey: .reason), actedBy: try c.decodeIfPresent(String.self, forKey: .actedBy))
    }
}

/// The person's own changes to a room.
public enum RoomIntent: Equatable, Sendable {
    case setNote(slug: String?)
    case setIncognito(Bool)
    /// `reaction` = `thumbs_up`, `heart`, …
    case react(target: String, reaction: String, removed: Bool? = nil)
    case cardDismiss(cardId: String)
    case cardEdit(cardId: String, CardEdit)
    case planCancel(cardId: String)
    case retryDismiss(rowId: String)
    case delegateRetry(cardId: String, newCardId: String)
    case retrySave
    case memoryUndo(rowId: String)
    case forgotUndo(rowId: String)
    case continuedPointer(conversationId: String, title: String, partial: Bool)

    var json: JSON {
        func of(_ type: String, _ more: [String: JSON?] = [:]) -> JSON { JSON.fields(["type": .string(type)]).adding(more) }
        return switch self {
        case .setNote(let slug): of("setNote", ["noteSlug": slug.map(JSON.string) ?? .null])
        case .setIncognito(let on): of("setIncognito", ["on": .bool(on)])
        case .react(let target, let reaction, let removed): of("react", ["target": .string(target), "reaction": .string(reaction), "removed": removed.map(JSON.bool)])
        case .cardDismiss(let id): of("cardDismiss", ["cardId": .string(id)])
        case .cardEdit(let id, let edits): of("cardEdit", ["cardId": .string(id), "edits": edits.json])
        case .planCancel(let id): of("planCancel", ["cardId": .string(id)])
        case .retryDismiss(let id): of("retryDismiss", ["rowId": .string(id)])
        case .delegateRetry(let id, let new): of("delegateRetry", ["cardId": .string(id), "newCardId": .string(new)])
        case .retrySave: of("retrySave")
        case .memoryUndo(let id): of("memoryUndo", ["rowId": .string(id)])
        case .forgotUndo(let id): of("forgotUndo", ["rowId": .string(id)])
        case .continuedPointer(let id, let title, let partial):
            of("continuedPointer", ["surface": .string("discord"), "conversationId": .string(id), "title": .string(title), "partial": .bool(partial)])
        }
    }
}

public struct RoomIntentReply: Decodable, Equatable, Sendable {
    public var cursor: RoomCursor
    public var accepted: Bool
    /// Why not, for the person.
    public var reason: String?

    private enum Key: String, CodingKey { case accepted, reason }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        cursor = try RoomCursor(from: decoder)
        accepted = try c.decode(Bool.self, forKey: .accepted)
        reason = try c.decodeIfPresent(String.self, forKey: .reason)
    }
}

/// A message to live agents, and with `bean` to Bean too: one row, whose id is the `clientMsgId`, and a leg for each.
public struct RoomAgentSend: Equatable, Sendable {
    /// What an agent that isn't open starts with; `fresh` = not its last session here.
    public struct Pick: Equatable, Sendable {
        public var model: String?
        public var effort: String?
        public var fresh: Bool
        public init(model: String? = nil, effort: String? = nil, fresh: Bool = false) {
            self.model = model
            self.effort = effort
            self.fresh = fresh
        }
    }
    /// A staged image the words name; `agent` = the only one that may read it.
    public struct Staged: Equatable, Sendable {
        public var id: String
        public var label: Int
        public var agent: String?
        public init(id: String, label: Int, agent: String? = nil) {
            self.id = id
            self.label = label
            self.agent = agent
        }
    }
    public struct Skill: Equatable, Sendable {
        public var name: String, rest: String
        public init(name: String, rest: String) {
            self.name = name
            self.rest = rest
        }
    }

    public var chatId: UUID, mountId: UUID, clientMsgId: UUID
    public var message: String
    public var to: [String]
    /// The room this device has; nil only with `create`.
    public var incarnation: String?
    public var bean: Bool?
    public var display: String?
    public var projectPath: String?
    public var picks: [String: Pick] = [:]
    public var quote: RoomQuote?
    public var skill: Skill?
    public var noteSlug: String?
    /// Bean's; agents get `staged` ones.
    public var images: [ImageData] = []
    public var staged: [Staged] = []
    public var documentId: String?
    public var agentText: String?
    public var effort: String?
    public var bindingGeneration: String?
    public var create: RoomCreate?

    public init(chatId: UUID, mountId: UUID, clientMsgId: UUID, message: String, to: [String], incarnation: String?, bean: Bool? = nil, create: RoomCreate? = nil) {
        self.chatId = chatId
        self.mountId = mountId
        self.clientMsgId = clientMsgId
        self.message = message
        self.to = to
        self.incarnation = incarnation
        self.bean = bean
        self.create = create
    }

    var json: JSON {
        .fields([
            "chatId": .id(chatId), "mountId": .id(mountId), "clientMsgId": .id(clientMsgId), "message": .string(message), "to": .texts(to),
            "incarnation": incarnation.map(JSON.string), "bean": bean.map(JSON.bool), "display": display.map(JSON.string), "projectPath": projectPath.map(JSON.string),
            "picks": picks.isEmpty ? nil : .object(picks.mapValues { .fields(["model": $0.model.map(JSON.string), "effort": $0.effort.map(JSON.string), "fresh": $0.fresh ? .bool(true) : nil]) }),
            "quote": quote?.json, "skill": skill.map { .fields(["name": .string($0.name), "rest": .string($0.rest)]) }, "noteSlug": noteSlug.map(JSON.string),
            "images": images.isEmpty ? nil : .array(images.map(\.json)),
            "staged": staged.isEmpty ? nil : .array(staged.map { .fields(["id": .string($0.id), "label": .int($0.label), "agent": $0.agent.map(JSON.string)]) }),
            "documentId": documentId.map(JSON.string), "agentText": agentText.map(JSON.string), "effort": effort.map(JSON.string),
            "bindingGeneration": bindingGeneration.map(JSON.string), "create": create?.json,
        ])
    }

    /// As `RoomSend.fits`.
    public var fits: Bool { (try? FrameCodec.encode(.call(id: .max, op: "roomAgentSend", args: [json]))) != nil }
}

/// One leg that didn't get there, once more. The core still has what was asked, for as long as the room is open. A request of its own:
/// its `clientMsgId` is new, the row keeps its id.
public struct RoomLegRetry: Equatable, Sendable {
    public var chatId: UUID, mountId: UUID, clientMsgId: UUID
    public var incarnation: String
    public var rowId: String
    /// An agent, or `bean`.
    public var agent: String

    public init(chatId: UUID, mountId: UUID, clientMsgId: UUID, incarnation: String, rowId: String, agent: String) {
        self.chatId = chatId
        self.mountId = mountId
        self.clientMsgId = clientMsgId
        self.incarnation = incarnation
        self.rowId = rowId
        self.agent = agent
    }

    var json: JSON {
        .fields([
            "chatId": .id(chatId), "mountId": .id(mountId), "clientMsgId": .id(clientMsgId), "incarnation": .string(incarnation),
            "retry": .fields(["rowId": .string(rowId), "agent": .string(agent)]),
        ])
    }
}

public struct RoomLeg: Decodable, Equatable, Sendable {
    public var agent: String
    /// `starting`, `sent`, `queued` or `refused`.
    public var state: String
    /// Why it was refused; on any other `state`, that nobody knows whether it got there ("Delivery unknown").
    public var reason: String?
}

public enum RoomAgentSendReply: Decodable, Equatable, Sendable {
    case sent(RoomCursor, legs: [RoomLeg])
    /// Nobody got it, so nothing of it is in the chat.
    case refused(String, code: String?, actedBy: String?)

    private enum Key: String, CodingKey { case legs, refused, code, actedBy }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        if let why = try c.decodeIfPresent(String.self, forKey: .refused) {
            self = .refused(why, code: try c.decodeIfPresent(String.self, forKey: .code), actedBy: try c.decodeIfPresent(String.self, forKey: .actedBy))
        } else {
            self = .sent(try RoomCursor(from: decoder), legs: try c.decode([RoomLeg].self, forKey: .legs))
        }
    }
}

/// A control on the chat's agent sessions. `turns` = how many the person had seen of it.
public enum RoomLiveDo: Equatable, Sendable {
    case end(sessionIds: [String])
    case interrupt(sessionId: String, turns: Int)
    case resume(rowId: String)
    case steerDiscord(sessionId: String, generation: String)
    case botSteer(text: String, generation: String)

    var fields: [String: JSON?] {
        switch self {
        case .end(let ids): ["do": .string("end"), "sessionIds": .texts(ids)]
        case .interrupt(let id, let turns): ["do": .string("interrupt"), "sessionId": .string(id), "turns": .int(turns)]
        case .resume(let row): ["do": .string("resume"), "rowId": .string(row)]
        case .steerDiscord(let id, let generation): ["do": .string("steerDiscord"), "sessionId": .string(id), "generation": .string(generation)]
        case .botSteer(let text, let generation): ["do": .string("botSteer"), "text": .string(text), "generation": .string(generation)]
        }
    }
}

/// A control on the chat's plan. `generation` = the one the person saw, so a late tap never acts on a plan that moved on.
public enum RoomPlanDo: Equatable, Sendable {
    public enum Go: String, Sendable { case resume, retry, skip, oneMore, continueExpired }
    case stop(planId: String)
    /// While it is starting.
    case stopCard(cardId: String)
    /// `state` = `running` or `checkpoint`, as seen.
    case pause(planId: String, generation: Int, state: String, stepId: String?)
    case approve(planId: String, stepId: String, generation: Int)
    case go(Go, planId: String, generation: Int)
    case reassign(planId: String, stepId: String, cli: String, generation: Int)
    /// Save as Sprout.
    case graduate(planId: String, name: String)
    case undoNote(planId: String, version: Int)
    case status(planId: String)

    var fields: [String: JSON?] {
        switch self {
        case .stop(let id): ["do": .string("stop"), "planId": .string(id)]
        case .stopCard(let id): ["do": .string("stop"), "cardId": .string(id)]
        case .pause(let id, let generation, let state, let step):
            ["do": .string("pause"), "planId": .string(id), "generation": .int(generation), "state": .string(state), "stepId": step.map(JSON.string) ?? .null]
        case .approve(let id, let step, let generation): ["do": .string("approve"), "planId": .string(id), "stepId": .string(step), "generation": .int(generation)]
        case .go(let what, let id, let generation): ["do": .string(what.rawValue), "planId": .string(id), "generation": .int(generation)]
        case .reassign(let id, let step, let cli, let generation):
            ["do": .string("reassign"), "planId": .string(id), "stepId": .string(step), "cli": .string(cli), "generation": .int(generation)]
        case .graduate(let id, let name): ["do": .string("graduate"), "planId": .string(id), "name": .string(name)]
        case .undoNote(let id, let version): ["do": .string("undoNote"), "planId": .string(id), "version": .int(version)]
        case .status(let id): ["do": .string("status"), "planId": .string(id)]
        }
    }
}

/// An image for the chat's agents, one per call. A chat with a room names its `incarnation`; one that has none yet says `create`.
public struct RoomStageImage: Equatable, Sendable {
    public enum What: Equatable, Sendable {
        /// `minLabel` = the lowest number this device has free.
        case stage(ImageData, minLabel: Int? = nil, create: RoomCreate? = nil)
        /// Drops what the chat staged; `stickyPrivate` = it went off the record.
        case invalidate(stickyPrivate: Bool = false)
    }

    public var chatId: UUID, mountId: UUID, clientMsgId: UUID
    public var incarnation: String?
    public var what: What

    public init(chatId: UUID, mountId: UUID, clientMsgId: UUID, incarnation: String?, _ what: What) {
        self.chatId = chatId
        self.mountId = mountId
        self.clientMsgId = clientMsgId
        self.incarnation = incarnation
        self.what = what
    }

    var json: JSON {
        let base = JSON.fields(["chatId": .id(chatId), "mountId": .id(mountId), "clientMsgId": .id(clientMsgId), "incarnation": incarnation.map(JSON.string)])
        return switch what {
        case .stage(let image, let label, let create): base.adding(["do": .string("stage"), "image": image.json, "minLabel": label.map(JSON.int), "create": create?.json])
        case .invalidate(let sticky): base.adding(["do": .string("invalidate"), "stickyPrivate": sticky ? .bool(true) : nil])
        }
    }
}

public enum RoomStageImageReply: Decodable, Equatable, Sendable {
    /// `id` = what a send names it by, `label` = its number in `[Image #N]`.
    case staged(id: String, label: Int)
    case dropped
    case refused(String)

    private enum Key: String, CodingKey { case id, label, refused }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        if let why = try c.decodeIfPresent(String.self, forKey: .refused) { self = .refused(why) }
        else if let id = try c.decodeIfPresent(String.self, forKey: .id) { self = .staged(id: id, label: try c.decode(Int.self, forKey: .label)) }
        else { self = .dropped }
    }
}

public enum RoomStop: Equatable, Sendable {
    /// Bean's turn, by its `RoomMeta.turn.id`.
    case turn(String)
    /// A delegate run.
    case task(String)
}

public enum RoomQueueDo: String, Sendable { case cancel, resend }

public enum RoomDocumentReply: Decodable, Equatable, Sendable {
    public struct Document: Decodable, Equatable, Sendable { public var id: String, name: String, size: Int }
    /// nil = none is attached now.
    case attached(Document?)
    case refused(String)

    private enum Key: String, CodingKey { case document, refused }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        self = try c.decodeIfPresent(String.self, forKey: .refused).map { .refused($0) } ?? .attached(try c.decodeIfPresent(Document.self, forKey: .document))
    }
}
