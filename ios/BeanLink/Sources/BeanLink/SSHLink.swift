import CryptoKit
import Foundation
import Network
import NIOCore
import NIOSSH
import NIOTransportServices
import os

/// One computer to reach: where, as whom, and the host key it must present.
public struct Target: Equatable, Sendable {
    public var host: String
    public var port: Int
    public var user: String
    /// "SHA256:…", as `ssh-keygen -l` prints it; nil = never connected, so the link only reports the one it sees.
    public var fingerprint: String?

    public init(host: String, port: Int = 22, user: String, fingerprint: String?) {
        self.host = host
        self.port = port
        self.user = user
        self.fingerprint = fingerprint
    }
}

/// This device's SSH key.
public struct DeviceKey: Sendable {
    let key: NIOSSHPrivateKey

    public init(_ key: Curve25519.Signing.PrivateKey) { self.key = NIOSSHPrivateKey(ed25519Key: key) }
    public init(_ key: P256.Signing.PrivateKey) { self.key = NIOSSHPrivateKey(p256Key: key) }
    public init(_ key: SecureEnclave.P256.Signing.PrivateKey) { self.key = NIOSSHPrivateKey(secureEnclaveP256Key: key) }

    /// "ssh-ed25519 AAAA…": what Settings → Other devices on the Mac asks for.
    public var publicKey: String { String(openSSHPublicKey: key.publicKey) }
}

/// `ssh <user>@<host> bean-core attach`, in this process: frames in and out, no PTY. One use per connection.
///
/// Both ways push back: what isn't taken with `next` stops the reading, so the core's writes wait, and `send` returns once
/// the bytes have left, so whoever sends waits for a slow network.
public final class SSHLink: @unchecked Sendable { // everything mutable is touched on `loop` only
    /// By its full path, for a key that may run anything: a Mac's SSH commands don't look in /usr/local/bin. A paired key
    /// runs its own command and only checks that this is what was asked.
    static let command = "/usr/local/bin/bean-core attach"
    /// Bytes of whole frames that may wait for `next` before the reading stops. SSH's own window bounds what comes after.
    static let maxInbox = 1024 * 1024
    /// Bytes that may wait to be sent, enough for one frame of any size beside others.
    static let maxOutbox = 2 * FrameCodec.maxBytes
    /// The bridge gone but the connection still open: a server that never says how the command ended.
    private static let linger = TimeAmount.seconds(5)
    private static let group = NIOTSEventLoopGroup(loopCount: 1)
    /// One line a connection, with how far it got and when: `ios/ui-test.sh` prints them after a failure or a `noAnswer`, which it finds by the line's start (#2018). No host, user or words in it.
    private static let log = Logger(subsystem: "dev.scenk.bean.link", category: "connections")

    enum Step: String { case tcp, hostKey, keyOffered, signedIn, channel, sent, answer, outputEnd }

    /// Too much is waiting to be sent already. The connection stays.
    public struct OutboxFull: Error {}

    private let target: Target
    private let key: DeviceKey
    private let patience: TimeAmount
    private let loop = SSHLink.group.next()

    private var opened = false
    private var connection: Channel?
    private var session: Channel?
    private var unsent: [(bytes: ByteBuffer, sent: EventLoopPromise<Void>)] = []
    private var outbox = 0
    private var inbox = CircularBuffer<(frame: Frame, size: Int)>()
    private var inboxBytes = 0
    private var reader: CheckedContinuation<Result<Frame, LinkEnd>, Never>?
    private var codec = FrameCodec()
    private var deadline: Scheduled<Void>?
    private var began = ContinuousClock.now
    private var steps: [(step: Step, at: Duration)] = []

    // Why it ended, from the surest down (`finish`).
    private var why: LinkEnd.Reason?
    private var refusal: LinkEnd.Reason?
    private var exitStatus: Int?
    private var stderr = Data()
    private var cut: Error?
    private var end: LinkEnd?
    private var ending: [CheckedContinuation<LinkEnd, Never>] = []

    /// `patience` = how long the core may take to answer, from `open` on. Send the attach at once.
    public init(target: Target, key: DeviceKey, patience: Duration = .seconds(20)) {
        self.target = target
        self.key = key
        self.patience = TimeAmount(patience)
    }

    public func open() {
        loop.execute { self.connect() }
    }

    /// The next frame; throws once the connection is over and every frame before that was taken. One caller at a time.
    /// Cancelling it closes the link.
    public func next() async throws(LinkEnd) -> Frame {
        try await withTaskCancellationHandler {
            await withCheckedContinuation { c in loop.execute { self.take(c) } }
        } onCancel: {
            close()
        }.get()
    }

