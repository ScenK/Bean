# Schedules display on the core's clock

Sprout cron and watch windows run on the **core's** clock (`TZ` of `bean-core`), not the shell's.
Every renderer schedule display (Sprouts editor next-run line, watch status, the History tab's `nextRunText`,
builder caption) goes through `renderer/components/routines/core-zone.ts`: `scheduleZone(caps)` from
the handshake's `tz`, then `nextRun(expr, from, timeZone)` / `inWatchWindow(w, at, timeZone)` (both
default to local time — the scheduler itself never passes a zone; a zoned scan, like the local one, skips a fall-back hour it has already passed). A remote core reads
"09:00 <host> time (<tz>)" plus "(HH:MM here)" when the zones differ; a remote core with no `tz`
(older) says `UNKNOWN_TZ` instead of silently showing this computer's clock. Don't format a
schedule time with bare `Date` getters in the renderer.

Notify sinks: `notifyVia(caps)` (chat-sinks.ts) — `"desktop"`, or `"phone"` on a headless core (#1979). An
older headless one can do neither, so the control is hidden unless a saved `sinks.notify` needs unchecking (that
sprout also lands in Needs fixing).
