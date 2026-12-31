import BeanLink
import Foundation
import UIKit

/// One Mac, its Home chat and this phone's notifications: enough to try BeanLink on a real network (ios/BeanLinkProbe/README.md).
@Observable
final class Probe {
    static let home = UUID(uuidString: "4b33a5fb-dfbf-241c-ba3c-4b234da5abbf")! // HOME_THREAD_ID

    var host = UserDefaults.standard.string(forKey: "host") ?? "" { didSet { save(host, "host") } }
    var port = UserDefaults.standard.string(forKey: "port") ?? "22" { didSet { save(port, "port") } }
    var user = UserDefaults.standard.string(forKey: "user") ?? "" { didSet { save(user, "user") } }
    private(set) var fingerprint = UserDefaults.standard.string(forKey: "fingerprint") { didSet { save(fingerprint, "fingerprint") } }
    /// Waiting for the person to compare it.
    var offered: String?

    private(set) var status = "Not connected"
    private(set) var connected = false
    private(set) var rows: [WireRow] = []
    private(set) var log: [String] = []
    private(set) var tapped: String?
    private(set) var publicKey = ""

    private let shellId = Probe.lasting("shellId")
    private let mac = Probe.lasting("mac")
    private var key: DeviceKey?
    private var token: Data?

    /// Connected, or trying to be. Kept: the app connects again when it starts, from a tapped notification too.
    private(set) var wanted = UserDefaults.standard.bool(forKey: "wanted") { didSet { UserDefaults.standard.set(wanted, forKey: "wanted") } }
    private var inFront = true
    /// One more with each try: what an earlier connection still says is not heard.
    private var attempt = 0
    private var link: SSHLink?
    private var attachment: Attachment?
    /// Home's view, the same one on every connection.
    private var mount = UUID()
    private var acks: [String: Int] = [:]
    private var cursor: RoomCursor?
    /// What came in Home while the answer to a subscription is on its way; nil when none is.
    private var early: [Frame]?
    private var failures = 0
    private var retry: Task<Void, Never>?
    /// Sent again after a reconnect, with the same id: the core takes it once.
    private var unsent: (id: UUID, text: String)?

    init() {
        do {
            key = try PhoneKey.load()
            publicKey = key!.publicKey
            print("probe: key \(publicKey)")
            if wanted { connect() }
        } catch { status = error.localizedDescription }
    }

    // MARK: the connection

    func connect() {
        wanted = true
        failures = 0
        dial()
    }

    func disconnect() {
        wanted = false
        retry?.cancel()
        attempt += 1
        mount = UUID() // `detach` ends this one
        unsent = nil // the next Connect may be to another Mac
        let leaving = attachment, link = link
        Task { if let leaving { await leaving.detach() } else { link?.close() } }
        drop("Disconnected.")
    }

    /// iOS stops the network a moment after the app leaves the screen: hang up first, and come back with a new connection.
    func scene(inFront now: Bool) {
        guard now != inFront else { return }
        inFront = now
        if !wanted { return }
        if now { return connect() }
        retry?.cancel()
        attempt += 1
        link?.close()
        drop("In the background")
    }

    func trust(_ seen: String) {
        fingerprint = seen
        note("trusted \(seen)")
        connect()
    }

    func forget() {
        fingerprint = nil
        note("forgot the fingerprint")
    }

    /// As if the Mac had been swapped for another one.
    func pinAnother() {
        fingerprint = "SHA256:" + String(repeating: "A", count: 43)
        note("pinned another fingerprint: connecting must fail")
    }

    private func dial() {
        guard wanted, inFront, let key else { return }
        retry?.cancel()
        link?.close()
        attempt += 1
        early = nil
        let mine = attempt
        status = "Connecting…"
        let link = SSHLink(target: Target(host: host, port: Int(port) ?? 22, user: user, fingerprint: fingerprint), key: key)
        let attachment = Attachment(
            link: link, shellId: shellId, device: UIDevice.current.userInterfaceIdiom == .pad ? .ipad : .ios, acks: acks,
            onFrame: { [weak self] in await self?.took($0, mine) }, onEnd: { [weak self] in await self?.ended($0, mine) })
        self.link = link
        self.attachment = attachment
        Task {
            do {
                let handshake = try await attachment.attach()
                guard mine == attempt else { return }
                note("attached to \(handshake.core), contract \(handshake.contract)")
                try await attachment.chatAttach(mountId: mount)
                try await subscribe(attachment, mine)
                guard mine == attempt else { return }
                connected = true
                failures = 0
                status = "Connected"
                await attachment.look(at: Attention(foreground: true, idleS: 0, activeChatId: Self.home.uuidString.lowercased()))
                await register()
                await flush()
            } catch let end as LinkEnd {
                ended(end, mine)
            } catch {
                guard mine == attempt else { return }
                note("failed: \(error.localizedDescription)")
                mount = UUID() // the core let go of the last one while this phone was away
                link.close()
            }
        }
    }

    private func ended(_ end: LinkEnd, _ mine: Int) {
        guard mine == attempt else { return }
        attempt += 1 // `attach` and `onEnd` can both tell
        note("ended: \(end.reason), exit \(end.exitStatus.map(String.init) ?? "none")")
        drop(end.message(host: host))
        if case .unknownHost(let seen) = end.reason { offered = seen }
        guard end.mayRetry || end.reason == .closed else { return wanted = false }
        failures += 1
        let wait = min(10, 1 << min(failures - 1, 4))
        retry = Task {
            try? await Task.sleep(for: .seconds(wait))
            if !Task.isCancelled { dial() }
        }
    }

