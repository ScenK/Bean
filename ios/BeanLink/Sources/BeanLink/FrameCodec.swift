import NIOCore

/// The attach wire (packages/host/src/remote.ts): a 4-byte big-endian length, then UTF-8 JSON.
public struct FrameCodec {
    /// `MAX_FRAME_BYTES`, checked on the header before the body is buffered.
    public static let maxBytes = 16 * 1024 * 1024
    public struct Oversized: Error {}

    private var buffer = ByteBuffer()
    public init() {}

    public static func encode(_ body: String) -> ByteBuffer {
        var out = ByteBuffer()
        out.writeInteger(UInt32(body.utf8.count))
        out.writeString(body)
        return out
    }

    /// The whole frames completed by `bytes`.
    public mutating func read(_ bytes: ByteBuffer) throws -> [String] {
        buffer.writeImmutableBuffer(bytes)
        var frames: [String] = []
        while let length = buffer.getInteger(at: buffer.readerIndex, as: UInt32.self) {
            guard length <= Self.maxBytes else { throw Oversized() }
            guard buffer.readableBytes >= 4 + Int(length) else { break }
            buffer.moveReaderIndex(forwardBy: 4)
            frames.append(buffer.readString(length: Int(length)) ?? "")
        }
        buffer.discardReadBytes()
        return frames
    }
}
