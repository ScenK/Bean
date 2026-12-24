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
- **Then queue in…** offers only todo-driven targets; `queuePreview` words the timing on the core's clock (not
  `todoRunHint`, which is Node-side and in the core's process zone). No gate for a core without `queue`: its save refuses.
- **Refusals:** an on-demand sprout's standing never says "blocked", so the refused Run now's own
  `blocked` drives the header banner. *Run anyway* passes `force` once; nothing is remembered.
- **Malformed wiring** still lists (Needs fixing) and can be switched off: that save sends the saved
  copy with `enabled: false`, not the draft.
- A sprout using none of this shows only the `+` links in edit mode; keep it that way.
- Skills › Regenerate starts the re-run first and rejects the draft only if it started.

Related: [[convention-coordination-fields]], [[convention-blocks-are-state-not-runs]], [[convention-signals]], [[convention-sprout-page-tabs]].
