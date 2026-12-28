# Dashboard — work, not runs

The Dashboard (`renderer/components/dashboard/`) is about **work** (epic #1775, [[project-work-store]]). Its rail has two views:

- **Desk**: what needs you, what is moving, what just finished. The window opens here.
- **Library**: everything closed, and what it produced.

A work has one page, opened from the Desk or the Library; the project filter in the rail covers both.
A run is read in its sprout's History, in the Sprouts window (#1797): [[convention-sprout-run-history]].

- **A core too old for work** gets one page that says so and links to Sprouts. The gate is the handshake's `workRows`, not
  `workList` alone: older cores run it without `leg`/`stuck`.
- **Deep links (#379, #1795).** What announces a result (notification, bubble, chat run card, seed, Sprouts history) opens the
  Dashboard with a `DashboardTarget`: `{ work }` or `{ run }`, validated in main (`parseDashboardTarget`).
  Prefer `{ run: { runId } }`: the legs carry that id, so it works before the record is written and after the history dropped it.
  A run's works are those of its legs *and* its questions: one it asked on a follow-up has no leg there.
  `{ routine, startedAt }` must be the record's own start. `DashboardWindow` looks the run's works up (`workList`, section `run`):
  one opens, several are listed (`RunWorks`), none sends the run on to Sprouts (`{ run, noWork: true }`), as does an older core that
  refuses the filter. Going anywhere else drops a lookup still under way. Main stores a target for a fresh window (pulled on
  mount, `buildTargetDelivery`) and pushes it to an open one — never stores for an open window, or a later reopen jumps to
  an old run. Notification clicks route on `meta` (`notificationOpens`): digest → Dashboard, watch alarm → Routines, else Chat. Shown
  `Notification`s are retained (cap 20) or Electron drops their click handler.
- **Signals and Remembered moved out (#1796)**: Signals is a view of Sprouts
  ([[convention-sprout-coordination-ui]]), Remembered is Persona's Recent ([[project-bean-memory]]).
  A dashboard target `{ view: "signals" }` still works: main sends it to Sprouts (`componentToOpen`).
- **Desk (#1786)** (`DeskView.tsx`, pure `desk.ts`, `use-desk.ts`) reads `workList` on a 5 s poll. `routinesState` finds the record a work's leg points at (`runOf`).
- **Desk rows don't move under the owner.** The pointer or *keyboard* focus in a section freezes its row list and every section above it
  (`showRows`): text updates, a row that left stays with its buttons off, new ones wait
  (but the page Show more asked for), and everything held keeps its measured height (`pin`). Focus a click left behind must not freeze
  (`:focus-visible`), or the result of the owner's own Stop never shows. The heading's count is never frozen,
  so the line under it says how many works wait undrawn ("1 new. It shows when you leave the list.", `undrawn`, #1817); keep that text
  to one line at 320 px, its height is held too.
- **Work page (#1787)** (`WorkPage.tsx`, `WorkFiles.tsx`, pure `work-page.ts`, `use-work.ts`) takes the Desk's place. Core's `workGet` picks the `deliverable` (the newest leg with files, kept or not) and what `changed` since.
  The page answers the `entryId` that was on screen (`seen`), not the polled one, so a verdict for an older result is refused, never given to a newer one.
  **Stop** (#1855) names the running leg from `detail.entries` (`runningLeg`), never `work.leg`: on a Stuck work that is the run that failed. Shown only with `work.running`; a run that works on others is confirmed as on the Desk (`StopConfirm`).
  Files load as blobs by file id, so a poll never restarts a video. HTML is only listed: `workFileReveal` (host-bound) takes ids, main finds the path and answers a boolean.
  The state is said once, by the panel; the crumbs above the title repeat it only under 900 px, where the panel is below the result.
- **Draw a work's title with `titleOf`** (`desk.ts`), never `w.title`: a chat's is its raw first message. Rename and combine use the stored one.
- **A work's `summary` is Markdown**: show it with `<Markdown>`, or `<PlainText>` in a one-line preview, never raw. A leg's `problem`, questions and what the owner typed are plain text.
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
- Selecting a run that is going lists its finished steps (#1855, `RunSteps.tsx`): `routinesAttempts`, read only while it is selected and again with each poll, filtered to the leg's
  `todoId` (one run can take several tasks). A failed read keeps what is shown.
- Open the run goes to the leg's own run in Sprouts: one the history dropped is said, never swapped for the newest. Not offered while the run is going, which Sprouts
  has no record of; a leg can end before its run does, and its steps stay readable here until then.
- The Desk's last visit is `localStorage` `bean.dashboard.deskVisit`, read once per window. Spine and agent colours: `shared/marks.ts`.

**Adding any new component window touches five places** — miss one and it fails at a different
stage each time: `channels.ts` (`ComponentKind`), `windows.ts` (size + title maps, both
exhaustive `Record<ComponentKind, …>`), `esbuild.config.mjs` (entry point **and** the
`copyStaticAssets` html list), `renderer/avatar.ts` (icon + `QUICK_ACTIONS` tile), and
`avatar-menu.ts` (`AVATAR_MENU_SIZE.height`, 60px per tile — but leave `AVATAR_DRAG_SIZE`
alone, `avatar-menu.test.ts` asserts the drag bloom fits unclamped in a 900px work area).
Add the new kind to `e2e/contrast.e2e.ts`'s `WINDOWS` list too, and give it fixture data in
`e2e/fixtures/bean-home.ts` if its empty state wouldn't exercise the real UI — the
NEEDS YOU badge only failed AA once the fixture had a run to render.
