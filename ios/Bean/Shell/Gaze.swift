import BeanLink
import Foundation

/// What the person at this device looks at, for the core to keep a push of it off every device (packages/host/src/attention.ts: a word 30 s old says
/// nothing, and after 120 s without input nobody is looking). Time only counts from what the person did: nothing here makes them look busy.
nonisolated struct Gaze: Equatable {
    var chat: UUID?
    var inFront = false
    /// The last thing they did; nil = nothing yet.
    var input: ContinuousClock.Instant?
    /// When the core was last told.
    var told: ContinuousClock.Instant?

    /// The most the core takes.
    static let longest = 86_400.0

    func attention(at now: ContinuousClock.Instant) -> Attention {
        let idle = input.map { Double($0.duration(to: now).components.seconds) } ?? Self.longest
        return Attention(foreground: inFront, idleS: min(max(idle, 0), Self.longest), activeChatId: chat?.uuidString.lowercased())
    }
}
