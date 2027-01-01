import Foundation

public enum DeviceKind: String, Sendable { case ios, ipad }

/// The attach contract over one `SSHLink`. A new connection is a new one: give it the `acks` of the last, so the core
/// sends again only what that one missed.
public actor Attachment {
    /// The wire's version, the only one this build speaks (`CONTRACT_VERSION`).
    public static let contract = 11
    /// The core gives a device up after 30 s without one.
    static let heartbeatEvery = Duration.seconds(10)

    /// A call the core answered with an error, in its words.
    public struct CallFailed: LocalizedError, Equatable {
        public let message: String
        public var errorDescription: String? { message }
    }

    /// The core doesn't run that op for this device: nothing was sent.
    public struct Unsupported: LocalizedError, Equatable {
        public let op: String
        public var errorDescription: String? { "Bean on that computer doesn't have this yet. Update it there." }
    }

    /// The last push applied, per mount. Read it when the connection is over, for the next one's `acks`.
    public private(set) var acks: [String: Int]
    /// Who this device is to the core, once attached: the same number as before = the core still knows what it sent then
    /// (`OutboxReconciler`). A `detach` or the end of the grace makes it another one.
    public private(set) var clientId: Int?

    private let link: SSHLink
    private let shellId: UUID
    private let device: DeviceKind
    private let features: [String]?
    /// What the core said it runs; nil = it didn't say, so it is asked and refuses what it doesn't have. `[]` = nothing.
    private var ops: Set<String>?
    private let onFrame: @Sendable (Frame) async -> Void
    private let onEnd: @Sendable (LinkEnd) async -> Void
    private var calls: [Int: CheckedContinuation<JSON?, Error>] = [:]
    private var lastCall = 0
    private var attention: (value: Attention, at: ContinuousClock.Instant)?
    private var attached = false
    private var over: LinkEnd?
    private var beating: Task<Void, Never>?

    /// `shellId` is this install's, the same for good. `features` = what this build shows beyond the base contract (`SHELL_FEATURES`). `onFrame` gets every push, room change and event, one at a time and in
    /// order; the next waits for it, so never await a `call` in there: its answer comes the same way. `onEnd` comes once, after
    /// an `attach` that worked.
    public init(link: SSHLink, shellId: UUID, device: DeviceKind, features: [String]? = nil, acks: [String: Int] = [:],
                onFrame: @escaping @Sendable (Frame) async -> Void, onEnd: @escaping @Sendable (LinkEnd) async -> Void) {
        self.link = link
        self.shellId = shellId
        self.device = device
        self.features = features
        self.acks = acks
        self.onFrame = onFrame
        self.onEnd = onEnd
    }

    /// Connects, attaches and resumes. Throws the `LinkEnd` when that fails. Mounts come next (`chatAttach`), on every
    /// connection anew. Cancelling it closes the link.
    public func attach() async throws -> Handshake {
        try await withTaskCancellationHandler { try await hello() } onCancel: { link.close() }
    }

    private func hello() async throws -> Handshake {
        let (handshake, client) = try await Self.greet(link, shellId: shellId, device: device, features: features)
        ops = handshake.ops.map(Set.init)
        clientId = client
        try await link.send(.resume(acks: acks))
        attached = true
        Task { await self.receive() }
        beating = Task { [weak self] in
            while !Task.isCancelled {
                await self?.beat()
                try? await Task.sleep(for: Self.heartbeatEvery)
            }
        }
        return handshake
    }

    /// Up to the core's `attached`, as it answered it.
    private static func greet(_ link: SSHLink, shellId: UUID, device: DeviceKind, features: [String]?) async throws -> (Handshake, clientId: Int) {
        link.open()
        // `ifFree`: an older core that takes one device at a time must not throw another one off.
        try await link.send(.attach(Attach(
            shellId: shellId.wire, contract: contract, minContract: contract, maxContract: contract, ifFree: true,
            features: features?.isEmpty == false ? features : nil, device: Device(kind: device.rawValue))))
        guard case .attached(let handshake, _, let clientId) = try await link.next() else {
            link.close()
            throw LinkEnd(.wire(.malformed))
        }
        if let mismatch = LinkEnd.mismatch(handshake) {
            link.close()
            throw LinkEnd(mismatch)
        }
        return (handshake, clientId)
    }

    /// Lets go of everything this install still holds on the core, for an app that starts and no longer knows its mounts: do it before
    /// any `attach`, on a `link` of its own. It returns only once the core has answered the detach by hanging up; it throws when that isn't
    /// certain (the `LinkEnd`), and then the old mounts may still be there: try again before opening one.
    public static func detachLeftovers(over link: SSHLink, shellId: UUID, device: DeviceKind, patience: Duration = .seconds(10)) async throws {
        try await withTaskCancellationHandler {
            _ = try await greet(link, shellId: shellId, device: device, features: nil)
            try await link.send(.detach)
            let late = Task {
                try await Task.sleep(for: patience)
                link.close()
            }
            defer { late.cancel() }
            var end: LinkEnd?
            while end == nil { do throws(LinkEnd) { _ = try await link.next() } catch { end = error } }
            // The bridge ended in order (79 the Mac app's, 0 `bean-core`'s) and the core had no complaint: it hung up because it was asked
            // to, or is gone and its mounts with it. A connection that broke has no exit status.
            switch (end!.reason, end!.exitStatus) {
            case (.beanAway, 79), (.lost, 0): return
            default: throw end!
            }
        } onCancel: { link.close() }
    }

    /// `call` for the typed ops: one this core doesn't have for this device isn't sent.
    @discardableResult
    func run(_ op: String, _ args: [JSON] = []) async throws -> JSON? {
        if let ops, !ops.contains(op) { throw Unsupported(op: op) }
        return try await call(op, args)
    }

    /// Runs one of the handshake's `ops`; nil when it answers nothing. Throws `CallFailed`, or the `LinkEnd` when the connection
    /// ends first: the core may have done it all the same.
    @discardableResult
    public func call(_ op: String, _ args: [JSON] = []) async throws -> JSON? {
        try Task.checkCancellation()
        if let over { throw over }
        lastCall += 1
        let id = lastCall
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { c in
                calls[id] = c
                Task {
                    do { try await link.send(.call(id: id, op: op, args: args)) } catch { settle(id, .failure(error)) }
                }
            }
        } onCancel: {
            Task { await self.settle(id, .failure(CancellationError())) }
        }
    }

    /// A view of one chat, which its subscription and messages name: another chat needs another. `mountId` is made up per screen
    /// and kept across connections; once the core has let go of it (its grace ran out, or a `detach`), only a new one works.
    public func chatAttach(mountId: UUID) async throws {
        try await run("chatAttach", [.string(mountId.wire)])
    }

    /// Follows a chat: what changes in it comes as `room` frames from here on, and `onFrame` may get
    /// the first before the caller has this answer: hold those until then. `since` = what this device holds of it.
    public func roomSubscribe(chatId: UUID, mountId: UUID, since: RoomCursor? = nil, tailLimit: Int? = nil) async throws -> RoomSubscribed {
        var opts: [String: JSON] = ["mountId": .string(mountId.wire)]
        if let since {
            opts["sinceIncarnation"] = .string(since.incarnation)
            opts["sinceRev"] = .number(Double(since.rev))
        }
        if let tailLimit { opts["tailLimit"] = .number(Double(tailLimit)) }
        return try await run("roomSubscribe", [.string(chatId.wire), .object(opts)]).answer()
    }

    /// Sends a message to Bean; the reply comes as `room` frames. Keep `clientMsgId` when sending the same one again: the core
    /// takes it once. `startPrivate` = it starts this chat, off the record. Throws `CallFailed` when the core refuses it.
    public func roomSend(chatId: UUID, mountId: UUID, clientMsgId: UUID, message: String, startPrivate: Bool = false) async throws {
        let request = RoomSend(chatId: chatId, mountId: mountId, clientMsgId: clientMsgId, message: message, create: startPrivate ? RoomCreate(incognito: true) : nil)
        if case .refused(let why, _) = try await roomSend(request) { throw CallFailed(message: why) }
    }

    /// Where Apple finds this app, and what it calls this core: each push hands `mac` back. Only a paired phone's `ops` have it.
    public func pushRegister(token: Data, mac: UUID) async throws {
        try await run("pushRegister", [.object(["token": .string(token.map { String(format: "%02x", $0) }.joined()), "mac": .string(mac.wire)])])
    }

    /// What the person at this device looks at, from now on; nil = not said.
    public func look(at attention: Attention?) async {
        self.attention = attention.map { ($0, .now) }
        if attached { await beat() }
    }

    /// Leaves for good: the core lets go of this device's chats at once. To come back to them, `close` the link instead.
    public func detach() async {
        link.leaving()
        try? await link.send(.detach)
        link.closeSoon()
    }

    private func beat() async {
        var seen = attention?.value
        if let at = attention?.at { seen?.idleS += Double(at.duration(to: .now).components.seconds) }
        try? await link.send(.heartbeat(acks: acks, attention: seen)) // a connection that is over says so in `receive`
    }

    private func receive() async {
        while true {
            do {
                switch try await link.next() {
                case .result(let id, let value): settle(id, .success(value))
                case .failed(let id, let error): settle(id, .failure(CallFailed(message: error)))
                case .push(let mountId, let seq, let kind, let payload):
                    await onFrame(.push(mountId: mountId, seq: seq, kind: kind, payload: payload))
                    acks[mountId] = seq
                case let frame: await onFrame(frame)
                }
            } catch {
                over = error
                beating?.cancel()
                for id in calls.keys { settle(id, .failure(error)) }
                return await onEnd(error)
            }
        }
    }

    /// A late answer to a call given up on finds nobody.
    private func settle(_ id: Int, _ result: Result<JSON?, Error>) {
        calls.removeValue(forKey: id)?.resume(with: result)
    }
}

extension JSON? {
    func answer<T: Decodable>() throws -> T { try (self ?? .null).decode(T.self) }
}

extension UUID {
    /// As the core writes its own.
    public var wire: String { uuidString.lowercased() }
}
