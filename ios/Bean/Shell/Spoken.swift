import BeanLink
import SwiftUI

/// What VoiceOver says by itself.
enum Spoken {
    /// After whatever is being read, and never over it.
    static func say(_ words: String) {
        var words = AttributedString(words)
        words.accessibilitySpeechAnnouncementPriority = .low
        AccessibilityNotification.Announcement(words).post()
    }

    /// The finished replies among a chat's rows, to tell a new one from one that a page above brought.
    nonisolated struct Replies: Equatable {
        let isCurrent: Bool
        let first: String?
        let finished: [String]

        init(_ rows: [WireRow], isCurrent: Bool) {
            (self.isCurrent, first) = (isCurrent, rows.first?.id)
            finished = rows.filter { $0.kind == "reply" && !$0.isOn("streaming") }.map(\.id)
        }

        /// The reply that came to its end since `old`. None on a new connection: it may have been there for long.
        func new(since old: Replies) -> String? {
            guard isCurrent, old.isCurrent, let last = finished.last, !old.finished.contains(last), !old.finished.isEmpty || old.first == first else { return nil }
            return last
        }
    }
}
