import SwiftUI

/// Bean's two palettes (packages/app/src/renderer/theme.css): Hearth by day, Graphite at night.
extension Color {
    static let surface = pair(0xFFFDFA, 0x0B0B14)
    /// Behind grouped cells.
    static let ground = pair(0xF0ECE8, 0x0B0B14)
    static let cell = pair(0xFFFDFA, 0x1B1E25)
    /// Quiet buttons and search fields.
    static let quiet = pair(0xE2DDD7, 0x282B33)
    static let ink = pair(0x362C24, 0xE1E5EA)
    static let dim = pair(0x675F58, 0x9199A5)
    static let line = pair(0xE2DDD7, 0x34383F)
    /// Fills only; as ink use `accentInk`.
    static let accentFill = pair(0xDA7134, 0x53B6EB)
    static let onAccent = pair(0xFFFFFF, 0x0F1217)
    static let accentInk = pair(0xA13500, 0x53B6EB)
    static let mine = pair(0xFCDEC7, 0x1C4159)
    static let theirs = pair(0xF7F1E9, 0x1B1E25)
    /// Behind a non-agent card's icon.
    static let tint = pair(0xFCDEC7, 0x1B394C)
    static let problem = pair(0xB71824, 0xF2716A)
    static let good = pair(0x067132, 0x71D6A3)
    static let star = pair(0xA36500, 0xF1BA4B)

    private static func pair(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(UIColor { UIColor(hex: $0.userInterfaceStyle == .dark ? dark : light) })
    }
}

private extension UIColor {
    convenience init(hex: UInt32) {
        self.init(red: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1)
    }
}

/// Who is speaking. Decorative: the speaker's name goes in the bubble's accessibility label.
struct Avatar: View {
    let who: Who
    @ScaledMetric(relativeTo: .body) private var unit = 1.0
    var size = 28.0
    var body: some View {
        Image(who.rawValue).resizable().scaledToFit().frame(width: size * unit, height: size * unit).accessibilityHidden(true)
    }
}
