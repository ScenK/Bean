import BeanLink
import SwiftUI

/// The words of a note's, a skill's or a background agent's card, to change. Closing it keeps them, on the card.
struct CardSheet: View {
    let acts: CardActs
    let id: String
    let done: () -> Void

    var body: some View {
        let card = acts.card(id)
        NavigationStack {
            Page {
                if let card, card.isPending {
                    switch card.edit {
                    case .note(let title, let body):
                        field("Title", title) { acts.type(.note(title: $0, body: body), into: id) }
                        field("Text", body) { acts.type(.note(title: title, body: $0), into: id) }
                    case .skill(let name, let body):
                        field("Name", name) { acts.type(.skill(name: $0, body: body), into: id) }
                        if let problem = Card.nameProblem(name) { Text(verbatim: problem).font(.footnote).foregroundStyle(Color.problem) }
                        field("Text", body) { acts.type(.skill(name: name, body: $0), into: id) }
                    case .delegate(let prompt, let path, let cli, let model, let effort):
                        field("Prompt", prompt) { acts.type(.delegate(prompt: $0, projectPath: path, cli: cli, model: model, effort: effort), into: id) }
                    default: EmptyView()
                    }
                    if let blocked = acts.blocked { Text(verbatim: blocked).font(.footnote).foregroundStyle(Color.dim) }
                } else if let card {
                    CardAnswer(card: card, acts: acts)
                    if let mine = card.lost { Text(verbatim: mine).textSelection(.enabled) }
                } else { Text("This card isn't here any more.") }
            }
            .foregroundStyle(Color.ink)
            .background(Color.ground)
            .navigationTitle(card?.kind == .skill ? "Skill" : card?.kind == .delegate ? "Prompt" : "Note")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close, action: done) } }
        }
        .tint(.accentInk)
        .onChange(of: card?.isPending) { if card?.isPending == false { acts.lose(id) } }
        .onDisappear { acts.keep(id) }
    }

    private func field(_ name: String, _ text: String, _ typed: @escaping (String) -> Void) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(name).font(.footnote).foregroundStyle(Color.dim).accessibilityHidden(true)
            TextField(name, text: Binding { text } set: { if $0 != text { typed($0) } }, axis: .vertical)
                .padding(12).frame(minHeight: 44).background(Color.cell, in: .rect(cornerRadius: 12))
                .accessibilityLabel(name).accessibilityIdentifier("card-\(name.lowercased())")
        }
    }
}
