# Project gate: a live agent never launches into an unseen project (#1511)

The desktop chat's live destination is explicit state in `ChatSession` (types + pure `projectGate`
in `chat/agent-mode.ts`):

- `ProjectState` — `established { path }` ("" = scratch) or `unset { suggestion? }`. Established only
  by an explicit pick (strip, inline picker, pill, an offer card's Start, Use Scratch) or by host
  admission (an accepted `roomAgentSend`, `startSession` after `liveStart` succeeds, a confirmed resume, a plan's `started`). A
  refused start, `startDelegate` and `switchMode` never establish or overwrite it — they may only
  *suggest* to an unset chat. A suggestion is never launched into (`projectPathOf` → "").
- Open sessions pin the project separately (`openLives()[0].projectPath`); the gate is `ready`
  whenever one is open.
- `projectsStatus` — `loading | loaded | error` for `listProjects()`, revision-guarded so a stale
  answer never lands. The host's `listProjects` uses core's `loadProjectsStrict` (missing file = `[]`,
  malformed/unreadable or an entry without a name/path = throw); every other caller keeps the
  forgiving `loadProjects`. Renderer panels that only decorate with projects `.catch(() => [])`;
  the Projects window shows the load error and refuses saves from that empty snapshot. Every catalog
  refresh in the chat goes through `loadProjectsCatalog` (the revision guard).
- `SendVerdict` — `onSend` returns `sent | held(gate|blocked)`; `ChatPanel` clears the draft, images,
  PDF and quote only on `sent` (Enter and the Send button alike). `held: gate` opens the inline
  picker in the destination strip's slot (focus goes back to the textarea, which owns its keys); its
  pick re-runs `submit()`, so the gate, recipients and pin are re-checked. `pickerRef` is the
  synchronous one-confirm guard. `resizeInput` is the composer's "text changed" hook (every typed
  or programmatic edit calls it): it updates the strip's draft, and a picker opened on other text
  closes at once. A pick is still void — nothing picked or sent, draft kept — when the
  composer text differs from the snapshot the picker opened on (catches drops/refills that fire no
  input event) or `onPickProject`/`onUseScratch` refuse (a session opened meanwhile pins the project).
  Editing attachments, a chat switch, Esc or going offline closes it. Refusals (a disabled agent, a multi-`@`
  pre-flight hint) return `held: blocked`, and the strip names only enabled agents.
- The strip uses `routeOf` (`mentions.ts`), the same routing the send uses (anywhere `parseMentions`
  since #1512; several recipients gate as one launch) — change `routeOf` and both follow.

**The core has the last word (#1945).** `roomAgentSend` and an offer's `roomCard` go through `buildProjectGate` (`room-agent-send.ts`):

- The first launch in a chat reserves its project as the session registers (`live-tasks` `start`), before any await; there is no second
  reservation to release. Another project is refused with "Already working in <project>. Send again to use it there, or end its agents to
  switch." (`code: "project"`), also when the agent asked for is open already (it may be another window's) and on Retry; the window keeps
  the draft, quote and images. A project that isn't configured, or whose folder is gone, is refused before the chat is made. Sends to one chat run one after the other.
- The pin lasts while a session runs or starts, or a plan is active (`pinOf`); `RoomMeta.project` shows it. Home then has no project
  again (`projectIn`), and the window goes back to `unset` with it as the suggestion.
- The window's own gate stays: it is what opens the picker. Models and efforts are remembered (`persistPicks`) only once a fresh start was accepted.

**Home vs task chat (5A):** a task chat restores `established` from its newest live stamp, dropping
to `unset` with "<path> isn't configured anymore — pick another" if that project was removed. Home
restores `unset` with that project as the suggestion, and ending its last open session (End or End
all, in `endSession`) resets Home to `unset` (suggesting the project it just ran in) and clears Use
Scratch.
