# Proactive pulse and Seeds (#1155 epic; core in #1156)

- `runProactivePulse` (core `pulse.ts`) is one `deps.chat` call with `tools: []`, `webSearch: false`;
  any returned tool call throws and nothing is written. Only `PULSE_SYSTEM` is system; sprout runs,
  memories, main-log turns and Seeds go in user messages, fenced (`quoteFence` on the whole body).
- Memory is read `loadMemories(file, ownerSubjectIds)` (default scope): shared + owner rows,
  unexpired, no channel captures. Never the unscoped call — it returns every speaker's rows.
- Sprout history comes only from `feedBrain: true` routines, read with
  `loadRoutineStates(file, true)`: a throw = history unavailable, and that pass resolves nothing.
  `feedBrain` is stripped by `draftHome` outside the owner's 1:1. The describe-it builder (desktop
  only) carries it as `RoutineBrief.feedBrain` — its "Let <name> watch" chip — and `briefToRoutine`
  takes it from the confirmed brief, never the build agent (#1223).
- `mind_items.version` bumps on every write; pulse writes carry the snapshot's version, owner
  Done / Let it go / Undo don't — so the owner always wins. `reconciled_at` = the pulse's last write;
  `updated_at > reconciled_at` means the owner touched it (counts as answering a check-in).
- Pulse never echoes the chat: a pass woken only by the owner's turns or Seed changes (`silent`: no new
  run, new expiry, `unpostedSince` or 2 h recheck) updates Seeds but can't post and writes no
  `unpostedSince` (a catch-up would post the echo later). Expiry counts only when `until` passed since
  `lastPulseAt` — `endReason` stays "expired" for good. A run's `NEW` tag is about the report, not its
  items (the Butler relists the same unsorted mail every run); `PULSE_SYSTEM` says so.
- No auto-backoff: Bean never silently downgrades the owner's `config.proactivity` dial (being
  away or busy shouldn't silently turn down settings).
- Quiet hours (22:00–07:00 local) and per-level post cooldown (`PULSE_POST_COOLDOWN_MINUTES`:
  `low: 120m / medium: 30m / high: 15m` since `lastPostAt`) gate only the check-in post; Seeds
  still update immediately on every event wake or heartbeat, and items accumulated during a
  cooldown surface together on the next eligible pass.

## Host scheduler and delivery (#1157)

