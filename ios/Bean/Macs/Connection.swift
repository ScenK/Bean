import BeanLink
import UIKit

extension DeviceKind {
    static let here: DeviceKind = UIDevice.current.userInterfaceIdiom == .pad ? .ipad : .ios
    var name: String { self == .ipad ? "iPad" : "iPhone" }
}

extension LinkEnd {
    init(_ error: Error) { self = error as? LinkEnd ?? LinkEnd(.lost(error.localizedDescription)) }
}

/// The one connection this app has, to the selected Mac.
@Observable
final class Connection {
    enum State: Equatable { case idle, connecting, live, ended(LinkEnd) }

    let store: MacStore
    private(set) var state = State.idle
    /// From one Mac to another, until the other one is there or says why not.
    private(set) var switching = false
    private(set) var key: DeviceKey?
    private(set) var keyProblem: String?

    private var link: SSHLink?
    /// One more with each connection: what an earlier one still says is not heard.
    private var attempt = 0
    /// The Mac being removed, which nothing connects to meanwhile.
    private var leaving: UUID?

    init(store: MacStore) { self.store = store }

    /// The app is in front.
    func resume() {
        // Again each time it comes to the front: before the first unlock the Keychain refuses.
        if key == nil { do { (key, keyProblem) = (try KeyStore().load(), nil) } catch { keyProblem = error.localizedDescription } }
        if store.problem != nil { store.load() }
        if state == .idle { connect() }
    }

    /// Hangs up; the core keeps this device's chats for a while, and its notifications.
    func close() {
        attempt += 1
        link?.close()
        link = nil
        state = .idle
        switching = false
    }

    func connect() {
        close()
        guard let mac = store.selected, mac.id != leaving, let key else { return }
        state = .connecting
        let mine = attempt
        let link = SSHLink(target: mac.target, key: key)
        self.link = link
        let attachment = Attachment(link: link, shellId: store.shellId, device: .here, onFrame: { _ in }, onEnd: { [weak self] in await self?.settle(.ended($0), mine) })
        Task {
            do {
                _ = try await attachment.attach()
                settle(.live, mine)
            } catch { settle(.ended(LinkEnd(error)), mine) }
        }
    }

    private func settle(_ now: State, _ mine: Int) {
        guard mine == attempt else { return }
        // An end can be told twice, and before `attach` has returned.
        if case .ended = state { return }
        state = now
        switching = false
    }

    // MARK: the Macs

    func select(_ id: UUID) throws {
        guard id != store.selected?.id else { return }
        try moving { try store.select(id) }
    }

    func add(_ mac: Mac) throws { try moving { try store.add(mac) } }

    func edit(_ mac: Mac) throws {
        let was = store.selected
        try store.edit(mac)
        if store.selected?.target != was?.target { connect() }
    }

    func pairAgain(_ id: UUID, fingerprint: String) throws {
        close()
        defer { connect() }
        try store.pairAgain(id, fingerprint: fingerprint)
    }

    /// The host key of a computer nobody has accepted yet. Neither the user name nor a key is sent.
    func fingerprint(host: String, port: Int) async throws(LinkEnd) -> String {
        guard let key else { throw LinkEnd(.lost(keyProblem ?? "")) }
        let link = SSHLink(target: Target(host: host, port: port, user: "", fingerprint: nil), key: key)
        link.open()
        do { _ = try await link.next() } catch {
            if case .unknownHost(let seen) = error.reason { return seen }
            throw error
        }
        link.close()
        throw LinkEnd(.wire(.malformed)) // can't be: without a pin there is no first frame
    }

    /// Has a Mac forget this device's notifications and chats. When that isn't certain it throws, and nothing is removed here:
    /// `remove` or `keep` comes next either way.
    func leave(_ mac: Mac) async throws {
        leaving = mac.id
        if mac.id == store.selected?.id { close() }
        guard let key else { throw LinkEnd(.lost(keyProblem ?? "")) }
        let link = SSHLink(target: mac.target, key: key, patience: .seconds(10))
        let attachment = Attachment(link: link, shellId: store.shellId, device: .here, onFrame: { _ in }, onEnd: { _ in })
        let late = Task {
            try await Task.sleep(for: .seconds(15))
            link.close()
        }
        defer { late.cancel() }
        do {
            _ = try await attachment.attach()
            do { try await attachment.pushUnregister() } catch is Attachment.Unsupported {} // then it has none of this device's
        } catch {
            link.close()
            throw error
        }
        await attachment.detach()
    }

    func remove(_ mac: Mac) throws {
        defer { leaving = nil }
        if mac.id == store.selected?.id { try moving { try store.remove(mac.id) } } else { try store.remove(mac.id) }
    }

    func keep() {
        leaving = nil
        if state == .idle { connect() }
    }

    /// To another Mac. The old connection is closed first; one that can't be saved leaves this one as it was.
    private func moving(_ change: () throws -> Void) throws {
        let had = store.selected != nil
        try change()
        connect()
        switching = had && state == .connecting
    }
}
