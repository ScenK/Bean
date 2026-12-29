import SwiftUI

struct ChatScreen: View {
    let shell: Shell
    var body: some View { Text(shell.stateText) }
}