- `@bean/host` `pulse.ts`: `startPulse` returns `{ stop, wake }`, checks every 1 min under the
  scheduler lease (`canRun` = lease held, no core update); daytime cadence is `low: 60m / medium:
  30m / high: 15m` (`PULSE_CADENCE_MINUTES`), paired with post cooldown `low: 120m / medium: 30m /
  high: 15m` (`PULSE_POST_COOLDOWN_MINUTES`, replacing daily caps so a busy morning never mutes the
  rest of the day). In addition to the timer, any `feedBrain: true` sprout run with new findings
  (or a quiet run carrying a `SEEDS` section) triggers `onFeedBrainRun` → `pulse.wake()` (5s
  debounce, `force: true` bypasses cadence while still respecting lease, dial, quiet hours, post
  cooldown, and a 5m failure backoff; a wake during an in-flight pass queues one follow-up pass).
  Lease, dial and quiet hours are re-checked after the model call.
  `PULSE_LIVE` was flipped on with the Settings dial (#1158). The e2e `makeBeanHome` fixture sets
  `proactivity: "off"`: a boot pass outside quiet hours takes the first queued stub reply (CI's UTC
  clock hit it; a late-night local run didn't) — test a pulse spec with `TZ` pinned to daytime.
- The dial: the host reads runtime-config's live `getProactivity()`; the bots read `config.json` per
  use (`loadConfig(...).proactivity`, unreadable = off).
- A check-in is a `home_posts` row with `kind = 'pulse'` and `sprout` = the persona name. Its
  main-log turn is `homePostTurn` (core `home-posts.ts`): assistant role, the body as is — the same
  from the Home drain and from the owner-DM copy (`OutboxMessage.kind = "pulse"` → `appendDelivery`
  `postKind`), under one `post:<id>` key, so arrival order never flips it. The DM copy has no
  `title`/`displayBody` (no `Sprout:` prefix); Teams replies to it resolve to no post (fine).
- Seeds ride Home turns (host, the mount pinned to Home) and the owner's own 1:1 DM (bot `deps.seeds`)
  as one fenced user-role message after the recall (`seedsData`); none when the dial is off.
- Host `handlers.seeds` (`list`/`resolve`/`undo`/`edit`) carry the version the owner saw and throw on a
  mismatch. IPC `listSeeds`/`resolveSeed`/`undoSeed`/`editSeed` (#1158, #1372) are also `REMOTE_OPS`
  (#1235, tested), so a remote shell's Home gets the chip, popover, Done / Let it go, Undo and ✎ Edit.
  Edit (#1372) is core `rewordMindItem`: one `UPDATE … AND status='active' AND version=?`, silent (no
  history line) — never `plantMindItem`'s reword-by-topic, which would re-plant a seed closed meanwhile.
- The renderer keeps `postKind: "pulse"` on a Home `post` item (chat-thread `normalizeItem`, in step
  with host `postShape`): a plain Bean bubble captioned `{name} noticed · <time>`, never batched, an
  assistant turn in shell history (#1159).

## Settings dial and Sprouts opt-in (#1158)

- Settings shows the owner's chosen `proactivity` level directly (no auto-backoff), with labels
  mirroring `PULSE_POST_COOLDOWN_MINUTES`, and sends `proactivity` only once edited.
- The Sprouts editor's "Let {name} watch what this finds" writes `Routine.feedBrain` (the one Home
  control since `sinks.home` was retired); it leads DIGEST SINKS' **For you** group (then Note,
  Notify), above **Post to others** (channels, named destinations, Discord member DMs) (#1223). A chat replacement that leaves `feedBrain` out
  keeps the saved value (like `projects`, `inheritRoutineFields` #1664), on the desktop and in the owner's
  1:1; `false` clears it. Non-owner drafts must never carry it.

## Home Seeds UI (#1159)

- One per-window store (`chat/seeds.ts` `useSeeds`/`refreshSeeds`) feeds the Home header chip/popover
  and the sidebar's "Watching N seeds". Re-read on Home open, window focus, and when Home's post
  fetch returns posts, and after every Home turn (conversational plant/resolve) — no push. Dial off
  or any failed read = hidden.
- Discuss prefills the composer in place (never `runPushedPrompt`, which opens a task chat from Home).
- "Crossed off from your reply" = `done` with `reconciledAt === updatedAt` (the pulse's write); shown
  once per `id:version`, remembered in localStorage.
- Snooze / Wake (#1655): channel and remote op `snoozeSeed(id, "tomorrow" | "next-week" | "wake", version)`; the core
  works out the day (start of tomorrow, or of the first Monday after today), silent like Edit. The renderer's own
  `isSnoozed` (`seeds.ts`; the core one is node-only) keeps snoozed seeds out of `activeSeeds`, so the chip and "Watching N seeds"
  count awake ones; the popover lists them under **Snoozed**, dated on the core's clock. Controls hide on a core without the op.

## Seeds are the one follow-up list (#1172)

- `plant_seed` (core `plantSeedTool` over `plantMindItem`): the owner's "keep an eye on / follow up"
  lands in Seeds at once. Offered on Home typed turns (host `seedTools`, never a loopback or skill
  prompt) and the owner's own 1:1 DM (bot `deps.plantSeed`). The owner's write: no version check,
  `reconciled_at` unset, a dismissed/done topic comes back; same active key = reword; cap refuses.
- `resolve_seed` (#1235, core `resolveSeedTool` over `resolveMindItemByTopic`): the owner's "got it /
  cross it off / let it go" closes the active seed with that key, owner-wins like the popover (version
  + `updated_at` bumped, `reconciled_at` untouched). Offered exactly where `plant_seed` is (host
  `seedTools`, bot `deps.resolveSeed`); no active row = "nothing changed", no history line. The reply
  names the seed's `sourceSprout` when it's still on, so Bean can chain `set_sprout_enabled`.
  History: `[seed done|dismissed: <topicKey>]`.
- `snooze_seed` (#1654, core `snoozeSeedTool` over `snoozeMindItem`): the owner asks to leave a seed until a day
  (`suppressed_until` = that day's local **start**, not `untilTime`'s end; same day rule as sprout dates) or to wake it
  (`until: null`). Status stays `active`, so "snoozed" is only ever read through `isSnoozed(seed, now)`; rewording and
  Undo keep it. Offered exactly where `resolve_seed` is. `MIND_ACTIVE_CAP` counts awake seeds only and waking is never
  refused, so the awake list can go over 10. History: `[seed snoozed until <day>|awake again: <topicKey>]`.
  Pulse: a snoozed seed is tagged with its day, never `new`; code ignores `expired` on it and drops a check-in whose
  `seedKey` is still snoozed after the plan (unless it carries the schedule overview). A snooze that ended since
  `lastPulseAt` is news once (like `newlyExpired`: not idle, not `silent`, unposted work), tagged `(snooze ended)`
  against `freshSince` so a morning catch-up still shows it. Sprout steps still get snoozed seeds.
- A `feedBrain` sprout's steps get a runtime-only planting hint (concrete facts + suggested next step,
  never acting) whenever Seeds are active — even with 0 active seeds — plus the active Seeds block and
  `SEEDS` report ask when any exist (`stepSeeds` in `routine-runner.ts`; `deps.seeds()` returns
  `undefined` when the proactivity dial is off so nothing is injected then). A quiet pass keeps its
  `SEEDS` section in the undelivered digest — the sprout checks with its own tools; there's no rule list
  (the Butler's ledger was the anti-pattern: rules the owner couldn't see that matched nothing). The pulse
  reads runs that finished after its last pass (all on the first) up to `NEW_DIGEST_MAX` (older ones stay
  at 600) and settles seeds from that section. Check-ins may suggest one concrete next step and ask if the
  owner wants help, never acting on their own.
- Built-in `.bean/skills/email-triage.md` (visible terminal skill, `quick-launch: false`, read-only,
  thread-checked, connector-agnostic, `FAILED:` loud) + `inbox-triage` example in `routine-examples.ts`
  (`feedBrain: true`, `sinks: {}`, quiet route). `propose_routine` exposes `feedBrain` only on desktop
  and owner 1:1 (no `sinks.home`; `draftHome` strips `feedBrain` elsewhere; a `sinks.home` / owner-DM sink is
  refused by `chatRoutineProblem`, #1221), steers email/inbox drafts to `email-triage` +
  `feedBrain: true`, and confirm cards show `Seeds & check-ins (<homeDestination>)`.
- Sprout broadcast sink (`sinks.home`) retired: Pulse (`deliverPulsePost`) is Home's sole writer;
  raw sprout runs stay in the sprout's History (plus optional Note / desktop notification / ChatOps channel).
  Legacy `sinks.home` and bare owner-DM chat sinks still load (shape-only validation) but no longer
  fold: Needs fixing until removed ([safety-sprout-sinks-never-dm-owner](safety-sprout-sinks-never-dm-owner.md)).
- Pause nudge (#1234): still `tools: []`. `sproutBlock` tags ongoing sprouts without `until` as
  `(running, ongoing)` (deliberate tradeoff: a hand-written one-off watch with neither `until` nor a
  `done` route is also tagged `ongoing` to prevent false-positive pause nudges on standing scanners),
  finite watches as `(running until <until>; stops automatically when found | keeps running until then)`,
  and includes a clipped `purpose:` line from `r.description`; `PULSE_SYSTEM` instructs Pulse to suggest
  pausing only for finite single-purpose watches marked `keeps running until then` in the sprout header
  (plain language, no internal terms) and never for ongoing/multi-purpose scanners like Butler or inbox
  triage — the owner then says so in Home / their DM, where `set_sprout_enabled` does it (see project-routines).
