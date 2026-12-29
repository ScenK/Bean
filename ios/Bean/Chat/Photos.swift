import SwiftUI

/// The pictures of one message: one at its own shape, more as tiles.
struct PhotoGrid: View {
    let model: ChatModel
    let images: [String]
    let rowId: String

    var body: some View {
        if images.count == 1 { tile(0).frame(maxWidth: 260, maxHeight: 300, alignment: .leading) } else {
            LazyVGrid(columns: [GridItem(.fixed(128), spacing: 6), GridItem(.fixed(128))], spacing: 6) {
                ForEach(images.indices, id: \.self) { tile($0).frame(width: 128, height: 128) }
            }
            .frame(width: 262)
        }
    }

    private func tile(_ i: Int) -> some View {
        Button { model.photo = .init(images: images, index: i, id: "\(rowId)-\(i)") } label: {
            DataImage(url: images[i], maxPixels: 900, fill: images.count > 1).clipShape(.rect(cornerRadius: 18, style: .continuous))
        }
        .buttonStyle(.plain).accessibilityLabel("Photo \(i + 1) of \(images.count)")
    }
}

/// A data: URL's picture, decoded once off the main thread at the size it's shown.
struct DataImage: View {
    let url: String
    var maxPixels: Int
    var fill = false
    @State private var image: UIImage?

    var body: some View {
        let shown = image ?? Self.cache.object(forKey: key)
        Group {
            if let shown {
                if fill { Color.clear.overlay { Image(uiImage: shown).resizable().scaledToFill() }.clipped() } else { Image(uiImage: shown).resizable().scaledToFit() }
            } else {
                Color.theirs.aspectRatio(4 / 3, contentMode: .fit).overlay { ProgressView() }
            }
        }
        .contentShape(.rect)
        .task(id: url) {
            guard shown == nil else { return }
            let (url, max) = (url, maxPixels)
            guard let made = await Task.detached(operation: { UIImage.decode(url, maxPixels: max) }).value else { return }
            Self.cache.setObject(made, forKey: key)
            image = made
        }
    }

    private static let cache = NSCache<NSString, UIImage>()
    /// Its length and last bytes: hashing megabytes on every redraw would cost more than the picture.
    private var key: NSString { "\(maxPixels) \(url.utf8.count) \(url.suffix(120))" as NSString }
}

extension UIImage {
    /// Only data: URLs; anything else would be a request someone else chose.
    static func decode(_ url: String, maxPixels: Int) -> UIImage? {
        guard url.hasPrefix("data:image/"), let comma = url.firstIndex(of: ","), let data = Data(base64Encoded: String(url[url.index(after: comma)...])) else { return nil }
        return shrunk(data, maxPixels: maxPixels)
    }

    static func shrunk(_ data: Data, maxPixels: Int) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
    }
}

/// Full screen: swipe between them, pinch or double tap to zoom, share.
struct PhotoViewer: View {
    let open: ChatModel.OpenPhoto
    @State private var index: Int
    @State private var pictures: [Int: UIImage] = [:]
    @Environment(\.dismiss) private var dismiss

    init(open: ChatModel.OpenPhoto) {
        self.open = open
        _index = State(initialValue: open.index)
    }

    var body: some View {
        NavigationStack {
            TabView(selection: $index) {
                ForEach(open.images.indices, id: \.self) { i in
                    Group { if let p = pictures[i] { Zoomable(image: p) } else { ProgressView().tint(.white) } }
                        .ignoresSafeArea().tag(i)
                        .task {
                            let url = open.images[i]
                            pictures[i] = await Task.detached { UIImage.decode(url, maxPixels: 4096) }.value
                        }
                }
            }
            .tabViewStyle(.page(indexDisplayMode: open.images.count > 1 ? .automatic : .never))
            .ignoresSafeArea().background(.black)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { dismiss() } }
                if let p = pictures[index] {
                    ToolbarItem(placement: .primaryAction) {
                        ShareLink(item: Image(uiImage: p), preview: SharePreview("Photo", image: Image(uiImage: p)))
                    }
                }
            }
            .toolbarBackground(.hidden, for: .navigationBar)
        }
        .tint(.white).preferredColorScheme(.dark)
    }
}

/// UIScrollView's own zoom: SwiftUI has no pinch that pans and bounces like Photos.
private struct Zoomable: UIViewRepresentable {
    let image: UIImage

    func makeUIView(context: Context) -> UIScrollView {
        let scroll = UIScrollView()
        scroll.maximumZoomScale = 5
        scroll.showsVerticalScrollIndicator = false
        scroll.showsHorizontalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.delegate = context.coordinator
        let view = context.coordinator.view
        view.image = image
        view.contentMode = .scaleAspectFit
        view.frame = scroll.bounds
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.isAccessibilityElement = true
        view.accessibilityLabel = "Photo"
        scroll.addSubview(view)
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.toggle))
        tap.numberOfTapsRequired = 2
        scroll.addGestureRecognizer(tap)
        return scroll
    }
    func updateUIView(_: UIScrollView, context _: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        let view = UIImageView()
        func viewForZooming(in _: UIScrollView) -> UIView? { view }
        @objc func toggle(_ tap: UITapGestureRecognizer) {
            guard let scroll = tap.view as? UIScrollView else { return }
            if scroll.zoomScale > 1 { return scroll.setZoomScale(1, animated: true) }
            let p = tap.location(in: view), size = CGSize(width: scroll.bounds.width / 2.5, height: scroll.bounds.height / 2.5)
            scroll.zoom(to: CGRect(origin: .init(x: p.x - size.width / 2, y: p.y - size.height / 2), size: size), animated: true)
        }
    }
}
