# The iOS app's page is an engine nobody sees

SwiftUI draws the iOS app; the desktop's chat page runs hidden in a WKWebView and holds the connection
and all chat logic. `mobile-swaps.mjs` replaces `ChatPanel`, `ChatSidebar` and `SyncedChat` with
`packages/app/src/mobile/` versions that post their props to Swift and take its calls (`wire.ts`,
mirrored by `ios/Bean/Wire.swift`; change both).

- So a new `ChatItem` kind, card state or `ChatPanel` prop needs its mobile half in `rows.ts` /
  `ChatPanel.tsx`; the type checker only catches a missing kind, not a missing button.
- The page never draws a frame: no `requestAnimationFrame`, `confirm`, focus or layout on a path the
  phone uses. Coalesce with a timer.
- `src/mobile/electron.ts` stands in for Electron: a new `ipcRenderer` method used in `preload.ts` must be
  added there. A missing one only fails at runtime (`removeListener` did, breaking the page).
