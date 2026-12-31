import BeanLink
import XCTest
@testable import Bean

/// Two Macs at one address, as two cores behind 127.0.0.1 are: nothing of one may reach the other.
@MainActor
final class MacStoreTests: XCTestCase {
    private var root: URL!
    private let one = Mac(name: "One", host: "127.0.0.1", user: "ann", fingerprint: "SHA256:one")
    private let two = Mac(name: "Two", host: "127.0.0.1", user: "bob", fingerprint: "SHA256:two")

    override func setUp() async throws { root = .temporaryDirectory.appending(path: UUID().uuidString) }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: root) }

    private func both() throws -> MacStore {
        let store = MacStore(root: root)
        try store.add(one)
        try store.add(two)
        for mac in [one, two] { try Data(mac.name.utf8).write(to: store.folder(of: mac.id).appending(path: "kept")) }
        return store
    }

    private func kept(_ mac: Mac, in store: MacStore) throws -> String? {
        try? String(contentsOf: store.folder(of: mac.id).appending(path: "kept"), encoding: .utf8)
    }

    func testMacsAtOneAddressShareNothing() throws {
        let store = try both()
        let again = MacStore(root: root)
        XCTAssertEqual(again.shellId, store.shellId)
        XCTAssertEqual(again.macs, [one, two])
        XCTAssertEqual(again.selected, two)
        XCTAssertEqual(again.macs.map(\.target), [
            Target(host: "127.0.0.1", port: 22, user: "ann", fingerprint: "SHA256:one"), Target(host: "127.0.0.1", port: 22, user: "bob", fingerprint: "SHA256:two"),
        ])
        XCTAssertEqual(try kept(one, in: again), "One")
        XCTAssertEqual(try kept(two, in: again), "Two")
        XCTAssertNotEqual(store.mount(of: one.id), store.mount(of: two.id))
        XCTAssertEqual(store.mount(of: one.id), store.mount(of: one.id))
    }

    func testPairingAgainForgetsWhatWasKeptOfThatMacAlone() throws {
        let store = try both()
        let mounts = [one, two].map { store.mount(of: $0.id) }
        try store.pairAgain(one.id, fingerprint: "SHA256:new")
        XCTAssertEqual(store.macs.map(\.fingerprint), ["SHA256:new", "SHA256:two"])
        XCTAssertNil(try kept(one, in: store))
        XCTAssertEqual(try kept(two, in: store), "Two")
        XCTAssertNotEqual(store.mount(of: one.id), mounts[0])
        XCTAssertEqual(store.mount(of: two.id), mounts[1])
    }

    func testEditingKeepsThePinAndTheState() throws {
        let store = try both()
        var moved = one
        moved.host = "mac.example"
        moved.fingerprint = "SHA256:other"
        try store.edit(moved)
        XCTAssertEqual(store.macs[0].target, Target(host: "mac.example", port: 22, user: "ann", fingerprint: "SHA256:one"))
        XCTAssertEqual(try kept(one, in: store), "One")
    }

    func testRemovingOneLeavesTheOther() throws {
        let store = try both()
        try store.remove(two.id)
        XCTAssertEqual(store.macs, [one])
        XCTAssertEqual(store.selected, one)
        XCTAssertNil(try kept(two, in: store))
        XCTAssertEqual(try kept(one, in: store), "One")
        try store.remove(one.id)
        XCTAssertNil(store.selected)
    }

    func testAFileThatCannotBeReadIsNeverReplaced() throws {
        let file = root.appending(path: "macs.json")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try Data("junk".utf8).write(to: file)
        let store = MacStore(root: root)
        XCTAssertNotNil(store.problem)
        XCTAssertThrowsError(try store.add(one))
        XCTAssertEqual(try Data(contentsOf: file), Data("junk".utf8))
    }

    func testNothingGoesIntoABackup() throws {
        _ = try both()
        XCTAssertEqual(try URL(filePath: root.path()).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }
}
