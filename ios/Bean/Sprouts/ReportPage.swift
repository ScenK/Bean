import SwiftUI

struct ReportPage: View {
    let library: Library
    let report: Report
    let openBean: () -> Void
    @State private var saving = false
    @State private var saved = false

    private var when: String { report.at.date.dayAndClock() }
    /// The sprout's report before this one.
    private var previous: Report? {
        let own = (library.reports.value?.reports ?? []).filter { $0.sprout == report.sprout }
        return own.firstIndex { $0.id == report.id }.flatMap { $0 + 1 < own.count ? own[$0 + 1] : nil }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                PageTitle(report.sprout, under: report.topic.isEmpty ? when : "\(when) · \(report.topic)")
                ReportState(report: report)
                Markdown(report.text)
                if let previous { link(previous).padding(.top, 14) }
            }
            .padding(.horizontal, 20).padding(.bottom, 20)
            .frame(maxWidth: 700, alignment: .leading).frame(maxWidth: .infinity)
        }
        .foregroundStyle(Color.ink).background(Color.surface).scrollDismissesKeyboard(.interactively)
        .safeAreaBar(edge: .bottom) {
            AskBar(shell: library.shell, prompt: "Ask about this report", quoteTitle: "The report “\(report.sprout)” from \(when)", quote: report.text, sent: openBean)
        }
        .navigationTitle(report.sprout).navigationBarTitleDisplayMode(.inline).toolbar(removing: .title)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            Button(saved ? "Saved to notes" : "Save to notes", systemImage: saved ? "checkmark" : "note.text.badge.plus", action: save).disabled(saving || saved).tint(.ink)
            ShareLink(item: report.text, subject: Text(report.sprout), preview: SharePreview(report.sprout)).tint(.ink)
        }
        .sensoryFeedback(.success, trigger: saved)
        .onAppear { library.mark([report.id], read: true) }
    }

    private func link(_ r: Report) -> some View {
        NavigationLink(value: r) {
            HStack(spacing: 12) {
                Image(systemName: "leaf").font(.title3).foregroundStyle(Color.accentInk)
                    .frame(width: 40, height: 40).background(Color.tint, in: .rect(cornerRadius: 12)).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(r.at.date.dayAndClock()).font(.callout.weight(.semibold))
                    Text(r.preview).font(.footnote).foregroundStyle(Color.dim).lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Color.dim).accessibilityHidden(true)
            }
            .padding(.horizontal, 14).padding(.vertical, 12).background(Color.theirs, in: .rect(cornerRadius: 22))
        }
        .buttonStyle(.plain).accessibilityElement(children: .combine).accessibilityHint("The report before this one")
    }

    private func save() {
        saving = true
        Task {
            do {
                _ = try await library.save(title: "\(report.sprout), \(report.at.date.formatted(date: .abbreviated, time: .shortened))", body: report.text)
                saved = true
            } catch { library.failure = error.localizedDescription }
            saving = false
        }
    }
}

/// A report's or note's name at the head of its page. Not the navigation bar's large title: that one never wraps.
struct PageTitle: View {
    let title: String
    let under: String
    init(_ title: String, under: String) { self.title = title; self.under = under }
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.title.bold()).accessibilityAddTraits(.isHeader)
            Text(under).font(.subheadline).foregroundStyle(Color.dim)
        }
    }
}