    /// Returns once the frame has left this device. Before the connection is up it waits for that. Throws the `LinkEnd` when
    /// the connection is over.
    public func send(_ frame: Frame) async throws {
        let bytes = ByteBuffer(bytes: try FrameCodec.encode(frame))
        try await withCheckedThrowingContinuation { c in loop.execute { self.write(bytes, c) } }
    }

    /// Ends it now, with what is waiting either way. The core keeps this device's chats for a while, for the next link.
    public func close() {
        loop.execute { self.stop(.closed) }
    }

    /// Before a `detach`: the end is this side's wish from here on. The core may hang up before the `send` has returned.
    func leaving() {
        loop.execute { self.why = self.why ?? .closed }
    }

    /// After a `detach`: the core hangs up, or this does soon.
    func closeSoon() {
        loop.execute { [self] in
            guard end == nil else { return }
            loop.scheduleTask(in: .seconds(2)) { self.stop(.closed) }
        }
    }

    // MARK: on the loop

    private func connect() {
        guard !opened, end == nil else { return }
        opened = true
        began = .now
        deadline = loop.scheduleTask(in: patience) { self.stop(.noAnswer) }
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        // A network that went away says nothing: without these a phone that left Wi-Fi would look connected for minutes.
        tcp.enableKeepalive = true
        tcp.keepaliveIdle = 10
        tcp.keepaliveInterval = 5
        tcp.keepaliveCount = 3
        tcp.connectionDropTime = 20
        NIOTSConnectionBootstrap(group: loop)
            .tcpOptions(tcp)
            .connectTimeout(patience)
            .channelOption(NIOTSChannelOptions.waitForActivity, value: false)
            .channelInitializer { [self] channel in
                channel.eventLoop.makeCompletedFuture {
                    let ssh = NIOSSHHandler(
                        role: .client(.init(userAuthDelegate: KeyAuth(link: self, user: target.user, key: key.key), serverAuthDelegate: PinnedHost(link: self))),
                        allocator: channel.allocator, inboundChildChannelInitializer: nil)
                    try channel.pipeline.syncOperations.addHandlers([ssh, Failures(link: self)])
                }
            }
            .connect(host: target.host, port: target.port)
            .whenComplete { [self] result in
                switch result {
                case .success(let channel): connected(channel)
                case .failure(let error):
                    cut = cut ?? error
                    finish()
                }
            }
    }

    private func connected(_ channel: Channel) {
        guard end == nil else { return channel.close(promise: nil) }
        connection = channel
        reached(.tcp)
        // A turn later: what came in just before is still on its way through the pipeline.
        channel.closeFuture.whenComplete { _ in self.loop.execute { self.finish() } }
        let made = loop.makePromise(of: Channel.self)
        made.futureResult.whenComplete { [self] result in
            switch result {
            case .success(let child): ready(child)
            case .failure(let error):
                cut = cut ?? error
                channel.close(promise: nil)
            }
        }
        do {
            try channel.pipeline.syncOperations.handler(type: NIOSSHHandler.self).createChannel(made) { child, _ in
                child.eventLoop.makeCompletedFuture {
                    // The exit status comes after the output's end, which would otherwise close the channel first.
                    try child.syncOptions?.setOption(.allowRemoteHalfClosure, value: true)
                    try child.pipeline.syncOperations.addHandlers([Session(link: self), Failures(link: self)])
                }
            }
        } catch { made.fail(error) }
    }

    private func ready(_ child: Channel) {
        child.closeFuture.whenComplete { _ in self.connection?.close(promise: nil) }
        guard end == nil else { return child.close(promise: nil) }
        session = child
        reached(.channel)
        for (bytes, sent) in unsent { child.writeAndFlush(bytes, promise: sent) }
        unsent = []
    }

    private func write(_ bytes: ByteBuffer, _ c: CheckedContinuation<Void, Error>) {
        if let end { return c.resume(throwing: end) }
        guard outbox + bytes.readableBytes <= Self.maxOutbox else { return c.resume(throwing: OutboxFull()) }
        outbox += bytes.readableBytes
        let sent = loop.makePromise(of: Void.self)
        sent.futureResult.whenComplete { [self] result in
            outbox -= bytes.readableBytes
            guard case .failure(let error) = result else {
                reached(.sent)
                return c.resume()
            }
            // The connection is going. Why is known a moment later.
            cut = cut ?? error
            connection?.close(promise: nil)
            Task { c.resume(throwing: await self.over()) }
        }
        if let session { session.writeAndFlush(bytes, promise: sent) } else { unsent.append((bytes, sent)) }
    }

    private func over() async -> LinkEnd {
        await withCheckedContinuation { c in
            loop.execute { [self] in if let end { c.resume(returning: end) } else { ending.append(c) } }
        }
    }

