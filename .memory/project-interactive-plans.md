# project — interactive plans (chat-run Sprout subset, epic #1449)

> Sprouts in copy; routines in code — see [convention-sprouts-copy-routines-code.md](convention-sprouts-copy-routines-code.md).

Core pieces (#1454); the host executor (#1455, `host/src/plan-tasks.ts`); the PlanCard/Save as Sprout UI #1456.

- **One schema.** A chat plan is `InteractivePlan` — a subset of `RoutineStep` (`plan-grant.ts`):
  live-pool `delegate` (pinned `LiveCli`, optional `continues`) and exact `command` steps, sequential
  order plus bounded `gate`, one shared `projectPath`. `describePlanError` reuses Sprout's own
  `describeStepError` / `describeEdgeError` / `describeContinueErrors` and refuses `route`,
  `alongside`, `next`, `mode: "plan"`, `freshContext`, `skill`/`model`, and commands with hidden or
  bidi characters (they're shown verbatim and run verbatim). Don't add a second rule set.
- **The grant is the authority.** `PlanGrant` is frozen, memory-only, and moves only by transition
  id (`<step>:next|pass|fail`) from `allowedTransitions` — model text never rewrites a step. A fail that
  stops (any ungated command) or a gate past its `maxRounds` **pauses on that step** (#1456, new
  generation): Resume retries it, One more runs one extra loop round, Skip passes it, Stop ends.
  There is no global agent-turn cap — per-gate `maxRounds` (cumulative, never reset) bounds loops. `generation` bumps on every pause/resume/invalidation
  and every backward gate loop (a new pass over the same ids), so a decision computed earlier is
  `stale`. A push checkpoint approval is consumed once per `(generation, stepId)` and admits exactly
  one entry; a loop or Resume re-asks. Unapproved push instructions stay out of `planOutline`.
  `maxRounds` counts settled outcomes (`settled`), not starts — Resume spends no round. Counters are
  read own-property only (a step id can be `constructor`). Idle 24 h (`PLAN_IDLE_MS`, checkpoint and pause alike, #1948) = expired, never revived —
  steering an expired grant interrupts it. The host pushes the expiry on time (#1642): a waiting plan (`paused` /
  `checkpoint`, never `running`) re-checks the wall clock at least every minute, so sleep delays it by a minute at
  most. While it waits, the push and `RoomMeta.plan` carry the absolute `expiresAt`. The expiry push carries `expired: { stepIndex }` and a
  fixed reason; a control, steer or drop that gets there first says the same (Stop still stops). One desktop notification.
  **Continuing one (#1643):** only a plan whose step never started (`unstarted`: it expired at a checkpoint, or was
  paused there first) can be picked up, and always as a **new** grant (`continueExpiredPlan`: new id, no approvals,
  rounds kept) waiting at that checkpoint again — never a revived one. The host entry keeps its outputs and sessions;
  pushes say `continuable` (the offer) and `replaces` (the card's rebind; that old id only re-pushes state). `start` and
  `continueExpired` share `admit()`. The offer ends with the chat, a newer plan, or Continue in Discord — a link (`linked`, on link or relink; plans still on are
  untouched) as much as an older core's move (`handover`). Commands refuse every default-ignorable/format char.
  **Another agent for a failed step (#1849):** a confirmed plan's agent changes only through the user's `reassign`
  (`reassignPlanStep`), always as a **new** grant whose plan differs in that one `cli`; transitions and model output still
  can't change it. Offered (`reassignable`) only on a pause marked `agentFailed` — a failed turn, an ended session, a
  failed start; never an interrupt, a busy session or another project — and never on a step in a `continues` chain. The
  entry keeps its outputs (the new agent's catch-up); the old id is recorded `stopped` first, or its entry keeps the chat's work waiting.
- **Bean's two plan turns** (`converse.ts`): `evaluatePlanStep` (only `plan_next`/`plan_pause`/
  `plan_done`; anything else = `invalid`, host pauses) and `summarizePlanNote` (zero tools, web search
  off; host writes the note). Both read output only as `quoteFence()`d user data after a constant
  system + plan outline prefix. `propose_plan` is off unless the host passes `planAvailable` (desktop
  task chats only; never with `speaker`).
- **Graduation** (`planToRoutine`): project pinned on every step, ungated commands get
  `gate: { onFail: "stop" }`, repeated agents `continues` their first step, note finale = final chat
  step + `finalStepDigest` + `sinks.note`, `notify` always, `feedBrain: false`, checkpoints dropped,
  and `enabled: false` + `schedulePending: true` on a placeholder cron. `describeRoutineError` refuses
  `enabled` while `schedulePending` is set, so no toggle/`set_sprout_enabled`/`enable` can start the
  placeholder timer; a save that drops the flag (the editor's schedule) is the only way on.
  `chatRoutineProblem` still refuses command steps from chat drafts.
- **Host executor** (`plan-tasks.ts`, #1455): one memory-only grant per task **chat** (keyed by `chatId`, windows or none, #1948), Home refused at
  start, every dispatch and every control. Agent steps go over the chat's live pool and settle only on
  the exact `(sessionId, turn)` they dispatched (`turnsOf`); a busy session = pause, never a queued
  send. Commands: exit code = pass/fail; timeout/abort/spawn error = pause, no round spent. Any user
  action in the chat (typed/skill turn, live start/send/stop/interrupt/resume, delegate) = `steer` →
  paused; a Pause lets a running command finish, Stop/release/handover kill it, and Resume/Skip/approve
  chain after the old loop (process group gone first). A shell drop (`disconnected`) pauses. Notices are
  the `plan` push (`cause` user/system) — never `deps.notification`/owner DMs. Note finale =
  `summarizePlanNote` then host `saveNote` (always new), Undo = `archiveNote(…, expectedVersion)`.
  `touchPlan` after each await: a long running step isn't idle. Every control is one
  `roomPlan` op (below); Save as Sprout is create-only (`createRoutine`).
- **By chat, not window (#1948).** `ownerOf(chatId)` names a connected window for a new agent session, or nobody (`clientId: -1`,
  `mountId: ""`); privacy is the room's `ephemeral` (`saved`), never a mount's. The host's `push` tells the room once (`observePlan`),
  then every window in the chat, then the local shell (`onPlan`). Until #1951 a plan still ends with its chat's last window and pauses when
  the last connected one drops: its agents would die under it. The cap and Discord's own session pause a step without `agentFailed`
  (`LiveRefusalCode`): another agent would be refused as well.
- **Waiting isn't working (#1948).** `executingPlan` (starting, a step running, a paused step's command or the note still finishing) is
  `activity.working`: spinner, "Working…", keep-awake. A `waitingPlan` is `activity.plan` + `awaiting`; `activePlan` covers both and still
  holds the room, blocks a delete and mutes Let them talk. `coreUpdate.busy()` lists the two apart: an update would end either.
- **Round-1 fixes** (#1455): only a saved task chat gets a grant (unsaved/off-
  the-record and Home refused), and going off the record stops it. A start awaiting its project check is
  cancelled by a steer, drop, release or Continue in Discord (`freeze` for the whole handover). A live
  start takes the step's abort signal (never spawns after Stop). claude's error `result` (`is_error` /
  `error_*`) is `failed`, and its un-echoed stdin sends (`unread`, cleared by `consumed`) read busy, so
  the result→init gap can't hand a manual turn to a plan step. The note finale stays cancellable until
  the save and pushes `done` once.
- **Round-2 fixes:** every control carries the `planId` it was pressed on; a session whose canonical pin
  isn't the plan's is never sent to (a resumed one in another project is stopped); a `consumed` message
  keeps the session busy until its turn completes; Resume/Skip/approve wait for a paused step's command
  to exit; an off-the-record chat gets no grant and its running plan stops; the delta is
  bounded only by the `buildHandoff`/`buildDelta` framing (#1625), which marks what it cuts or drops.
- **Round-3 fixes:** a fresh plan agent start passes the grant's canonical `pin` to `liveTasks.start`,
  which refuses a path that now resolves elsewhere; a Skip that ends the plan marks its note finale
  pending at once (`active: note`), so Stop / a steer / a drop cancel it before any summary call.
- **Desktop UI (#1456):** `propose_plan` is on for task chats (`planAvailable`, never Home). `PlanCard.tsx` is the
  card + `PlanBar` (above the composer); the card's `planId` is dropped on restore, so a reloaded chat never
  controls a plan (an unfinished one reads `interrupted`). The renderer adopts a plan agent's fresh live
  session by its `started` with no `requestId` while the plan push says that agent is active — so an
  `@agent` message goes to it (and steers). A settled command rides the next push once as `command`
  (4000-char tail). Desktop notifications are the shell's (`plan-notices.ts`, main.ts), with no window on the chat too (#1948): from
  `onPlan` locally, from the sidebar row's `activity.planNotice` on a remote core (plus the pushes its windows get). Fixed wording with the step
  and when it ends, once per (plan, generation, step, state), a click opens the chat by its id, only `cause: "system"` — so `disconnected()` pauses
  with `cause: "user"` (the dropped shell sees it in the replay, no notice).
- **Round-1 review (#1456):** `status` moves nothing — it re-pushes the state, and `gone` (no grant for that plan: core restart,
  release) marks the card interrupted. Save as Sprout discloses that push approvals are dropped.
- **Round-2 review (#1456):** Stop interrupts the agent turn the plan dispatched (`live.interrupt`, exact turn) —
  a pause/steer still lets it finish. `oneMore` (core `oneMoreRound`) loops an exhausted backward gate back once
  more; its next fail pauses again. An old `planControl` on a mount the host released returns `gone`, not a throw.
- **Round-3 review (#1456):** One more is accepted only while the grant is `exhausted` (set by the gate
  running out, dropped by Resume/Skip/One more) — an extra round paused mid-way is a plain pause. Each new
  attempt clears the step's old status, so "failed" is always this attempt's. Stop interrupts the plan's
  `lastTurn` even after a Pause (live-tasks refuses it once that turn is over). An adopted session's
  unknown project path is kept until a fresh project list confirms it (absent = scratch).
- **Progress across a restart (#1793).** The grant stays memory-only; `emit` saves where the plan is **before** each push, as the one `plan` entry of the
  chat's work ([[project-work-store]]): step ids, who runs each, statuses, rounds, `current`, state. Never an instruction, command, approval or session.
  It is a record, not an authority: going on from it is a new pending card (`restOfPlan`, node-free `plan-progress.ts`) through the normal `roomCard` tap.
  A step left that loops back to, or `continues`, an earlier one can't be split off: the whole plan is offered, with why.
  On restore the card's `planId` becomes `ranAs`, which only finds the entry; `withProgress` shows it over the older state the chat had saved.
  A quit calls `releaseAll` **before** `killAllCommands`: else a killed command's exit code goes on record as a failed step.
- **Use another agent (#1850).** `PlanBar` offers it only on a `reassignable` pause, when the core runs `roomPlan` and another live agent is on. The card
  keeps the new agents in its own plan (`withReassigned`, before the dispatch rows) and `run.reassigned` for "(was …)", so both survive a restore.
- **Controls from any window (#1949).** `roomPlan` (`room-plan.ts`) carries every control; Start is `roomCard`, whose claim is saved with `actedBy`
  before anything runs. A control names what its window saw, so races settle in the core: Pause takes (generation, state, stepId), so after an
  approval a checkpoint's Pause is `stale`, and after a Pause the approval is. Stop names a `planId` or, while it is starting, the `cardId`, ends exactly
  that plan (or the grant that replaced it) and is fine with one that is over; it never follows into a newer plan. A core update holds what makes a
  plan go on, never Stop, Pause or `status`. The same press from a second device gets `actedBy` of the first.
- **The core never runs a plan a client sends (#1949).** A tap names a card. The rest of an interrupted plan is `local: { fromCardId }`: the core takes the
  stored card and the chat's last Works progress, and `planAgain` (core, the same rule that offers the button) checks that they are the same steps.
  The window's own card is only a preview. `planStart` / `planControl` / `planReassign` / `planGraduate` stay for older apps; `planStart` ignores the plan sent and
  needs the id of a pending stored card.
- **The window only shows (#1949).** `PlanBar` goes by `RoomMeta.plan` and the plan's row; no window follows the `plan` push, which is for notices and older apps.
  `expiresAt` is shown as a time, never counted down. `endedAgents` = agents a waiting plan reopens by itself: their sessions idled out during the hold.
