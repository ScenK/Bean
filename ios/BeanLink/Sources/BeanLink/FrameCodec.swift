import Foundation

/// The attach wire (packages/host/src/remote.ts): a 4-byte big-endian length, then that many bytes of UTF-8 JSON.
/// Both sides are held to the fixtures in packages/host/__test__/fixtures/wire.
///
/// Reading: `append` what came in, then `next` until it is nil; `finish` when the stream ends. After an error every later
/// `next` throws it again: the connection is over.
public struct FrameCodec: Sendable {
    /// `MAX_FRAME_BYTES`, checked on the header before the body is buffered.
    public static let maxBytes = 16 * 1024 * 1024

    public enum Failure: Error, Equatable, Sendable {
        /// A header that says 0 bytes.
        case empty
        case oversized(Int)
        /// Not UTF-8, or not JSON.
        case malformed
        /// The stream ended inside a frame.
        case truncated
    }

    private var buffer = Data()
    private var failure: Failure?

    /// Bytes held that `next` hasn't given yet.
    var unread: Int { buffer.count }

    public init() {}

    public static func encode(_ frame: Frame) throws -> Data {
        let body = try JSONEncoder().encode(frame)
        guard body.count <= maxBytes else { throw Failure.oversized(body.count) }
        return withUnsafeBytes(of: UInt32(body.count).bigEndian) { Data($0) } + body
    }

    public mutating func append(_ bytes: Data) {
        if failure == nil { buffer.append(bytes) }
    }

    /// The next whole frame, or nil until more bytes come.
    public mutating func next() throws -> Frame? {
        if let failure { throw failure }
        guard buffer.count >= 4 else { return nil }
        let length = buffer.prefix(4).reduce(0) { $0 << 8 | Int($1) }
        guard length > 0 else { throw fail(.empty) }
        guard length <= Self.maxBytes else { throw fail(.oversized(length)) }
        guard buffer.count >= 4 + length else { return nil }
        let body = buffer.dropFirst(4).prefix(length)
        guard Self.isStrict(body), let frame = try? JSONDecoder().decode(Frame.self, from: body) else { throw fail(.malformed) }
        buffer = buffer.count == 4 + length ? Data() : buffer.dropFirst(4 + length)
        return frame
    }

    /// The stream is over: throws if that cut a frame off. Call it once `next` has given nil.
    public mutating func finish() throws {
        if let failure { throw failure }
        if !buffer.isEmpty { throw fail(.truncated) }
    }

    /// Refuses what JSONDecoder takes and the core's JSON.parse doesn't: a byte order mark, UTF-16 and UTF-32 (JSON in those
    /// always has a zero byte, in UTF-8 never), and a comma before a closing bracket.
    private static func isStrict(_ body: Data) -> Bool {
        guard String(data: body, encoding: .utf8) != nil, !body.starts(with: [0xEF, 0xBB, 0xBF]) else { return false }
        return body.withUnsafeBytes { bytes in
            var inString = false, escaped = false, afterComma = false
            for byte in bytes {
                if byte == 0 { return false }
                if inString {
                    if escaped { escaped = false }
                    else if byte == UInt8(ascii: "\\") { escaped = true }
                    else if byte == UInt8(ascii: "\"") { inString = false }
                    continue
                }
                switch byte {
                case UInt8(ascii: " "), UInt8(ascii: "\t"), UInt8(ascii: "\n"), UInt8(ascii: "\r"): continue
                case UInt8(ascii: "]"), UInt8(ascii: "}"): if afterComma { return false }
                case UInt8(ascii: "\""): inString = true
                default: break
                }
                afterComma = byte == UInt8(ascii: ",")
            }
            return true
        }
    }

    private mutating func fail(_ why: Failure) -> Failure {
        failure = why
        buffer = Data()
        return why
    }
}