    private func take(_ c: CheckedContinuation<Result<Frame, LinkEnd>, Never>) {
        precondition(reader == nil, "one reader at a time")
        if let (frame, size) = inbox.popFirst() {
            inboxBytes -= size
            c.resume(returning: .success(frame))
            pace()
        } else if let end {
            c.resume(returning: .failure(end))
        } else {
            reader = c
        }
    }

    private func pace() {
        guard let session, session.isActive else { return }
        let reading = inboxBytes < Self.maxInbox
        guard let options = session.syncOptions, (try? options.getOption(.autoRead)) != reading else { return }
        try? options.setOption(.autoRead, value: reading)
        if reading { session.read() }
    }

    /// The first time only. Nothing of it changes what the link does.
    fileprivate func reached(_ step: Step) {
        if !steps.contains(where: { $0.step == step }) { steps.append((step, began.duration(to: .now))) }
    }

    /// The steps up to now, in the order they came.
    func stepsSoFar() async -> [Step] {
        await withCheckedContinuation { c in loop.execute { c.resume(returning: self.steps.map(\.step)) } }
    }

    private func logSteps(_ end: LinkEnd) {
        guard opened else { return }
        func seconds(_ d: Duration) -> String { d.formatted(.units(allowed: [.seconds], width: .narrow, fractionalPart: .show(length: 2)).locale(Locale(identifier: "en_US_POSIX"))) }
        let way = steps.map { "\($0.step.rawValue) \(seconds($0.at))" }.joined(separator: ", ")
        // Only the case: what it carries may be a fingerprint or the other side's words.
        let why = String(describing: end.reason).prefix { $0 != "(" }
        Self.log.notice("\(why, privacy: .public) after \(seconds(self.began.duration(to: .now)), privacy: .public): \(way, privacy: .public)")
    }

    fileprivate func received(_ bytes: ByteBuffer) {
        reached(.answer)
        guard end == nil, why == nil else { return }
        codec.append(Data(bytes.readableBytesView))
        do {
            while true {
                let before = codec.unread
                guard let frame = try codec.next() else { break }
                deadline?.cancel()
                deliver(frame, size: before - codec.unread)
            }
        } catch {
            stop(.wire(error as? FrameCodec.Failure ?? .malformed))
        }
        pace()
    }

    private func deliver(_ frame: Frame, size: Int) {
        switch frame {
        // The connection ends after these: they are why, not something to handle.
        case .error(let r): refusal = refusal ?? LinkEnd.reason(r)
        case .unknown(.object(let o)) where o["type"] == .string("busy") || o["type"] == .string("revoked"): refusal = refusal ?? .inUse
        default:
            if let reader {
                self.reader = nil
                reader.resume(returning: .success(frame))
            } else {
                inbox.append((frame, size))
                inboxBytes += size
            }
        }
    }

    fileprivate func complained(_ bytes: ByteBuffer) {
        stderr = (stderr + Data(bytes.readableBytesView)).suffix(2048)
    }

    fileprivate func exited(_ status: Int) {
        exitStatus = status
    }

    /// The command's output is over; its exit status and the close follow.
    fileprivate func outputEnded() {
        reached(.outputEnd)
        loop.scheduleTask(in: Self.linger) { self.connection?.close(promise: nil) }
    }

    fileprivate func failed(_ error: Error) {
        cut = cut ?? error
        connection?.close(promise: nil)
    }

    /// Before anything of this device's is sent, its name and key included.
    fileprivate func trusts(_ host: NIOSSHPublicKey) -> Bool {
        let seen = Self.fingerprint(host)
        if seen == target.fingerprint {
            reached(.hostKey)
            return true
        }
        stop(target.fingerprint == nil ? .unknownHost(fingerprint: seen) : .hostChanged(fingerprint: seen))
        return false
    }

    static func fingerprint(_ key: NIOSSHPublicKey) -> String {
        let blob = String(openSSHPublicKey: key).split(separator: " ").last.flatMap { Data(base64Encoded: String($0)) } ?? Data()
        return "SHA256:" + Data(SHA256.hash(data: blob)).base64EncodedString().replacingOccurrences(of: "=", with: "")
    }

    /// Ends it from this side.
    fileprivate func stop(_ reason: LinkEnd.Reason) {
        guard end == nil else { return }
        why = why ?? reason
        if why == .closed {
            inbox.removeAll()
            inboxBytes = 0
        }
        finish()
    }

    private func finish() {
        guard end == nil else { return }
        let end = LinkEnd(reason(), exitStatus: exitStatus)
        self.end = end
        logSteps(end)
        deadline?.cancel()
        connection?.close(promise: nil)
        reader?.resume(returning: .failure(end))
        reader = nil
        for (_, sent) in unsent { sent.fail(end) }
        unsent = []
        for c in ending { c.resume(returning: end) }
        ending = []
    }

