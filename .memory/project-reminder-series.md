# Reminder series (#1356)

A `Reminder` with `repeat` is a **series**: its `at` is the next due time, and it never gets
`firedAt`. Each firing adds a **separate fired ping** entry (fresh id, original due time) and that
ping — not the series — is what delivery, the Home post and the ⏰ binding see. Don't fire the
series itself: `snoozeReminder` re-ids what it touches, so ⏰ would shift the schedule and break
Cancel. After sleep there's one catch-up ping (latest missed occurrence), never a burst.

- Schedule is its own small type (`nextOccurrence`), not cron: monthly day 29–31 falls back to the
  month's last day, which cron can't express.
- A malformed `repeat` survives load, is marked fired and reported once via `failed`.
- `claimDueReminders` also prunes every fired entry older than 7 days (snooze clears `firedAt`).
- Wording: `describeRepeat`; `clock` / `weekdaysLabel` are shared with `describeSchedule` in
  `schedule-words.ts`.
- Desktop (#1357): `set_reminder` with `repeat` only on typed turns — the shared `buildActionTools`
  copy refuses it (routine chat steps share that list), chat.ts swaps in `setReminderTool(file, true)`.
  Unsupported shapes (unknown keys too) are refused with the supported list, never saved as "close".
- Validation, refusal and confirmation wording are core's `readRepeat` / `repeatSavedLine` /
  `REPEAT_PARAMETER` / `REPEAT_HINT`, shared by Home and chatops — don't fork the wording per surface.
- Chatops (#1358): `repeat` only in the owner's own DM (`target` unset + owner + direct) — that DM
  is the owner's main channel, so the series fires untargeted (Home + owner DMs). Channels, group
  chats, Teams threads and members' DMs refuse it. The receipt gets `schedule`, and its button
  reads **Stop repeating** (same `cancel-reminder` action, series id).
- Skip / pause / resume (#1630): core `shiftReminder` only moves the series' `at` forward (or back);
  nothing is stored. **Paused is derived** (`isReminderPaused`: `at` is later than the schedule's own next
  time), so a skip reads as paused too. Resume recalculates from now, never restores the old `at`: that may
  have passed, and would fire at once. A due series refuses all three (the 30 s loop is about to fire it).
  A host time zone change can mislabel a series as paused until it next fires; accepted.
- `pause_reminder` (one tool, core `pauseReminderTool`): typed Home turns (`isHome`, not task or
  Discord-bound chats) and the owner's own DM only, never in `buildActionTools` (unattended Sprout steps' source list). It records its own history line.
- Home's Reminders chip (#1364): `listOwnerReminders` / `cancelOwnerReminder` (core), via host
  `reminders` handlers, the `listReminders` / `cancelReminder` channels and `REMOTE_OPS`. Owner's
  untargeted reminders only — the check sits inside the `updateReminders` lock, and a member's id
  reads as missing. Independent of the proactivity dial and the Brain; chip hidden at 0, no push —
  except while the open popover shows an error: the chip stays (no count) until it's dismissed (#1638).
- The popover's **Skip next / Undo / Resume now** (#1631): the `shiftReminder` channel and remote op, sending
  the `at` the row showed. "Skipped · Undo" is popover state only; reopened, a skip reads as Paused. Those buttons
  ignore a double-click's second click (`e.detail`): it can land on Undo, or on another row's Skip next once the list re-sorts.
