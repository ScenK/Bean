import XCTest
@testable import Bean
@testable import BeanLink

@MainActor
final class PicturesTests: XCTestCase {
    private var root: URL!
    private var shell: Shell!
    private var wire: FakeWire!
    private var onFrame: (@Sendable (Frame) async -> Void)?
    private let mac = Mac(name: "One", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:one"), chat = UUID()
    private let all = ["/a/one.png", "/a/two:10.png", "/a/gone.png", "/a/large.png"]

    override func setUp() async throws { root = .temporaryDirectory.appending(path: UUID().uuidString) }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: root) }

    private func png(_ side: CGFloat = 8) -> Data { UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).pngData { UIColor.red.setFill(); $0.fill(CGRect(x: 0, y: 0, width: side, height: side)) } }
    private func preview(_ kind: String, _ more: [String: JSON] = [:]) -> FilePreview { try! JSON.object(more.merging(["kind": .string(kind)]) { a, _ in a }).decode(FilePreview.self) }
    private func key(_ path: String) -> Pictures.Key { Pictures.Key(mac: mac.id, chat: chat, incarnation: "i", row: "r0", path: path) }

    /// A live chat whose first row has the four pictures.
    private func open(waiting: Bool = false) async throws {
        let store = MacStore(root: root)
        try store.add(mac)
        wire = FakeWire()
        let wire = wire!
        await wire.answer([
            "file:///a/one.png": preview("image", ["dataUrl": .string("data:image/png;base64,\(png().base64EncodedString())")]),
            "file:///a/two%3A10.png": preview("image", ["dataUrl": .string("data:image/svg+xml;base64,PHN2Zz4=")]),
            "file:///a/gone.png": preview("error", ["message": .string("File not found.")]),
            "file:///a/large.png": preview("binary", ["reason": .string("too-large"), "size": .number(9 * 1024 * 1024)]),
        ], waiting: waiting)
        shell = Shell(store: store, dial: { [unowned self] in
            onFrame = $0.onFrame
            return Shell.Dialed(wire: wire) {}
        }, clear: { _ in }, pause: { _ in .seconds(60) })
        shell.resume()
        shell.open(chat)
        try await until("open") { self.shell.isCurrent(self.chat) }
        let push = try JSON.object([
            "chatId": .string(chat.wire), "incarnation": .string("i"), "rev": .int(2),
            "ops": .array([.object(["op": .string("put"), "row": .object(["id": .string("r0"), "kind": .string("reply"), "agentImages": .array(all.map(JSON.string))])])]),
        ]).decode(RoomPush.self)
        await onFrame?(.room(push))
        XCTAssertEqual(shell.view(of: chat)?.rows.first.map(AgentImages.paths), all)
    }

    private func until(_ what: String, line: UInt = #line, _ ok: () async -> Bool) async throws {
        for _ in 0..<500 {
            if await ok() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("never: \(what)", line: line)
        throw CancellationError()
    }

    func testOneAtATimeAndWhatBecameOfEach() async throws {
        try await open(waiting: true)
        let pictures = Pictures(shell: shell, isConstrained: { false })
        for path in all { pictures.want(key(path)) }
        try await until("asked") { await self.wire.previewed.count == 1 }
        try await Task.sleep(for: .milliseconds(50))
        let asked = await wire.previewed
        XCTAssertEqual(asked, ["file:///a/one.png"])
        pictures.leave(key("/a/two:10.png")) // off the screen before its turn
        await wire.release()
        try await until("all") { pictures.look(self.key("/a/large.png")) == .tooLarge(9 * 1024 * 1024) }
        guard case .shown = pictures.look(key("/a/one.png")) else { return XCTFail("\(pictures.look(key("/a/one.png")))") }
        XCTAssertEqual(pictures.look(key("/a/gone.png")), .gone)
        let then = await wire.previewed
        XCTAssertEqual(then, ["file:///a/one.png", "file:///a/gone.png", "file:///a/large.png"])
        pictures.want(key("/a/two:10.png"))
        try await until("refused") { pictures.look(self.key("/a/two:10.png")) == .failed("This image can't be shown here.") }

        // What was kept is there without the Mac, the rest isn't.
        shell.close()
        let later = Pictures(shell: shell, isConstrained: { false })
        for path in all.prefix(2) { later.want(key(path)) }
        try await until("offline") { later.look(self.key("/a/two:10.png")) == .offline }
        guard case .shown = later.look(key("/a/one.png")) else { return XCTFail() }
    }

    func testLowDataModeWaitsForATap() async throws {
        try await open()
        let pictures = Pictures(shell: shell, isConstrained: { true }), one = key("/a/one.png")
        pictures.want(one)
        try await until("waits") { pictures.look(one) == .tapToLoad }
        let none = await wire.previewed
        XCTAssertEqual(none, [])
        pictures.want(one, tapped: true)
        try await until("shown") { if case .shown = pictures.look(one) { true } else { false } }
    }

    /// The network says what it is only after a while: until then nothing is fetched.
    func testNothingIsFetchedBeforeTheNetworkIsKnown() async throws {
        try await open()
        let network = LowData(), pictures = Pictures(shell: shell, isConstrained: { await network.isOn() }), one = key("/a/one.png"), gone = key("/a/gone.png")
        pictures.want(one)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(pictures.look(one), .loading)
        network.heard(true)
        try await until("waits") { pictures.look(one) == .tapToLoad }
        network.heard(false)
        pictures.want(gone)
        try await until("gone") { pictures.look(gone) == .gone }
        let asked = await wire.previewed
        XCTAssertEqual(asked, ["file:///a/gone.png"])
    }

    func testOneThatLeftTheScreenMeanwhileIsNotFetched() async throws {
        try await open()
        let network = LowData(), pictures = Pictures(shell: shell, isConstrained: { await network.isOn() }), one = key("/a/one.png")
        pictures.want(one)
        try await Task.sleep(for: .milliseconds(100))
        pictures.leave(one)
        network.heard(false)
        try await Task.sleep(for: .milliseconds(100))
        let none = await wire.previewed
        XCTAssertEqual(none, [])
        pictures.want(one)
        try await until("shown") { if case .shown = pictures.look(one) { true } else { false } }
    }

    func testALateOneIsDropped() async throws {
        try await open(waiting: true)
        let pictures = Pictures(shell: shell, isConstrained: { false }), one = key("/a/one.png")
        pictures.want(one)
        try await until("asked") { await self.wire.previewed.count == 1 }
        // The row is another one by now.
        await onFrame?(.room(try JSON.object([
            "chatId": .string(chat.wire), "incarnation": .string("i"), "rev": .int(3), "ops": .array([.object(["op": .string("remove"), "id": .string("r0")])]),
        ]).decode(RoomPush.self)))
        await wire.release()
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(pictures.look(one), .loading)
        let kept = try await shell.store.library(of: mac.id).thumbnail(one.name, of: chat)
        XCTAssertNil(kept)
    }

    func testPathsAndTheirAddresses() throws {
        XCTAssertEqual(AgentImages.url("/a b/x:10#L5(1)é.png"), "file:///a%20b/x%3A10%23L5%281%29%C3%A9.png")
        let row = try JSON.object(["id": .string("r"), "kind": .string("reply"), "agentImages": .array(["rel.png", "/ok1", "/bad\n", "/" + String(repeating: "x", count: 4096), "/ok2", "/ok3", "/ok4", "/ok5"].map(JSON.string))]).decode(WireRow.self)
        XCTAssertEqual(AgentImages.paths(of: row), ["/ok1", "/ok2", "/ok3", "/ok4"])
    }

    func testAThumbnailIsSmallAndOnlyOfAPicture() async throws {
        let made = await AgentImages.thumbnail("data:image/png;base64,\(png(1500).base64EncodedString())")
        let small = try XCTUnwrap(made.flatMap(UIImage.init(data:)))
        XCTAssertLessThanOrEqual(max(small.size.width * small.scale, small.size.height * small.scale), 1024)
        for bad in ["data:image/png;base64,AAAA", "data:image/gif;base64,\(png().base64EncodedString())", "https://example.com/a.png", ""] {
            let none = await AgentImages.thumbnail(bad)
            XCTAssertNil(none, bad)
        }
    }
}
