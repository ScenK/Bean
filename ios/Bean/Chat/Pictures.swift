import BeanLink
import ImageIO
import Network
import SwiftUI

/// The pictures an agent made, by their paths on the Mac (`agentImages`): asked for one at a time, and only those on the screen. What is kept of one is a
/// thumbnail. One that comes once its row, its chat or its Mac is another is dropped.
@Observable
final class Pictures {
    struct Key: Hashable {
        let mac: UUID, chat: UUID
        let incarnation: String, row: String, path: String
        /// What the chat's folder has it under. A path alone may be another picture in a later row.
        var name: String { [incarnation, row, path].joined(separator: "\n") }
    }

    enum Look: Equatable {
        case loading, shown(UIImage), tapToLoad, offline, tooLarge(Int), gone, failed(String)
        /// Asking again can't change it, or it is on its way.
        var isSettled: Bool { self != .tapToLoad && self != .offline }
    }

    /// Pictures held in memory beside those on the screen.
    private static let spare = 24

    private let shell: Shell
    private let isConstrained: @MainActor () async -> Bool
    private var looks: [Key: Look] = [:]
    @ObservationIgnored private var queue: [Key] = []
    @ObservationIgnored private var asked: Set<Key> = []
    @ObservationIgnored private var visible: Set<Key> = []
    @ObservationIgnored private var drawn: [Key] = []
    @ObservationIgnored private var working: Task<Void, Never>?

    init(shell: Shell, isConstrained: @escaping @MainActor () async -> Bool = { await LowData.shared.isOn() }) {
        self.shell = shell
        self.isConstrained = isConstrained
    }

    func look(_ key: Key) -> Look { looks[key] ?? .loading }

    /// It is on the screen, or can be asked for again. `tapped` = also in Low Data Mode.
    func want(_ key: Key, tapped: Bool = false) {
        visible.insert(key)
        if tapped { asked.insert(key) }
        if looks[key]?.isSettled == true { return }
        looks[key] = .loading
        queue.append(key)
        guard working == nil else { return }
        working = Task {
            while !queue.isEmpty {
                let next = queue.removeFirst(), look = await load(next)
                looks[next] = look
                if case .shown? = look { keep(next) }
            }
            working = nil
        }
    }

    /// It left the screen: what nobody has begun to fetch isn't fetched.
    func leave(_ key: Key) {
        visible.remove(key)
        if let at = queue.firstIndex(of: key) {
            queue.remove(at: at)
            looks[key] = nil
        }
    }

    private func keep(_ key: Key) {
        drawn.removeAll { $0 == key }
        drawn.append(key)
        let away = drawn.filter { !visible.contains($0) }
        for old in away.prefix(max(0, away.count - Self.spare)) {
            looks[old] = nil
            drawn.removeAll { $0 == old }
        }
    }

    private func isThere(_ key: Key) -> Bool {
        guard shell.store.selected?.id == key.mac, let view = shell.view(of: key.chat), view.cursor.incarnation == key.incarnation else { return false }
        return view.rows.contains { $0.id == key.row && AgentImages.paths(of: $0).contains(key.path) }
    }

    /// nil = nobody's any more.
    private func load(_ key: Key) async -> Look? {
        guard isThere(key) else { return nil }
        if let kept = shell.pass(for: key.chat), let data = try? await kept.library.thumbnail(key.name, of: key.chat), let image = UIImage(data: data) { return isThere(key) ? .shown(image) : nil }
        let mustWait = await isConstrained()
        guard isThere(key), visible.contains(key) else { return nil } // it may have left the screen meanwhile
        guard shell.isCurrent(key.chat) else { return .offline }
        if mustWait, !asked.contains(key) { return .tapToLoad }
        let preview: FilePreview
        do { preview = try await shell.preview(AgentImages.url(key.path), in: key.chat) } catch {
            guard isThere(key) else { return nil }
            return error is LinkEnd ? .offline : .failed(error.localizedDescription)
        }
        guard isThere(key) else { return nil }
        switch (preview.kind, preview.reason, preview.message) {
        case ("binary", "too-large", _): return .tooLarge(preview.size ?? 0)
        case ("error", _, "File not found."): return .gone
        case ("error", _, let why?): return .failed(why)
        case ("image", _, _):
            let pass = shell.pass(for: key.chat) // before the next `await`: a chat that goes off the record meanwhile voids it
            guard let small = await AgentImages.thumbnail(preview.dataUrl ?? ""), let image = UIImage(data: small) else { return .failed("This image can't be shown here.") }
            guard isThere(key) else { return nil }
            if let pass { try? await pass.library.save(thumbnail: small, key.name, pass.pass) }
            return .shown(image)
        default: return .failed("This image can't be shown here.")
        }
    }
}

