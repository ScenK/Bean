# Chat terminal pane (renderer side of the per-chat terminal)

`TerminalPane.tsx` is the xterm view of the shell `terminal-tasks.ts` owns (see
[safety-node-pty-terminal-host.md](safety-node-pty-terminal-host.md)). What isn't obvious:

- **Colors go through a canvas.** Theme tokens are `oklch()` and `getComputedStyle` returns them
  verbatim; xterm needs RGB, so `terminalTheme()` resolves each token through a 1×1 canvas. A theme
  flip re-applies via a `data-theme` MutationObserver per pane (hidden chats' panes too).
- **ANSI palette is 16 `--bean-ansi-*` tokens per theme**, each 4.5:1 on `--bean-surface` (the
  pane's only backdrop), guarded by `theme-contrast.test.ts`. Light theme's "white" is a gray and
  dark theme's "black" is a gray on purpose. `minimumContrastRatio: 4.5` covers 256/truecolor.
- **`xterm.css` is copied, not bundled** (`esbuild.config.mjs`), linked only from `chat.html`.
  It paints `.xterm-viewport` `#000` — `shared.css` overrides it to transparent; drop that and a
  black strip shows under the last row.
- **Control+` and the tab shortcuts are one capture-phase listener in `ChatWindow`** (routes to the
  shown chat; skips synced chats, repeats, IME): Cmd+T, Cmd+1…4, Cmd+Shift+[ / ] by `e.code`
  (`tabShortcut`). Cmd+W stays Electron's Close Window; Control+T/W stay readline's. xterm's
  `attachCustomKeyEventHandler` only keeps xterm off them.
- **Fit only at a real size**: never while folded, hidden, or mid-fold animation (`transitionend`
  on `height` settles it); the shell starts on the first unfold with the fitted cols/rows.
- **Links need Cmd.** URLs (`WebLinksAddon`) and OSC 8 (`linkHandler`) go to `terminalOpenLink`;
  absolute and `~/` paths, also after a `key=` / `--flag=` prefix (#780, a `registerLinkProvider` over `chat-links.ts`'s `rootedPaths`) go
  to main's `chatOpenPath`. Relative paths are never linked — the shell's cwd after a `cd` isn't
  tracked. A path wrapped onto the next row isn't joined (accepted).
- **WebGL renderer** (`@xterm/addon-webgl`, loaded after `open`): its `customGlyphs` draws block,
  box and Powerline (U+E0B0–E0BF) glyphs so they join at `lineHeight` 1.2 — the DOM renderer can't.
  No WebGL2 / context loss → DOM. The font list leads with Menlo: canvas resolves neither
  `ui-monospace` nor `SF Mono` to a monospace face. Chromium 156 rejects a leading space in a canvas
  `font` and the addon emits ` normal 12px …`, so `TerminalPane.tsx` trims the `font` setter — without
  it the atlas silently draws 10px sans-serif (spaced-out, proportional text). WebGL also floors the cell to whole device px (Menlo 12px 7.22 → 7), so the pane sets `letterSpacing: 1` once the addon loads and back to 0 on context loss — never in the constructor, or the DOM fallback spreads out. e2e stubs `getContext("webgl2")` → null in
  `launch-app.ts` (Chromium's `--disable-webgl` doesn't take in Electron) so specs keep reading `.xterm-rows`.
- jsdom (unit tests) has no `ResizeObserver` — the pane guards it rather than a test shim.
- **Start folder has no picker.** New tabs start in the agent's project in agent mode and in Scratch in Bean mode (`ChatPanel` passes `""`); the header label only shows it.
- Height is a renderer view pref (`bean.chat.terminalHeight` in localStorage); fold state is never saved.

**Lifecycle (#664).** A live shell (idle or busy) is `hasWork`: a hidden chat holding one stays
mounted, marked in the sidebar by a dim `>_` (not the spinner — a dev server never finishes). An
empty, thread-less chat with a shell can't be kept (no row to come back to), so leaving it goes
through the leave card like an off-the-record chat. "Running" means the tty's foreground process
group isn't the shell's (`foregroundCommands`: `ps -o pid=,tpgid=`, then the groups' argv[0]
basenames, sanitized) — never "the shell has a child", which a prompt's gitstatusd or a `cmd &` job
makes always true. The close
and leave cards ask main fresh at that moment (`terminalRunning`, one command per busy tab); an idle
shell closes silently. Each command counts as a task (#675): one chat's terminals alone are named
("npm and vim", then "npm, vim + 1 more" — `commandList`); mixed with a private chat's work (shared
work is never counted, #1951) or across several chats the card falls back to "Closing stops N tasks in M chats."
Terminal output never enters `items`, so it's never saved to `desktop_chats`; a restored chat gets a
fresh, folded terminal.

**Tabs (#673).** Main keys terminals mount → tab (renderer-made UUID), at most `MAX_TABS` (4) per
chat, the cap checked in the same synchronous section that reserves the slot. Every terminal IPC
call carries the tab; `terminalStop` with no tab (and release) stops the whole mount. One
registry-wide busy poll (two `ps` calls per tick for all shells, skipped while one is in flight,
off when no shell lives) pushes `busy` with the command name on change — never a timer per tab.

**Tab strip (#674).** One xterm per tab, opened into its host the first time the tab is shown (it
needs a real size); hidden tabs keep writing and acking, so a background dev server never stalls on
flow control. Focus moves to a new shell only after `terminalStart` resolves (main drops keys for a
tab it doesn't have yet). Exit code 0 closes the tab; non-zero or a signal keeps it with Restart. A
bare `exit` reuses `$?` — a fresh-HOME zsh (e2e) leaves it at 1, so specs type `exit 0`. Closing
the last tab folds the pane; the next unfold opens a fresh one. `ChatSession` counts live tabs
(`onShells`) — any one keeps a hidden chat mounted. The idle title is the shell's name from the
start result (`shell`), the busy one main's `command`.
