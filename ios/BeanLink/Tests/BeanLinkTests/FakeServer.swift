import CryptoKit
import Foundation
import NIOCore
import NIOSSH
import NIOTransportServices
@testable import BeanLink

/// An SSH server on this Mac with a scripted core behind it.
final class FakeServer: @unchecked Sendable {
    /// One `attach` command as the server runs it. Used on its loop only.
    final class Command: @unchecked Sendable {
        fileprivate let channel: Channel
        fileprivate var codec = FrameCodec()
        fileprivate init(_ channel: Channel) { self.channel = channel }

        func send(_ frame: Frame, sent: (@Sendable () -> Void)? = nil) { raw(try! FrameCodec.encode(frame), sent: sent) }

        func raw(_ bytes: Data, sent: (@Sendable () -> Void)? = nil) {
            let promise = channel.eventLoop.makePromise(of: Void.self)
            promise.futureResult.whenSuccess { sent?() }
            channel.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(ByteBuffer(bytes: bytes))), promise: promise)
        }

        func complain(_ text: String) {
            channel.writeAndFlush(SSHChannelData(type: .stdErr, data: .byteBuffer(ByteBuffer(string: text))), promise: nil)
        }

        /// As sshd does it: the output ends, then the status, then the channel.
        func exit(_ status: Int) {
            channel.close(mode: .output, promise: nil)
            channel.triggerUserOutboundEvent(SSHChannelRequestEvent.ExitStatus(exitStatus: status), promise: nil)
            channel.close(promise: nil)
        }

        /// The connection breaks: no status, no goodbye.
        func cut() { channel.parent!.close(promise: nil) }

        func read(_ on: Bool) {
            try! channel.syncOptions!.setOption(.autoRead, value: on)
            if on { channel.read() }
        }

        /// From anywhere.
        func readAgain() { channel.eventLoop.execute { self.read(true) } }
    }

    struct Seen: Sendable {
        var users: [String] = [], commands: [String] = [], frames: [Frame] = [], ptys = 0, connections = 0, gone = 0
    }

    let hostKey = NIOSSHPrivateKey(ed25519Key: .init())
    let accepts: [NIOSSHPublicKey]
    private let lock = NSLock()
    private var log = Seen()
    private var channel: Channel!
    private let started: @Sendable (Command) -> Void
    private let got: @Sendable (Command, Frame) -> Void

    var seen: Seen { lock.withLock { log } }
    fileprivate func note(_ change: (inout Seen) -> Void) { lock.withLock { change(&log) } }

    init(accepts keys: [DeviceKey], started: @escaping @Sendable (Command) -> Void = { _ in }, got: @escaping @Sendable (Command, Frame) -> Void = { _, _ in }) async throws {
        accepts = keys.map(\.key.publicKey)
        self.started = started
        self.got = got
        channel = try await NIOTSListenerBootstrap(group: NIOTSEventLoopGroup.singleton)
            .childChannelInitializer { [self] channel in
                channel.eventLoop.makeCompletedFuture {
                    note { $0.connections += 1 }
                    channel.closeFuture.whenComplete { _ in self.note { $0.gone += 1 } }
                    let ssh = NIOSSHHandler(role: .server(.init(hostKeys: [hostKey], userAuthDelegate: Auth(server: self))), allocator: channel.allocator) { child, _ in
                        child.eventLoop.makeCompletedFuture {
                            try child.syncOptions?.setOption(.allowRemoteHalfClosure, value: true)
                            try child.pipeline.syncOperations.addHandler(Exec(server: self, command: Command(child)))
                        }
                    }
                    try channel.pipeline.syncOperations.addHandler(ssh)
                }
            }
            .bind(host: "127.0.0.1", port: 0).get()
    }

    func stop() { channel.close(promise: nil) }

    var fingerprint: String { SSHLink.fingerprint(hostKey.publicKey) }

    func target(fingerprint: String?) -> Target {
        Target(host: "127.0.0.1", port: channel.localAddress!.port!, user: "me", fingerprint: fingerprint)
    }

    private final class Auth: NIOSSHServerUserAuthenticationDelegate {
        let server: FakeServer
        init(server: FakeServer) { self.server = server }
        let supportedAuthenticationMethods = NIOSSHAvailableUserAuthenticationMethods.publicKey
        func requestReceived(request: NIOSSHUserAuthenticationRequest, responsePromise: EventLoopPromise<NIOSSHUserAuthenticationOutcome>) {
            server.note { $0.users.append(request.username) }
            guard case .publicKey(let offered) = request.request, server.accepts.contains(offered.publicKey) else { return responsePromise.succeed(.failure) }
            responsePromise.succeed(.success)
        }
    }

    private final class Exec: ChannelInboundHandler {
        typealias InboundIn = SSHChannelData
        let server: FakeServer, command: Command
        init(server: FakeServer, command: Command) {
            self.server = server
            self.command = command
        }

        func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
            if event is SSHChannelRequestEvent.PseudoTerminalRequest { server.note { $0.ptys += 1 } }
            if let exec = event as? SSHChannelRequestEvent.ExecRequest {
                server.note { $0.commands.append(exec.command) }
                server.started(command)
            }
        }

        func channelRead(context: ChannelHandlerContext, data: NIOAny) {
            guard case .byteBuffer(let bytes) = unwrapInboundIn(data).data else { return }
            command.codec.append(Data(bytes.readableBytesView))
            while let frame = try! command.codec.next() {
                server.note { $0.frames.append(frame) }
                server.got(command, frame)
            }
        }
    }
}
