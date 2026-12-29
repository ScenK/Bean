import SwiftUI

/// The whole card. It follows its row while open, and leaves once what it asked is answered.
struct CardSheet: View {
    let model: ChatModel
    let id: Row.ID
    /// The page's fields after a pick; nil = the row's own.
    @State private var fresh: [Field]?
    /// What the owner changed, over the fields' own values.
    @State private var edits: [String: String] = [:]
    @State private var refresh: Task<Void, Never>?
    @State private var acting = false
    @State private var problem: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if let card = model.shell.rows.first(where: { $0.id == id })?.card { sheet(card) } else {
            ContentUnavailableView("This card is gone", systemImage: "rectangle.slash").onAppear { dismiss() }
        }
    }

    private func sheet(_ card: Card) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                header(card)
                if let body = card.body, !body.isEmpty { Markdown(body).panel() }
                if let steps = card.steps, !steps.isEmpty { StepList(steps: steps).panel() }
                fields(card)
                if let result = card.result, !result.isEmpty { Markdown(result).panel(title: card.state == "busy" ? "Latest" : "Result") }
                if let images = card.images, !images.isEmpty {
                    ForEach(images.indices, id: \.self) { DataImage(url: images[$0], maxPixels: 1600).clipShape(.rect(cornerRadius: 24, style: .continuous)).accessibilityLabel("Picture") }
                }
                if let error = card.error ?? problem { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(Color.problem).panel() }
            }
            .font(.callout).foregroundStyle(Color.ink)
            .padding(.horizontal, 16).padding(.top, 22).padding(.bottom, 12)
        }
        .scrollBounceBehavior(.basedOnSize).scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) { actions(card) }
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large]).presentationDragIndicator(.visible).presentationBackground(Color.ground)
        .onChange(of: card.state) { was, _ in if was == "asks" { dismiss() } }
        .onChange(of: card.fields) { fresh = nil }
    }

    private func header(_ card: Card) -> some View {
        HStack(spacing: 12) {
            CardIcon(icon: card.icon, tile: .cell)
            VStack(alignment: .leading, spacing: 1) {
                Text(card.title).font(.title3.bold()).accessibilityAddTraits(.isHeader)
                HStack(spacing: 8) {
                    if let sub = card.sub { Text(sub).font(.subheadline).foregroundStyle(Color.dim) }
                    if card.state != "asks" { CardState(card: card) }
                }
            }
            Spacer(minLength: 0)
            Button { dismiss() } label: {
                Image(systemName: "xmark").font(.callout.weight(.semibold)).foregroundStyle(Color.ink).frame(width: 40, height: 40).background(Color.quiet, in: .circle)
            }
            .buttonStyle(.plain).accessibilityLabel("Close")
        }
        .padding(.horizontal, 4)
    }

    /// Long texts on their own, the short ones between them as one table, in the page's order.
    @ViewBuilder private func fields(_ card: Card) -> some View {
        let editable = card.state == "asks"
        let groups = (fresh ?? card.fields ?? []).reduce(into: [[Field]]()) { all, field in
            if field.kind != "long", all.last?.last.map({ $0.kind != "long" }) == true { all[all.count - 1].append(field) } else { all.append([field]) }
        }
        ForEach(groups, id: \.first?.id) { group in
            if let long = group.first, long.kind == "long" {
                Group {
                    if editable { TextField(long.label, text: value(long, card), axis: .vertical).accessibilityIdentifier("field-\(long.id)") } else { Markdown(edits[long.id] ?? long.value) }
                }
                .panel(title: long.label)
            } else {
                VStack(spacing: 0) {
                    ForEach(group) { field in
                        line(field, card).frame(minHeight: 48).padding(.trailing, 16).disabled(!editable)
                        if field.id != group.last?.id { Rectangle().fill(Color.line).frame(height: 0.5) }
                    }
                }
                .padding(.leading, 16)
                .background(Color.cell, in: .rect(cornerRadius: 24, style: .continuous))
            }
        }
    }

    @ViewBuilder private func line(_ field: Field, _ card: Card) -> some View {
        switch field.kind {
        case "pick":
            let value = value(field, card)
            labeled(field) {
                Menu {
                    Picker(field.label, selection: value) {
                        ForEach(field.options ?? []) { option in
                            Text(option.label).tag(option.id)
                            if let detail = option.detail { Text(detail) }
                        }
                    }
                } label: {
                    HStack(spacing: 5) {
                        Text(field.options?.first { $0.id == value.wrappedValue }?.label ?? "Choose").multilineTextAlignment(.trailing)
                        Image(systemName: "chevron.up.chevron.down").font(.caption)
                    }
                    .foregroundStyle(Color.dim).frame(minHeight: 48).contentShape(.rect)
                }
                .tint(.ink).accessibilityLabel(field.label).accessibilityIdentifier("field-\(field.id)")
            }
        case "toggle":
            Toggle(field.label, isOn: Binding(get: { value(field, card).wrappedValue == "true" }, set: { value(field, card).wrappedValue = $0 ? "true" : "" })).tint(.accentFill)
        default:
            labeled(field) { TextField(field.label, text: value(field, card), axis: .vertical).multilineTextAlignment(typeSize.isAccessibilitySize ? .leading : .trailing) }
        }
    }

    /// Its name and value side by side, or under each other once the text is large.
    private func labeled(_ field: Field, @ViewBuilder _ content: () -> some View) -> some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(spacing: 12))
        return layout {
            Text(field.label)
            Spacer(minLength: 0)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, typeSize.isAccessibilitySize ? 8 : 0)
    }

    private func value(_ field: Field, _ card: Card) -> Binding<String> {
        Binding { edits[field.id] ?? field.value } set: {
            guard $0 != edits[field.id] ?? field.value else { return }
            edits[field.id] = $0
            if field.kind == "pick" { reload(card) }
        }
    }

    private func values(_ card: Card) -> [String: String] {
        Dictionary((fresh ?? card.fields ?? []).map { ($0.id, edits[$0.id] ?? $0.value) }) { $1 }
    }

    /// One pick can change what the others offer; an edit that is no longer on offer goes.
    private func reload(_ card: Card) {
        refresh?.cancel()
        let sent = values(card)
        refresh = Task {
            guard let fields: [Field] = try? await model.shell.ask("cardFields", ["row": id, "values": sent]), !Task.isCancelled else { return }
            for f in fields { if f.kind == "pick", let mine = edits[f.id], f.options?.contains(where: { $0.id == mine }) != true { edits[f.id] = nil } }
            fresh = fields
        }
    }

    @ViewBuilder private func actions(_ card: Card) -> some View {
        if !card.actions.isEmpty {
            let buttons = ForEach(card.actions) { action in
                ActionButton(action: action) { run(action, card) }.accessibilityIdentifier("action-\(action.id)")
            }
            ViewThatFits(in: .horizontal) {
                if card.actions.count == 2 { HStack(alignment: .top, spacing: 10) { buttons } }
                VStack(spacing: 10) { buttons }
            }
            .disabled(acting)
            .padding(.horizontal, 16).padding(.top, 10).padding(.bottom, 8)
            .background { Rectangle().fill(Color.ground).ignoresSafeArea() }
        }
    }

    private func run(_ action: Action, _ card: Card) {
        acting = true
        problem = nil
        let sent = values(card)
        Task {
            // A pick just made may still change the fields sent along.
            await refresh?.value
            do { try await model.shell.run("cardAction", ["row": id, "action": action.id, "values": refresh == nil ? sent : values(card)]) } catch { problem = error.localizedDescription }
            acting = false
        }
    }
}

private struct StepList: View {
    let steps: [Card.Step]
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Group {
                        switch step.state {
                        case "done": Image(systemName: "checkmark").foregroundStyle(Color.good).accessibilityLabel("Done")
                        case "failed": Image(systemName: "xmark").foregroundStyle(Color.problem).accessibilityLabel("Failed")
                        case "now": Spinner().accessibilityLabel("Now")
                        default: Image(systemName: "circle").foregroundStyle(Color.dim).accessibilityHidden(true)
                        }
                    }
                    .font(.footnote.bold()).frame(width: 20)
                    Text(step.text).fontWeight(step.state == "now" ? .semibold : .regular).foregroundStyle(step.state == "now" ? Color.accentInk : .ink)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}

private extension View {
    func panel(title: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if let title { Text(title).font(.footnote).foregroundStyle(Color.dim) }
            self
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16).padding(.vertical, 14)
        .background(Color.cell, in: .rect(cornerRadius: 24, style: .continuous))
    }
}
