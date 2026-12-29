import Crypto
import Foundation
import Network
import NIOCore
import NIOSSH
import NIOTransportServices

/// One Mac to reach: where, as whom, and the host key it must present.
public struct Target: Equatable, Sendable {
    public var host: String
    public var port: Int
    public var user: String
    /// "ssh-ed25519 AAAA…"; nil = never connected, so the key is reported and nothing is sent.
    public var hostKey: String?
    public init(host: String, port: Int, user: String, hostKey: String?) {
        self.host = host; self.port = port; self.user = user; self.hostKey = hostKey
    }
}

public enum LinkEvent: Sendable {
    case frame(String)
    /// The connection is over; `why` = what to show, nil when this side closed it.
    case closed(why: String?)
    /// First contact: the user must accept this key before anything is sent.
    case unknownHost(key: String)
}

/// `ssh <user>@<host> bean-core attach`, in process: whole frames in and out. One use per connection.
public final class SSHLink: @unchecked Sendable {
    /// What a restricted key runs whatever is asked; a plain one needs the real command.
    static let command = "bean-core attach"
    private static let group = NIOTSEventLoopGroup(loopCount: 1)

    private let target: Target
    private let key: NIOSSHPrivateKey
    private let onEvent: @Sendable (LinkEvent) -> Void
    // Touched on `loop` only.
    private let loop = SSHLink.group.next()
    private var connection: Channel?
    private var session: Channel?
    /// Sent before the session was up (the page sends its attach at once).
    private var waiting: [String] = []
    private var why: String?
    private var ended = false

    public init(target: Target, key: NIOSSHPrivateKey, onEvent: @escaping @Sendable (LinkEvent) -> Void) {
        self.target = target; self.key = key; self.onEvent = onEvent
    }

    public func open() {
        let bootstrap = NIOTSConnectionBootstrap(group: loop)
            .connectTimeout(.seconds(10))
            .channelOption(NIOTSChannelOptions.waitForActivity, value: false)
            .channelInitializer { [self] channel in
                channel.eventLoop.makeCompletedFuture {
                    let ssh = NIOSSHHandler(
                        role: .client(.init(userAuthDelegate: KeyAuth(user: target.user, key: key, onRefused: { self.fail(Refused(errorDescription: $0)) }),
                                            serverAuthDelegate: PinnedHost(link: self))),
                        allocator: channel.allocator, inboundChildChannelInitializer: nil)
                    try channel.pipeline.syncOperations.addHandlers([ssh, Failure { self.fail($0) }])
                }
            }
        bootstrap.connect(host: target.host, port: target.port).flatMap { [self] channel -> EventLoopFuture<Channel> in
            connection = channel
            channel.closeFuture.whenComplete { _ in self.end() }
            if ended { channel.close(promise: nil) }
            let made = channel.eventLoop.makePromise(of: Channel.self)
            do {
                try channel.pipeline.syncOperations.handler(type: NIOSSHHandler.self).createChannel(made) { child, _ in
                    child.eventLoop.makeCompletedFuture {
                        try child.pipeline.syncOperations.addHandlers([
                            Session(onFrame: { self.onEvent(.frame($0)) }, onExit: { self.exited($0, stderr: $1) }),
                            Failure { self.fail($0) },
                        ])
                    }
                }
            } catch { made.fail(error) }
            return made.futureResult
        }.whenComplete { [self] result in
            switch result {
            case .success(let child):
                session = child
                for body in waiting { child.writeAndFlush(FrameCodec.encode(body), promise: nil) }
                waiting = []
                child.closeFuture.whenComplete { _ in self.connection?.close(promise: nil) }
            case .failure(let error):
                fail(error)
                connection?.close(promise: nil)
                if connection == nil { end() }
            }
        }
    }

    public func send(_ body: String) {
        loop.execute { [self] in
            if let session { session.writeAndFlush(FrameCodec.encode(body), promise: nil) } else { waiting.append(body) }
        }
    }

    /// Closes at once, reporting `closed(why: nil)` if it was still open.
    public func close() {
        loop.execute { [self] in
            why = nil
            end()
            connection?.close(promise: nil)
        }
    }

    fileprivate func check(hostKey: NIOSSHPublicKey) -> Bool {
        let seen = String(openSSHPublicKey: hostKey)
        if seen == target.hostKey { return true }
        if target.hostKey == nil {
            why = "This Mac isn't trusted yet."
            onEvent(.unknownHost(key: seen))
        } else {
            why = "This Mac's identity changed. If you reinstalled it, remove it here and add it again."
        }
        return false
    }

    // The first reason wins: a refused key surfaces later as a plain close.
    private func fail(_ error: Error) {
        if why == nil { why = describe(error) }
        connection?.close(promise: nil)
    }

