import BeanLink
import CryptoKit
import Foundation
import Synchronization

/// The disk, for a test to lock.
nonisolated struct Disk: Sendable {
    var read: @Sendable (URL) throws -> Data = { try Data(contentsOf: $0) }
    var create: @Sendable (Data, URL, Data.WritingOptions) throws -> Void = { try $0.write(to: $1, options: $2) }
    var makeFolder: @Sendable (URL) throws -> Void = {
        try FileManager.default.createDirectory(at: $0, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
    }
    var remove: @Sendable (URL) throws -> Void = { try FileManager.default.removeItem(at: $0) }

    /// Whole or not at all. What it is written to first is protected as well, and not backed up either.
    func write(_ data: Data, _ file: URL) throws {
        var draft = file.appendingPathExtension("tmp"), values = URLResourceValues()
        try create(data, draft, .completeFileProtection)
        values.isExcludedFromBackup = true
        try draft.setResourceValues(values)
        guard rename(draft.path(percentEncoded: false), file.path(percentEncoded: false)) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    }
}

/// What this device keeps of one Mac's chats, Sprouts and Notes, unreadable while it is locked.
///
/// Everything of a chat is in the chat's own folder, so that one removal forgets it all, which a locked device can do too. Whoever writes shows
/// the `Pass` it got when it took what it writes, and `forget` voids those at once. Each write is done under the same lock: it is over
/// before a `forget`, which then removes it, or it is refused.
actor Library {
    enum Shelf: String { case sprouts, notes }

    /// Leave to write in one chat's folder, or (nil) on the shelves, of the library that gave it, until that is forgotten. It is also what says where:
    /// so what is written can't end up in another chat.
    nonisolated struct Pass: Sendable {
        fileprivate let library: UUID
        fileprivate let chat: UUID?
        fileprivate let turn: Int
        /// The folder of a note's thumbnails.
        fileprivate var note: String?
    }

    private struct Rules {
        /// The Mac was removed.
        var shut = false
        var turns: [UUID: Int] = [:]
        var banned: Set<UUID> = []
        /// Not removed yet, and it couldn't be marked either.
        var owed: Set<UUID> = []
    }

    /// For each: the chats and the shelves together, and the thumbnails. So pictures never push out a chat.
    static let budget = 32 * 1024 * 1024
    static let rowLimit = 80

    private let id = UUID()
    private let folder: URL
    private let disk: Disk
    private let rules = Mutex(Rules())

    init(folder: URL, disk: Disk = Disk()) {
        self.folder = folder
        self.disk = disk
    }

    // MARK: forgetting

    /// nil = nothing of this chat may be kept.
    nonisolated func pass(for chat: UUID) -> Pass? {
        rules.withLock { $0.shut || $0.banned.contains(chat) ? nil : Pass(library: id, chat: chat, turn: $0.turns[chat, default: 0]) }
    }

    nonisolated func isFor(_ chat: UUID, _ pass: Pass) -> Bool { pass.chat == chat }
    nonisolated func isValid(_ pass: Pass) -> Bool { rules.withLock { allows(pass, $0) } }

    private nonisolated func allows(_ pass: Pass, _ rules: borrowing Rules) -> Bool {
        guard !rules.shut, pass.library == id else { return false }
        guard let chat = pass.chat else { return true }
        return !rules.banned.contains(chat) && rules.turns[chat, default: 0] == pass.turn
    }

    /// Removes all there is of a chat, now. `forGood` = it never comes back: it was deleted, or is off the record. What can't be removed is marked, and
    /// goes before anything of that chat is read or written again, in the next run of the app as well.
    nonisolated func forget(_ chat: UUID, forGood: Bool) {
        rules.withLock { rules in
            guard !rules.shut else { return } // the folder may be another library's by now
            rules.turns[chat, default: 0] += 1
            if forGood { rules.banned.insert(chat) }
            guard exists(self.folder(of: chat)) else { return }
            // A folder and not a file: there is nothing in it to protect, and a locked device can make one.
            do { try disk.makeFolder(mark(of: chat)) } catch { rules.owed.insert(chat) }
            try? settle(chat, &rules)
        }
    }

    /// The Mac is being removed, or is another one now: nothing is written from here on.
    nonisolated func shut() { rules.withLock { $0.shut = true } }

    /// Does what `forget` had to leave.
    func catchUp() {
        rules.withLock { rules in
            guard !rules.shut else { return }
            for chat in rules.owed.union(names(in: marks).compactMap(UUID.init)) { try? settle(chat, &rules) }
        }
    }

    private nonisolated func settle(_ chat: UUID, _ rules: inout Rules) throws {
        let mark = mark(of: chat), folder = folder(of: chat)
        guard rules.owed.contains(chat) || exists(mark) else { return }
        if exists(folder) { try disk.remove(folder) }
        rules.owed.remove(chat)
        if exists(mark) { try disk.remove(mark) }
    }

    // MARK: chats

    /// The rows, the cursor and what goes with them in one file, so they are always of one moment.
    func save(_ view: RoomReplica.View, _ pass: Pass) throws {
        guard !view.isPrivate, let chat = UUID(uuidString: view.cursor.chatId), isFor(chat, pass) else { return }
        try write(JSONEncoder().encode(view.tail(Self.rowLimit)), Self.rows, pass)
        try note(pass)
    }

    /// The core has it.
    private func note(_ pass: Pass) throws { if !exists(place(of: pass).appending(path: Self.known)) { try write(Data(), Self.known, pass) } }

    /// nil = there is none. Throws when it can't be opened, as while the device is locked: it is still there.
    func view(of chat: UUID) throws -> RoomReplica.View? { try value(Self.rows, of: chat) }

    /// When this device last showed it.
    func markRead(at date: Date, _ pass: Pass) throws { try write(JSONEncoder().encode(date), "read.json", pass) }
    func lastRead(_ chat: UUID) throws -> Date? { try value("read.json", of: chat) }
    /// Of those that have one.
    func lastReads(_ chats: [UUID]) throws -> [UUID: Date] { try chats.reduce(into: [:]) { $0[$1] = try lastRead($1) } }

    /// The chats here that the core has, or had. A new one whose first message hasn't gone out isn't among them.
    func known() -> Set<UUID> {
        Set(names(in: chats).compactMap(UUID.init).filter { exists(folder(of: $0).appending(path: Self.known)) })
    }

    /// The core has all of `listed`, and of the chats that were `known` as it was asked no others, but for `except`.
    func reconcile(known: Set<UUID>, listed: Set<UUID>, except: Set<UUID>) {
        for chat in known.subtracting(listed).subtracting(except) { forget(chat, forGood: false) }
        for chat in listed where exists(folder(of: chat)) {
            if let pass = pass(for: chat) { try? note(pass) }
        }
    }

    // MARK: thumbnails and shelves

    /// `image` = the small one that is shown, never what it was made of. `key` = what the chat calls it.
    func save(thumbnail image: Data, _ key: String, _ pass: Pass) throws { try write(image, Self.thumbnail(key), pass) }
    func thumbnail(_ key: String, of chat: UUID) throws -> Data? { try data(at: folder(of: chat).appending(path: Self.thumbnail(key)), of: chat) }

    func save(_ data: Data, on shelf: Shelf) throws { try write(data, "\(shelf.rawValue).json", Pass(library: id, chat: nil, turn: 0)) }
    func data(on shelf: Shelf) throws -> Data? { try data(at: shelves.appending(path: "\(shelf.rawValue).json"), of: nil) }

    /// A note's are in a folder of its own, and go with the note.
    func save(thumbnail image: Data, _ key: String, ofNote slug: String) throws { try write(image, Self.thumbnail(key), Pass(library: id, chat: nil, turn: 0, note: Self.hash(slug))) }
    func thumbnail(_ key: String, ofNote slug: String) throws -> Data? { try data(at: noteFolders.appending(path: Self.hash(slug)).appending(path: Self.thumbnail(key)), of: nil) }
    func forgetNotes(except slugs: Set<String>) {
        let kept = Set(slugs.map(Self.hash))
        rules.withLock { rules in
            guard !rules.shut else { return }
            for name in names(in: noteFolders) where !kept.contains(name) { try? disk.remove(noteFolders.appending(path: name)) }
        }
    }

    // MARK: files

    private static let rows = "rows.json", known = "known"

    private nonisolated var chats: URL { folder.appending(path: "chats") }
    private nonisolated var shelves: URL { folder.appending(path: "shelves") }
    private nonisolated var noteFolders: URL { folder.appending(path: "notes") }
    private nonisolated var marks: URL { folder.appending(path: "forgotten") }
    nonisolated func folder(of chat: UUID) -> URL { chats.appending(path: chat.uuidString) }
    private nonisolated func mark(of chat: UUID) -> URL { marks.appending(path: chat.uuidString) }
    private nonisolated func place(of pass: Pass) -> URL { pass.chat.map(folder(of:)) ?? pass.note.map { noteFolders.appending(path: $0) } ?? shelves }
    private static func thumbnail(_ key: String) -> String { "thumbnails/\(hash(key))" }
    private static func hash(_ key: String) -> String { SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined() }

    private nonisolated func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path(percentEncoded: false)) }
    private nonisolated func names(in folder: URL) -> [String] { (try? FileManager.default.contentsOfDirectory(atPath: folder.path(percentEncoded: false))) ?? [] }

    /// Nothing, when the pass is over, or it would take all the room there is.
    func write(_ data: Data, _ name: String, _ pass: Pass) throws {
        let file = place(of: pass).appending(path: name)
        try rules.withLock { rules in
            guard allows(pass, rules), data.count <= Self.budget else { return }
            if let chat = pass.chat { try settle(chat, &rules) }
            try disk.makeFolder(file.deletingLastPathComponent())
            try disk.write(data, file)
            makeRoom(besides: file)
        }
    }

    /// As `write`: a late one leaves what was written since.
    func remove(_ name: String, _ pass: Pass) throws {
        let file = place(of: pass).appending(path: name)
        try rules.withLock { rules in if allows(pass, rules), exists(file) { try disk.remove(file) } }
    }

    func data(at file: URL, of chat: UUID?) throws -> Data? {
        try rules.withLock { rules in
            guard !rules.shut else { return nil }
            if let chat { try settle(chat, &rules) }
            guard exists(file) else { return nil }
            let data = try disk.read(file)
            try? FileManager.default.setAttributes([.modificationDate: Date.now], ofItemAtPath: file.path(percentEncoded: false)) // the oldest go first
            return data
        }
    }

    /// Only what was read and makes no sense is removed; what can't be read may be only locked.
    func value<T: Decodable>(_ name: String, of chat: UUID) throws -> T? {
        guard let pass = pass(for: chat), let data = try data(at: folder(of: chat).appending(path: name), of: chat) else { return nil }
        do { return try JSONDecoder().decode(T.self, from: data) } catch {
            try? remove(name, pass)
            return nil
        }
    }

    /// Drops what was longest unused of `file`'s kind. What the person wrote is of neither kind.
    private nonisolated func makeRoom(besides file: URL) {
        let chatFolders = names(in: chats).map { chats.appending(path: $0) }
        func all(in folder: URL) -> [URL] { names(in: folder).map { folder.appending(path: $0) } }
        let files: [URL]
        switch (file.lastPathComponent, file.deletingLastPathComponent().lastPathComponent) {
        case (_, "thumbnails"): files = (chatFolders + all(in: noteFolders)).flatMap { all(in: $0.appending(path: "thumbnails")) }
        case (Self.rows, _), (_, "shelves"): files = chatFolders.map { $0.appending(path: Self.rows) } + all(in: shelves)
        default: return
        }
        var held = files.compactMap { url -> (url: URL, size: Int, used: Date)? in
            guard let of = try? FileManager.default.attributesOfItem(atPath: url.path(percentEncoded: false)), let size = of[.size] as? Int, let used = of[.modificationDate] as? Date else { return nil }
            return (url, size, used)
        }
        var total = held.reduce(0) { $0 + $1.size }
        guard total > Self.budget else { return }
        held.sort { $0.used < $1.used }
        for old in held where total > Self.budget && old.url.path() != file.path() {
            do { try disk.remove(old.url) } catch { continue }
            total -= old.size
        }
    }
}
