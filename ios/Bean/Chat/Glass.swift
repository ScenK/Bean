import SwiftUI

extension View {
    /// A control floating over the chat: Liquid Glass where the system has it, a material before that.
    @ViewBuilder func glass(in shape: some Shape) -> some View {
        if #available(iOS 26, *) {
            glassEffect(.regular.tint(.surface.opacity(0.55)).interactive(), in: shape)
        } else {
            background(.regularMaterial, in: shape)
                .overlay { shape.stroke(Color.line.opacity(0.6), lineWidth: 0.5) }
                .shadow(color: .black.opacity(0.12), radius: 12, y: 5)
        }
    }
}

extension View {
    /// The chat fades out under the bars, with no line across it.
    @ViewBuilder func softEdges() -> some View {
        if #available(iOS 26, *) { scrollEdgeEffectStyle(.soft, for: .all) } else { self }
    }
}

extension View {
    /// The bar the chat scrolls behind, fading out as it goes under.
    @ViewBuilder func bottomBar(@ViewBuilder _ bar: () -> some View) -> some View {
        if #available(iOS 26, *) { safeAreaBar(edge: .bottom, spacing: 0, content: bar) } else {
            safeAreaInset(edge: .bottom, spacing: 0) {
                bar().background { LinearGradient(colors: [.surface.opacity(0), .surface], startPoint: .top, endPoint: .center).ignoresSafeArea() }
            }
        }
    }
}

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

/// A sheet's full-width button.
struct WideButton: ButtonStyle {
    var style: String?
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.body.weight(.semibold)).padding(.horizontal, 12)
            .foregroundStyle(style == "primary" ? Color.onAccent : style == "danger" ? .problem : .ink)
            .frame(maxWidth: .infinity, minHeight: 52)
            .background(style == "primary" ? Color.accentFill : .quiet, in: .capsule)
            .opacity(enabled ? configuration.isPressed ? 0.7 : 1 : 0.45)
    }
}
