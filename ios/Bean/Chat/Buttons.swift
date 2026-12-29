import SwiftUI

/// A spinner beside text: it has no baseline of its own to line up by.
struct Spinner: View {
    var size = ControlSize.small
    var body: some View { ProgressView().controlSize(size).alignmentGuide(.firstTextBaseline) { $0.height * 0.82 } }
}

/// The app's small capsule buttons: a card's action, a status row's Undo.
struct PillButton: ButtonStyle {
    var primary = false
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.subheadline.weight(.semibold)).lineLimit(1)
            .foregroundStyle(primary ? Color.onAccent : .ink)
            .padding(.horizontal, 15).padding(.vertical, 7)
            .background(primary ? Color.accentFill : .ink.opacity(0.08), in: .capsule)
            .opacity(enabled ? configuration.isPressed ? 0.7 : 1 : 0.45)
            .contentShape(.capsule.inset(by: -6))
    }
}
