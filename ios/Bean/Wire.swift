import Foundation

// Mirrors packages/app/src/mobile/wire.ts, where each field is explained: change both.

enum Who: String, Codable, Hashable {
    case bean, claude, codex, opencode, agy
    var name: String {
        switch self {
        case .bean: "Bean"
        case .claude: "Claude Code"
        case .codex: "Codex"
        case .opencode: "opencode"
        case .agy: "Antigravity"
        }
    }
}

struct Action: Codable, Hashable, Identifiable {
    var id: String
    var label: String
    var style: String?
    var blocked: String?
}

struct FieldOption: Codable, Hashable, Identifiable { var id: String; var label: String; var detail: String? }
struct Field: Codable, Hashable, Identifiable {
    var id: String
    var label: String
    var kind: String
    var value: String
    var options: [FieldOption]?
}

struct Card: Codable, Hashable {
    struct Step: Codable, Hashable { var text: String; var state: String? }
    var icon: String
    var title: String
    var sub: String?
    var state: String
    var stateText: String?
    var body: String?
    var fields: [Field]?
    var steps: [Step]?
    var result: String?
    var error: String?
    var images: [String]?
    var actions: [Action]
}

struct Row: Codable, Hashable, Identifiable {
    struct Quote: Codable, Hashable { var who: String; var text: String }
    var id: String
    var kind: String
    var who: Who?
    var text: String?
    var at: String?
    var quote: Quote?
    var images: [String]?
    var file: String?
    var to: [Who]?
    var via: String?
    var pending: String?
    var steps: [String]?
    var stepCount: Int?
    var streaming: Bool?
    var footer: String?
    var reactions: [String]?
    var reactable: [String]?
    var tone: String?
    var details: [String]?
    var actions: [Action]?
    var card: Card?
}

struct ChatView: Codable, Hashable {
    struct Agent: Codable, Hashable { var who: Who; var name: String; var open: Bool }
    struct Open: Codable, Hashable { var who: Who; var busy: Bool; var stopping: Bool; var model: String?; var project: String? }
    struct Stop: Codable, Hashable { var label: String }
    struct Skill: Codable, Hashable { var name: String; var description: String }
    struct Document: Codable, Hashable { var name: String; var sent: Bool }
    struct ReadOnly: Codable, Hashable { var text: String; var actions: [Action] }
    var mountId: String
    var draftKey: String
    var home: Bool
    var beanName: String
    var incognito: Bool
    var canIncognito: Bool
    var mode: Who
    var agents: [Agent]
    var open: [Open]
    var busy: Bool
    var stop: Stop?
    var model: Field
    var effort: Field?
    var project: Field?
    var skills: [Skill]
    var document: Document?
    var readOnly: ReadOnly?
    var newPosts: Bool
}

struct ChatList: Codable, Hashable {
    struct Entry: Codable, Hashable, Identifiable {
        var id: String
        var title: String
        var time: String
        var via: String?
        var starred: Bool
        var group: String?
        var active: Bool
        var unread: Bool
        var working: Bool
        var awaiting: Bool
        var live: Bool
        var editable: Bool
    }
    struct Section: Codable, Hashable { var key: String; var label: String; var rows: [Entry] }
    var sections: [Section]
    var groups: [String]
    var homeActive: Bool
    var homeUnread: Bool
    var problem: String?
}

/// Text handed back to the composer: an unsent message, "Edit and resend".
struct Refill: Codable, Hashable {
    struct Photo: Codable, Hashable { var data: String; var mimeType: String }
    var mountId: String
    var text: String
    var images: [Photo]?
    /// The row it replied to.
    var quote: String?
}

struct SendResult: Codable { var kind: String; var hint: String?; var pickProject: Bool? }

struct Report: Codable, Hashable, Identifiable {
    var id: String
    var sprout: String
    var topic: String
    var at: String
    var status: String
    var text: String
    var preview: String
}
struct Reports: Codable, Hashable { var topics: [String]; var reports: [Report] }

struct NoteRow: Codable, Hashable, Identifiable {
    var slug: String
    var title: String
    var preview: String
    var body: String
    var version: Int
    var updated: String
    var project: String?
    var starred: Bool
    var open: Int
    var id: String { slug }
}
struct SaveNoteResult: Codable { var kind: String; var slug: String?; var version: Int?; var why: String? }
