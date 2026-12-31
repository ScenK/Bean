# project-routines

> User-facing name is **sprouts**; code, paths, and this entry say routines — see [convention-sprouts-copy-routines-code.md](convention-sprouts-copy-routines-code.md).

Routines: cron-scheduled (or watch-triggered — see project-watch-triggers.md) multi-step automations. Definitions in `~/.bean/routines/<name>.json`
(panel-edited, hand-editable), runtime state + capped history in `~/.bean/routines/.state.json`.
Core: `cron.ts` (own 5-field parser — no dep), `routine-store.ts`, `routine-runner.ts` (pure,
DI'd; chat steps get only `fetch_url` + `save_note`, NO propose_* — routine runs are
pre-authorized by saving the routine; no reminders/`retrieve_note`/system control either, since
unattended steps read untrusted content (#1237)), `outbox.ts`. Core: `routine-scheduler.ts` (30s tick,
per-routine live-run count — a running cron sprout is skipped, a running watch still polls and may
fill free maxParallel slots, a watch polls once right after each run; due sprouts start together;
`appendRunRecord` keeps `lastRun` monotonic and attempt pruning waits for the last live sibling;
**no catch-up** — deliberate: at start a slot missed while Bean was closed, or an old `missed` flag, is
moved to the next slot before any tick fires, then `onMissed` — desktop one Home post (`kind: "reminder"`,
outside Pulse's cap), headless an owner DM; never flag-and-block, which stalled every later run, #1465); a cron sprout a tick saw paused and then sees on restarts from that tick (lastRun = now, unless a run/rebase is newer than the off sighting) — detected in the tick so panel, Home and a bot's own save are all covered (#1564) and `routine-host.ts`
(`createRoutineHost` — the runner-deps/footer/digest-sink glue every host shares; the host
injects only spawn adapters, recall set, status/notify callbacks). Chatops digests go through
`~/.bean/outbox/*.json`, drained by the Teams/Discord bot servers at-least-once (claim renames
to `.json.sending`, ack deletes, a failed send backs off and retries up to
`OUTBOX_MAX_ATTEMPTS`, then Discord DMs the owner one notice; a crash mid-send re-delivers on
boot — duplicates accepted, no ack protocol) (Teams needs a conversation
seen once — refs persisted in `~/.bean/teams-conversations.json`). A chatops sink's `channel`
is **optional** — absent/empty = DM the **owner** only (`ownerId` in `discord.json` /
`teams.json`; teams matches the personal ref's `user.id`/`aadObjectId`; no `ownerId` = dropped
and logged — never fan out to every allow-listed user / personal chat, coworkers would get the
owner's digests, #253); present = a specific discord channel id or teams conversation id instead. The
`save_note` act-now tool is routine-only; the chat window keeps confirm-first `propose_note`.
`sinks.chatopsOnlyOnProblems` (#561, panel "Only message Discord and Teams when a run needs me") skips the chatops
sinks (and Home's owner-DM copies, #1067) for an `ok` run in `deliverDigest` — the one choke point for single, per-todo and watch
deliveries; note/notify/history still get every run. Ignored on notify-only watches (`steps: []`):
`fireNotify` always records `ok`, so the rule would mute them entirely.
`sinks.chatops` may hold several entries per transport (a DM plus channels, Discord `user` DMs);
the panel edits each entry by its index — never map over a whole transport (#562: that collapsed
extra channels into duplicates → double posts). `cleanChatSinks` (renderer `chat-sinks.ts`) trims,
drops blank rows and exact duplicates on every panel save.

**Headless host (#806).** `bean-core` (`host/src/bean-core.ts`) is `createHost()` under plain
Node with `headless` set; bots never schedule (the Discord `BEAN_HEADLESS_ROUTINES` mode is gone).
**One scheduler per `~/.bean`** — `.state.json` writes are serialized in-process only. It needs
`TZ` (refuses to boot without it), turns notification-shaped notices (untargeted reminders,
alarm/missed-run) into owner DMs via the outbox of the first configured bot, else logs — a sprout's
`sinks.notify` goes to the phones, or is skipped and recorded when none is reachable (#1221, #1979),
and rebases missed sprouts (`clearMissed`, no Run-now). Boot cleanup is the desktop's
`sweepDeadRuns` (never kills). `saveRoutine`/`saveRoutineStates` write `<file>.tmp` then rename; the temp name
must not end in `.json` (loadRoutines would load it).

Steps carry an optional stable `id` (`[a-z0-9-]`, unique per routine, assigned by
`withStepIds` in the editor only on an edit — untouched legacy JSON saves back byte-for-byte)
and an optional delegate-only `cli` pin. A pinned `cli`/`model` that this Mac can't run
**refuses before spawn** (`pinnedStepSelection`, shared message source `stepAvailabilityProblem`
for the panel warning) — never a silent fallback; unpinned steps keep inferring the CLI from
the model. The clis.json model check runs only on user saves (`saveRoutine(dir, r, cliModels)`),
never on load, so a model-list change can't make a routine vanish.

**Gates (#259).** A step's optional `gate: { onFail: "stop" | { goto, maxRounds? } }` and
`next: "<later id>" | "end"` turn the step list into a graph (`usesGates`); with neither field
anywhere the runner is the old linear loop, byte-for-byte. A gate's verdict is
`gateVerdict()` — PASS **only** when the last non-empty line is exactly `VERDICT: PASS`;
anything else is FAIL (never loosen this to "any VERDICT line": a quoted contract would pass).
Backward goto = loop, capped by executions of the gated step (default 3, max 5) per todo; whole
pass bounded at 50 executions. The goto target gets only the firing gate's newest FAIL output
as quoted data; the gated prior block keeps the latest attempt per step. Re-entered delegate
steps resume their own session (same CLI only). Outcome `needs-attention` (stop / exhausted /
last gate FAIL) is a third `RunRecord.status` — treat any `!== "ok"` as needing the user. In
gated routines the routine host (core `routine-steps.ts` `hold`) keeps a todo's scratch dir until the run ends.

**Routes (#400).** `route: { paths: [{ when, goto }], otherwise? }` (≥2 paths, labels
`[a-z0-9-]`, unique, not pass/fail; targets forward-only or "end"; exclusive with gate/next) is
a multi-way choice that also turns on graph mode. `routeLabel()` is as strict as `gateVerdict`:
only an exact last line `ROUTE: <declared label>` counts, else `otherwise`, else needs-attention
"no path matched". A route never touches the last-gate-FAIL state — taking a path isn't a
failure. Chat/delegate deciders get a ROUTE contract listing the labels; a command step routes on
its raw stdout (before `(exit N)`) and a non-zero exit is still a step error. `verdict` = the
label. The ROUTE line is stripped from `StepResult.output` (digest, summary, lone-step
deliverable) but kept in `routine_step_attempts`; the prior block header says `chose "<label>"`.
**Quiet (#979).** A route target `"quiet"` (paths/otherwise only, never `next`) ends the pass ok with nothing to say: `RunRecord.quiet` = the decider's one-line gist,
the digest is a fixed `Checked · nothing new — …` line (no model), and `deliverDigest` returns
before note/Home/chatops/notify. Only a clean ok pass goes quiet — an open gate FAIL or failed
member keeps its status. In a drain a quiet todo ends `done` and drops only its own results from
the digest (`RoutineRunResult.results`/`todoIds` = delivered, so origin-chat dedupe ignores quiet
todos; `record.steps` keeps all); the record is quiet only when every todo was. A quiet run skips
`withSinkProblems` (nothing is delivered). "quiet" is NOT a reserved id (rejecting an id drops the
whole saved sprout on load): a step already named `quiet` wins, so old routes keep reaching it —
always test the target with `isQuietEnd(goto, ids)`, never `goto === "quiet"`.
**Ending: `until`, `done`, expiry, Archived (#980).** `Routine.until` = `YYYY-MM-DD` (end of that
core-local day) or an ISO date-time (`untilTime`; no Feb 30 roll-over). Route target `"done"`
(route-only, not reserved — `isDoneEnd`, same rule as quiet) on a clean ok pass sets
`RunRecord.done`, appends `DONE_FOOTER` ("a week" = `ARCHIVE_GRACE_DAYS`) and stops the drain claiming.
**Concurrency = one serial lane per sprout** (`scheduler.withSprout(name, fn)`, a keyed promise
chain; the host's save/restore and todo Retry use it too). Only two short phases run in it, each
re-reading the definition: *admission* (Run now / trigger / exact todo / tick start take the slot;
every drain claim — workers and the single-slot drain, via `runRoutine`'s `claim` arg) and *commit* (a done result's ending, expiry, a poll's hand-off, enableWatch's
seed+save). Runs, poll fetches, `fill()`, `enableWatch()` stay outside — nothing in the lane may
await something that takes it (deadlock). **Generation = `until`**: the admitted definition's
`until` must still match at commit — a sibling's ending or a restore changes it, so a stale done is
delivered and recorded as an ordinary run (no `done`, no footer — the record is saved after the
election) and a stale poll's items are dropped; claims stop too, and also once the deadline passes
(unless the run was admitted on an already-ended sprout — by hand in the grace; `grace` is read
synchronously at admission, never after an await).
Don't answer a new race with per-race flags/markers — the previous attempt (`ended`/`ending`/
`expiring` sets, a persisted pending-ending marker + replay) failed four review rounds.
Done commit (winner, lease held): deliver, then pause with `until: <finishedAt>`, drop the queue. A
failed hand-off: record → needs-attention with the error, sprout paused (`until` kept), queue kept
for the owner — no re-delivery. Expiry (tick, lease holder, idle sprout only — a live run may
still reach done): post `Nothing by <date> — extend?` (`ending: "expired"`, never recorded), then
pause + drop. Restoring an ended cron sprout (host save) calls `scheduler.rebase`: lastRun = now,
missed cleared — no catch-up of a slot passed while ended, no stale startup `missed`. Dropping closes the dropped todos' chat receipts (`failed`, `ENDED_BEFORE_RUN`) for
the dispatch sweep — never delete them. A failed post leaves it on for the next tick (a crash may re-post). Known gap: the done commit holds the lane while `deliverDigest` composes the chat brief (a model
call). One `mayFire()` at commit; lease handovers mid-commit are out of scope. Either ending is chatops `context: true`,
ignores `chatopsOnlyOnProblems`, and isn't deduped against the asking chat (`askedFrom`): the
dispatch carries the result, the sink the question. Workers prune step attempts only as the last
worker out (`pendingKeep`) — lane claims add async hops, so "the last saver prunes" no longer held.
Past `until` (`hasEnded`) = never fired automatically and no poll hands off; by hand it still runs
until `isArchived` (off and `ARCHIVE_GRACE_DAYS` past `until`, derived) — refused by every
admission path and `resolveTodoRoutine`, filtered from desktop + chatops run/todo catalogs and the
`sprouts`/`enable` commands. Turning an ended one back on needs a later (or cleared) `until`
(desktop save handler, chatops `enable`); an ended watch restores via
`scheduler.enableWatch(name, false, until | null)`, which re-seeds from now and commits the new
end with `enabled` only after its check succeeds. "Why it ended" = `endReason()`: found when a
`done` record's `finishedAt` equals the current `until`, else expired.
**Chat drafts on every surface (#982).** `propose_routine` is offered to the chatops owner/admins
and, via the host's `routineDrafts`, to a *local* desktop chat (a remote shell has no Sprouts panel).
Tool text is per surface (`RoutineAuthoring.transport`, `"desktop"` adds `feedBrain`) and teaches
feed watches, `webSearch`, `until` and the found→`done` / nothing→`quiet` route; it lists only
sorted live names + the 10 most recently archived (`draftNames`) so the spec stays byte-stable —
never the clock. `updating` matches every name, archived too. A draft routing to `done` with no
`until` gets `COMMITMENT_DAYS` (30) from converse's clock (`withDefaultUntil`); plain schedules get
none. Chat drafts refuse `sinks.home` and owner-DM chat sinks (#1221, see
safety-sprout-sinks-never-dm-owner); `feedBrain` only from the owner's own 1:1 (#1070). Desktop card
authority = the send-card pattern: the host keeps the draft, the renderer returns only the id.
Save re-checks `chatRoutineProblem(…, "desktop")`, the replace target (`draftReplaces` state AND the
saved definition's JSON snapshot taken at card time — any edit in Sprouts meanwhile refuses) and
`until`, then goes through the panel's own `routines.save` (lane/restore/rebase); a watch saves
off, then `enableWatch` seeds it from now. No "Open in editor" button: selecting a sprout in an
already-open Sprouts window needs a new open-target channel — cut, edit in Sprouts after saving.
Chatops Save also refuses a draft whose `until` has passed, and an owner replacement refuses once
the saved sprout changed since the card (`PendingRoutine.prior`, same JSON-snapshot rule).
**What changes (#1695).** A desktop draft that replaces a saved sprout carries `RoutineDraftCard.changes`
= `sproutChanges(prior, next)` (`sprout-changes.ts`, pure, no model), `next` = what a successful Save
leaves (`enabled: true`, `ownerApproved`). Rule: **every differing field gives a line** — the tables there only
add labels, an unlisted field shows under its own name, and words that read the same fall back to raw
values. Never filter a field out: the card ends with "Nothing else changes."
A text whose words **and** blank space changed lists only the words, so its label says `(spacing changed too)` (#1701);
a sentence or paragraph added or removed with its own gap gets no note, an unclear case does.
In chat (#1696) only the owner's own draft in the owner's own DM shows the list (`PendingRoutine.direct` + `byOwner`;
it can hold instructions and signal names, so never a shared channel); `next` keeps the card's Enabled toggle, as that
Save does. `changeCardLines` escapes and fits it in 1,000 characters: every changed field is named before any text is
spent on, and **when anything was cut the last line says so** — never "Nothing else changes." then.
**Unified drafting (#1222).** Home, the owner's Discord DM and Teams DM share one rule: personal
monitoring = `feedBrain: true` + `sinks: {}`. The tool also teaches ongoing monitoring
(`update`→`end` / `nothing`→`quiet`, no `done`, no default `until`) next to one-off commitments, and a
cadence-matched window for cron web monitors (narrows a check; never claimed as dedup). `"user"` is
offered only with household `recipients` (admins get `[]` — they can never DM members), `notify` only
with `RoutineAuthoring.notify` (`"desktop"`, or `"phone"` on a headless host; bots via host env `BEAN_NOTIFY`).
A channel (non-1:1) replacement of a `feedBrain` sprout is refused on the card and at Save — no silent
re-attach. Volatile facts (proactivity off, no notify transport) go only to the card
(`SinkCardContext`), never the tool text; a draft with no `until` reads "Runs until you turn it off".
Editor (#401): `stepEdgeWarnings` (fall-through into a sibling path's entry) and
`stepPathCaptions` live beside `stepEdgeProblems` in `routine-graph.ts` but are render-only —
never fold a warning into `stepEdgeProblems`: `parseBrief` drops flagged edges and save blocks.
Builder (#402): `cleanEdges` shape-filters `route`; `parseBrief` validates each edge kind alone
(gate / next / route) — a bad route is dropped whole, never the step, and a valid route wins over
a gate/next the model put beside it.

**Pause/resume by asking (#1234).** `set_sprout_enabled({ name, enabled })` (core `sprout-switch.ts`)
rides typed Home turns (host `chat.ts` `sproutSwitch`, saving through `handlers.routines.save` — lane,
restore rules) and the owner's 1:1 DM (`ownerDm`, like `plant_seed`; saves via `r.save`) — never a
channel, admin, member, loopback, skill prompt or routine step. `setSproutEnabled` is the one seam the
chatops `enable`/`disable` commands share: exact else unique case-insensitive live name, archived =
gone, idempotent replies, resuming past `until` refused (names the end; no write). Names are an enum
of `draftNames().live` (no tool when empty); the run re-loads the file. Pause keeps `until` + todos;
an on-schedule drain stops claiming once paused (`laneClaim`), a Run now on a paused sprout drains on;
a running execution finishes. Desktop tracks `[sprout paused|resumed: <name>]`. With the tool on the
turn, `propose_routine` says "call set_sprout_enabled"; other desktop chats say "ask in Home";
channels keep `enable`/`disable`. Finite watches that report progress draft 3-way:
`delivered`→`done` / `update`→`end` / `nothing`→`quiet`.
**Extend by asking (#1236).** `set_sprout_enabled({ …, enabled: true, until })` — a `YYYY-MM-DD`
after today, ≤1 year (`extendUntilProblem`; no clearing) — commits only in the scheduler-owning host:
`handlers.routines.extend` (lease held) — active+unexpired = `until` in the lane; paused/expired watch
(incl. still-on past its end) = `enableWatch(…, expect)`, whose commit refuses if the definition moved
during the poll or the lease is gone; paused/expired cron = save on + `rebase`. Bots never write it:
`parentSproutExtend` → sprout-bridge `extend` action (fixed refusal codes; disconnected/standby
refuse, "set a later end date in Home"). Tracked `[sprout extended: <name> → <day>]`.
**Pause until a day / skip next (#1565).** Runtime state only: `RoutineState.pausedUntil` (ISO), never a
definition field — the sprout stays `enabled`. `scheduleBase` = later of lastRun and `pausedUntil − 1 ms`
(nextRun is strictly after its base, so a slot at the resume instant runs), in the tick and start()'s
missed sweep alike: slots inside a pause pass with no run, notice or catch-up; a past one is inert.
`scheduler.pause(routine, …)` (state only) behind `handlers.routines.pause` (lane + lease, cron+on only:
watch/off/ended/schedulePending refused with fixed codes) — skipNext = next slot + 1 ms; resume clears it
+ rebases (refused `unpaused` when none is in force). `rebase()` and the #1564 re-enable path clear it too.
Chat: `set_sprout_enabled` `enabled: false` + `resumeOn`/`skipNext`; `enabled: true` on an on sprout tries a
resume first. Bots: `parentSproutPause` → bridge `pause` action (`<day>`/`skip`/`resume`). Shell: `routinesPause`.
Panel (#1566): Pause… select on an on, cron, non-ended row + its header; `pausedText` (core-zone) tells a skip by
its +1 ms (slot + 1 ms) from a dated pause (core-local midnight); `dotKind` `paused` = half-green dot.
**One-time run (#1760).** `RoutineState.runOnce` = `{ at, origin }`, runtime state only, one per sprout, set or
cancelled by `handlers.routines.runOnce` (lane + lease; `replaces`/`cancel` = the pending time the caller saw, else
`changed`). `tick()` handles due ones before it picks slots, at the same instant, so a slot due then is covered.
Order is load-bearing: **save it cleared, then start** (a crash never starts it twice; a failed save starts nothing, its regular slot included),
and start **outside** the lane via the host's `triggerSprout`, never `force`. More than 10 min late, a watch / todo-driven /
archived (own reason, no Run now) / stepless sprout, busy or on hold = skipped with one `deliverOwnerNotice` (Home + owner DMs) that names no
signal; never retried or caught up. `enabled` and `pausedUntil` neither stop it nor change. Deleting the sprout clears it; a standby host refuses that delete. Result: usual sinks plus the
asking chat — bots through `withDispatch`; desktop as a Home post, **not** a desktop dispatch (no card holds the job, so
`applySproutEnd` would drop it). Panel (#1761): `runOnceText` (core-zone) in the row and header, beside the pause, never
instead of it; the dot doesn't change. Cancel sends the time shown and needs `support("routinesRunOnce") === "yes"`.
Chat (#1762): `propose_sprout_run` takes `at` only on the owner's typed turn in Home (`canRunSproutOnce`; a remote shell must
announce `sproutRunOnce`, an older one would draw a plain Run card) and in their own DM. **A refused `at` blocks every sprout
card for the rest of that turn**, else the model's retry without it offers to run now. `planSproutOnce` words the card on the core's
clock (`plan.once`, `plan.notes`; never `held`, so no Run anyway). Tap: desktop `routinesRunOnce`; bots `parentSproutOnce` → bridge
`once`, whose answer lost after sending is `unknown`, never "not scheduled". Cancelling stays in the Sprouts window.
**End date (#1766):** card and host refuse a time when the sprout will be archived (`archivedBy`, judged as if off, since
expiry switches it off; `isArchived` alone never fires for one that's on); host reason `invalid` + `detail`, no new code (older
shells). In the 7 days before that the card stays with a note. Cancel works on an archived sprout too.
**Parallel groups (#416/#417).** `alongside: true` joins a step to the one above (group ≤4, rules in
`describeGroupErrors`; turns on graph mode). The runner starts every member at once on ONE frozen
prior block (the group's own earlier attempts left out) and one feedback string, awaits all, and
commits results/`latest`/`recordAttempt`/`RunRecord.steps` in step order (attempts are read
`ORDER BY id`). The whole group must fit the 50-execution budget or none starts. Policy "wait for
all, the join decides": a member's hard error/timeout/non-zero exit doesn't stop the pass; at the
end a gated pass is `failed` when any step's latest attempt failed, outranking needs-attention
(text kept). Host labels receipts from `DelegateStepRequest.stepIndex/round` — never from the last
`onStep` (members interleave) — and shows one `⫴ a · b (n of k left)` bubble line counted down in
its `recordAttempt` wrapper.
Editor (#418): the `⫴ alongside step N` chip toggles a step into the group above and never strips
an edge — a gate/next/route the group can't carry shows as that step's problem. Remove/reorder go
through `removeStep`/`moveStep` (`step-ids.ts`): a step keeps `alongside` only while the step above
is still from its own group, so nothing silently joins one; a duplicated member's copy joins.
Members share the step's scratch folder (per run, or per todo for watch/parallel todos) — best
read-only; nothing stops two members writing the same file. Children multiply: up to 16 at once
(`maxParallel` 4 todos × a 4-wide group). The chat builder (`cleanEdges`) drops `alongside` — groups
are editor/JSON-only.
History tab (#419): a step's status is its **latest attempt** — `splitSteps` needs you only when the
run isn't `ok` and no later record of the same id (same todo) passed. `executedPath(run, steps)`
brackets a group: `[lint ✓ | test ✗ | review ✓]`. Editor diagram: forks/joins meet a bar above/below
the members.

**Delegate step skill is optional (#881).** No skill = the key is omitted (never `""`, which the
validator rejects); the step runs on its instruction alone, same as a step naming a skill with no
file. A disabled skill still fails the step. Builds older than #881 skip a skill-less delegate
routine as invalid (rollback hazard). The editor's "No skill" row removes the link.

**Command steps (#265).** `kind: "command"` runs `command` via `/bin/sh -c` (core `runShellCommand`,
own process group, timeout SIGKILLs the group) in `project`, else the same scratch dir a delegate
step would use, with the host's resolved login-shell PATH. No model/memories/skill — the validator
rejects `skill`/`model`/`cli`/`instruction` on it. Verdict = exit code (0 PASS, else FAIL), never
the output text; ungated non-zero = failed step, gated = FAIL routed by the gate with the output
tail (capped 32k; `omitted` counts the cut outside `output`, shown in the step header, never in the file or `ROUTE:` text) as feedback; timeout = hard step error. Todo runs get `BEAN_TODO_ID`/`BEAN_TODO_TEXT`
env. No run reservation (a check reads the tree). Not creatable from chatops — same trust as a
watch command.
After the pass's first step (#1387) a command also gets `BEAN_PRIOR_OUTPUT_FILE`: a 0600 temp file
holding the previous committed step's raw output (a command's without `(exit N)`), not cut to the
chaining cap — how a `mode: "plan"` delegate (it can't write files) hands a verdict to a publisher.
Unlinked in `finally` on every exit path; a parallel group's members all get the pre-group step's.

**Authoring + inspecting flows (#260).** The step editor writes gates/next without JSON: a gate
chip (Keep going / Stop / Go to → step N, + a max-rounds chip only for a backward target), an
"end run here" toggle, and rail markers (■ stop, ↩N loop, ↪N branch, →N/end next). Edge rules
live once in node-free `@bean/core/routine-graph` (`describeEdgeError`, `stepEdgeProblems`) —
the save validator and the editor's inline per-step warnings share them, so a reorder/delete
that breaks an edge is flagged before save with the save-time wording. Picking a goto runs
`withStepIds` first (edges need ids). The builder brief may emit `gate`/`next`/`command`/`cli`;
`parseBrief` drops a bad edge, never the step. The avatar bubble shows `round N/cap` for a
looping gate. How a run reads: see [convention-sprout-run-history](convention-sprout-run-history.md).


**Example flows (#261).** No fixed template: `@bean/core/routine-examples` (node-free) holds a
few disabled starting points (dev loop, ticket lint first, review only) built from generic
repo-shipped skills (`ticket-lint`, `implement`, `review`, `pr`, `ask-on-ticket` in
`.bean/skills/`). "Start from an example" chips (Routines empty state + the New pane) only open
the editor pre-filled — nothing saves until Save, and `exampleRoutine` renames on a name clash
so a save can't overwrite. Existing routines are never rewritten. To turn a single-step
routine (e.g. one autonomous-dev delegate) into a gated flow: split it into
implement / test (command) / review steps, gate test and review with "Go to → implement", and
end with a pr step — or open the Dev loop example and copy its watch command over. The
ReviewPane shows `stepProblemsText` before Enable, so a pinned harness that's missing warns.

**Chat authoring (#285, owner only).** `propose_routine` (one JSON-string arg) is offered
only when bot deps wire `routines` and the speaker can `routineWrites` (owner). `chatRoutineProblem`
= `describeRoutineError` + no command steps/watches + chatops sinks only on the surface's own
`routines.transport` (#320; a channel sink only the drafting channel) + `user` sinks only to the owner/household
members (`routines.recipients()`, never a model-written id); an invalid draft still gets a card
showing the reason with only Cancel, and Save re-validates. Card taps (`*-routine`) are owner-only
and conversation-bound; the enabled toggle mutates the pending draft. Owner text commands
`routines` / `enable <name>` / `disable <name>` are core keyword commands (exempt from the turn cap,
no thread) — `parseRoutineCommand` is shared with Discord's server.ts. Teams wires it too (#321): owner-only
recipients (no `user` sinks), channel sink = `scopeOf`'s bare channel id / group chat id. "Every N
days" is steered to weekday lists: a `*/N` day-of-month restarts on the 1st, and the card's
`warnings` say so.
