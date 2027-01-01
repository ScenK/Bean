import BeanLink
import Foundation

/// A paired Mac. There is none without a pin: it is saved only once the person has accepted its fingerprint.
struct Mac: Codable, Hashable, Identifiable, Sendable {
    /// Made here, and the only thing its state goes by: two of them may share an address.
    var id = UUID()
    var name: String
    var host: String
    var port = 22
    var user: String
    /// "SHA256:…", the host key it must present.
    var fingerprint: String
    /// What was said in its chats before is nothing new here. nil = paired by a build that didn't note it, until `load`.
    var added: Date? = .now

    var target: Target { Target(host: host, port: port, user: user, fingerprint: fingerprint) }
}

/// The paired Macs, and what this device keeps for each. Not in backups: another device has another key and pairs anew.
@Observable
final class MacStore {
    struct Unreadable: LocalizedError {
        let why: String
        var errorDescription: String? { "The Macs saved on this device can't be read: \(why)" }
    }

    private struct Saved: Codable {
        /// This install, to every core.
        var shellId = UUID()
        var macs: [Mac] = []
        var selected: UUID?
    }

    private let root: URL
    private var saved = Saved()
    private var libraries: [UUID: Library] = [:]
    /// Why nothing could be read. Until `load` works nothing is written either: what is there stays.
    private(set) var problem: Unreadable?

    var macs: [Mac] { saved.macs }
    var shellId: UUID { saved.shellId }
    var selected: Mac? { saved.macs.first { $0.id == saved.selected } }

    init(root: URL = .applicationSupportDirectory.appending(path: "Bean")) {
        self.root = root
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["BEAN_TEST_FORGET_MACS"] != nil { try? FileManager.default.removeItem(at: root) }
        #endif
        load()
    }

    /// Again after a `problem`: before the first unlock the file can't be opened.
    func load() {
        do {
            saved = try JSONDecoder().decode(Saved.self, from: Data(contentsOf: file))
            problem = nil
            if saved.macs.contains(where: { $0.added == nil }) {
                try? change { saved in for at in saved.macs.indices where saved.macs[at].added == nil { saved.macs[at].added = .now } }
            }
        } catch CocoaError.fileReadNoSuchFile {
            problem = nil
            do { try change { _ in } } catch { problem = Unreadable(why: error.localizedDescription) } // `shellId` is for good
        } catch { problem = Unreadable(why: error.localizedDescription) }
    }

    func add(_ mac: Mac) throws {
        try change {
            $0.macs.append(mac)
            $0.selected = mac.id
        }
    }

    /// Its name and address. The pin stays, so another computer at a new address is still refused.
    func edit(_ mac: Mac) throws {
        try change { saved in
            guard let at = saved.macs.firstIndex(where: { $0.id == mac.id }) else { return }
            let was = saved.macs[at]
            saved.macs[at] = mac
            (saved.macs[at].fingerprint, saved.macs[at].added) = (was.fingerprint, was.added)
        }
    }

    func select(_ id: UUID) throws { try change { $0.selected = id } }

    /// It has another host key now, which the person has checked: what was kept of the old one may not be this one's.
    func pairAgain(_ id: UUID, fingerprint: String) throws {
        try purge(id)
        try change { saved in
            guard let at = saved.macs.firstIndex(where: { $0.id == id }) else { return }
            saved.macs[at].fingerprint = fingerprint
        }
    }

    func remove(_ id: UUID) throws {
        try purge(id)
        try change { saved in
            saved.macs.removeAll { $0.id == id }
            if saved.selected == id { saved.selected = saved.macs.first?.id }
        }
    }

    /// Where everything kept for one Mac goes, and all that `remove` and `pairAgain` delete. Made when first asked for.
    func folder(of id: UUID) throws -> URL {
        let folder = root.appending(path: id.uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    /// What is kept of its chats, in that folder.
    func library(of id: UUID) -> Library {
        if let library = libraries[id] { return library }
        let library = Library(folder: root.appending(path: id.uuidString))
        libraries[id] = library
        return library
    }

    private func purge(_ id: UUID) throws {
        libraries.removeValue(forKey: id)?.shut() // first: whoever still has it can't make the folder again
        try FileManager.default.removeItem(at: folder(of: id))
    }

    private var file: URL { root.appending(path: "macs.json") }

    private func change(_ edit: (inout Saved) -> Void) throws {
        if let problem { throw problem }
        var next = saved
        edit(&next)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        var folder = root, values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
        try JSONEncoder().encode(next).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        saved = next
    }
}
