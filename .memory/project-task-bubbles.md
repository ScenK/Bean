# Avatar status bubbles (design 2a)

While Bean works, a stack of speech bubbles floats above the avatar bean, one per job. The
newest sits nearest the bean and is the only one with a tail. Clicking a bubble expands it to
show the delegate's instruction or the routine's steps. Expanded bubbles are read-only except
one control: a running sprout's **Stop** (no Pause — a routine has no pause state to back one).

- **Sprout Stop sits beside the bubble, not in it.** The bubble is a `<button>`, so the Stop
  button is its sibling inside `.bean-bubble-item`, overlaid on room the detail reserves
  (`.bean-bubble-stop-room`). A click on that room (a near miss beside Stop) is ignored, so it
  can't toggle the bubble shut and take Stop with it (#1093). It stops only its own run (#1681), by `TaskJob.routine` (the sprout's real name from the
  host's start event — `name` may be a todo's text) plus the bubble's id; "Stop all N runs" is the Sprouts panel's. It keeps keyboard focus across re-renders. The host's `createRoutineBubbles` (`task-status.ts`) flips the stopped run's bubble
  to "Stopping…" at once and drops step events until the finish; a `stopped` finish is non-sticky.

- **Purpose: "Bean is alive / Bean is broken", not a mirror of any one window.** Sources:
  delegate tasks, routine runs, local chat turns (bubble while `converse()` runs, dismissed on
  reply — the chat window already shows it, and it outlives a closed window, as the turn does (#1923); "Drawing an image…" during image gen), and failures:
  `converse()` model errors (`ConverseResult.error`), chatops bot crashes, reminder delivery.
  Terminal launches stay untracked (convention-launch-hands-off-to-terminal).
- **A finished routine bubble navigates (#379).** Done/failed/needs-attention routine bubbles don't
  expand: one click dismisses and opens the work of that run in the Dashboard (`{ run: { runId } }`, #1795). `TaskJob.runId` comes
  with core's `start` event, so the run's record needn't be written yet; the bubble id is reused per routine, and each start sets it.
  A routine bubble without one (the lease notices) expands instead.
- **A chat's delegate/live bubble opens its chat.** `TaskJob.mountId` (set by the host from the
  delegate/live event) makes the click call `openChatMount` → main focuses the chat window and pushes
  `showChatMount` → `ChatWindow` opens that mount's thread like a sidebar pick (a hidden chat with
  work is just shown). Running bubbles stay; finished ones dismiss on the click. An evicted owner reopens via
  `evictedRef` (mount → thread); a mounted owner with no thread yet (fresh `runPrompt` chat) is
  switched to by its mount. The mount dies with its window, so a job also carries `chatId` (#1887), the thread its mount writes (a live session belongs to the chat since #1943, but its bubble still goes by the window that holds it): the host tags it
  (`chatOf`; a new chat has one from its first save, `tagChats`), a remote shell learns it from the saves and loads passing through
  (`remote-core.ts`); both remember it after the release, as a quick run can end before its chat's first save. With one, the click (and a plan/run notification's, `showChatOf` in `main.ts`) is a stored target the window claims, so it works in a window
  opened by that click; the mount still wins while the window holds it. Off-the-record chats never get one. Guard: `e2e/task-bubbles.e2e.ts`. No mountId and no chatId = the old expand behavior; a chatId alone (a remote chat no window here has, #1926) opens that chat; when only its plan waits there, the bubble rests (`waiting`) on "Waiting for approval" / "Plan paused" (`activity.plan`, #1948) and holds no keep-awake. A delegate's bubble outlives its window, as the run does. Guard: the hidden-delegate step in `e2e/chat-history.e2e.ts`.
- **A job says whose it is (#1971).** `TaskJob.ownerShellId` / `private` are set as a job starts and again, for all of a chat's
  jobs at once, when it goes off the record (`taskStatus.goPrivate`; what is already over goes). `taskStatus.list()` and `onJobs` hold
  **every** job, for keep-awake and `busyWork` only; whatever shows jobs takes `visibleFor(shell)` / `visibleJobs(jobs, LOCAL_SHELL)`, on
  a push and on an avatar (re)load alike. Where another shell or a log must know that something runs, it is "chat (private, on <device>)"
  with an id that says nothing (`core-update.ts`), and `jobLogger` prints "a private chat <state>" — this Mac's own private chats too. Another shell's private failure isn't sticky:
  no bubble here could be clicked away. What such a chat's runs leave on disk: nothing (project-durable-run-queue).
  A new source of jobs passes `jobOwner` (`host.ts`); a new place that writes about a chat's run asks `isPrivate(chatId)` when it writes, not when the run began.
  Guard: `host/__test__/private-leaks.test.ts`, a real host with a marker in everything a run says.
- **Failures are sticky; done lingers 10s.** `finish(..., "failed")` keeps the bubble until the
  user clicks it open then clicks again (`bean:dismiss-task` → `dismiss()`); a user Stop passes
  `sticky=false`. Standalone errors go through `error(id, …)` with a stable id (`bot:discord`,
  `chat:error`, `reminder:error`) so repeats bump `count` ("failed ×3") instead of stacking.
- **ChatOps activity crosses the process boundary over Node IPC.** `chatops-servers.ts` spawns
  the bots with `"ipc"` in stdio; the servers pass core's `parentActivitySink` (a no-op when run
  standalone, and callback-form `process.send` so a closed channel can't crash the bot) as
  `onActivity` to `buildTeamsBot` (converse turns only — commands/live-session steering don't
  count), `RunRegistry` and `LiveSessionRegistry`. The host validates every message with
  `parseChatopsActivity` (string type/phase checked before the `Object.hasOwn` lookup — a
  crafted key object would throw in the host — known values, 300-char caps) and `chatops-activity.ts` maps it to
  bubbles under `<bot>:<type>:<id>` ids. Privacy: sender + channel name and phases only —
  never message text, delegate output, or any error text (CLI stderr and thrown errors can quote
  messages or secrets; codex flagged each in turn). Failures show "… — details in Discord". When a bot stops, `clearBotJobs` closes its still-running bubbles ("Bot stopped").
- **At most 4 bubbles show** (`MAX_VISIBLE`, renderer-only); older ones fold into a
  `.bean-bubble-more` pill at the far end ("+3 more · 1 failed") that toggles them open. The
  failed count is load-bearing: sticky errors are usually the oldest jobs, and the cap must not
  hide them silently. The open (expanded) bubble never folds: the oldest shown one folds in its
  place, so a sprout's Stop survives new todo bubbles arriving (#1093). A per-source Settings toggle was deliberately skipped — add it only if the
  bubbles prove noisy in real use.
- **The window grows; it isn't click-through.** The renderer reports the stack height
  (`bean:set-avatar-status-height`), and `avatar-window.ts` uses `statusLayout()` for
  `normal`/`hover` while the height is > 0. The window is then 300 × max(120, stack + 88) with the
  bean 44px from the right and top/bottom edges (matching `dragBloomLayout` so status ↔ menu/drag
  never shifts the origin near the top-right corner). `statusLayout` rebases `anchor` to the actual
  bean point so edge clamping never drifts on the next hover. The transparent area blocks desktop
  clicks while jobs run, which is an accepted tradeoff.
- **Flip below near the screen top.** Bean's default spot is 160px from the top, so an
  above-only stack got clipped on first run. `statusLayout` flips it (`bubblesBelow`), and the
  renderer reverses the **DOM order** so the tailed newest bubble still sits nearest the bean.
  Don't use CSS `column-reverse` here: a scrolled stack would then open on the oldest job.
  `statusLayout` also sends `stackMax` (the room on that side), and past it the stack scrolls.
  Near the left edge, the bubble clamps inside the window and the tail slides over
  (`--bean-tail-right`).
- **The stack's measured height must not depend on the flip.** `statusLayout` picks the side from
  that height, so any side-dependent height loops above↔below every frame and re-creates the
  bubble `<button>`s, so nothing can click them (#714). Example: the stack's padding-bottom
  didn't cover the rotated tail. It overflowed by 1px, and non-overlay scrollbars (CI's macOS VM,
  any Mac without a trackpad) added 15px above the bean only. Overlay-scrollbar Macs never show
  it; `e2e/sprout-stop.e2e.ts` on CI does.
- **No DOM writes while a button is pressed on the stack (#1093).** `render()` replaces the stack's
  `innerHTML`, and a click only fires when pointerdown and pointerup hit the same node, so a push
  landing mid-click (streamed lines, step events) silently ate Stop / open / expand. `update()` and
  `setLayout()` only store while pressed; a window `pointerup`/`pointercancel` catches up on the
  next task (after the click), and `pointerleave` / the `HOLD_MS` release clear a missed one.
  Renders the click handler starts itself still run at once.
- Menu/drag modes hide the bubbles with `opacity`, not `display:none`, so the measured height
  (and the window) doesn't jump under the tiles. `onAvatarDragLayout` re-pins `#bean-bubbles`
  using the last status layout's `bubblesBelow`/`stackMax` while `menu`/`drag` is active (so a
  fading above-bean stack doesn't slide down over petals and a below-bean stack doesn't flip above
  them), clears them once no bubbles remain, and removes `.bean-bubbles--hidden` only after a
  `normal`/`hover` layout places them. Both above and below stacks use 10px tail padding so
  flipping never changes `offsetHeight`.
- Guards: `task-status.test.ts` (incl. sticky/merge), the `statusLayout` + avatar-window unit tests, and
  `e2e/task-bubbles.e2e.ts` (bean doesn't move, text is escaped, error click-to-dismiss, the 4-bubble cap + pill, window collapses back).
