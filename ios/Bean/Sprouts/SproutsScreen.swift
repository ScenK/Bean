import SwiftUI

struct SproutsScreen: View {
    let shell: Shell
    var body: some View { Text(shell.stateText) }
}
