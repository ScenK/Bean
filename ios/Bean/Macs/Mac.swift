import BeanLink
import Foundation

/// A saved Mac. `hostKey` is the identity it showed the first time; nil = never connected.
struct Mac: Codable, Hashable, Identifiable {
    var id = UUID()
    var name = ""
    var host = ""
    var port = 22
    var user = ""
    var hostKey: String?

    var target: Target { Target(host: host, port: port, user: user, hostKey: hostKey) }

    /// The saved list and the one in use. `-host … -port … -user … -hostKey …` (UI tests) stand in for it, unsaved.
    static func load(_ defaults: UserDefaults = .standard) -> ([Mac], ID?) {
        if launchedWithHost {
            // A fixed id: its page keeps what it remembers across launches.
            let mac = one(defaults, id: UUID(uuidString: "00000000-0000-4000-8000-000000000001")!)
            return ([mac], mac.id)
        }
        if let data = defaults.data(forKey: "macs"), let macs = try? JSONDecoder().decode([Mac].self, from: data) {
            let selected = defaults.string(forKey: "mac").flatMap(UUID.init)
            return (macs, macs.contains { $0.id == selected } ? selected : macs.first?.id)
        }
        // Builds before the list saved a single Mac under these keys.
        guard defaults.string(forKey: "host")?.isEmpty == false else { return ([], nil) }
        let mac = one(defaults, id: UUID())
        save([mac], selected: mac.id, defaults)
        for key in ["host", "port", "user", "hostKey"] { defaults.removeObject(forKey: key) }
        return ([mac], mac.id)
    }

    static func save(_ macs: [Mac], selected: ID?, _ defaults: UserDefaults = .standard) {
        guard !launchedWithHost, !UserDefaults.standard.bool(forKey: "demo") else { return }
        defaults.set(try? JSONEncoder().encode(macs), forKey: "macs")
        defaults.set(selected?.uuidString, forKey: "mac")
    }

    private static var launchedWithHost: Bool { UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)["host"] != nil }

    private static func one(_ d: UserDefaults, id: ID) -> Mac {
        let host = d.string(forKey: "host") ?? ""
        return Mac(id: id, name: host, host: host, port: d.integer(forKey: "port"), user: d.string(forKey: "user") ?? "", hostKey: d.string(forKey: "hostKey"))
    }
}
