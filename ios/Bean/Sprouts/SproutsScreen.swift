import SwiftUI

/// Every sprout's reports by day, filed under the channel each sprout posts to.
struct SproutsScreen: View {
    let library: Library
    let openBean: () -> Void
    @State private var path: [Report] = []
    @State private var picked: String?
    @State private var query = ""
    @State private var searching = false
    @State private var unfolded: Set<String> = []

    /// A sprout's reports of one day: the newest, and the ones it replaced.
    private struct Entry: Identifiable { var id: String; var newest: Report; var earlier: [Report] }
    private struct Day: Identifiable { var id: Date; var entries: [Entry] }

    private var topics: [String] { library.reports.value?.topics ?? [] }
    /// The picked topic, while it still exists.
    private var topic: String? { picked.flatMap { topics.contains($0) ? $0 : nil } }
    private var unread: [Report] { library.unread.filter { topic == nil || $0.topic == topic } }

    private var days: [Day] {
        let all = (library.reports.value?.reports ?? []).filter {
            (topic == nil || $0.topic == topic)
                && (query.isEmpty || $0.sprout.localizedStandardContains(query) || $0.text.localizedStandardContains(query))
        }
        var days: [Day] = []
        for r in all {
            let day = Calendar.current.startOfDay(for: r.at.date)
            if days.last?.id != day { days.append(Day(id: day, entries: [])) }
            // A search shows every match by itself.
            if query.isEmpty, let i = days[days.count - 1].entries.firstIndex(where: { $0.newest.sprout == r.sprout }) {
                days[days.count - 1].entries[i].earlier.append(r)
            } else {
                days[days.count - 1].entries.append(Entry(id: query.isEmpty ? "\(day.timeIntervalSince1970) \(r.sprout)" : r.id, newest: r, earlier: []))
            }
        }
        return days
    }

    var body: some View {
        NavigationStack(path: $path) {
            let days = days
            List {
                if !topics.isEmpty { chips }
                if library.reports.value != nil { StaleHint(text: library.hint(library.reports.at, library.reports.problem)) }
                ForEach(days) { day in
                    ForEach(day.entries) { entry in
                        Section { card(entry) } header: {
                            if entry.id == day.entries.first?.id { ListHeader(day.id.day) }
                        }
                    }
                }
            }
            .listStyle(.insetGrouped).listSectionSpacing(12).contentMargins(.top, 4, for: .scrollContent)
            .scrollContentBackground(.hidden).background(Color.ground)
            .overlay { if days.isEmpty { empty } }
            .refreshable { await library.loadReports() }
            .navigationTitle("Sprouts").toolbarTitleDisplayMode(.inlineLarge)
            .navigationDestination(for: Report.self) { ReportPage(library: library, report: $0, openBean: openBean) }
            .toolbar {
                if !unread.isEmpty {
                    Menu("More", systemImage: "ellipsis") {
                        Button(topic.map { "Mark \($0) as read" } ?? "Mark all as read", systemImage: "checkmark.circle") {
                            withAnimation { library.mark(unread.map(\.id), read: true) }
                        }
                    }
                    .tint(.ink)
                }
                Button("Search reports", systemImage: "magnifyingglass") { searching = true }.tint(.ink)
            }
            .onAppear { if library.attached { Task { await library.loadReports() } } }
            .onChange(of: library.shell.wantedReport, initial: true) { openWanted() }
            .onChange(of: library.reports.at) { openWanted() }
            .modifier(SearchOnDemand(text: $query, on: $searching))
            .onChange(of: searching) { if !searching { query = "" } }
        }
    }

    /// The report of a tapped notification, as soon as the list has it.
    private func openWanted() {
        guard let id = library.shell.wantedReport, let report = library.reports.value?.reports.first(where: { $0.id == id }) else { return }
        library.shell.wantedReport = nil
        path = [report]
    }

