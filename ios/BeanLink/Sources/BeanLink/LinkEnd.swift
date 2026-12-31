/// Why a connection ended, and what its `attach` command exited with, if it got that far.
public struct LinkEnd: Error, Equatable, Sendable {
    public enum Reason: Equatable, Sendable {
        /// This side ended it.
        case closed
        /// First contact: nothing was sent. Connect again with this fingerprint once the person has accepted it.
        case unknownHost(fingerprint: String)
        /// Not the computer that was paired: nothing was sent.
        case hostChanged(fingerprint: String)
        /// The SSH server takes no key of this device's.
        case keyRefused
        case unreachable(String)
        case noAnswer
        /// 78
        case accessOff
        /// 79
        case beanAway
        /// 77
        case bridgeFailed
        /// 126 or 127
        case appMoved
        case shellLimit
        case contractMismatch(coreIsOlder: Bool)
        /// An older core, which takes one device at a time.
        case inUse
        /// The core's own words.
        case refused(String)
        case wire(FrameCodec.Failure)
        /// It broke off, or the command failed another way; what is known of it, maybe nothing.
        case lost(String)
    }

    public var reason: Reason
    /// The number `ssh` would exit with; nil when the connection ended before the command did.
    public var exitStatus: Int?

    public init(_ reason: Reason, exitStatus: Int? = nil) {
        self.reason = reason
        self.exitStatus = exitStatus
    }

    /// Whether trying again by itself can help. The others wait for the person.
    public var mayRetry: Bool {
        switch reason {
        case .closed, .unknownHost, .hostChanged, .keyRefused, .contractMismatch, .inUse: false
        default: true
        }
    }

    public func message(host: String) -> String {
        switch reason {
        case .closed: "Disconnected."
        case .unknownHost: "This device hasn't connected to \(host) before. Check its fingerprint first."
        case .hostChanged: "\(host) isn't the computer this device was set up with: its fingerprint changed. Nothing was sent. If you reinstalled it, set it up again here."
        case .keyRefused: "\(host) doesn't accept this device's key."
        case .unreachable(let why): "Can't reach \(host): \(why)"
        case .noAnswer: "\(host) didn't answer."
        case .accessOff: "Device access is off on \(host). Turn it on there in Settings → Other devices."
        case .beanAway: "Bean isn't available on \(host). Open it there, and check that it's using its own core."
        case .bridgeFailed: "Bean on \(host) can't take connections right now. Check Settings → Other devices there."
        case .appMoved: "Bean isn't where this device expects it. On that Mac, open Settings → Other devices and set this device up again."
        case .shellLimit: "Too many devices are already connected to \(host). Disconnect one to continue."
        case .contractMismatch(let coreIsOlder): coreIsOlder ? "Bean on \(host) is older than this app. Update it there." : "This app is older than Bean on \(host). Update this app."
        case .inUse: "Another device is using Bean on \(host)."
        case .refused(let why): why
        case .wire: "\(host) sent something this app can't read."
        case .lost(let why): why.isEmpty ? "The connection to \(host) was lost." : "The connection to \(host) was lost: \(why)"
        }
    }

    /// What the exit status alone says.
    static func reason(exitStatus: Int?) -> Reason? {
        switch exitStatus {
        case 77: .bridgeFailed
        case 78: .accessOff
        case 79: .beanAway
        case 126, 127: .appMoved
        default: nil
        }
    }

    /// What the core's `error` frame says.
    static func reason(_ refusal: Refusal) -> Reason {
        if refusal.code == "shell_limit" { return .shellLimit }
        if let core = refusal.handshake, let mismatch = mismatch(core) { return mismatch }
        return .refused(refusal.message)
    }

    /// nil when the core speaks this app's version.
    static func mismatch(_ core: Handshake) -> Reason? {
        let newest = core.maxContract ?? core.contract, oldest = core.minContract ?? core.contract
        if newest < Attachment.contract { return .contractMismatch(coreIsOlder: true) }
        return oldest > Attachment.contract ? .contractMismatch(coreIsOlder: false) : nil
    }
}
