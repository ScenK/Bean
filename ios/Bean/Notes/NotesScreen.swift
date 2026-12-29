import SwiftUI

struct NotesScreen: View {
    let shell: Shell
    var body: some View { Text(shell.stateText) }
}
