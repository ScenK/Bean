import BeanLink
import ImageIO
import SwiftUI

/// A picture to go with a message, in memory only.
nonisolated struct Photo: Identifiable, Equatable, Sendable {
    let id = UUID()
    let image: ImageData
}

nonisolated enum Photos {
    /// The core's own limits (`checkImageAttachments`), and how long a side is sent: more than a model looks at.
    static let most = 4, mostBytes = 10 * 1024 * 1024, side = 2048
    static let problem = "That photo can't be attached."
    static let tooLarge = "Too large to send at once. Take a photo out."

    /// Any picture this device can open, HEIC too, as a JPEG the core takes; nil = it can't.
    @concurrent static func prepare(_ data: Data) async -> Photo? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let small = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: side,
              ] as CFDictionary)
        else { return nil }
        let format = UIGraphicsImageRendererFormat()
        (format.scale, format.opaque) = (1, true)
        let size = CGSize(width: small.width, height: small.height)
        // On white: a JPEG has nothing to see through.
        let jpeg = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.8) {
            UIColor.white.setFill()
            $0.fill(CGRect(origin: .zero, size: size))
            UIImage(cgImage: small).draw(at: .zero)
        }
        return jpeg.count <= mostBytes ? Photo(image: ImageData(data: jpeg, mimeType: "image/jpeg")) : nil
    }

    /// As it goes over the wire, in base64. It takes a moment.
    @concurrent static func fits(_ send: RoomSend) async -> Bool { send.fits }
    @concurrent static func fits(_ send: RoomAgentSend) async -> Bool { send.fits }
}
