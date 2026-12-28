# Sprout page = header + tabs + save bar (each tab its own file)

The Sprouts editor (`RoutinesPanel.tsx`) owns all state and handlers; each tab body is its own
file that only renders props (`HistoryTab.tsx` also holds what is open and read there): `RecipeTab.tsx` (When · Steps · Report), `QueueTab.tsx`,
`HistoryTab.tsx`, `SettingsTab.tsx` (Listed under, Type, Parallel, Signals it can set, Ends, Delete). The cadence
sentence model is `cadence.ts`. Things that aren't obvious from the code:

- **Tabs:** Queue only for a *saved* todo-driven sprout, History only once saved; a new sprout has
  Recipe + Settings. The tab resets to Recipe per sprout, except rail **Pick projects…** and
  **Restore**, which land on Settings (Listed under / Ends live there), and a link that names a tab or a run
  ([[convention-sprout-run-history]]).
- **Save bar:** shown only while `JSON.stringify(draft) !== savedJson` (or the sprout is new), then
  "Saved ✓" (still the Save button's label) for ~2 s. A clean draft has **no Save button** — an e2e
  or unit test that saves must make an edit first. The header switch and Type still save at once.
- **One panel open:** When, Report and a step share it. `StepsEditor` takes `collapsed` (close the
  open step) and `onOpen` (a step opened); the builder passes neither.
- **e2e:** report controls are in the Report edit panel (`Edit the report`), When controls behind
  `Edit when it runs`, Type/Ends/Delete behind the Settings tab, todos behind the Queue tab. Only
  one `.bean-routines-digest-line` exists at a time (read view *or* the open panel's footer).
- The signal/hold/handoff editors are [[convention-sprout-coordination-ui]].
- Pause / Resume is the header's `ChipMenu`; the rail row has no pause control.
