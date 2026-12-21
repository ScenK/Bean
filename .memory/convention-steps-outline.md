# Sprout steps editor = read-first outline (design C)

`StepsEditor.tsx` (the Sprouts editor and the builder brief share it) shows steps as collapsed rows
under a flow strip; one step is open at a time (read view, or the edit panel). Things that aren't
obvious from the code:

- The edit panel **is** the chat composer: its element carries `.bean-chat-input-shell` itself, so
  the surface, border, shadow and focus glow come from that one rule. Don't fork a copy of those
  values; only spacing is overridden (`.bean-chat-input-shell.bean-routines-step-edit`). The
  textarea inside stays bare (no fill, border or rail) — the shell's glow is its focus ring. It is
  **not** `.bean-input` (graphite sets that in mono, so prose would turn mono on Edit) and has no
  `width: 100%` (with the 22px indent it overflowed the box); `contrast.e2e.ts` checks both.
- A step's colour is who runs it, through `--step-c` set inline to a `--bean-group-N` token
  (`--bean-text-dim` for an unpinned delegate); ink is `color-mix(--step-c, --bean-text 35%)`.
  Strip badges use that ink, not `--bean-text-dim`: dim on the 14% tint fails 4.5:1 in graphite
  (`contrast.e2e.ts` scans the outline and the edit panel).
- e2e: controls live only in the edit panel — expand the row (`.bean-routines-step-row`), then
  **Edit**. Collapsed rows show only badges and the first alert (`.bean-routines-step-alert`), so
  "no problems" checks need that class too. `StepFlow` sits behind "▸ Show the diagram" (closed by
  default, reset per sprout because RoutinesPanel keys the editor by sprout).
- Outline/Full persists in `localStorage["bean.routines.stepView"]` via `useListFold` ("true" = Full).
