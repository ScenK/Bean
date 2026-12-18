# Project gate: a live agent never launches into an unseen project (#1511)

The desktop chat's live destination is explicit state in `ChatSession` (types + pure `projectGate`
in `chat/agent-mode.ts`):

- `ProjectState` — `established { path }` ("" = scratch) or `unset { suggestion? }`. Established only
  by an explicit pick (strip, inline picker, pill, an offer card's Start, Use Scratch) or by host
  admission (`startSession` after `liveStart` succeeds, a confirmed resume, a plan's `started`). A
  refused start, `startDelegate` and `switchMode` never establish or overwrite it — they may only
  *suggest* to an unset chat. A suggestion is never launched into (`projectPathOf` → "").
- Open sessions pin the project separately (`openLives()[0].projectPath`); the gate is `ready`
  whenever one is open.
- `projectsStatus` — `loading | loaded | error` for `listProjects()`, revision-guarded so a stale
  answer never lands. The host's `listProjects` uses core's `loadProjectsStrict` (missing file = `[]`,
  malformed/unreadable = throw); every other caller keeps the forgiving `loadProjects`. Renderer
  panels that only decorate with projects `.catch(() => [])`.
- `SendVerdict` — `onSend` returns `sent | held(gate|blocked)`; `ChatPanel` clears the draft, images,
  PDF and quote only on `sent` (Enter and the Send button alike). `held: gate` opens the inline
  picker in the destination strip's slot; its pick re-runs `submit()`, so the gate, recipients and
  pin are re-checked. `pickerRef` is the synchronous one-confirm guard; editing the draft or
  attachments, a chat switch, Esc or going offline closes it, keeping the draft.
- The strip uses `routeOf` (`mentions.ts`), the same routing the send uses — when #1512 swaps in
  `parseMentions`, change `routeOf` and both follow.

**Home vs task chat (5A):** a task chat restores `established` from its newest live stamp, dropping
to `unset` with "<path> isn't configured anymore — pick another" if that project was removed. Home
restores `unset` with that project as the suggestion, and ending its last open session (End or End
all, in `endSession`) resets Home to `unset` (suggesting the project it just ran in) and clears Use
Scratch.