    private func reason() -> LinkEnd.Reason {
        if let why { return why }
        let exit = LinkEnd.reason(exitStatus: exitStatus)
        // The bridge exits 79 whenever the core hangs up: if the core said why, that is the better reason.
        if let refusal, exit == nil || exit == .beanAway { return refusal }
        if let exit { return exit }
        // Only the last line, as `ssh` would leave it on screen.
        let said = String(decoding: stderr, as: UTF8.self).split(whereSeparator: \.isNewline).last.map { String($0.prefix(300)) }
        if let exitStatus, exitStatus != 0 { return .lost(said ?? "exit \(exitStatus)") }
        // Cut off inside a frame is the core's fault only when its command ended; else the network's.
        if exitStatus != nil { do { try codec.finish() } catch { return .wire(error as? FrameCodec.Failure ?? .truncated) } }
        if let cut, connection == nil { return unreachable(cut) }
        return .lost(said ?? "")
    }

    private func unreachable(_ error: Error) -> LinkEnd.Reason {
        if case .connectTimeout? = error as? ChannelError { return .noAnswer }
        return switch error as? NWError {
        case .posix(.ECONNREFUSED)?: .unreachable("nothing answers on port \(target.port). Is Remote Login on?")
        case .posix(.EHOSTUNREACH)?, .posix(.ENETUNREACH)?, .posix(.ENETDOWN)?: .unreachable("there is no way to it from this network.")
        case .posix(.ETIMEDOUT)?: .noAnswer
        case .dns?: .unreachable("no computer has that name here.")
        default: .unreachable(error.localizedDescription)
        }
    }
}

// The handlers run on the link's loop.

private final class PinnedHost: NIOSSHClientServerAuthenticationDelegate {
    private struct Untrusted: Error {}
    private let link: SSHLink
    init(link: SSHLink) { self.link = link }

    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        if link.trusts(hostKey) { validationCompletePromise.succeed(()) } else { validationCompletePromise.fail(Untrusted()) }
    }
}

/// Offers the device's key once.
private final class KeyAuth: NIOSSHClientUserAuthenticationDelegate {
    private let link: SSHLink, user: String, key: NIOSSHPrivateKey
    private var offered = false
    init(link: SSHLink, user: String, key: NIOSSHPrivateKey) {
        self.link = link
        self.user = user
        self.key = key
    }

    func nextAuthenticationType(availableMethods: NIOSSHAvailableUserAuthenticationMethods, nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>) {
        guard !offered, availableMethods.contains(.publicKey) else {
            nextChallengePromise.succeed(nil) // leaves the connection open
            return link.stop(.keyRefused)
        }
        offered = true
        link.reached(.keyOffered)
        nextChallengePromise.succeed(.init(username: user, serviceName: "", offer: .privateKey(.init(privateKey: key))))
    }
}

private final class Failures: ChannelInboundHandler {
    typealias InboundIn = Any
    private let link: SSHLink
    init(link: SSHLink) { self.link = link }
    func errorCaught(context: ChannelHandlerContext, error: Error) { link.failed(error) }
    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if event is UserAuthSuccessEvent { link.reached(.signedIn) }
        context.fireUserInboundEventTriggered(event)
    }
}

/// The exec channel: stdout is frames, stderr is only words.
private final class Session: ChannelDuplexHandler {
    typealias InboundIn = SSHChannelData
    typealias OutboundIn = ByteBuffer
    typealias OutboundOut = SSHChannelData
    private let link: SSHLink
    init(link: SSHLink) { self.link = link }

    func channelActive(context: ChannelHandlerContext) {
        context.triggerUserOutboundEvent(SSHChannelRequestEvent.ExecRequest(command: SSHLink.command, wantReply: false), promise: nil)
        context.fireChannelActive()
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let message = unwrapInboundIn(data)
        guard case .byteBuffer(let bytes) = message.data else { return }
        switch message.type {
        case .channel: link.received(bytes)
        case .stdErr: link.complained(bytes)
        default: break
        }
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if let exit = event as? SSHChannelRequestEvent.ExitStatus { link.exited(exit.exitStatus) }
        if case .inputClosed? = event as? ChannelEvent { link.outputEnded() }
        context.fireUserInboundEventTriggered(event)
    }

    func write(context: ChannelHandlerContext, data: NIOAny, promise: EventLoopPromise<Void>?) {
        context.write(wrapOutboundOut(SSHChannelData(type: .channel, data: .byteBuffer(unwrapOutboundIn(data)))), promise: promise)
    }
}
