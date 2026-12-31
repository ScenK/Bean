# The UI follows the core's capabilities (#812)

`renderer/shared/capabilities.ts` `useCapabilities()` reads the handshake on every attach (the last one
kept through a reconnect): `has(cap)`, the core's `platform`, `tz`, `desktopNotify`, the remote `host`,
and (#1531) `support(op)` — `"unknown"` until the status and handshake land, else whether the core runs
the op and this shell can send it — plus `coreBehind`. `textDocuments` / `handoffCheck` (#1740) / `workRows` (#1786) are the same three states for handshake flags; gate `then: check` on
`handoffCheck`, not `boardList`, which older v10 cores also have. Refusal copy: `shared/remote-refusal.ts`. A remote core never `has` a host-bound capability (the
remote adapter refuses them all — a path, pty or Terminal on another machine means nothing here); a
local core is assumed to have them until its handshake answers.

- **Gated:** pty pane + toggle (`pty`); Cmd+click paths/anchors (`pathOpen`; URLs need `pty`'s
  `terminalOpenLink`); Show/Reveal in Finder become Copy path; project Browse… and launch chips;
  Settings' Terminal/Editor rows (`terminalHandoff`); system controls only when `platform === "darwin"`,
  named for the core host. A dropped/inserted local path is refused with a hint; images/PDFs still attach (text files when `caps.textDocuments`).
- **`app: true` in the handshake = the core is a Mac's Bean app (#1977),** not `bean-core`; it is kept on a version refusal too. The shell hides
  the system-control toggle (`platform` is still `darwin`), and About and refusals say to update Bean on that Mac, never `bean-core update` or
  `install.sh`. `useCapabilities().app`; the core refuses the same things itself (`remote.ts`, `chat.ts`), so hiding is only manners.
- **Settings saves a patch** (`ConfigUpdate = Partial<ConfigFields>`, `runtime.apply` merges): only the
  fields the window shows, and the key only once edited — an omitted key is kept. Don't go back to
  sending the whole form; a remote `getConfig` returns `openaiApiKey: ""`.
- No chat (local or remote) gets a terminal skill in `propose_run` — those route to a delegate
  ([safety-chatops-no-propose-run](safety-chatops-no-propose-run.md)).
- Delegate cards on a remote core say where they run and that they stop 30 min after a disconnect.
- New host-bound UI: gate it with `useCapabilities().has(...)` and extend `remote-core.e2e.ts`'s
  capability test.
- Core channels missing from `REMOTE_OPS` reject on a remote core (`<key> isn't available on a remote
  core yet.`). A window refresh that `Promise.all`s one with a remote-able call must `.catch` it, or the
  whole load fails (#876: Skills list vs `skillProposalsList`).
- **A failed read is never an empty answer (#1532).** `shared/core-read.ts`: `useCoreRead(op, read)` =
  `loading | ready | error(message, retry) | unsupported`, read again on every reattach (`useOnAttached`);
  `coreAwayText(status)` is the panel's "Reconnecting to <host>…". Empty copy only on `ready` with zero
  items; unsupported copy (`unsupportedCopy(caps)`) only when `support(op) === "no"` or the core refused
  it; don't cache `[]` for a rejected read (a run's attempts) or judge rows against a catalog that
  didn't load (Sprouts' Needs fixing waits for `listSkills` + `listProjects`). Every write/poll is
  caught; a control for an op the core doesn't run is hidden (`support(op) === "no"`, or `=== "yes"`
  where a wrong offer costs more, e.g. Retry last step). `remote-core.e2e.ts`'s `fakeSsh` refuses ops it
  doesn't run and `mode: "old"` omits `Handshake.ops` — add a new op's new-core and old-core case there.
- **Shell panels (#1533):** gate writes and read-only notices on `support(op)` (never `core.kind === "remote"`):
  `"no"` → the notice, `"unknown"` (cold start) → neither notice nor local-only controls, away
  (`coreAwayText`) → open editors stay mounted with writes disabled. Failed reads render `shared/ReadFailed`
  (reason + Retry). Settings re-reads its config on reattach only while the form is clean and Save sends only
  fields changed since the core's answer. Outside components use `supportNow(op)`. Never cache a failed lookup
  (`note-images.ts` keeps resolved URLs only).

Chat confirm cards (#1540): Note/Skill/Send/RoutineDraft take one tap (`saving`/`sending`, patched into
`itemsRef` at once); a call that dies with the remote adapter's "Lost the connection to …"
(`isConnectionLost`, sent but unanswered) settles `unknown` — "May have gone through — check …", never
offered again, and a restore maps an in-flight card to `unknown` too. Any other rejection was never run, so
the card goes back to `pending`. A card's action runs only on `support(op) === "yes"`: `"no"` disables it with
`unsupportedCopy`, `"unknown"` with "Waiting for the core…" (test fixtures stub `coreStatus` + `handshake`). PlanCard gates Open on `listNotes` and everything else on
`roomPlan`. A dropped PDF's path only reaches the core when `pathOpen`; images always go as bytes (`roomStageImage`).