    private func drop(_ why: String) {
        if let attachment { Task { acks = await attachment.acks } }
        link = nil
        attachment = nil
        connected = false
        status = why
    }

    // MARK: Home

    private func subscribe(_ attachment: Attachment, _ mine: Int) async throws {
        early = []
        defer { if mine == attempt { early = nil } }
        let answer = try await attachment.roomSubscribe(chatId: Self.home, mountId: mount, since: cursor, tailLimit: 80)
        guard mine == attempt else { return }
        switch answer {
        case .snapshot(let room):
            rows = room.items
            cursor = room.cursor
            note("snapshot at rev \(room.cursor.rev): \(room.items.count) of \(room.totalCount) rows")
        case .delta(let at, let deltas):
            for delta in deltas where delta.cursor.rev > cursor?.rev ?? 0 { apply(delta) }
            cursor = at
            note("caught up to rev \(at.rev) with \(deltas.count) deltas")
        }
        let held = early ?? []
        early = nil
        for frame in held { took(frame, mine) }
    }

    private func took(_ frame: Frame, _ mine: Int) {
        guard mine == attempt else { return }
        if case .room = frame, early != nil { early!.append(frame); return }
        switch frame {
        case .room(.delta(let delta)) where delta.cursor.chatId == cursor?.chatId:
            if delta.cursor.incarnation == cursor?.incarnation {
                if delta.cursor.rev <= cursor!.rev { return }
                if delta.cursor.rev == cursor!.rev + 1, apply(delta) { return note("delta, rev \(delta.cursor.rev)") }
            }
            catchUp()
        case .room(.reset(let at)) where at.chatId == cursor?.chatId: catchUp()
        case .push(_, _, let kind, _): note("push \(kind)")
        case .event(let kind, _): note("event \(kind)")
        default: break
        }
    }

    /// Something was missed. Not awaited by `took`: the answer comes the same way.
    private func catchUp() {
        guard let attachment else { return }
        let mine = attempt
        cursor = nil
        Task { do { try await subscribe(attachment, mine) } catch { note("can't follow Home: \(error.localizedDescription)") } }
    }

    /// False when there is a change this build doesn't know.
    @discardableResult
    private func apply(_ delta: RoomDelta) -> Bool {
        for op in delta.ops {
            switch op {
            case .put(let row, let place):
                let was = rows.firstIndex { $0.id == row.id }
                if case .same = place, let was { rows[was] = row; continue }
                if let was { rows.remove(at: was) }
                switch place {
                case .first: rows.insert(row, at: 0)
                case .after(let id): rows.insert(row, at: rows.firstIndex { $0.id == id }.map { $0 + 1 } ?? rows.endIndex)
                case .same: break // above what this phone holds
                }
            case .remove(let id): rows.removeAll { $0.id == id }
            case .meta: break
            case .unknown: return false
            }
        }
        cursor = delta.cursor
        return true
    }

    func send(_ text: String) {
        unsent = (UUID(), text)
        Task { await flush() }
    }

    private func flush() async {
        guard connected, let attachment, let (id, text) = unsent else { return }
        do {
            try await attachment.roomSend(chatId: Self.home, mountId: mount, clientMsgId: id, message: text)
            note("sent")
        } catch is LinkEnd {
            return note("not known whether it was sent: again after reconnecting")
        } catch { note("refused: \(error.localizedDescription)") }
        if unsent?.id == id { unsent = nil }
    }

    // MARK: notifications

    func got(token: Data) {
        self.token = token
        Task { await register() }
    }

    private func register() async {
        guard connected, let attachment, let token else { return }
        do {
            try await attachment.pushRegister(token: token, mac: mac)
            note("registered for notifications")
        } catch { note("couldn't register for notifications: \(error.localizedDescription)") }
    }

    func testPush() {
        guard let attachment else { return }
        Task {
            do { note("test push: \(Self.text(try await attachment.call("pushTest") ?? .null))") } catch { note("test push: \(error.localizedDescription)") }
        }
    }

    /// An off-the-record chat of this phone's. Leave the app before the answer is there: its push may name nothing.
    func startPrivate() {
        guard let attachment else { return }
        Task {
            do {
                let own = UUID() // Home's mount is Home's alone
                try await attachment.chatAttach(mountId: own)
                try await attachment.roomSend(chatId: UUID(), mountId: own, clientMsgId: UUID(), message: "Write 400 words about tea.", startPrivate: true)
                note("asked off the record")
            } catch { note("private chat: \(error.localizedDescription)") }
        }
    }

    func tapped(_ payload: [AnyHashable: Any]) {
        let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys])
        let mine = (payload["mac"] as? String) == mac.uuidString.lowercased()
        tapped = data.map { String(decoding: $0, as: UTF8.self) + (mine ? "\n→ this Mac" : "\n→ not this Mac's id") } ?? "\(payload)"
    }

    // MARK: -

    func note(_ line: String) {
        log.append("\(Date.now.formatted(date: .omitted, time: .standard)) \(line)")
        print("probe: \(line)")
        if log.count > 200 { log.removeFirst() }
    }

    static func text(_ json: JSON) -> String { (try? JSONEncoder().encode(json)).map { String(decoding: $0, as: UTF8.self) } ?? "" }

    private func save(_ value: String?, _ key: String) { UserDefaults.standard.set(value, forKey: key) }

    private static func lasting(_ key: String) -> UUID {
        if let saved = UserDefaults.standard.string(forKey: key).flatMap(UUID.init) { return saved }
        let id = UUID()
        UserDefaults.standard.set(id.uuidString, forKey: key)
        return id
    }
}
