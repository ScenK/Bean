import NIOCore
import XCTest
@testable import BeanLink

final class FrameCodecTests: XCTestCase {
    func testSplitAndJoinedFrames() throws {
        var wire = FrameCodec.encode(#"{"a":"你好"}"#)
        wire.writeImmutableBuffer(FrameCodec.encode("null"))
        // One byte at a time, then all at once.
        var codec = FrameCodec()
        var out: [String] = []
        for byte in wire.readableBytesView { out += try codec.read(ByteBuffer(bytes: [byte])) }
        XCTAssertEqual(out, [#"{"a":"你好"}"#, "null"])
        XCTAssertEqual(try codec.read(wire), [#"{"a":"你好"}"#, "null"])
    }

    func testOversizedHeaderFailsBeforeTheBody() {
        var codec = FrameCodec()
        XCTAssertThrowsError(try codec.read(ByteBuffer(integer: UInt32(FrameCodec.maxBytes + 1))))
    }
}