    private var chips: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                chip("All", nil)
                ForEach(topics, id: \.self) { chip($0, $0) }
            }
        }
        .scrollIndicators(.hidden).scrollClipDisabled()
        .accessibilityElement(children: .contain).accessibilityLabel("Topics")
        .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
    }

    private func chip(_ name: String, _ value: String?) -> some View {
        let on = topic == value
        let count = value == nil ? 0 : library.unread.count { $0.topic == value }
        return Button { withAnimation { picked = value } } label: {
            HStack(spacing: 6) {
                Text(name)
                if count > 0 { Text(count, format: .number).font(.footnote.weight(.semibold)).foregroundStyle(on ? Color.onAccent : .accentInk) }
            }
            .font(.subheadline.weight(.semibold)).foregroundStyle(on ? Color.onAccent : .ink)
            .padding(.horizontal, 15).padding(.vertical, 9)
            .background(on ? Color.accentFill : .cell, in: .capsule)
            .contentShape(.rect.inset(by: -4))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(count > 0 ? "\(name), \(count) new" : name).accessibilityAddTraits(on ? .isSelected : [])
    }

    @ViewBuilder private func card(_ entry: Entry) -> some View {
        row(entry.newest, group: [entry.newest] + entry.earlier) { ReportCard(report: entry.newest, unread: !library.read.contains(entry.newest.id)) }
        if !entry.earlier.isEmpty {
            let open = unfolded.contains(entry.id)
            let new = entry.earlier.count { !library.read.contains($0.id) }
            Button { withAnimation { unfolded.formSymmetricDifference([entry.id]) } } label: {
                HStack {
                    Text((entry.earlier.count == 1 ? "1 earlier report" : "\(entry.earlier.count) earlier reports") + (new > 0 ? " · \(new) new" : ""))
                    Spacer()
                    Image(systemName: "chevron.down").rotationEffect(.degrees(open ? 180 : 0)).accessibilityHidden(true)
                }
                .font(.footnote.weight(.semibold)).foregroundStyle(Color.accentInk)
            }
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            .listRowBackground(Color.cell).listRowSeparator(.hidden, edges: .top)
            if open {
                ForEach(entry.earlier) { r in
                    row(r, group: [r]) { ReportCard(report: r, unread: !library.read.contains(r.id), earlier: true) }
                }
            }
        }
    }

    private func row(_ report: Report, group: [Report], @ViewBuilder label: () -> some View) -> some View {
        let new = group.contains { !library.read.contains($0.id) }
        return NavigationLink(value: report, label: label)
            .navigationLinkIndicatorVisibility(.hidden)
            .listRowBackground(Color.cell)
            .swipeActions(edge: .leading) {
                Button(new ? "Mark read" : "Mark unread", systemImage: new ? "envelope.open" : "envelope.badge") {
                    withAnimation { library.mark(new ? group.map(\.id) : [report.id], read: new) }
                }
                .tint(.accentInk)
            }
    }

    @ViewBuilder private var empty: some View {
        if !query.isEmpty { ContentUnavailableView.search(text: query) } else if library.reports.value != nil {
            ContentUnavailableView("No reports yet", systemImage: "leaf", description: Text("When a sprout finds something, its report lands here."))
        } else if let hint = library.hint(nil, library.reports.problem) {
            ContentUnavailableView(hint, systemImage: "wifi.slash", description: Text(library.reports.problem ?? "Your sprouts' reports show up once your Mac answers."))
        } else { ProgressView() }
    }
}

/// The search field only while searching: a drawer that is merely collapsed shows itself on some launches.
private struct SearchOnDemand: ViewModifier {
    @Binding var text: String
    @Binding var on: Bool
    func body(content: Content) -> some View {
        if on {
            content.searchable(text: $text, isPresented: $on, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search reports")
        } else { content }
    }
}

struct ListHeader: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View { Text(text).font(.subheadline.weight(.semibold)).foregroundStyle(Color.dim).textCase(nil) }
}

private struct ReportCard: View {
    let report: Report
    let unread: Bool
    /// Under its sprout's newest one: only what differs.
    var earlier = false
    @Environment(\.dynamicTypeSize) private var size
    @ScaledMetric(relativeTo: .callout) private var dot = 9.0

    var body: some View {
        let time = report.at.date.clock
        let meta = Text(earlier || report.topic.isEmpty ? time : "\(report.topic) · \(time)").font(.footnote).foregroundStyle(Color.dim)
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if unread { Circle().fill(Color.accentFill).frame(width: dot, height: dot).accessibilityLabel("New") }
                if earlier { meta } else {
                    Text(report.sprout).font(.callout.weight(.semibold)).foregroundStyle(Color.ink)
                    Spacer(minLength: 0)
                    if !size.isAccessibilitySize { meta.layoutPriority(1) }
                }
            }
            if !earlier, size.isAccessibilitySize { meta }
            ReportState(report: report)
            if !report.preview.isEmpty { Text(report.preview).font(.subheadline).foregroundStyle(Color.ink).lineLimit(earlier ? 2 : 3) }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

struct ReportState: View {
    let report: Report
    var body: some View {
        if report.status != "ok" {
            Text(report.status == "failed" ? "Failed" : "Needs a look").font(.footnote.weight(.semibold)).foregroundStyle(Color.problem)
        }
    }
}
