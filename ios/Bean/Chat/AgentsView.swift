import BeanLink
import SwiftUI

/// An agent's own picture. Its name always stands beside it.
struct AgentIcon: View {
    let agent: String
    var body: some View { Image("agent-\(agent)").resizable().scaledToFit().frame(width: 18, height: 18).accessibilityHidden(true) }
}

/// Over the composer, once an agent is meant or `@` is typed: who gets the message, and what an agent that isn't open starts with.
struct AgentStrip: View {
    let shell: Shell
    let chat: UUID
    @Bindable var talk: Talk

    var body: some View {
        let route = Agents.route(talk.text, to: talk.to), token = Mentions.token(talk.text), names = Names(bean: shell.bean), clis = shell.clis ?? []
        if token != nil || !route.agents.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                if clis.isEmpty { Text(shell.clis == nil ? "Getting the agents…" : "No agent is turned on in Settings.") } else {
                    ScrollView(.horizontal) {
                        HStack(spacing: 8) { ForEach(Self.offered(clis, token: token, names), id: \.self) { chip($0, route, isTyping: token != nil, names) } }
                    }
                    .scrollIndicators(.hidden)
                    let open = Live.all(shell.view(of: chat)?.meta).map(\.agent)
                    ForEach(route.agents.filter { clis.contains($0) && !open.contains($0) }, id: \.self) { agent in
                        ModelMenu(title: "\(names.of(agent)): ", cli: agent, models: shell.models, model: talk.picks[agent]?.model, effort: talk.picks[agent]?.effort) { talk.picks[agent] = .init(model: $0, effort: $1) }
                    }
                    Text(verbatim: "To \(Agents.names(route.to, names)). Other chats don't remember who you pick here.").fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("agent-caption")
                }
            }
            .font(.footnote).foregroundStyle(Color.dim).accessibilityElement(children: .contain).accessibilityIdentifier("agent-strip")
        }
    }

    /// Bean first. Behind an `@`, those that go on as it is typed.
    nonisolated static func offered(_ clis: [String], token: String?, _ names: Names) -> [String] {
        let typed = token?.dropFirst().lowercased() ?? ""
        return (["bean"] + Agents.all.filter(clis.contains)).filter { typed.isEmpty || $0.hasPrefix(typed) || names.of($0).lowercased().hasPrefix(typed) }
    }

    private func chip(_ agent: String, _ route: Agents.Route, isTyping: Bool, _ names: Names) -> some View {
        let isOn = !isTyping && route.to.contains(agent)
        return Button {
            if isTyping || (route.isNamed && !isOn) { talk.text = Mentions.adding(agent, to: talk.text) } else if !route.isNamed { talk.to = agent }
        } label: {
            HStack(spacing: 6) {
                if agent != "bean" { AgentIcon(agent: agent) }
                Text(verbatim: names.of(agent)).foregroundStyle(Color.ink)
                if isOn { Image(systemName: "checkmark").foregroundStyle(Color.accentInk).accessibilityHidden(true) }
            }
            .padding(.horizontal, 12).frame(minHeight: 44).background(Color.cell, in: .capsule).overlay { Capsule().stroke(isOn ? Color.accentInk : .line) }.contentShape(.capsule)
        }
        .buttonStyle(.plain).accessibilityAddTraits(isOn ? .isSelected : []).accessibilityIdentifier("agent-\(agent)")
    }
}

/// The models of one agent, each with its efforts. None picked = what the agent takes by itself.
struct ModelMenu: View {
    var title = ""
    let cli: String
    let models: [ModelInfo]
    let model: String?, effort: String?
    let pick: (_ model: String?, _ effort: String?) -> Void

    var body: some View {
        let mine = models.filter { $0.availableOn.contains(cli) }
        PickMenu(title: title + Self.label(model, effort, models)) {
            Button("Default model") { pick(nil, nil) }
            ForEach(mine, id: \.id) { one in
                if let efforts = one.effortsByCli?[cli]?.efforts, !efforts.isEmpty {
                    Menu(one.label) { ForEach(efforts, id: \.self) { level in Button(level.lowercased()) { pick(one.id, level) } } }
                } else { Button(one.label) { pick(one.id, nil) } }
            }
        }
        .disabled(mine.isEmpty)
    }

    nonisolated static func label(_ model: String?, _ effort: String?, _ models: [ModelInfo]) -> String {
        guard let model else { return "Default model" }
        return [models.first { $0.id == model }?.label ?? model, effort?.lowercased()].compactMap { $0 }.joined(separator: " · ")
    }
}

