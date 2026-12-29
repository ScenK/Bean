import SwiftUI

/// A line about the chat rather than in it: "Remembered…", a failed turn, with its buttons.
struct StatusRow: View {
    let model: ChatModel
    let row: Row
    @State private var open = false

    var body: some View {
        VStack(spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if let icon { Image(systemName: icon).font(.footnote).accessibilityHidden(true) }
                Text(row.text ?? "").multilineTextAlignment(.center)
                if hasDetails {
                    Image(systemName: "chevron.down").font(.caption2.bold()).rotationEffect(.degrees(open ? 180 : 0)).accessibilityHidden(true)
                }
            }
            .foregroundStyle(row.tone == "error" ? Color.problem : .dim)
            .contentShape(.rect.inset(by: -10))
            .onTapGesture { if hasDetails { withAnimation(.spring(duration: 0.3)) { open.toggle() } } }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(hasDetails ? .isButton : [])
            .accessibilityHint(hasDetails ? open ? "Hides the details" : "Shows the details" : "")
            if open, let details = row.details {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(details.enumerated()), id: \.offset) { Text($1).frame(maxWidth: .infinity, alignment: .leading) }
                }
                .foregroundStyle(Color.dim).padding(12)
                .background(Color.theirs, in: .rect(cornerRadius: 16, style: .continuous))
            }
            if let actions = row.actions, !actions.isEmpty {
                HStack(spacing: 8) {
                    ForEach(actions) { action in
                        ActionButton(action: action, compact: true) { model.shell.tellPage("rowAction", ["row": row.id, "action": action.id]) }
                    }
                }
            }
        }
        .font(.footnote)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 20)
    }

    private var hasDetails: Bool { row.details?.isEmpty == false }
    private var icon: String? {
        switch row.tone {
        case "error": "exclamationmark.triangle"
        case "done": "checkmark"
        default: nil
        }
    }
}

/// One of the page's actions: says why it can't be tapped, and asks before a destructive one.
struct ActionButton: View {
    let action: Action
    var compact = false
    let run: () -> Void
    @State private var asking = false

    var body: some View {
        let button = Button(action.label) { if action.style == "danger" { asking = true } else { run() } }
            .disabled(action.blocked != nil)
            .accessibilityHint(action.blocked ?? "")
            .confirmationDialog("\(action.label)?", isPresented: $asking) {
                Button(action.label, role: .destructive, action: run)
            }
        if compact { button.buttonStyle(PillButton(primary: action.style == "primary")) } else {
            VStack(spacing: 6) {
                Group {
                    if action.style == "primary" { button.buttonStyle(.glassProminent).tint(.accentFill).foregroundStyle(Color.onAccent) } else {
                        button.buttonStyle(.glass).foregroundStyle(action.style == "danger" ? Color.problem : .ink)
                    }
                }
                .font(.body.weight(.semibold)).controlSize(.extraLarge).buttonSizing(.flexible)
                if let why = action.blocked { Text(why).font(.footnote).foregroundStyle(Color.dim).multilineTextAlignment(.center) }
            }
        }
    }
}
