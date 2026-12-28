# Delegate session receipts (#203)

Every delegate run whose CLI session actually started appends one row to `bean.db`'s
`delegate_runs` (`core/src/delegate-runs.ts`, `recordDelegateSession`), from
`runDelegate`'s `onSessionStart(pid, sessionId)` — so failed, cancelled and timed-out runs are
recorded too; runs that die before the session starts have no id and no row. Append-only (bar the
off-the-record erase below):
a thread follow-up resumes the same id, so repeated `session_id`s mean one continuous session.
No retention job. A failed write is logged without values and never alters the run.

Incognito (#506): a desktop run started from an off-the-record (🕶) chat still gets its row —
skipping it would break resume and the card's Continue live — but with `instruction` = `""`.
The host (`chat-sessions.ts`) reads the chat's live chip (`memory.isIncognito`) at delegate start
and sets `offRecord`; the renderer's request is never trusted for it. Agent mode asks the same chip
inside `live-tasks.ts`, so plan steps are covered. Switched on **later** (#1840): `instruction` is set
to `""` on the chat's existing rows, never the row deleted. Rows have no chat id, so the sessions come
from three places: the saved transcript (receipts, session stamps, reply cursors) and the work legs' `sessionId` (a
delegate or plan step cut off by a quit leaves no receipt), both read in `deleteDesktopChat(…, forget)`'s
transaction, plus each registry's `forgetMount` for what isn't saved yet or has no id yet. Not
covered: the CLI's own transcript.

Receipts (terminal states only — copying mid-run would put two writers on one transcript):
- **Desktop** delegate card: `claude · 3f2a…` chip + Copy → `cd '<path>' && claude --resume <id>`.
  Computed in the host (`delegate-tasks.ts`), carried on the `done`/`failed`/`cancelled` event;
  never in loopback text or the memory transcript.
- **Discord/Teams** finished card: `Resume (<project name>)` + the command. **Never a path**
  (shared channel) — an unregistered project falls back to the folder basename.
- **Routines**: the History tab only. Each `step_attempts` row keeps its session id and the tab
  builds the resume command from it (host `host.ts`). The digest carries **no** session/step
  footer — it goes to chatops, notes and notifications, where nobody resumes a session. Don't
  put one back.

Session ids are untrusted subprocess output: only `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`
(`isValidSessionId`) is accepted — the leading alphanumeric blocks `--help`-style values.

Desktop **live** sessions (#503) record too: the engines' `onSessionId` (once per engine, after the
proving event and a matching resume id) → `live-tasks.ts` appends one desktop row for a fresh session
(`instruction` = the user's ask, never the handoff; a resume adds none) and emits a `session` receipt.
Chatops live sessions (#527) record the same way: `LiveSessionRegistry`'s `surface` option → one `discord`/`teams` row per fresh session (`instruction` = the card's ask, never the composed skill prompt; none on a resume or without `surface`). Not recorded: the routine builder's `startAgent` (internal tooling). `findDelegateRun` reads the table back for Continue live — chatops by default (desktop rows refused), the desktop card with `surface: "desktop"` (desktop rows only); see project-live-sessions.md.
Model (#613): the desktop delegate row also records the run's literal `--model` (`model`, NULL = the
CLI default; chatops/routine/live rows don't record one yet). The desktop card's Continue live passes it to
the resumed live session only while clis.json still offers it for that CLI (`modelOffered`), else the CLI default.

Recovery after a restart (no list UI by design):

```sh
sqlite3 -readonly -header -column ~/.bean/bean.db \
  "SELECT started_at, surface, cli, session_id, project_path, substr(instruction,1,60) AS instruction
   FROM delegate_runs ORDER BY id DESC LIMIT 20"
```

OpenCode cross-directory resume (`opencode -s <id>` from another cwd) is unverified — run it
from the project folder.
