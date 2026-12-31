import Foundation

/// Any JSON value: what a frame carries that this side has no type for.
public enum JSON: Codable, Hashable, Sendable {
    case null, bool(Bool), number(Double), string(String), array([JSON]), object([String: JSON])

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let v = try? value.decode(String.self) { self = .string(v) }
        else if let v = try? value.decode(Bool.self) { self = .bool(v) }
        else if let v = try? value.decode(Double.self) { self = .number(v) }
        else if let v = try? value.decode([String: JSON].self) { self = .object(v) }
        else { self = .array(try value.decode([JSON].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .null: try value.encodeNil()
        case .bool(let v): try value.encode(v)
        case .number(let v): try value.encode(v)
        case .string(let v): try value.encode(v)
        case .array(let v): try value.encode(v)
        case .object(let v): try value.encode(v)
        }
    }

    /// The value as a type of its own, such as a `roomSubscribe` answer as `RoomSubscribed`.
    public func decode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(type, from: JSONEncoder().encode(self))
    }
}

extension KeyedDecodingContainer {
    /// nil only when the key isn't there: `decodeIfPresent` can't tell that from a `null`.
    func json(_ key: Key) throws -> JSON? { contains(key) ? try decode(JSON.self, forKey: key) : nil }
}
