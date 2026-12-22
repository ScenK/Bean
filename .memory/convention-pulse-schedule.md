# Pulse schedule track (#1207)

Calendar events live in `bean.db` `memory_meta.pulseSchedule` (`pulse-schedule.ts`), never as Seeds —
they don't count toward `MIND_ACTIVE_CAP` or wait on the check-in cooldown. The model only extracts
`events`; merging (gap ≤ 15m, running max end), due times (T−10, or at once when added/moved within
30m of start), overnight eligibility (accepted/organizer only, 3 per night) and nudge copy are code.

- Events are taken only from runs **fresh to this pass** (`finishedAt > lastPulseAt`) and an older run
  never overwrites a newer one's entry — the pulse re-reads the last 8 runs every pass, so without
  this an old run would undo a reschedule or resurrect a cancelled event.
- Every write is a `BEGIN IMMEDIATE` read-modify-write; a reschedule keeps `nudgedForStartAt` only
  while `start` is unchanged. Started events (`start <= now`) never fire — no late nudges after sleep.
- History unreadable (`historyUnavailable`) → the schedule isn't touched that pass.

**Host delivery (#1208, `host/src/pulse.ts`).** `runDueScheduleNudges` runs on every 60s tick and after
every pass, on its own flag — never behind the pass's `running`, never behind quiet hours or the
check-in cooldown, and it never calls `notePulsePosted`. Each heads-up = TTL'd Home post + owner DMs
+ local `notification` (`open: "home"`); headless `notification` is an owner DM, so it's sent only
when no DM copy went out (same rule as `deliverUntargeted`). Overnight, only `feed-brain` wakes run a
pass (to ingest schedule changes); heartbeats and cooldown catch-ups don't. Today's overview gets
past the cooldown once per local day (core asks for overview-only then) and starts no cooldown
unless the pass also changed Seeds.

**Chat reads it too (#1420).** Home turns and the owner's 1:1 carry `scheduleData` (a fenced user-role message
next to `seedsData`; nothing while `proactivity` is `off`): events not yet ended, from runs at most 24h old, max 12,
each with its sync time. Never build it on `scheduleBlocks` (drops in-progress, muted and overnight tentative
events). Nothing fresh → the message still rides and says *unknown, not empty*.

**Mute.** `mute_event` (typed Home turns, owner's 1:1) sets `mutedForStartAt`: kept by a reconcile while `start` is
unchanged, dropped when it moves — don't reuse `nudgedForStartAt`, whose events still list and time a block.
`scheduleBlocks` leaves muted events out; `scheduleDigest` lists them separately so Pulse keeps the key and
stays silent. Known limit: a run reporting the event under another key loses the mute.

**All-day items stay out of the track.** `calendar-brief` lists them under an "All-day" heading so they
reach today's overview as text only; Pulse never turns them into `events` (no T−10 nudge for a
deadline), and `parseScheduleEvents` drops any span ≥ 23h as the code-side guard. No fresh calendar run = schedule unknown — the overview must not claim an empty day.