    private func exited(_ status: Int, stderr: String) {
        if why == nil { why = stderr.isEmpty ? "bean-core ended the connection (exit \(status))." : stderr }
    }

    private func end() {
        guard !ended else { return }
        ended = true
        onEvent(.closed(why: why))
    }

    private func describe(_ error: Error) -> String {
        if let e = error as? ChannelError, case .connectTimeout = e { return "\(target.host) didn't answer." }
        switch error as? NWError {
        case .posix(.ECONNREFUSED): return "\(target.host) refused the connection on port \(target.port). Is Remote Login on?"
        case .posix(.EHOSTUNREACH), .posix(.ENETUNREACH), .posix(.ENETDOWN): return "There is no way to \(target.host) from this network."
        case .dns: return "Nothing here is called \(target.host)."
        default: break
        }
        if error is FrameCodec.Oversized { return "The core sent a frame over the size cap." }
        return error.localizedDescription
    }
}

/// SHA256 fingerprint of an OpenSSH public key, as `ssh-keygen -l` prints it.
public func fingerprint(_ openSSHKey: String) -> String {
    let parts = openSSHKey.split(separator: " ")
    guard parts.count >= 2, let blob = Data(base64Encoded: String(parts[1])) else { return "unreadable key" }
    return "SHA256:" + Data(SHA256.hash(data: blob)).base64EncodedString().replacingOccurrences(of: "=", with: "")
}

private struct Refused: LocalizedError { let errorDescription: String? }

private final class PinnedHost: NIOSSHClientServerAuthenticationDelegate, @unchecked Sendable {
    let link: SSHLink
    init(link: SSHLink) { self.link = link }
    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        if link.check(hostKey: hostKey) { validationCompletePromise.succeed(()) } else { validationCompletePromise.fail(Refused(errorDescription: nil)) }
    }
}

/// Offers the device's key once.
private final class KeyAuth: NIOSSHClientUserAuthenticationDelegate, @unchecked Sendable {
    private let user: String, key: NIOSSHPrivateKey, onRefused: (String) -> Void
    private var offered = false
    init(user: String, key: NIOSSHPrivateKey, onRefused: @escaping (String) -> Void) {
        self.user = user; self.key = key; self.onRefused = onRefused
    }
    func nextAuthenticationType(availableMethods: NIOSSHAvailableUserAuthenticationMethods,
                                nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>) {
        guard !offered, availableMethods.contains(.publicKey) else {
            nextChallengePromise.succeed(nil) // leaves the connection open, so onRefused closes it
            return onRefused("The Mac doesn't accept this device's key for \(user).")
        }
        offered = true
        nextChallengePromise.succeed(.init(username: user, serviceName: "", offer: .privateKey(.init(privateKey: key))))
    }
}

private final class Failure: ChannelInboundHandler {
    typealias InboundIn = Any
    private let onError: (Error) -> Void
    init(_ onError: @escaping (Error) -> Void) { self.onError = onError }
    func errorCaught(context: ChannelHandlerContext, error: Error) { onError(error) }
}

/// The exec channel: stdout is frames, stderr is why it failed.
private final class Session: ChannelDuplexHandler {
    typealias InboundIn = SSHChannelData
    typealias OutboundIn = ByteBuffer
    typealias OutboundOut = SSHChannelData
    private var codec = FrameCodec()
    private var stderr = ""
    private let onFrame: (String) -> Void
    private let onExit: (Int, String) -> Void

    init(onFrame: @escaping (String) -> Void, onExit: @escaping (Int, String) -> Void) {
        self.onFrame = onFrame; self.onExit = onExit
    }

    func channelActive(context: ChannelHandlerContext) {
        context.triggerUserOutboundEvent(SSHChannelRequestEvent.ExecRequest(command: SSHLink.command, wantReply: false), promise: nil)
        context.fireChannelActive()
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let message = unwrapInboundIn(data)
        guard case .byteBuffer(let bytes) = message.data else { return }
        if message.type == .stdErr {
            stderr = String((stderr + String(buffer: bytes)).suffix(300))
            return
        }
        do { try codec.read(bytes).forEach(onFrame) } catch { context.fireErrorCaught(error) }
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if let exit = event as? SSHChannelRequestEvent.ExitStatus {
            onExit(exit.exitStatus, stderr.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        context.fireUserInboundEventTriggered(event)
    }

    func write(context: ChannelHandlerContext, data: NIOAny, promise: EventLoopPromise<Void>?) {
        context.write(wrapOutboundOut(SSHChannelData(type: .channel, data: .byteBuffer(unwrapOutboundIn(data)))), promise: promise)
    }
}
