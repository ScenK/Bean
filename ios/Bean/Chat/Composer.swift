import SwiftUI
import UniformTypeIdentifiers

struct Composer: View {
    @Bindable var model: ChatModel
    let view: ChatView
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let hint = model.hint { hintLine(hint) }
            suggestions
            GlassEffectContainer(spacing: 8) { HStack(alignment: .bottom, spacing: 8) {
                PlusMenu(model: model, view: view)
                VStack(alignment: .leading, spacing: 0) {
                    attachments
                    HStack(alignment: .bottom, spacing: 0) {
                        if view.mode != .bean { agent }
                        TextField("Message \(target)", text: typed, prompt: Text("Message \(target)").foregroundStyle(Color.dim), axis: .vertical)
                            .lineLimit(1...6).focused($focused).foregroundStyle(Color.ink).tint(.accentInk)
                            .padding(.leading, view.mode == .bean ? 18 : 8).padding(.trailing, 6).padding(.vertical, 12)
                            .accessibilityIdentifier("composer")
                        button
                    }
                }
                .glassEffect(.regular, in: .rect(cornerRadius: 23, style: .continuous))
            } }
        }
        .padding(.horizontal, 16).padding(.top, 6).padding(.bottom, 8)
        .frame(maxWidth: 792).frame(maxWidth: .infinity)
        .animation(.spring(duration: 0.3), value: model.draft.photos.count)
        .animation(.spring(duration: 0.3), value: model.draft.quote)
        .animation(.spring(duration: 0.3), value: view.document)
        .onChange(of: model.focusRequests) { focused = true }
        .sensoryFeedback(.impact(weight: .light), trigger: model.sends)
        .sensoryFeedback(.selection, trigger: view.mode)
        .sensoryFeedback(.warning, trigger: model.hint) { $1 != nil }
        .confirmationDialog("Which project?", isPresented: $model.pickingProject, titleVisibility: .visible) {
            ForEach((view.project?.options ?? []).filter { $0.id != "?" }) { option in
                Button(option.label) {
                    Task {
                        do {
                            try await model.shell.run("pick", ["field": "project", "value": option.id])
                            model.send()
                        } catch { model.hint = error.localizedDescription }
                    }
                }
            }
        } message: { Text("\(view.mode.name) works in one of your projects.") }
    }

    /// Bound to this chat: a field can still report after another one opened.
    private var typed: Binding<String> {
        let chat = model.shell.chatNumber, drafts = model.shell.drafts
        return Binding { drafts[chat].text } set: {
            guard $0 != drafts[chat].text else { return }
            drafts[chat].text = $0
            model.hint = nil
        }
    }

    private var target: String { view.mode == .bean ? view.beanName : view.mode.name }

    /// Who it goes to, when that isn't Bean; tap to change.
    private var agent: some View {
        Menu { AgentChoices(model: model, view: view) } label: { Avatar(who: view.mode, size: 24).frame(minWidth: 36, minHeight: 46).padding(.leading, 6) }
            .tint(.ink).accessibilityLabel("Talking to \(view.mode.name)")
    }

    @ViewBuilder private var button: some View {
        let stops = view.busy && model.draft.isEmpty && view.stop != nil
        if stops || !model.draft.isEmpty {
            Button { if stops { model.shell.tellPage("stop") } else { model.send() } } label: {
                Image(systemName: stops ? "stop.fill" : "arrow.up").font(.system(size: stops ? 14 : 17, weight: .bold))
                    .contentTransition(.symbolEffect(.replace))
                    .foregroundStyle(stops ? Color.surface : .onAccent).frame(width: 34, height: 34)
                    .background(stops ? Color.ink : .accentFill, in: .circle).padding(6).contentShape(.circle)
            }
            .buttonStyle(.plain)
            .keyboardShortcut(stops ? KeyboardShortcut(".", modifiers: .command) : KeyboardShortcut(.return, modifiers: .command))
            .transition(.scale(scale: 0.5).combined(with: .opacity))
            .accessibilityLabel(stops ? view.stop!.label : "Send").accessibilityIdentifier(stops ? "stop" : "send")
        }
    }

    private func hintLine(_ hint: String) -> some View {
        HStack(spacing: 8) {
            Label(hint, systemImage: "exclamationmark.circle").foregroundStyle(Color.ink)
            Spacer(minLength: 0)
            Button("Dismiss", systemImage: "xmark") { model.hint = nil }.labelStyle(.iconOnly).foregroundStyle(Color.dim)
        }
        .font(.footnote).padding(.horizontal, 14).padding(.vertical, 10)
        .background(Color.tint, in: .rect(cornerRadius: 16, style: .continuous))
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }

    @ViewBuilder private var attachments: some View {
        if let quote = model.quoted {
            HStack(alignment: .top) {
                QuoteStrip(quote: quote)
                Spacer(minLength: 0)
                remove("Cancel reply") { model.draft.quote = nil }
            }
            .padding(.leading, 16).padding(.trailing, 8).padding(.top, 12)
        }
        if let document = view.document {
            HStack {
                FileChip(name: document.name).opacity(document.sent ? 0.7 : 1).layoutPriority(1)
                if document.sent { Text("Sent").fixedSize().font(.caption).foregroundStyle(Color.dim) }
                Spacer(minLength: 0)
                remove("Remove \(document.name)") { model.shell.tellPage("removeDocument") }
            }
            .padding(.horizontal, 10).padding(.top, 10)
        }
        if !model.draft.photos.isEmpty {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(model.draft.photos) { photo in
                        Image(uiImage: photo.thumbnail).resizable().scaledToFill().frame(width: 64, height: 64)
                            .clipShape(.rect(cornerRadius: 14, style: .continuous)).accessibilityLabel("Photo to send")
                            .overlay(alignment: .topTrailing) { remove("Remove photo") { model.draft.photos.removeAll { $0.id == photo.id } }.offset(x: 8, y: -8) }
                    }
                }
                .padding(.horizontal, 12).padding(.top, 12)
            }
            .scrollIndicators(.hidden)
        }
    }

    private func remove(_ label: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).foregroundStyle(Color.surface).frame(width: 22, height: 22)
                .background(Color.ink.opacity(0.75), in: .circle).padding(6).contentShape(.circle)
        }
        .buttonStyle(.plain).accessibilityLabel(label)
    }

    /// "@" and "/" at the start offer agents and skills.
    @ViewBuilder private var suggestions: some View {
        let text = model.draft.text
        if let mark = text.first, mark == "@" || mark == "/", !text.contains(where: \.isWhitespace) {
            let typed = text.dropFirst().lowercased()
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    if mark == "@" {
                        ForEach(view.agents.filter { typed.isEmpty || $0.name.lowercased().hasPrefix(typed) || $0.who.rawValue.hasPrefix(typed) }, id: \.who) { agent in
                            chip { model.draft.text = ""; model.shell.tellPage("pickAgent", ["who": agent.who.rawValue]) } label: {
                                Avatar(who: agent.who, size: 20)
                                Text(agent.name)
                            }
                        }
                    } else {
                        ForEach(view.skills.filter { typed.isEmpty || $0.name.lowercased().contains(typed) }, id: \.name) { skill in
                            chip { model.use(skill: skill.name) } label: { Text("/\(skill.name)") }
                        }
                    }
                }
                .padding(.vertical, 2)
            }
            .scrollIndicators(.hidden).scrollClipDisabled()
        }
    }

    private func chip(_ action: @escaping () -> Void, @ViewBuilder label: () -> some View) -> some View {
        Button(action: action) {
            HStack(spacing: 6, content: label).font(.subheadline.weight(.medium)).foregroundStyle(Color.ink)
                .padding(.horizontal, 13).padding(.vertical, 9).glassEffect(.regular, in: .capsule).contentShape(.capsule)
        }
        .buttonStyle(.plain)
    }
}

/// A chat that can't be written to says why, with what can be done instead.
struct ReadOnlyBar: View {
    let shell: Shell
    let readOnly: ChatView.ReadOnly
    var body: some View {
        VStack(spacing: 10) {
            Text(readOnly.text).font(.subheadline).foregroundStyle(Color.dim).multilineTextAlignment(.center)
            if !readOnly.actions.isEmpty {
                HStack(spacing: 8) {
                    ForEach(readOnly.actions) { action in
                        ActionButton(action: action, compact: true) { shell.tellPage("viewAction", ["action": action.id]) }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity).padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 23, style: .continuous))
        .padding(.horizontal, 16).padding(.bottom, 8)
    }
}
