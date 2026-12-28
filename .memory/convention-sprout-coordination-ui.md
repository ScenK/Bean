# Sprouts UI for signals, holds and handoffs (#1669)

`Coordination.tsx` renders, `coordination-text.ts` (pure) words it. Not obvious from the code:

- **Gate = `caps.support("boardList")`**: `yes` → editors; `no` → what's saved, read-only, plus the
  "This core ignores holds and handoffs" notice; `unknown` → neither. An older core also never gets
  a `force` argument. Unit tests need `coreStatus: { kind: "local" }` + a handshake for `yes`.
- **Three triggers, one draft:** switching between Schedule, Watch and After another sprout stashes
  the previous cron/watch until Save, so switching back reads as unchanged. An emptied
  `requires`/`then`/`writes` is removed for the same reason (dirty = JSON compare).
- **Deep link** `openComponent("routines", { routine, tab?, prefillWrite? })` edits the *draft* only,
  and asks before leaving another sprout's unsaved edits.
- **Signals view (#1670, #1796)** (`SignalsView.tsx`; wording and edits in the pure `signals.ts`), opened by `{ view: "signals", signal? }`
  or its rail row, which is hidden until something uses signals (`boardList` probed with `limit: 1`). It covers the editor:
  the open sprout and its unsaved edits stay behind it, as does a sprout being described (`DescribePane` owns
  what was typed, so it stays mounted, hidden); only a blank-form draft is asked about.
  An edit is checked against the entry seen when it opened (`Edit.seen`), never the polled one; editing a pinned
  signal sends `pin` again, because `set` would end the pin. Its status line speaks only for the owner's own
  actions, never a poll. An unknown key's deep link ("Set it now") opens an edit at version 0.
  A work on hold links here through `WorkRow.hold.signal`.
- **Then queue in…** offers only todo-driven targets; `queuePreview` words the timing on the core's clock (not
  `todoRunHint`, which is Node-side and in the core's process zone). No gate for a core without `queue`: its save refuses.
- **Refusals:** an on-demand sprout's standing never says "blocked", so the refused Run now's own
  `blocked` drives the header banner. *Run anyway* passes `force` once; nothing is remembered.
- **`check` handoffs (#1741)** have their own gate, `caps.handoffCheck`: `yes` → preview; `no` → the row is
  read-only with a notice, and its × stays, because an older core refuses every save that still has one; `unknown` →
  read-only with ×, no notice. Switching such a sprout off sends the saved copy, like malformed wiring.
- **`startersOf` vs `checkersOf`:** a check never starts its target, so only `startersOf` decides "Nothing starts this
  yet" and "After …"; a watch lists its `checkersOf` in When and the delete dialog. Don't merge them back.
- **Authoring a check (#1742):** *Check its watch instead* edits the draft row (never `fixTarget`: that saves the *target*),
  so it isn't gated on `canSave`. `handoffSourceNotes` words when a todo-driven source fires, mirroring `firedEdges`;
  `loopNote` asks core's `handoffLoop`, since a loop through a check is stopped by its hourly cap, not the hop cap.
- An off **watch** target offers *Open it*, never *Switch to After another sprout*: that deletes the watch.
- **Unsaved edits:** rail clicks and *Open it* ask first (`leaveDraft`); restore, pause and error paths call `select` directly.
- **Malformed wiring** still lists (Needs fixing) and can be switched off: that save sends the saved
  copy with `enabled: false`, not the draft.
- A sprout using none of this shows only the `+` links in edit mode; keep it that way.
- Skills › Regenerate starts the re-run first and rejects the draft only if it started.

Related: [[convention-coordination-fields]], [[convention-blocks-are-state-not-runs]], [[convention-signals]], [[convention-sprout-page-tabs]].
