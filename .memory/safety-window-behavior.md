# safety: renderer window behavior — reuse, sizing, drag, lifecycle

The Electron windowing has several non-obvious behaviors. Don't "fix" them away.

**The avatar window never navigates.** Unlike the old avatar+intake single-window model,
`avatar.html` is loaded once and stays loaded for the app's lifetime — except that the tray's
**Bring Bean Back** reloads that same page (see "Bring Bean Back reloads" below). Double-click on the bean opens chat
like the Chat tile; component opens call `window.bean.openComponent(kind,
droppedUrl?)` (IPC), which opens or focuses one of the separate singleton component
`BrowserWindow`s — it does not `location.href` the avatar window anywhere. There is no more
single "dashboard" window (retired in SP8).

**The avatar must stay no-drag where you click — and no-drag must be set on the element with
real geometry, not an ancestor.** The avatar window body is a `-webkit-app-region: drag` region
so you can move the pet around (also true while it's temporarily grown to show the bubble
menu). macOS treats a drag region as an OS window-move handle and **swallows mouse events**, so
any clickable element inside it must be `-webkit-app-region: no-drag` or its click/dblclick/drop
listeners never fire. This broke before for `#bean`, and bit the bubble menu twice during SP8:
first, the buttons had no `no-drag` at all (caught in task review, fixed by adding it to
`#bean-menu`, the buttons' zero-size (`width:0;height:0`) wrapper); that fix passed code review
but **still didn't work in real testing** — the buttons stayed unclickable until `no-drag` was
set directly on `.bean-bubble-btn` itself (each a real 68×68 `position:absolute` box). Don't
trust CSS-inheritance reasoning here: set `-webkit-app-region: no-drag` on the actual element
with the clickable box, not on an ancestor wrapper, however confident the cascade argument
seems — verify empirically (a code review alone missed this).

**In component windows, no-drag goes only on what can sit over the 32px drag strip.** Chromium
subtracts every no-drag box from the drag region, including ones scrolled out of sight behind the
strip (`overflow` and `contain: paint` don't clip them). A blanket `button, a { no-drag }` made a long
Home chat's window undraggable. New control or overlay over the strip → add it to the one rule in
`shared.css` (`drag-strip.test.ts`). Playwright clicks bypass drag regions, so only a native click shows this.

**Component windows do not respawn on close.** Like the old dashboard window, closing any
component window just clears its entry from `main.ts`'s `componentWindows` map; a later
`openComponent(kind)` call creates a fresh one. There is intentionally no auto-respawn.

**Cmd+W tucks a busy chat window (#1439) — hide, never minimize.** Main holds every chat close
and asks the renderer with `{ mode, requestId }` (`chat-close.ts`): `tuck` (Cmd+W / red button) →
the renderer calls `hideChat` when any chat `shouldTuck()` — only what closing would lose (#1951): terminals (starting ones too),
unsent drafts incl. synced ones, sends the core hasn't accepted, a confirming or edited card, an off-the-record chat with
content; never the core's shared turns, agents, plans or delegates — else saves, re-checks
and `allowChatClose`; `review` (core switch, remote quit) → `showChatForReview` + the Keep/Stop card
only for busy `tasks()` (the shell's own: terminals, private chats' work); `quit` (local quit) → close, no card. `win.hide()` leaves no Dock tile or
Mission Control entry — minimizing would. Tucked-ness is an explicit flag set by `hideChat`, never
`!isVisible()` (component windows are created `show: false` while loading). Only the newest
request id from the chat's own webContents is answered; any re-summon (`openComponent("chat")` and
everything routed through it) cancels a pending tuck. Close-time memory is sent only after the
renderer's `claimChatClose` succeeds — that commits the close (no re-summon or newer request can keep
the window open), because the host treats a remembered mount as closed for good. A reload during a
review calls the waiting switch/quit off. The avatar's Chat tile / double-click restore
a tucked window as-is (no Home switch); the Home bubble still goes to Home. After a real close they
(and the shortcut) go back to the chat shown last (`bean.chat.last`) if its row is `working`/`live`/`awaiting`, else Home
(`pendingHome: "default"`, #1951). Chat leaves
`componentWindows` only when its close passes through or on `closed` (`trackComponentWindow` skips
`once("close")` for chat). A chat `render-process-gone` (not `clean-exit`, not quitting) never counts as
Stop/Switch consent: the waiting switch is kept, the window destroyed (its `closed` cleanup stops
its terminals and off-the-record chats; saved chats' work goes on, #1951) and a sticky `chat:crashed` bubble posted. Covered by `chat-close.test.ts` and
`terminal-pane.e2e.ts` (a core switch to a spare `cores.json` entry, relaunch stubbed, is the
e2e's reviewed close).

**Leaving a busy local core is always reviewed, chat window or not (#1950, `core-switch.ts`).** With no
chat window, main opens one *hidden* and stores the review; the page claims it on mount
(`claimPendingReview`) and only then is the close requested — a request sent earlier is called off by
the window's own first `did-navigate`. The window is shown by its card, never empty. No claim in 10 s, a
crash or a close = `kept`, never consent. One switch at a time (a second shares the outcome); one that
meets an already-claimed tuck waits for that window to go, then looks again. The request's `host.items`
(`coreUpdate.busy()`) already count the chats' agents, plans, delegates and turns, so the renderer adds
only terminals. Before anything stops, `chatCloseStopping` / `claimChatClose` ask main, which re-reviews
newly arrived work (by `BusyItem.ids`, never by name: a sprout's next run has the same one) and saves `cores.json` (put back if the switch is then called off). Local Cmd+Q
stays card-free. Covered by `chat-close.test.ts`.

**Cmd+W hides the avatar, it does not destroy it.** The avatar's `close` event is
intercepted in `main.ts` (`e.preventDefault(); avatar.hide()`) unless `quitting` is set, so
avatar.html stays loaded for the app's lifetime (see above) and the window keeps its bounds.
Re-summon a hidden bean by **clicking the tray icon** (`tray.on("click")` shows it when
hidden, else pops the menu). Don't revert this to a plain destroy: destroying it made
`openComponent`'s `avatar.getBounds()` throw `Object has been destroyed` when a tray menu item
(Settings/Persona/About) was clicked afterward, and left no way to get the pet back. A
belt-and-suspenders `avatar.isDestroyed()` guard also wraps that `getBounds()` call.

**Closing the avatar does not quit the app** on any OS: `window-all-closed` has a deliberately empty
listener (without one Electron quits off macOS), so the tray's Exit is the only quit. Intentional (#813).

**Theme state lives in `main.ts`, not per-window.** `getCurrentTheme`/`setCurrentTheme`
are closures over a single `currentTheme` variable in `main.ts`; every window's theme
follows the same `bean:theme-changed` broadcast. Don't give a window its own local theme
state — it'll drift from the others.

**The avatar now has a third grown size, for the drag-to-skill-bloom interaction.**
`AvatarMode` (`channels.ts`) is `"normal" | "hover" | "menu" | "drag"`; `avatar-menu.ts`'s
`nextAvatarBounds`/`avatarSizeForMode` generalize what used to be a menu-only boolean. The
same no-drag lesson above applies here too: the bloom's actual drop target
(`#bean-drag-bloom`) is one real, window-sized, no-drag element — the individual petals are
purely visual (`pointer-events: none`) and hit-tested by math, not by being separate DOM drop
targets, because a fragmented/zero-size target is exactly what broke the bubble menu buttons
before.

**No Plan window (#1179).** Skill tiles and the Skills panel open a task chat with a `/skill:`
prefill (#1178); the separate Plan popup, its `planDrop`/`proposeRun` channels and its store are
deleted. Don't bring back a second confirm window — the chat's cards are the one confirm surface.

**Avatar visibility and edge placement (2026-09):** `avatar-window.ts` owns mode, original idle
anchor, cursor polling, native movement, and display recovery. Main loads the renderer only
after IPC registration (see project-e2e-ipc-ready-race.md). `dragBloomLayout` opens tile lists
above the capsule near the bottom edge and limits panel size to the work area. Scroll viewports
keep every skill reachable; drop hit-testing must include `scrollTop` and reject positions
outside the viewport. The capsule can shift inward at an edge so its text stays visible;
collapse returns to the original idle anchor, clamped to an available display.

All moves, including OS drag-region moves, update the anchor by the **applied** bounds delta.
The window is confined to one display's work area (no straddling). Display changes reset only
invalid bounds and never unhide a Cmd+W-hidden bean. Ordinary activation preserves placement;
the tray's explicit **Bring Bean Back** action resets onto the cursor's display. Reset must
clear renderer collapse/drag state before sending the new idle layout, including invalidating
pending asynchronous skill-list preparation. Keep the regression tests in avatar-window.test.ts
and avatar-visibility.e2e.ts.

**Every component window remembers its size (per kind), not its position.** `windows.ts` reads
`userData/<kind>-size.json` synchronously (`window-size-store.ts`; chat's is `chat-size.json`)
before building the `BrowserWindow`, clamps it to the kind's minimum (chat 440×520, others
320×240) and the anchor display's work area, then `nearAnchor` places it; the size is written
synchronously on `close`. First-open defaults: Skills/Projects/Notes/Sprouts/Dashboard share
1200×780. Don't move this to renderer `localStorage` — the window exists before any renderer
does, so a renderer-held size makes it visibly jump. Guarded by `window-size-store.test.ts` and
the chat-size spec in `component-windows.e2e.ts`.

**Bring Bean Back reloads the avatar page (#757).** A crashed/blank avatar renderer still
reports a URL and `isVisible() === true`, so moving + showing it does nothing — only
`webContents.reload()` repaints. `bringBack` resets main-side state (mode `normal`, status
height 0, cursor-display spot), reloads with `did-finish-load` / `did-fail-load` (main frame) /
`render-process-gone` / 10 s timeout listeners, then replays `taskStatus.list()`. While
`reloading`, the move/mode/status-height IPC is ignored (the old document still passes the
sender check) and main skips task-status pushes. Failure → a `Notification` (never a dialog: a parentless
`showMessageBox` is app-modal on macOS and freezes main — safety-no-parentless-modal-in-main.md). The Space hop is
`setVisibleOnAllWorkspaces(true→false)` with `skipTransformProcessType: true` on **both** calls —
without it Electron flips the activation policy (the tray-parking trigger in
safety-tray-tahoe-placement.md). `reveal()` (tray click on a hidden bean, second launch, Dock)
does not reload. Evidence lines go to `~/.bean/logs/avatar.log` (allowlisted fields only; never
URLs/paths/task text). Known gap: the avatar can't be shown over a fullscreen app. No automatic
recovery — keep it click-only.

**Idle and hover share one window; hover is gated by distance.** Without bubbles, idle uses hover's
300×120 `dragBloomLayout` strip (bean right-inset), so hover ↔ idle never resizes, and `dragBloomLayout`
and `statusLayout` share the same 44px top/right margins (`AVATAR_TOP_MARGIN`/`AVATAR_RIGHT_MARGIN`)
with `place()` skipping unchanged `setBounds` calls. On macOS a resize that moves the window's origin
shows the stale frame for a beat, which flicked the bean sideways (and vertically across status ↔ menu
before the margins matched; waiting for the renderer's `resize` before re-pinning did not help). Since
the window is wider than the proximity zone, the renderer enters hover only within the 120px square around
the bean and never over the bubble stack. Cost: the transparent strip left of the bean blocks clicks behind it.
The expanded capsule stays 176px (the user rejected widening it: too much empty space on the left),
so its hints must fit ~100px of monospace text ("drop anything...", not "drop anything here"). The 216px
tile column is right-aligned to the capsule via `--bean-box-right` (`drag-bloom.css`).
Tiles opened above the bean hug its end of the list (`.bean-tiles-above .bean-tile-stack { margin-top: auto }`),
so drop hit-testing measures from the stack's own rect, not the scroll list's. The capsule text is
`flex: 1` so a hint swap ("drop to chat") never shifts its left edge.

**Closed quick-action menu tiles stay in the DOM at `z-index: 10` (`opacity: 0`) for their slide-out
transition.** Never put bare `pointer-events: auto` on `button.bean-petal--menu`: a child's
`pointer-events: auto` overrides `.bean-menu`'s `pointer-events: none`, letting invisible closed
tiles (starting with Chat) sit directly over a below-bean status bubble's text/progress bar and
steal its clicks. Keep `pointer-events: auto` scoped to `.bean-menu--open button.bean-petal--menu`,
keep `menu.inert = true` whenever closed, and guard the menu click handler and open-class `rAF`s on
`mode === "menu"`.

**Open chat from anywhere (#1733)** — the system-wide shortcut and the menu bar's Open Chat are one function,
`openChat` in `main.ts`: an existing chat window comes back as it was left (never a jump to Home), no window opens
Home, no core opens Add a core. It calls `app.focus({ steal: true })` on macOS so chat comes over another active
app. Only an already-open window gets the `chatFocusComposer` push (`focus-composer.ts` skips
dialogs, the terminal, find and read-only chats); a new one focuses its composer on mount. The registration
(`chat-shortcut-registration.ts`) is synchronous on purpose so changes can't interleave, and lets go while Settings
records — `main.ts` takes it back when that window closes, reloads or dies. A successful `register` doesn't prove no
other app uses the key (macOS), so never promise conflict detection. Tests fake `globalShortcut.register` so a run
never takes a key from the machine.