struct PickMenu<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content
    @Environment(\.isEnabled) private var isOn

    var body: some View {
        Menu { content } label: {
            HStack(spacing: 4) {
                Text(verbatim: title).bold().multilineTextAlignment(.leading)
                Image(systemName: "chevron.up.chevron.down").imageScale(.small).accessibilityHidden(true)
            }
            .frame(minWidth: 44, minHeight: 44, alignment: .leading).contentShape(.rect)
        }
        .buttonStyle(.plain).foregroundStyle(isOn ? Color.accentInk : .dim)
    }
}

/// What an agent's card starts: where, who and with what. Each pick goes onto the card, for every device.
struct LaunchPicks: View {
    let card: Card
    let acts: CardActs

    var body: some View {
        let (path, cli, model, effort) = card.launch, clis = card.choices.clis ?? [], isOff = acts.blocked != nil || acts.going.contains(card.id)
        VStack(alignment: .leading, spacing: 0) {
            PickMenu(title: "Project: \(card.project(path))") {
                ForEach(card.choices.projects ?? [], id: \.path) { one in Button(one.name) { put(one.path, cli, model, effort) } }
                Button("No project — scratch") { put("", cli, model, effort) }
            }
            .accessibilityIdentifier("card-project")
            if !clis.isEmpty {
                PickMenu(title: cli.map { Names().of($0) } ?? "Default agent") {
                    ForEach(Agents.all.filter(clis.contains), id: \.self) { one in
                        let keeps = card.choices.models.contains { $0.id == model && $0.availableOn.contains(one) }
                        Button(Names().of(one)) { put(path, one, keeps ? model : nil, keeps && one == cli ? effort : nil) }
                    }
                }
                .accessibilityIdentifier("card-agent")
            }
            if let cli { ModelMenu(cli: cli, models: card.choices.models, model: model, effort: effort) { put(path, cli, $0, $1) }.accessibilityIdentifier("card-model") }
        }
        .font(.footnote).disabled(isOff)
    }

    private func put(_ path: String, _ cli: String?, _ model: String?, _ effort: String?) {
        switch card.edit {
        case .delegate(let prompt, _, _, _, _)?: acts.pick(.delegate(prompt: prompt, projectPath: path, cli: cli, model: model, effort: effort), on: card)
        case .offer?: if let cli { acts.pick(.offer(cli: cli, projectPath: path, model: model, effort: effort), on: card) }
        default: break
        }
    }
}

/// Where the message's agents are to work. Asked once: then the chat has a folder.
struct ProjectSheet: View {
    let shell: Shell
    let agents: String
    let last: String?
    let pick: (String) -> Void
    let done: () -> Void
    @State private var problem: String?
    @State private var tries = 0

    var body: some View {
        NavigationStack {
            List {
                Group {
                    Text(verbatim: "Where should \(agents) work?").font(.headline).accessibilityAddTraits(.isHeader)
                    if let problem {
                        Text(verbatim: problem).foregroundStyle(Color.problem)
                        row("Try again", "retry") { tries += 1 }
                    } else if let projects = shell.projects {
                        ForEach(Self.sorted(projects, last: last), id: \.path) { one in row(one.path == last ? "\(one.name) · last used" : one.name, one.name) { pick(one.path) } }
                    } else { Text("Getting the projects…") }
                    if problem != nil || shell.projects != nil { row("No project — scratch", "scratch") { pick("") } }
                }
                .listRowBackground(Color.cell)
            }
            .scrollContentBackground(.hidden).background(Color.ground).foregroundStyle(Color.ink)
            .navigationTitle("Project").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close, action: done) } }
        }
        .tint(.accentInk)
        .task(id: tries) {
            problem = nil
            do { try await shell.loadProjects() } catch { problem = "Couldn't get the projects: \(shell.words(error))" }
        }
    }

    nonisolated static func sorted(_ projects: [ProjectInfo], last: String?) -> [ProjectInfo] { projects.filter { $0.path == last } + projects.filter { $0.path != last } }

    private func row(_ title: String, _ id: String, _ act: @escaping () -> Void) -> some View {
        Button(action: act) { Text(verbatim: title).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect) }.buttonStyle(.plain).accessibilityIdentifier("project-\(id)")
    }
}

/// Over the composer: the chat's open agents, what they say to each other, and the one the Discord bot has.
struct AgentsBar: View {
    let shell: Shell
    let chat: UUID
    let acts: RowActs
    @State private var isOpen = false
    @Environment(\.dynamicTypeSize) private var size
    /// What went wrong with any of them is said here.
    static let id = "agents"

