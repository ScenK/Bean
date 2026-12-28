# Dashboard panel — digesting routine output

The Dashboard (`renderer/components/dashboard/`) is about **work** (epic #1775, [[project-work-store]]), not runs. Its rail has three views:

- **Desk**: what needs you, what is moving, what just finished. The window opens here.
- **Library**: everything closed, and what it produced.
- **Runs**: the older read side of routines: every routine's runs as one newest-first stream, the selected one as a time spine
  (design 4a, "night-shift ledger"). The bullets below that don't name a work view are about this one.

A work has one page, opened from the Desk or the Library; the project filter in the rail covers both.

**Runs adds almost no backend.** Runs come from `routinesList()` + `routinesState()` — `RunRecord`
carries `startedAt`/`finishedAt`/`status`/`digest`/`steps[]` (with `id`/`round`/`cli`/`verdict`
on gated runs). The one extra channel is `routinesAttempts(runId)` (#260): full step output from
bean.db's `routine_step_attempts` plus Bean's own resume command, fetched only when a run's
FULL OUTPUT row is opened. Don't add more without a reason those can't cover.

**Gated runs (#260).** A gated step can be `ok: true` with verdict FAIL (the gate routed it) —
`stepPassed()` is the only "did it pass" test; never read bare `ok` for a ✓. The run head shows
`executedPath()` (`test ✗ → implement r2 ✓ …`). A `needs-attention` run gets one amber NEEDS
ATTENTION card (`attentionOf()`: the last executed step is the gate that stopped it) with Retry,
and its tone is `--bean-accent-text` in the rail dot and health bar — distinct from failed
(`--bean-error`) and ok.

Mapping decisions worth keeping:

- **A failed step is the only thing that gets a NEEDS YOU card.** `splitSteps()` in `runs.ts` turns
  failed steps into the numbered NEEDS YOU cards and collapses passing steps into the single
  RESOLVED line. There is no per-entry approval/dismissal state anywhere in Bean, so the design's
  "Dismiss" affordance was deliberately not built — it would have to lie or invent a store.
- **A cut-off run counts, without a card (#1773).** Bean quitting mid-run leaves `failed` with no steps
  (`sweepInterrupted`); `isCutOff()` gives it the failed dot, +1 on the badge and +1 in "needs your call".
  Its digest already says what happened, so no card or Retry, and the cards' "n OF total" skips it.
  A run the user stopped (`stopped`) doesn't count.
- **Per-step timestamps don't exist**, only run start/finish, so the spine's time column reads
  `step N` for step rows. Adding real step times means changing `RunRecord` in core.
- **Reviewing is per run, scoped to the day on screen** (`localStorage`, per
  [convention-renderer-view-prefs-in-localstorage.md](convention-renderer-view-prefs-in-localstorage.md)
  — nothing in main or another surface reads it). It was a single "seen up to here" timestamp
  first; that silently cleared every older day too, which is why `reviewRuns()` stores ids and
  prunes them against the live run list instead. The latest run's digest starts open, older
  ones shut (that's index 0, runs being newest-first) — same flipped-from-default list trick as
  the day folds.
- **The Routines panel shows only the last 3 runs** (`HISTORY_SHOWN`), with a line pointing at
  the Dashboard for the rest — that panel is for editing a routine, not reading its output. The
  20-record storage cap is unchanged; the Dashboard needs the depth.
- **A digest needs `.bean-dash-digest-body` around its `<Markdown>`.** `.bean-md` sets no
  font-size, so a bare digest inherits the window's 16px while its own headings are 13.5px —
  the headings render *smaller* than the prose under them. `.bean-md` itself sets
  `overflow-wrap: anywhere`, because model output routinely carries a 200-character tracking URL
  with no break opportunity, which otherwise runs straight out of its box.
- **A todo-driven run records one pass of every step per todo**, so a step's position in
  `RunRecord.steps` is not the routine's step number. The runner prefixes those outputs with
  `[todo: <text>] `; `parseStep()`/`stepLabel()` read that prefix and name the todo instead of
  claiming a wrong "Step N". Don't reintroduce position-as-step-number.
- **Deferred (review policy P2):** "Run routine again" on a todo-driven routine with an empty
  queue records a successful no-op run. Guarding it needs a `todosList` poll the dashboard
  otherwise doesn't want; the row it leaves is visible and harmless.
- **The unit of selection is a routine's whole local day**, not one run (`RunBucket` out of
  `groupRuns()`): the rail is local day → routine (one row even when it fired five times), and
  the spine renders that bucket's runs in order as RUN 1, RUN 2, … each with its own resolved
  line, cards and digest. NEEDS YOU cards are numbered across the bucket, so the morning has one
  end rather than one per run. Every level is newest-first, buckets included: the latest run
  reads at the top of the spine with the "you are here" marker above it, and a run's displayed
  ordinal is its chronological place in the day (`runs.length - index`), so RUN 2 sits above
  RUN 1 rather than the top row claiming to be the day's first. Fold state is a single localStorage list of day headers
  *flipped away from their default* — newest day open, older days shut — not separate
  collapsed/expanded sets.
- **Deep links (#379, #1795).** What announces a result (notification, bubble, chat run card, seed, Sprouts history) opens the
  Dashboard with a `DashboardTarget`: `{ work }`, `{ run }` or the Signals view (#1668), validated in main (`parseDashboardTarget`).
  Prefer `{ run: { runId } }`: the legs carry that id, so it works before the record is written and after the history dropped it.
  A run's works are those of its legs *and* its questions: one it asked on a follow-up has no leg there.
  `{ routine, startedAt }` must be the record's own start. `DashboardWindow` looks the run's works up (`workList`, section `run`):
  one opens, several are listed (`RunWorks`), none lands on the run in Runs ("This run has no work."), as does an older core that
  refuses the filter. Going anywhere else drops a lookup still under way. Main stores a target for a fresh window (pulled on
  mount, `buildTargetDelivery`) and pushes it to an open one — never stores for an open window, or a later reopen jumps to
  an old run. The Runs panel holds a run as `pending` until its record shows up (~2 misses → "isn't in the history" notice),
  suppressing the `buckets[0]` fallback meanwhile; a rail click cancels it. Notification clicks route on `meta`
  (`notificationOpens`): digest → Dashboard, watch alarm → Routines, else Chat. Shown
  `Notification`s are retained (cap 20) or Electron drops their click handler.
- **Remembered (#860)** is a separate rail section above Runs, not a run: one entry per local day
  in the last `REMEMBERED_DAYS` (7) that has rows, read live from `listMemories()` +
  `memoryOwnerIds()` on the same 5s poll — nothing stored, no new channel. `rememberedDays()`
  (`remembered.ts`) applies the digest's visibility rule (shared + owner ids, never a member's
  private row). Rows group by core `memorySource()` (shared with `formatMemoryDigest`); Forget is
  `deleteMemories([id])`, so Persona loses the row too. It stays out of the run day folds and the
  default selection (`buckets[0]`, else the newest Remembered day) on purpose — merging it into
  the day headers made a memory-only today fold the run days the contrast guard measures.
- **Signals (#1670)** is one rail row above Remembered (`SignalsView.tsx`; wording and edits in the pure
  `signals.ts`). The row is hidden until something uses signals (the panel probes `boardList` with `limit: 1`),
  is never the default selection, and stays selected once picked. The badge comes from `routinesState` alone.
  An edit is checked against the entry seen when it opened (`Edit.seen`), never the polled one; editing a pinned
  signal sends `pin` again, because `set` would end the pin. Its status line speaks only for the owner's own
  actions, never a poll. An unknown key's deep link ("Set it now") opens an edit at version 0.
- **Discuss (#1715)** on every DIGEST block attaches exactly `run.digest` to a separate chat, unsent, over the
  avatar's file-drop route (`openComponent("chat", [DroppedImage])`) — not `runInChat`, which always sends.
  Dashboard only; the Sprouts History tab links here instead. Name, bytes and recognition: `shared/report-file.ts`.
- **Desk (#1786)** (`DeskView.tsx`, pure `desk.ts`, `use-desk.ts`) reads `workList` on the same 5 s poll; while Runs shows, only the
  waiting section, for the rail's count. `DashboardPanel` stays mounted behind it: main pushes run and Signals links to it and
  the preload's listeners can't unsubscribe. `routinesState` finds the record a work's leg points at (`runOf`).
- **Desk rows don't move under the owner.** The pointer or *keyboard* focus in a section freezes its row list and every section above it
  (`showRows`): text updates, a row that left stays with its buttons off, new ones wait
  (but the page Show more asked for), and everything held keeps its measured height (`pin`). Focus a click left behind must not freeze
  (`:focus-visible`), or the result of the owner's own Stop never shows. The heading's count is never frozen,
  so the line under it says how many works wait undrawn ("1 new. It shows when you leave the list.", `undrawn`, #1817); keep that text
  to one line at 320 px, its height is held too.
- **Work page (#1787)** (`WorkPage.tsx`, `WorkFiles.tsx`, pure `work-page.ts`, `use-work.ts`) takes the Desk's place; the window opens on the
  Desk, and a run or Signals link still lands on Runs. Core's `workGet` picks the `deliverable` (the newest leg with files, kept or not) and what `changed` since.
  The page answers the `entryId` that was on screen (`seen`), not the polled one, so a verdict for an older result is refused, never given to a newer one.
  Files load as blobs by file id, so a poll never restarts a video. HTML is only listed: `workFileReveal` (host-bound) takes ids, main finds the path and answers a boolean.
- **Answers (#1791)** (`AnswerForm.tsx`, pure `answers.ts`): drafts live by question id while the window is open. A question settled some other way stays
  on the page, locked, while it has a draft that isn't the answer that settled it (`wasSent`: a send whose reply was lost did go through).
- **Chats (#1792)**: the chat window sends `seen`, from `ChatSession` `readWork`, only while that chat is shown and the window visible. `workGet` takes a chat's id too.
  Open chat is `openChatSynced("desktop", id)`: a stored target the chat window claims, so it needs no live mount. Chats idle for a day fold (`idleChat`).
- **How it got here (#1788)** (`WorkPath.tsx`, pure `work-path.ts`): nodes go by start time (`WorkRow.createdAt` for a child), so children made with
  nothing between them share a column. The lines need no measuring: all grid rows are equal and the SVG's viewBox counts half rows; `COL`/`GAP` repeat the CSS
  column sizes. A node names its agents from the run's outline, else from the sprout's steps.
- **Library (#1789)** (`LibraryView.tsx`, pure `library.ts`, `use-library.ts`): filters, search, order and pages are all `workList`'s; the renderer
  never filters cards itself, or work past the first page would be missed. It stays mounted, `hidden`, behind the page of a work it opened, and reads
  the pages it held again on Back. It has **no poll**: a timer would move cards under the pointer. Card images come one at a time, once in view, up to
  1 MB (`cardImage`); a video is never read for a card. A `replaced` work's closing day is the day of the report that replaced it (`closedBy`).
  Only the Desk itself writes `deskVisit`, so time spent in the Library doesn't shorten "Recently finished".
- Open the run opens the leg's own run (`landed`): one the history dropped is said, never swapped for the day's newest. Links fall back to that.
- The Desk is gated on the handshake's `workRows`, not on `workList` alone: older cores run it without `leg`/`stuck`.
- The Desk's last visit is `localStorage` `bean.dashboard.deskVisit`, read once per window. Spine and agent colours: `shared/marks.ts`.
- `runs.ts` is pure and unit-tested (`__test__/dashboard-runs.test.ts`); the panel holds the JSX.

**Adding any new component window touches five places** — miss one and it fails at a different
stage each time: `channels.ts` (`ComponentKind`), `windows.ts` (size + title maps, both
exhaustive `Record<ComponentKind, …>`), `esbuild.config.mjs` (entry point **and** the
`copyStaticAssets` html list), `renderer/avatar.ts` (icon + `QUICK_ACTIONS` tile), and
`avatar-menu.ts` (`AVATAR_MENU_SIZE.height`, 60px per tile — but leave `AVATAR_DRAG_SIZE`
alone, `avatar-menu.test.ts` asserts the drag bloom fits unclamped in a 900px work area).
Add the new kind to `e2e/contrast.e2e.ts`'s `WINDOWS` list too, and give it fixture data in
`e2e/fixtures/bean-home.ts` if its empty state wouldn't exercise the real UI — the dashboard's
NEEDS YOU badge only failed AA once the fixture had a run to render.
