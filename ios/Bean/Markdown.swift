import SwiftUI

/// A message, report or note as native text. Untrusted: no image is ever fetched.
struct Markdown: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text((try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text))
            .textSelection(.enabled)
    }
}