    var body: some View {
        let meta = shell.view(of: chat)?.meta, live = Live.all(meta), names = Names(bean: shell.bean), isOff = !shell.isCurrent(chat) || acts.going.contains(Self.id)
        VStack(alignment: .leading, spacing: 0) {
            if !live.isEmpty {
                HStack(spacing: 12) {
                    Button { isOpen = true } label: {
                        HStack(spacing: 6) {
                            ForEach(live.filter { Agents.all.contains($0.agent) }) { AgentIcon(agent: $0.agent) }
                            Text(verbatim: live.count == 1 ? "\(names.of(live[0].agent)) · \(live[0].words)" : "\(live.count) agents\(live.contains(where: \.isBusy) ? " · Working…" : "")").foregroundStyle(Color.ink).multilineTextAlignment(.leading)
                            Image(systemName: "chevron.right").imageScale(.small).foregroundStyle(Color.dim).accessibilityHidden(true)
                        }
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
                    }
                    .buttonStyle(.plain).accessibilityHint("Shows the agents of this chat").accessibilityIdentifier("agents")
                    if live.count == 1, live[0].isBusy { LinkButton(title: "Stop") { Self.stop(live[0], acts) }.disabled(isOff).accessibilityLabel("Stop \(names.of(live[0].agent))").accessibilityIdentifier("stop-agent") }
                }
            }
            if let held = BotHeld(meta) {
                (size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 12))) {
                    Text(verbatim: held.words(names)).foregroundStyle(Color.ink).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    if held.hasEnded {
                        if let row = shell.view(of: chat)?.rows.last(where: { $0.fields["receipt"]?["agent"]?.text == held.agent }), acts.continues(row) != nil {
                            LinkButton(title: "Continue live") { acts.live(.resume(rowId: row.id), for: Self.id) }.disabled(isOff)
                        }
                    } else if let generation = held.generation { LinkButton(title: "Stop") { acts.live(.botSteer(text: "stop", generation: generation), for: Self.id) }.disabled(isOff).accessibilityLabel("Stop \(names.of(held.agent))") }
                }
                .accessibilityElement(children: .contain).accessibilityIdentifier("bot-held")
            }
            if let relay = Agents.relay(meta) { Text(verbatim: relay).foregroundStyle(Color.dim).padding(.vertical, 6).accessibilityIdentifier("relay") }
            if !isOpen, let problem = acts.problems[Self.id] { Text(verbatim: problem).foregroundStyle(Color.problem).padding(.vertical, 6) }
        }
        .font(.footnote).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 16).frame(maxWidth: 784).frame(maxWidth: .infinity)
        .sheet(isPresented: $isOpen) { AgentsSheet(shell: shell, chat: chat, acts: acts) { isOpen = false } }
    }

    /// Only the turn the person saw: a later one goes on.
    static func stop(_ one: Live, _ acts: RowActs) { acts.live(.interrupt(sessionId: one.id, turns: one.turns), for: id) }
}

private struct AgentsSheet: View {
    let shell: Shell
    let chat: UUID
    let acts: RowActs
    let done: () -> Void

    var body: some View {
        let live = Live.all(shell.view(of: chat)?.meta), names = Names(bean: shell.bean), isOff = !shell.isCurrent(chat) || acts.going.contains(AgentsBar.id)
        NavigationStack {
            Page {
                if live.isEmpty { Text("No agent is open in this chat.") }
                ForEach(live) { one in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            if Agents.all.contains(one.agent) { AgentIcon(agent: one.agent) }
                            Text(verbatim: names.of(one.agent)).font(.headline).accessibilityAddTraits(.isHeader)
                        }
                        Text(verbatim: one.words).font(.footnote.bold()).foregroundStyle(Color.dim)
                        if !one.detail.isEmpty { Text(verbatim: one.detail).font(.footnote).foregroundStyle(Color.dim) }
                        HStack(spacing: 16) {
                            if one.isBusy { LinkButton(title: "Stop") { AgentsBar.stop(one, acts) }.accessibilityLabel("Stop \(names.of(one.agent))") }
                            LinkButton(title: "End") { acts.live(.end(sessionIds: [one.id]), for: AgentsBar.id) }.accessibilityLabel("End \(names.of(one.agent))").accessibilityIdentifier("end-\(one.agent)")
                        }
                        .disabled(isOff || one.state == "stopping")
                    }
                    .padding(14).frame(maxWidth: .infinity, alignment: .leading).background(Color.cell, in: .rect(cornerRadius: 18))
                }
                if live.count > 1 { LinkButton(title: "End all") { acts.live(.end(sessionIds: live.map(\.id)), for: AgentsBar.id) }.disabled(isOff) }
                if let relay = Agents.relay(shell.view(of: chat)?.meta) { Text(verbatim: relay).font(.footnote).foregroundStyle(Color.dim) }
                if let problem = acts.problems[AgentsBar.id] { Text(verbatim: problem).font(.footnote).foregroundStyle(Color.problem) }
            }
            .foregroundStyle(Color.ink).background(Color.ground)
            .navigationTitle("Agents").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close, action: done) } }
        }
        .tint(.accentInk)
    }
}
