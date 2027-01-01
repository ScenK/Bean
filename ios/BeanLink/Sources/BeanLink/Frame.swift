import Foundation

/// One message on the attach wire, contract v11 (packages/host/src/contract.ts, attachments.ts). Fields this build doesn't
/// know are ignored.
public enum Frame: Equatable, Sendable {
    // Bridge → core, and its answer.
    case bridge(Bridge)
    case bridgeAck(role: String)
    // Shell → core.
    case attach(Attach)
    case call(id: Int, op: String, args: [JSON])
    case resume(acks: [String: Int])
    case heartbeat(acks: [String: Int], attention: Attention?)
    case detach
    case updateRequest(force: Bool)
    // Core → shell.
    case attached(handshake: Handshake, generation: Int, clientId: Int)
    /// `value` is nil when the call answers nothing.
    case result(id: Int, value: JSON?)
    case failed(id: Int, error: String)
    case updateResult(JSON)
    case push(mountId: String, seq: Int, kind: String, payload: JSON?)
    case room(RoomPush)
    case roomDeleted(RoomDeleted)
    case event(kind: String, payload: JSON?)
    case error(Refusal)
    /// A type this build doesn't know, or a known one it can't read. One of those doesn't end the connection: a room that
    /// misses a change sees the gap in its revs and subscribes again.
    case unknown(JSON)
}

extension Frame {
    /// The chat this says is deleted, or off the record on another device or this one: nothing of it stays on disk.
    public var lostChat: UUID? {
        switch self {
        case .roomDeleted(let deleted): UUID(uuidString: deleted.chatId)
        case .event("threads", let change) where change?["kind"]?.text == "delete": change?["id"]?.text.flatMap(UUID.init)
        default: nil
        }
    }

    /// What this says of the list of chats; one that can't be read is a reason to ask for it again.
    public var listChange: ChatListChange? {
        guard case .event("threads", let change) = self else { return nil }
        return (try? change?.decode(ChatListChange.self)) ?? .refresh
    }
}

public struct Bridge: Codable, Equatable, Sendable {
    public var mode: String
    public var keyId: String?
    public var device: String?
    public var expectedRole: String
}

public struct Device: Codable, Equatable, Sendable {
    public var kind: String
    public init(kind: String) { self.kind = kind }
}

public struct Attach: Codable, Equatable, Sendable {
    public var shellId: String
    public var contract: Int
    public var minContract: Int?
    public var maxContract: Int?
    public var ifFree: Bool?
    public var features: [String]?
    public var device: Device?

    public init(shellId: String, contract: Int, minContract: Int? = nil, maxContract: Int? = nil, ifFree: Bool? = nil, features: [String]? = nil, device: Device? = nil) {
        self.shellId = shellId
        self.contract = contract
        self.minContract = minContract
        self.maxContract = maxContract
        self.ifFree = ifFree
        self.features = features
        self.device = device
    }
}

public struct Handshake: Codable, Equatable, Sendable {
    public var contract: Int
    /// nil = an older core, which speaks only `contract`.
    public var minContract: Int?
    public var maxContract: Int?
    public var core: String
    public var platform: String
    public var capabilities: [String]
    /// What this core runs for this device; nil = an older core that doesn't say.
    public var ops: [String]?
    public var tz: String?
    public var desktopNotify: Bool?
    public var textDocuments: Bool?
    public var handoffCheck: Bool?
    public var workRows: Bool?
    /// The core is Bean's Mac app.
    public var app: Bool?
}

/// What the person at this device looks at; at most one of the two ids.
public struct Attention: Codable, Equatable, Sendable {
    public var foreground: Bool
    public var idleS: Double
    public var activeChatId: String?
    public var activeReportId: String?

    public init(foreground: Bool, idleS: Double, activeChatId: String? = nil, activeReportId: String? = nil) {
        self.foreground = foreground
        self.idleS = idleS
        self.activeChatId = activeChatId
        self.activeReportId = activeReportId
    }
}

/// Why the core ends the connection. `code` is `shell_limit` when it is full; a refused contract version comes with the
/// core's `handshake`.
public struct Refusal: Codable, Equatable, Sendable {
    public var message: String
    public var code: String?
    public var handshake: Handshake?
}

extension Frame: Codable {
    private enum Key: String, CodingKey {
        case type, id, op, args, acks, force, role, handshake, generation, clientId, ok, value, error, result, mountId, seq, kind, payload, foreground
    }

    public init(from decoder: Decoder) throws {
        do { self = try Self.known(decoder) } catch { self = .unknown(try JSON(from: decoder)) }
    }

