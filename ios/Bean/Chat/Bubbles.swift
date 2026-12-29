import SwiftUI

private let mineShape = UnevenRoundedRectangle(cornerRadii: .init(topLeading: 22, bottomLeading: 22, bottomTrailing: 6, topTrailing: 22), style: .continuous)
private func theirShape(_ first: Bool) -> UnevenRoundedRectangle {
    UnevenRoundedRectangle(cornerRadii: .init(topLeading: first ? 6 : 22, bottomLeading: 22, bottomTrailing: 22, topTrailing: 22), style: .continuous)
}

/// What the owner said.
struct MineRow: View {
    let model: ChatModel
    let row: Row
    let first: Bool

    var body: some View {
        HStack(spacing: 0) {
            Spacer(minLength: 56)
            VStack(alignment: .trailing, spacing: 5) {
                if let via = row.via, first { Text(via).font(.caption).foregroundStyle(Color.dim) }
                if let images = row.images { PhotoGrid(model: model, images: images, rowId: row.id) }
                if row.text?.isEmpty == false || row.quote != nil || row.file != nil {
                    VStack(alignment: .leading, spacing: 8) {
                        if let quote = row.quote { QuoteStrip(quote: quote) }
                        if let file = row.file { FileChip(name: file) }
                        if let text = row.text, !text.isEmpty { Text(AttributedString(linking: text)).tint(.accentInk) }
                    }
                    .foregroundStyle(Color.ink)
                    .padding(.horizontal, 16).padding(.vertical, 10)
                    .background(Color.mine, in: mineShape)
                    .reactions(row.reactions)
                    .bubbleMenu(model: model, row: row, shape: mineShape)
                }
                if let to = row.to, !to.isEmpty {
                    HStack(spacing: 4) {
                        Text("To")
                        ForEach(to, id: \.self) { Avatar(who: $0, size: 15) }
                        Text(to.map(\.name).formatted(.list(type: .and))).lineLimit(1)
                    }
                    .font(.caption).foregroundStyle(Color.dim).accessibilityElement(children: .combine)
                }
                if let pending = row.pending { Label(pending, systemImage: "clock").labelStyle(.titleAndIcon).font(.caption).foregroundStyle(Color.dim) }
                TranslationView(model: model, row: row)
            }
        }
    }
}

/// What Bean, an agent or someone in a synced channel said.
struct SayRow: View {
    let model: ChatModel
    let row: Row
    let first: Bool

    var body: some View {
        Speaking(who: row.who ?? .bean, first: first, via: row.via) {
            if let images = row.images { PhotoGrid(model: model, images: images, rowId: row.id) }
            if hasBubble {
                VStack(alignment: .leading, spacing: 8) {
                    if let quote = row.quote { QuoteStrip(quote: quote) }
                    if let file = row.file { FileChip(name: file) }
                    if let text = row.text, !text.isEmpty { Markdown(text) }
                    if row.streaming == true { Steps(steps: row.steps ?? [], count: row.stepCount) }
                    if let footer = row.footer { Text(footer).font(.footnote).foregroundStyle(Color.dim) }
                }
                .foregroundStyle(Color.ink)
                .padding(.horizontal, 15).padding(.vertical, 10)
                .background(Color.theirs, in: theirShape(first))
                .overlay { theirShape(first).strokeBorder(Color.line) }
                .reactions(row.reactions)
                .bubbleMenu(model: model, row: row, shape: theirShape(first))
                .accessibilityElement(children: .contain)
                .accessibilityLabel(model.speaker(row))
            }
            TranslationView(model: model, row: row)
        }
    }

    private var hasBubble: Bool {
        row.text?.isEmpty == false || row.streaming == true || row.quote != nil || row.file != nil || row.footer != nil
    }
}

