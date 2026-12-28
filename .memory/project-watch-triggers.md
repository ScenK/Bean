# project-watch-triggers

Routines fire on `cron` XOR `watch` (#173) XOR `triggered` (after another sprout, #1664). A watch is a deterministic poll — **no model per
check**: `{kind:"feed", url}` (hand Atom/RSS parser in `core/watch.ts`, no XML dep) or
`{kind:"command", command}` (`/bin/sh -c`, resolved login-shell PATH, 60 s / 1 MB, stdout =
JSON lines or one array of `{id,text,work?}`; `core/watch-io.ts`). `steps: []` = notify-only (digest
built in the scheduler, one `RunRecord{steps:[]}` per fire); steps present ⇒ must be
`todoDriven` and each new item is queued as a todo — **the queue is the due signal**, the poller
never calls `runRoutine`.

Decisions worth keeping:
- **Seen-set is SQLite** (`watch_seen` + `watch_source` in `bean.db`, `core/watch-store.ts`).
  `watch_source` makes "seeded" explicit: a source empty at seed time still counts as seeded
  (otherwise the first real item would be swallowed as a re-seed), and a changed url/command —
  panel or hand edit — wipes the set so it re-seeds. Still-present ids get `seen_at` refreshed so
  the `max(500, 2×poll)` cap only evicts ids that left the source.
- **"Needs review" is derived, not stored**: `!enabled && watch && !seeded`. The review card's
  Enable re-checks the source and seeds from *that* check (`scheduler.enableWatch`); the list
  pill on such a row opens the review instead of a bare flip.
  `enableWatch` is also the restore path of an ended watch (#980, see project-routines "Ending"):
  it re-seeds from now, so items published while it was off are never judged.
- **All `.state.json` writes go through the scheduler's one promise chain** (`withStates`):
  ticks overlap once a long run keeps one tick awaiting. Due routines execute *after* the tick's
  poll pass so one long run can't stall other watches. `lastPoll`/`pollError` persist;
  the consecutive-failure count is in memory (alarm = one desktop notification at 3; the panel
  status line is the guarantee, the History tab shows the error only after 3).
- Watch-fired todo runs: project-less delegate steps get `scratchDir/<todo id>` (removed after).
  Project steps never wait on a busy project (#385 removed the lock and the deferral).
- **Builder** (desktop only): brief = plain `/v1/responses` call with no tools (not a
  `propose_*` — converse's tool list stays byte-stable); command watches are built by a headless
  delegate with the hidden `build-routine` skill, which never writes `~/.bean` — Bean parses the
  last ```json fence, keeps the brief's name/interval/sinks, re-runs the command itself, saves
  drafted skills only under free names, and saves the routine **disabled**. Feed briefs skip the
  agent (`discoverFeedUrl`). Schedule briefs just open the manual editor. Builds live in the host
  (`host/src/routine-builder.ts`) so closing the window doesn't lose them.
- **`work` on a command item (#1779)** = the ticket it is about: `{ref, title, url?, parent?: {ref, title, url?}}`
  (`ref` 1-200 printable characters, `title` 1-200, `url` https; `null` = absent). Items with the same `ref` share one open
  work, whatever sprout or item `id` they come from; `id` stays the only dedupe key. A malformed `work` is dropped
  whole with one `console.warn` per check, and the item still runs. A notify-only watch ignores it.
- **Hand-off is at-least-once**: a todo, its leg and the seen mark are one transaction (`queueWatchItems`; Queue
  existing puts all its items and the seed in one), a digest's items are marked after delivery; a failed hand-off counts as a poll failure (status line + alarm) and the
  item is re-offered next poll. Results of a poll whose source was edited mid-flight are dropped.
- **Accepted trust model (review round 1, not fixed):** the build agent runs on the same
  bypass-permissions delegate path as every other delegate, so the skill's "never write
  `~/.bean`" is a prompt rule, and Bean re-running the agent's command before review adds no
  capability the agent didn't already have. Sandboxing the builder is its own follow-up.
- Known limits: command timeout SIGTERMs only the shell; `acli` PATH detection wasn't verified
  on a machine that has it.
- **Watches are not time-accurate, by design (PR #176):** the poll interval is measured from
  `lastPoll`; anything that must run at a set time is a `cron` routine. The picker stops at 12h
  (`WATCH_MINUTES`) because a failed poll only retries after a full interval.
- **Watch window (#213, supersedes #176's "no time-of-day option"):** optional
  `watch.window: {from, to?}` (local `HH:MM`, `to` exclusive, absent = midnight, `from > to`
  wraps, validated in core). It gates **scheduled polls only** — checked against `now()` right
  before each poll; a skipped poll stamps nothing. Draining queued todos and manual checks
  (Check now, and Run now on an empty queue, which calls Check now) ignore it. Not part of
  `watchSourceKey`, so window edits never re-seed. All window math is in node-free
  `core/watch-window.ts` (`@bean/core/watch-window`) so scheduler, panel, and History tab agree.
  The interval > window case is a non-blocking panel note (`windowTooShortNote`), not a save error.
