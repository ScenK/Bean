import SwiftUI

/// Under the list, on both devices. Not a `TabView`: the page beside the list goes with the tab, in the one split view.
struct TabBar: View {
    let navigator: Navigator
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Navigator.Tab.allCases, id: \.self) { tab in
                let isOn = navigator.tab == tab
                Button { navigator.show(tab) } label: {
                    VStack(spacing: 2) {
                        Image(systemName: tab.symbol).font(.title3)
                        if !size.isAccessibilitySize { Text(tab.title).font(.footnote).fontWeight(isOn ? .bold : .regular) }
                    }
                    .padding(.vertical, 6).frame(maxWidth: .infinity, minHeight: 48).contentShape(.rect)
                }
                .buttonStyle(.plain).foregroundStyle(isOn ? Color.accentInk : .dim)
                .accessibilityLabel(tab.title).accessibilityAddTraits(isOn ? .isSelected : []).accessibilityIdentifier("tab-\(tab.rawValue)")
                .accessibilityShowsLargeContentViewer { Label(tab.title, systemImage: tab.symbol) }
            }
        }
        .background(Color.ground.ignoresSafeArea())
        .overlay(alignment: .top) { Rectangle().fill(Color.line).frame(height: 1) }
    }
}

/// What a list begins with: its name, what it can make, and its search.
struct ListTop<Buttons: View>: View {
    let shell: Shell
    let mac: Mac
    let navigator: Navigator
    let isAlone: Bool
    let tab: Navigator.Tab
    @Binding var query: String
    var isSearching: FocusState<Bool>.Binding
    @ViewBuilder let buttons: Buttons

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if isAlone {
                MacPill(shell: shell, mac: mac) { navigator.managing = true }.frame(maxWidth: .infinity)
                NoticeBar(shell: shell, navigator: navigator) // the page's own is out of sight
            }
            HStack {
                Text(tab.title).font(.title2.bold()).foregroundStyle(Color.ink).frame(minHeight: 44).accessibilityAddTraits(.isHeader)
                Spacer()
                buttons
            }
            HStack {
                Image(systemName: "magnifyingglass").accessibilityHidden(true)
                TextField("Search \(tab.rawValue)", text: $query, prompt: Text("Search").foregroundStyle(Color.dim)).focused(isSearching).autocorrectionDisabled().submitLabel(.search)
                    .foregroundStyle(Color.ink).frame(minHeight: 44).accessibilityIdentifier("search-\(tab.rawValue)")
                if !query.isEmpty {
                    Button { query = "" } label: { Image(systemName: "xmark.circle.fill").frame(minWidth: 44, minHeight: 44).contentShape(.rect) }.buttonStyle(.plain).accessibilityLabel("Clear the search")
                }
            }
            .foregroundStyle(Color.dim).padding(.leading, 12).background(Color.cell, in: .rect(cornerRadius: 12))
        }
        .padding(.horizontal, 16).padding(.bottom, 8)
        .background(Color.ground.ignoresSafeArea())
        .onChange(of: navigator.searches) { isSearching.wrappedValue = true }
    }
}

/// Said over what was kept, while there is no connection.
struct Offline: View {
    let shell: Shell
    let mac: Mac

    var body: some View {
        if case .ended(let end) = shell.state {
            VStack(spacing: 0) {
                Banner(text: end.message(host: mac.name))
                LinkButton(title: "Try Again") { shell.connect() }.font(.footnote)
            }
            .frame(maxWidth: .infinity)
        }
    }
}

/// Asks the core about the tab that is shown, and holds the note that is being written.
struct DeskWatch: ViewModifier {
    let shell: Shell
    let desk: Desk
    let navigator: Navigator
    @Environment(\.scenePhase) private var phase

    private struct Watch: Equatable { let mac: UUID, tab: Navigator.Tab, isLive: Bool, inFront: Bool, isRunning: Bool }

    func body(content: Content) -> some View {
        content
            .task(id: Watch(mac: desk.mac, tab: navigator.tab, isLive: shell.state == .live, inFront: phase == .active, isRunning: navigator.tab == .sprouts && desk.sprouts?.isRunning == true)) {
                guard navigator.tab != .chats else { return }
                await desk.read()
                guard shell.state == .live, phase == .active else { return }
                if navigator.tab == .notes { return await desk.askNotes() }
                while !Task.isCancelled {
                    await desk.askSprouts()
                    try? await Task.sleep(for: .seconds(desk.sprouts?.isRunning == true ? 5 : 30))
                }
            }
            .sheet(item: Binding { desk.editing } set: { if $0 == nil { desk.editing = nil } }) { edit in
                NoteEditor(shell: shell, desk: desk, edit: edit) { navigator.openNote($0) }.presentationSizing(.page)
            }
    }
}
