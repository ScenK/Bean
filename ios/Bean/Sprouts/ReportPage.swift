import BeanLink
import SwiftUI

/// One sprout: how it stands, and what its runs had to tell.
struct ReportPage: View {
    let shell: Shell
    let mac: Mac
    let navigator: Navigator
    let desk: Desk
    let name: String
    @State private var folds = Folds()
    @State private var isBusy = false
    @State private var problem: String?
    /// By run.
    @State private var attempts: [String: [StepAttempt]] = [:]
    @State private var unread: [String: String] = [:]

    private var isLive: Bool { shell.state == .live }

    var body: some View {
        let reports = desk.sprouts?.reports(of: name) ?? [], shown = desk.sprouts?.shown(of: name, picked: navigator.report)
        VStack(spacing: 0) {
            Offline(shell: shell, mac: mac)
            Page {
                if let sprouts = desk.sprouts, let one = sprouts[name] {
                    about(one, in: sprouts)
                    if let shown { report(shown) } else { Text("It has nothing to tell yet.").foregroundStyle(Color.dim) }
                    let others = reports.filter { $0.id != shown?.id }
                    if !others.isEmpty {
                        Text("Other reports").font(.footnote.bold()).foregroundStyle(Color.dim).accessibilityAddTraits(.isHeader)
                        ForEach(others) { other in
                            Button { navigator.read(other.id) } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: line(other)).font(.footnote).foregroundStyle(other.isProblem ? Color.problem : .dim)
                                    Text(verbatim: Markdown.of(other.run.digest).preview).lineLimit(2)
                                }
                                .multilineTextAlignment(.leading).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
                            }
                            .buttonStyle(.plain).accessibilityIdentifier("other-report")
                        }
                    }
                } else if desk.sprouts != nil { Text("This sprout isn't there any more.") } else if isLive { Text("Getting the sprouts…") } else { Text("Connect to \(mac.name) to see its sprouts.") }
            }
        }
        .foregroundStyle(Color.ink)
        .modifier(Links(mac: mac.name))
        // The one that is read stays when a newer one comes.
        .onChange(of: reports.first?.id, initial: true) { if navigator.report == nil { navigator.read(reports.first?.id) } }
    }

    private func line(_ report: Sprouts.Report) -> String { [report.status, report.date?.formatted(date: .abbreviated, time: .shortened)].compactMap { $0 }.joined(separator: " · ") }

    @ViewBuilder private func about(_ one: Sprout, in sprouts: Sprouts) -> some View {
        let state = sprouts.states[name]
        Text(verbatim: name).font(.title2.bold()).accessibilityAddTraits(.isHeader).accessibilityIdentifier("sprout-name")
        if let words = one.description, !words.isEmpty { Text(verbatim: words) }
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            SproutDot(dot: sprouts.dot(one))
            Text(verbatim: sprouts.status(one) + (state?.queue.map { $0.pending > 0 ? " · \($0.pending) waiting" : "" } ?? "")).accessibilityIdentifier("sprout-status")
        }
        .font(.footnote)
        ForEach(sprouts.problems(of: name), id: \.self) { Text(verbatim: $0).font(.footnote).foregroundStyle(Color.problem) }
        if state?.running == true {
            LinkButton(title: "Stop") { act { try await desk.stop(name) } }.disabled(!isLive || isBusy).accessibilityIdentifier("stop-sprout")
        } else {
            LinkButton(title: "Run now") {
                act {
                    try await desk.run(name)
                    navigator.read(nil) // the next that comes is the one to see
                }
            }
            .disabled(!isLive || isBusy).accessibilityIdentifier("run-sprout")
        }
        if let problem { Text(verbatim: problem).font(.footnote).foregroundStyle(Color.problem).accessibilityIdentifier("sprout-problem") }
    }

    @ViewBuilder private func report(_ report: Sprouts.Report) -> some View {
        Divider()
        Text(verbatim: line(report)).font(.footnote.bold()).foregroundStyle(report.isProblem ? Color.problem : .dim).accessibilityIdentifier("report-line")
        MarkdownText(report.run.digest)
        LinkButton(title: "Discuss") { discuss(report) }.disabled(!isLive || report.run.digest.isEmpty).accessibilityIdentifier("discuss")
        if let run = report.run.id {
            Fold(title: "What it did", key: run, folds: folds) {
                Group {
                    if let tried = attempts[run] {
                        if tried.isEmpty { Text("Nothing was kept of it.") }
                        ForEach(Array(tried.enumerated()), id: \.offset) { _, one in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(verbatim: Self.title(one)).font(.footnote.bold()).foregroundStyle(one.ok ? Color.ink : .problem)
                                Text(verbatim: one.output + (one.truncated == true ? "\n…" : "")).font(.footnote.monospaced()).textSelection(.enabled)
                            }
                        }
                    } else if let why = unread[run] { Text(verbatim: why).foregroundStyle(Color.problem) } else { Text("Getting it…") }
                }
                .font(.footnote)
                .task(id: isLive) {
                    guard attempts[run] == nil else { return }
                    do { (attempts[run], unread[run]) = (try await desk.attempts(of: run), nil) } catch { if !Task.isCancelled { unread[run] = shell.words(error) } }
                }
            }
            .id(run)
        }
    }

    static func title(_ one: StepAttempt) -> String {
        ["Step \(one.stepIndex + 1)", one.round > 1 ? "round \(one.round)" : nil, one.cli ?? one.kind, one.verdict, one.ok ? nil : "failed"].compactMap { $0 }.joined(separator: " · ")
    }

    private func act(_ what: @escaping () async throws -> Void) {
        (isBusy, problem) = (true, nil)
        Task {
            defer { isBusy = false }
            do { try await what() } catch { problem = shell.words(error) }
        }
    }

    private func discuss(_ report: Sprouts.Report) {
        problem = nil
        do {
            let talk = try navigator.startChat(in: shell), file = (data: Data(report.run.digest.utf8), filename: report.file(of: name))
            Task { do { try await shell.pin(file, for: talk) } catch { talk.problem = shell.words(error) } }
        } catch { problem = shell.words(error) }
    }
}
