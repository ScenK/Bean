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

    /// The last push applied, per mount.
    public private(set) var acks: [String: Int]

    private let link: SSHLink
    private let shellId: UUID
    private let device: DeviceKind
    private let onFrame: @Sendable (Frame) async -> Void
    private let onEnd: @Sendable (LinkEnd) async -> Void
    private var calls: [Int: CheckedContinuation<JSON?, Error>] = [:]
    private var lastCall = 0
    private var attention: (value: Attention, at: ContinuousClock.Instant)?
    private var attached = false
    private var over: LinkEnd?
    private var beating: Task<Void, Never>?

    /// `shellId` is this install's, the same for good. `onFrame` gets every push, room change and event, one at a time and in
    /// order; the next waits for it, so never await a `call` in there: its answer comes the same way. `onEnd` comes once, after
    /// an `attach` that worked.
    public init(link: SSHLink, shellId: UUID, device: DeviceKind, acks: [String: Int] = [:],
                onFrame: @escaping @Sendable (Frame) async -> Void, onEnd: @escaping @Sendable (LinkEnd) async -> Void) {
        self.link = link
        self.shellId = shellId
        self.device = device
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
        link.open()
        // `ifFree`: an older core that takes one device at a time must not throw another one off.
        try await link.send(.attach(Attach(
            shellId: shellId.wire, contract: Self.contract, minContract: Self.contract, maxContract: Self.contract, ifFree: true, device: Device(kind: device.rawValue))))
        guard case .attached(let handshake, _, _) = try await link.next() else {
            link.close()
            throw LinkEnd(.wire(.malformed))
        }
        if let mismatch = LinkEnd.mismatch(handshake) {
            link.close()
            throw LinkEnd(mismatch)
        }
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
        try await call("chatAttach", [.string(mountId.wire)])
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
        return try await call("roomSubscribe", [.string(chatId.wire), .object(opts)]).answer()
    }

    /// Sends a message to Bean; the reply comes as `room` frames. Keep `clientMsgId` when sending the same one again: the core
    /// takes it once. `startPrivate` = it starts this chat, off the record. Throws `CallFailed` when the core refuses it.
    public func roomSend(chatId: UUID, mountId: UUID, clientMsgId: UUID, message: String, startPrivate: Bool = false) async throws {
        var request: [String: JSON] = [
            "chatId": .string(chatId.wire), "mountId": .string(mountId.wire), "clientMsgId": .string(clientMsgId.wire), "message": .string(message), "source": .string("typed"),
        ]
        if startPrivate { request["create"] = .object(["incognito": .bool(true)]) }
        let answer = try await call("roomSend", [.object(request)])
        if case .object(let o)? = answer, case .string(let why)? = o["refused"] { throw CallFailed(message: why) }
    }

    /// Where Apple finds this app, and what it calls this core: each push hands `mac` back. Only a paired phone's `ops` have it.
    public func pushRegister(token: Data, mac: UUID) async throws {
        try await call("pushRegister", [.object(["token": .string(token.map { String(format: "%02x", $0) }.joined()), "mac": .string(mac.wire)])])
    }

    /// What the person at this device looks at, from now on; nil = not said.
    public func look(at attention: Attention?) async {
        self.attention = attention.map { ($0, .now) }
        if attached { await beat() }
    }

    /// Leaves for good: the core lets go of this device's chats at once. To come back to them, `close` the link instead.
    public func detach() async {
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

private extension JSON? {
    func answer<T: Decodable>() throws -> T { try (self ?? .null).decode(T.self) }
}

extension UUID {
    /// As the core writes its own.
    var wire: String { uuidString.lowercased() }
}