/// iOS's Low Data Mode, on the network in use.
final class LowData {
    static let shared: LowData = {
        let it = LowData()
        it.monitor.pathUpdateHandler = { path in MainActor.assumeIsolated { it.heard(path.isConstrained) } }
        it.monitor.start(queue: .main)
        return it
    }()
    private let monitor = NWPathMonitor()
    /// nil = nothing heard yet: `currentPath` says "not constrained" until then.
    private var last: Bool?
    private var waiting: [CheckedContinuation<Bool, Never>] = []

    func isOn() async -> Bool {
        if let last { return last }
        return await withCheckedContinuation { waiting.append($0) }
    }

    func heard(_ isOn: Bool) {
        last = isOn
        for one in waiting { one.resume(returning: isOn) }
        waiting = []
    }
}

nonisolated enum AgentImages {
    /// The core's own limits (chat-file-preview.ts), and how far a small file may unfold.
    static let mostBytes = 8 * 1024 * 1024, mostPixels = 64_000_000, mostSide = 16_384, side = 1024

    /// As `validAgentImages` in core: whole paths, at most four.
    static func paths(of row: WireRow) -> [String] {
        Array((row.fields["agentImages"]?.list ?? []).compactMap(\.text).filter { path in
            path.hasPrefix("/") && path.utf16.count <= 4096 && !path.unicodeScalars.contains { $0.properties.generalCategory == .control }
        }.prefix(4))
    }

    /// Each part encoded, so that a name with `:10` or `#L5` in it isn't read as a line.
    static func url(_ path: String) -> String {
        let plain = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")
        return "file://" + path.split(separator: "/", omittingEmptySubsequences: false).map { $0.addingPercentEncoding(withAllowedCharacters: plain) ?? "" }.joined(separator: "/")
    }

    /// A small copy of a PNG, JPEG or WebP; nil when it isn't one, or is too large to unfold. Its size is read before any of it is decoded.
    @concurrent static func thumbnail(_ dataUrl: String, most: Int = mostBytes) async -> Data? {
        guard let match = dataUrl.prefixMatch(of: /data:image\/(?:png|jpeg|webp);base64,/), dataUrl.utf8.count <= most * 4 / 3 + 64,
              let data = Data(base64Encoded: String(dataUrl[match.range.upperBound...])), data.count <= most,
              let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              ["public.png", "public.jpeg", "org.webmproject.webp"].contains(CGImageSourceGetType(source) as String? ?? ""),
              let about = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = about[kCGImagePropertyPixelWidth] as? Int, let height = about[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0, width <= mostSide, height <= mostSide, width * height <= mostPixels,
              let small = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: side,
              ] as CFDictionary)
        else { return nil }
        let image = UIImage(cgImage: small)
        let isOpaque = [.none, .noneSkipFirst, .noneSkipLast].contains(small.alphaInfo)
        return isOpaque ? image.jpegData(compressionQuality: 0.8) : image.pngData()
    }
}

/// One of a row's pictures, or why it isn't there.
struct PictureTile: View {
    let key: Pictures.Key
    let pictures: Pictures
    let mac: String
    /// The chat can be asked now.
    let isLive: Bool

    var body: some View {
        content
            .foregroundStyle(Color.ink)
            .font(.footnote)
            .task(id: isLive) { pictures.want(key) }
            .onDisappear { pictures.leave(key) }
    }

    @ViewBuilder private var content: some View {
        switch pictures.look(key) {
        case .shown(let image):
            Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: 260, maxHeight: 220, alignment: .leading).clipShape(.rect(cornerRadius: 10))
                .accessibilityLabel("Image \(name)").accessibilityIdentifier("agent-image")
        case .loading: ProgressView().frame(width: 44, height: 44).accessibilityLabel("Loading image")
        case .tapToLoad:
            Button { pictures.want(key, tapped: true) } label: { Label("Tap to load", systemImage: "photo").frame(minHeight: 44).contentShape(.rect) }
                .buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityHint(name)
        case .offline: line("Connect to \(mac) to see this image.")
        case .tooLarge(let bytes): line("Too large to show here (\(Int((Double(bytes) / 1_048_576).rounded())) MB). It's on \(mac).")
        case .gone: line("This image is no longer on \(mac).")
        case .failed(let why): line(why)
        }
    }

    private var name: String { key.path.split(separator: "/").last.map(String.init) ?? key.path }
    private func line(_ text: String) -> some View { Label(text, systemImage: "photo").fixedSize(horizontal: false, vertical: true) }
}