    private static func known(_ decoder: Decoder) throws -> Frame {
        let c = try decoder.container(keyedBy: Key.self)
        switch try c.decode(String.self, forKey: .type) {
        case "bridge": return .bridge(try Bridge(from: decoder))
        case "bridgeAck": return .bridgeAck(role: try c.decode(String.self, forKey: .role))
        case "attach": return .attach(try Attach(from: decoder))
        case "call": return .call(id: try c.decode(Int.self, forKey: .id), op: try c.decode(String.self, forKey: .op), args: try c.decode([JSON].self, forKey: .args))
        case "resume": return .resume(acks: try c.decode([String: Int].self, forKey: .acks))
        case "heartbeat":
            return .heartbeat(acks: try c.decode([String: Int].self, forKey: .acks), attention: c.contains(.foreground) ? try Attention(from: decoder) : nil)
        case "detach": return .detach
        case "update":
            if let result = try c.json(.result) { return .updateResult(result) }
            return .updateRequest(force: try c.decode(Bool.self, forKey: .force))
        case "attached":
            return .attached(handshake: try c.decode(Handshake.self, forKey: .handshake), generation: try c.decode(Int.self, forKey: .generation), clientId: try c.decode(Int.self, forKey: .clientId))
        case "result":
            let id = try c.decode(Int.self, forKey: .id)
            return try c.decode(Bool.self, forKey: .ok) ? .result(id: id, value: try c.json(.value)) : .failed(id: id, error: try c.decode(String.self, forKey: .error))
        case "push":
            return .push(mountId: try c.decode(String.self, forKey: .mountId), seq: try c.decode(Int.self, forKey: .seq), kind: try c.decode(String.self, forKey: .kind), payload: try c.json(.payload))
        case "room": return .room(try RoomPush(from: decoder))
        case "roomDeleted": return .roomDeleted(try RoomDeleted(from: decoder))
        case "event": return .event(kind: try c.decode(String.self, forKey: .kind), payload: try c.json(.payload))
        case "error": return .error(try Refusal(from: decoder))
        case let type: throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "unknown frame type \(type)")
        }
    }

    public func encode(to encoder: Encoder) throws {
        if case .unknown(let json) = self { return try json.encode(to: encoder) }
        var c = encoder.container(keyedBy: Key.self)
        func type(_ name: String) throws { try c.encode(name, forKey: .type) }
        switch self {
        case .bridge(let v): try type("bridge"); try v.encode(to: encoder)
        case .bridgeAck(let role): try type("bridgeAck"); try c.encode(role, forKey: .role)
        case .attach(let v): try type("attach"); try v.encode(to: encoder)
        case .call(let id, let op, let args):
            try type("call"); try c.encode(id, forKey: .id); try c.encode(op, forKey: .op); try c.encode(args, forKey: .args)
        case .resume(let acks): try type("resume"); try c.encode(acks, forKey: .acks)
        case .heartbeat(let acks, let attention): try type("heartbeat"); try c.encode(acks, forKey: .acks); try attention?.encode(to: encoder)
        case .detach: try type("detach")
        case .updateRequest(let force): try type("update"); try c.encode(force, forKey: .force)
        case .attached(let handshake, let generation, let clientId):
            try type("attached"); try c.encode(handshake, forKey: .handshake); try c.encode(generation, forKey: .generation); try c.encode(clientId, forKey: .clientId)
        case .result(let id, let value): try type("result"); try c.encode(id, forKey: .id); try c.encode(true, forKey: .ok); try c.encodeIfPresent(value, forKey: .value)
        case .failed(let id, let error): try type("result"); try c.encode(id, forKey: .id); try c.encode(false, forKey: .ok); try c.encode(error, forKey: .error)
        case .updateResult(let result): try type("update"); try c.encode(result, forKey: .result)
        case .push(let mountId, let seq, let kind, let payload):
            try type("push"); try c.encode(mountId, forKey: .mountId); try c.encode(seq, forKey: .seq); try c.encode(kind, forKey: .kind); try c.encodeIfPresent(payload, forKey: .payload)
        case .room(let v): try type("room"); try v.encode(to: encoder)
        case .roomDeleted(let v): try type("roomDeleted"); try v.encode(to: encoder)
        case .event(let kind, let payload): try type("event"); try c.encode(kind, forKey: .kind); try c.encodeIfPresent(payload, forKey: .payload)
        case .error(let v): try type("error"); try v.encode(to: encoder)
        case .unknown: break
        }
    }
}
