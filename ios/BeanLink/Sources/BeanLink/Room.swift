// A core-owned chat's room on the wire (packages/host/src/contract.ts): its rows, and what changes them.

/// Where a client is in a room. A new `incarnation` = the room was opened again: nothing held of the old one applies.
public struct RoomCursor: Codable, Hashable, Sendable {
    public var chatId: String
    public var incarnation: String
    public var rev: Int

    public init(chatId: String, incarnation: String, rev: Int) {
        self.chatId = chatId
        self.incarnation = incarnation
        self.rev = rev
    }
}

/// One transcript row. A client that doesn't know its `kind` shows `fallbackText`, inertly.
public struct WireRow: Codable, Equatable, Sendable {
    public var id: String
    public var kind: String
    public var fallbackText: String?
    /// Every field, those three too.
    public var fields: [String: JSON]

    private enum Key: String, CodingKey { case id, kind, fallbackText }

    /// One of no room.
    public init(id: String, kind: String, _ more: [String: JSON]) {
        (self.id, self.kind) = (id, kind)
        fields = more.merging(["id": .string(id), "kind": .string(kind)]) { $1 }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        id = try c.decode(String.self, forKey: .id)
        kind = try c.decode(String.self, forKey: .kind)
        fallbackText = try c.decodeIfPresent(String.self, forKey: .fallbackText)
        fields = try [String: JSON](from: decoder)
    }

    public func encode(to encoder: Encoder) throws { try fields.encode(to: encoder) }
}

public enum RoomChange: Codable, Equatable, Sendable {
    /// Where a put row goes: over the one it replaces, first, or right after another.
    public enum Place: Equatable, Sendable { case same, first, after(String) }

    case put(WireRow, Place)
    case remove(id: String)
    case meta(JSON)
    /// An op this build doesn't know: subscribe again rather than guess.
    case unknown(JSON)

    private enum Key: String, CodingKey { case op, row, afterId, id, meta }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        switch try c.decode(String.self, forKey: .op) {
        case "put":
            let place: Place = !c.contains(.afterId) ? .same : try c.decodeIfPresent(String.self, forKey: .afterId).map(Place.after) ?? .first
            self = .put(try c.decode(WireRow.self, forKey: .row), place)
        case "remove": self = .remove(id: try c.decode(String.self, forKey: .id))
        case "meta": self = .meta(try c.decode(JSON.self, forKey: .meta))
        default: self = .unknown(try JSON(from: decoder))
        }
    }

    public func encode(to encoder: Encoder) throws {
        if case .unknown(let json) = self { return try json.encode(to: encoder) }
        var c = encoder.container(keyedBy: Key.self)
        switch self {
        case .put(let row, let place):
            try c.encode("put", forKey: .op)
            try c.encode(row, forKey: .row)
            switch place {
            case .same: break
            case .first: try c.encodeNil(forKey: .afterId)
            case .after(let id): try c.encode(id, forKey: .afterId)
            }
        case .remove(let id): try c.encode("remove", forKey: .op); try c.encode(id, forKey: .id)
        case .meta(let meta): try c.encode("meta", forKey: .op); try c.encode(meta, forKey: .meta)
        case .unknown: break
        }
    }
}

/// What took the room from `rev - 1` to `rev`.
public struct RoomDelta: Codable, Equatable, Sendable {
    public var cursor: RoomCursor
    public var ops: [RoomChange]

    private enum Key: String, CodingKey { case ops }

    public init(from decoder: Decoder) throws {
        cursor = try RoomCursor(from: decoder)
        ops = try decoder.container(keyedBy: Key.self).decode([RoomChange].self, forKey: .ops)
    }

    public func encode(to encoder: Encoder) throws {
        try cursor.encode(to: encoder)
        var c = encoder.container(keyedBy: Key.self)
        try c.encode(ops, forKey: .ops)
    }
}

public enum RoomPush: Codable, Equatable, Sendable {
    case delta(RoomDelta)
    /// The client can't follow from what it holds: subscribe again. A whole room only ever comes as that call's answer.
    case reset(RoomCursor)

    private enum Key: String, CodingKey { case reset }

    public init(from decoder: Decoder) throws {
        let reset = try decoder.container(keyedBy: Key.self).decodeIfPresent(Bool.self, forKey: .reset) == true
        self = reset ? .reset(try RoomCursor(from: decoder)) : .delta(try RoomDelta(from: decoder))
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .delta(let delta): try delta.encode(to: encoder)
        case .reset(let cursor):
            try cursor.encode(to: encoder)
            var c = encoder.container(keyedBy: Key.self)
            try c.encode(true, forKey: .reset)
        }
    }
}

/// The chat is gone for this device: `reason` is `private` or `deleted`, `device` the kind that did it.
public struct RoomDeleted: Codable, Equatable, Sendable {
    public var chatId: String
    public var incarnation: String
    public var reason: String
    public var device: String?
}

/// `roomSubscribe`'s answer.
public enum RoomSubscribed: Decodable, Equatable, Sendable {
    case snapshot(RoomSnapshot)
    /// May start with revs the client has by now: it skips those.
    case delta(RoomCursor, [RoomDelta])

    private enum Key: String, CodingKey { case mode, deltas }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        switch try c.decode(String.self, forKey: .mode) {
        case "snapshot": self = .snapshot(try RoomSnapshot(from: decoder))
        case "delta": self = .delta(try RoomCursor(from: decoder), try c.decode([RoomDelta].self, forKey: .deltas))
        case let mode: throw DecodingError.dataCorruptedError(forKey: .mode, in: c, debugDescription: "unknown mode \(mode)")
        }
    }
}

public struct RoomSnapshot: Decodable, Equatable, Sendable {
    public var cursor: RoomCursor
    public var meta: JSON
    public var totalCount: Int
    public var items: [WireRow]
    public var hasMoreBefore: Bool
    /// The newest time among the rows before these.
    public var newestAtBefore: String?

    private enum Key: String, CodingKey { case meta, totalCount, items, hasMoreBefore, newestAtBefore }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        cursor = try RoomCursor(from: decoder)
        meta = try c.decode(JSON.self, forKey: .meta)
        totalCount = try c.decode(Int.self, forKey: .totalCount)
        items = try c.decode([WireRow].self, forKey: .items)
        hasMoreBefore = try c.decode(Bool.self, forKey: .hasMoreBefore)
        newestAtBefore = try c.decodeIfPresent(String.self, forKey: .newestAtBefore)
    }
}

/// `roomLoadOlder`'s answer.
public enum RoomPage: Decodable, Equatable, Sendable {
    case page(RoomCursor, items: [WireRow], hasMoreBefore: Bool, newestAtBefore: String?)
    /// What the client holds is too old to add rows to.
    case snapshotRequired(RoomCursor)

    private enum Key: String, CodingKey { case mode, cursor, items, hasMoreBefore, newestAtBefore }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        let cursor = try c.decode(RoomCursor.self, forKey: .cursor)
        switch try c.decode(String.self, forKey: .mode) {
        case "page":
            self = .page(cursor, items: try c.decode([WireRow].self, forKey: .items), hasMoreBefore: try c.decode(Bool.self, forKey: .hasMoreBefore),
                         newestAtBefore: try c.decodeIfPresent(String.self, forKey: .newestAtBefore))
        case "snapshotRequired": self = .snapshotRequired(cursor)
        case let mode: throw DecodingError.dataCorruptedError(forKey: .mode, in: c, debugDescription: "unknown mode \(mode)")
        }
    }
}