/// "Editing invoices.ts": someone is at it, with nothing to read yet.
struct WorkingRow: View {
    let row: Row
    let first: Bool
    var body: some View {
        Speaking(who: row.who ?? .bean, first: first, via: row.via) {
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text(row.text ?? "Working").font(.subheadline).foregroundStyle(Color.dim).contentTransition(.opacity)
            }
            .padding(.horizontal, 15).padding(.vertical, 10)
            .background(Color.theirs, in: theirShape(first))
            .overlay { theirShape(first).strokeBorder(Color.line) }
            .accessibilityElement(children: .combine)
        }
    }
}

/// The speaker's avatar beside the first bubble of a run, the same indent under it for the rest.
private struct Speaking<Content: View>: View {
    let who: Who
    let first: Bool
    var via: String?
    @ViewBuilder let content: Content
    @ScaledMetric(relativeTo: .body) private var unit = 1.0

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            if first { Avatar(who: who) } else { Color.clear.frame(width: 28 * unit, height: 1) }
            VStack(alignment: .leading, spacing: 5) {
                if let via, first { Text(via).font(.caption.weight(.medium)).foregroundStyle(Color.dim).padding(.leading, 4) }
                content
            }
            .frame(maxWidth: 620, alignment: .leading)
            Spacer(minLength: 0)
        }
        .padding(.trailing, 14)
    }
}

/// An agent's latest steps while it is still going.
private struct Steps: View {
    let steps: [String]
    let count: Int?
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(steps.enumerated()), id: \.offset) { i, step in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    if i == steps.count - 1 { Spinner(size: .mini) } else {
                        Image(systemName: "checkmark").font(.caption2.bold()).foregroundStyle(Color.good).accessibilityLabel("Done")
                    }
                    Text(step).lineLimit(2).foregroundStyle(Color.dim)
                }
            }
            if steps.isEmpty { ProgressView().controlSize(.small) }
            if let count, count > steps.count { Text("\(count) steps").font(.footnote).foregroundStyle(Color.dim).monospacedDigit().contentTransition(.numericText()) }
        }
        .font(.subheadline)
        .accessibilityElement(children: .combine)
    }
}

struct QuoteStrip: View {
    let quote: Row.Quote
    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(quote.who).font(.caption.weight(.semibold)).foregroundStyle(Color.accentInk)
            Text(quote.text).font(.footnote).foregroundStyle(Color.dim).lineLimit(2)
        }
        .padding(.leading, 10)
        .overlay(alignment: .leading) { Capsule().fill(Color.accentFill).frame(width: 3) }
        .accessibilityElement(children: .combine).accessibilityLabel("Replying to \(quote.who): \(quote.text)")
    }
}

struct FileChip: View {
    let name: String
    var body: some View {
        Label { Text(name).lineLimit(1).truncationMode(.middle) } icon: { Image(systemName: "doc.text").foregroundStyle(Color.accentInk) }
            .font(.subheadline.weight(.medium)).padding(.horizontal, 11).padding(.vertical, 8)
            .background(Color.surface.opacity(0.6), in: .rect(cornerRadius: 12, style: .continuous))
    }
}

private struct TranslationView: View {
    let model: ChatModel
    let row: Row
    var body: some View {
        if let translation = model.translations[row.id] {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "translate").font(.footnote).foregroundStyle(Color.dim).accessibilityHidden(true)
                switch translation {
                case .working: ProgressView().controlSize(.small)
                case .done(let text): Markdown(text).font(.callout).foregroundStyle(Color.ink)
                case .failed(let why): Text(why).font(.footnote).foregroundStyle(Color.problem)
                }
                Button { model.hideTranslation(row) } label: {
                    Image(systemName: "xmark").font(.caption2.bold()).foregroundStyle(Color.dim).frame(width: 28, height: 28).contentShape(.rect.inset(by: -8))
                }
                .buttonStyle(.plain).accessibilityLabel("Hide translation")
            }
            .padding(.leading, 12).padding(.trailing, 4).padding(.vertical, 4)
            .overlay { RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Color.line) }
            .transition(.opacity)
        }
    }
}
