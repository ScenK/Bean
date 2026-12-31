import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { openDb, transaction } from "./db.js";
import type { CliName } from "./launcher.js";
import { isLiveCli, type LiveCli } from "./live-session.js";

/** One delegate session as recorded in bean.db's `delegate_runs` table, so the user
 * can reopen the CLI's own session by hand later. Append-only, except takeDelegateRuns (see .memory/project-delegate-session-receipts.md). */
export interface DelegateRunRow {
  surface: "desktop" | "discord" | "teams" | "routine";
  cli: CliName;
  sessionId: string;
  projectPath: string;
  /** The user's instruction, never the composed skill prompt. */
  instruction: string;
  /** The literal --model the run used; absent = the CLI's default (or a row from before #613).
   * Continue live reapplies it only while clis.json still offers it for this CLI. */
  model?: string;
}

// Session ids are untrusted subprocess output: the leading alphanumeric rules out option-like
// values (`--help`) that would turn a copied resume command into something else.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID.test(id);
}

// codex treats a non-UUID resume id as a thread *name* and silently starts a new thread, so a
// codex id must be UUID-shaped before Bean offers or spawns a resume (codex-cli 0.160).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCodexSessionId(id: string): boolean {
  return UUID.test(id);
}

// opencode rejects an unknown id itself ("Session not found"); this shape check only spares a
// pointless spawn and keeps the Continue live button off ids it could never resume.
const OPENCODE_ID = /^ses_[A-Za-z0-9]+$/;

export function isOpencodeSessionId(id: string): boolean {
  return OPENCODE_ID.test(id);
}

/** Whether `id` is a session id `cli` can continue live: valid, plus each CLI's own shape. */
export function isLiveSessionId(cli: CliName, id: string): boolean {
  return isValidSessionId(id) && (cli === "codex" || cli === "agy" ? isCodexSessionId(id) : cli === "opencode" ? isOpencodeSessionId(id) : true);
}

/** The refusal for an id that isn't one Bean can continue — CLI-neutral. */
export const BAD_SESSION_ID = "Copy the session id from the resume line on the finished card.";

/** The interactive resume form for each CLI. Only call with an id that passed isValidSessionId. */
export function resumeCommand(cli: CliName, sessionId: string): string {
  return cli === "claude" ? `claude --resume ${sessionId}`
    : cli === "codex" ? `codex resume ${sessionId}`
    : cli === "agy" ? `agy --conversation ${sessionId}`
    : `opencode -s ${sessionId}`;
}

/** Records one row; returns false (logged without the row's values) on an invalid id or a failed
 * write. Never throws — a bookkeeping failure must not fail or alter the run itself. */
export function recordDelegateSession(file: string, row: DelegateRunRow, now: () => Date = () => new Date()): boolean {
  if (!isValidSessionId(row.sessionId)) {
    console.warn(`bean: ignored an invalid ${row.cli} session id from a ${row.surface} delegate run`);
    return false;
  }
  try {
    openDb(file)
      .prepare("INSERT INTO delegate_runs (started_at, surface, cli, session_id, project_path, instruction, model) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(now().toISOString(), row.surface, row.cli, row.sessionId, row.projectPath, row.instruction, row.model || null);
    return true;
  } catch (err) {
    console.warn(`bean: couldn't record a ${row.surface} delegate session:`, err instanceof Error ? err.name : "error");
    return false;
  }
}

/** Chat `chatId` went off the record (#1840, #1971): its sessions' desktop rows leave the run log and are returned without
 * what was asked, so the host can still continue them from memory. A session that is not only this chat's (another chat names
 * it, or a bot or sprout has a row of it and could resume it) keeps its rows, without what was asked. Runs in the caller's transaction. */
export function takeDelegateRuns(db: DatabaseSync, chatId: string, sessionIds: readonly string[]): DelegateRunRow[] {
  if (sessionIds.length === 0) return [];
  const ids = JSON.stringify(sessionIds);
  const taken = db.prepare(
    `DELETE FROM delegate_runs WHERE surface = 'desktop' AND session_id IN (SELECT value FROM json_each(?1))
       AND NOT EXISTS (SELECT 1 FROM desktop_chats WHERE id <> ?2 AND instr(items_json, '"' || delegate_runs.session_id || '"') > 0)
       AND NOT EXISTS (SELECT 1 FROM work_entries e JOIN works w ON w.id = e.work_id
         WHERE w.thread_id <> ?2 AND json_extract(e.payload, '$.sessionId') = delegate_runs.session_id)
       AND NOT EXISTS (SELECT 1 FROM delegate_runs o WHERE o.session_id = delegate_runs.session_id AND o.surface <> 'desktop')
     RETURNING id, cli, session_id, project_path, model`,
  ).all(ids, chatId) as { id: number; cli: CliName; session_id: string; project_path: string; model: string | null }[];
  db.prepare("UPDATE delegate_runs SET instruction = '' WHERE session_id IN (SELECT value FROM json_each(?))").run(ids);
  return taken.sort((a, b) => a.id - b.id).map((r) => ({
    surface: "desktop", cli: r.cli, sessionId: r.session_id, projectPath: r.project_path, instruction: "", ...(r.model ? { model: r.model } : {}),
  }));
}

/** takeDelegateRuns for a running host: never throws, a failure is logged without the rows' values. */
export function takeChatRuns(file: string, chatId: string, sessionIds: readonly string[]): DelegateRunRow[] {
  try {
    const db = openDb(file);
    return transaction(db, () => takeDelegateRuns(db, chatId, sessionIds));
  } catch (err) {
    console.error("bean: couldn't erase an off-the-record chat's delegate runs:", err instanceof Error ? err.name : "error");
    return [];
  }
}

/** The project folder of the newest `delegate_runs` row for `sessionId`; undefined when there is
 * none or the read fails. */
export function delegateRunProject(file: string, sessionId: string): string | undefined {
  try {
    const row = openDb(file)
      .prepare("SELECT project_path FROM delegate_runs WHERE session_id = ? ORDER BY id DESC LIMIT 1")
      .get(sessionId) as { project_path: string } | undefined;
    return row?.project_path;
  } catch {
    return undefined;
  }
}

/** A delegate run that can be continued as a live session, or the one-sentence reason it can't. */
export type ResumableRun = { run: DelegateRunRow & { cli: LiveCli } } | { refusal: string };

/** Looks up the newest `delegate_runs` row for `sessionId` and checks it can continue live: a
 * session (with its CLI's id shape, isLiveSessionId) whose project folder still exists. The
 * project path and CLI always come from this row, never from the caller. By default (chatops)
 * desktop rows are refused; `surface: "desktop"` (the desktop card's Continue live) accepts only
 * desktop rows, so neither surface can pick up the other's sessions. */
export function findDelegateRun(
  file: string,
  sessionId: string,
  exists: (path: string) => boolean = existsSync,
  surface?: "desktop",
): ResumableRun {
  if (!isValidSessionId(sessionId)) return { refusal: BAD_SESSION_ID };
  const row = openDb(file)
    .prepare("SELECT surface, cli, session_id, project_path, instruction, model FROM delegate_runs WHERE session_id = ? ORDER BY id DESC LIMIT 1")
    .get(sessionId) as { surface: DelegateRunRow["surface"]; cli: CliName; session_id: string; project_path: string; instruction: string; model: string | null } | undefined;
  return resumableRun(row && {
    surface: row.surface, cli: row.cli, sessionId: row.session_id, projectPath: row.project_path, instruction: row.instruction,
    ...(row.model ? { model: row.model } : {}),
  }, exists, surface);
}

/** Whether a recorded run (undefined = none) can continue live, as findDelegateRun says. */
export function resumableRun(row: DelegateRunRow | undefined, exists: (path: string) => boolean = existsSync, surface?: "desktop"): ResumableRun {
  if (!row) return { refusal: "I have no record of that run." };
  const { cli } = row;
  if (!isLiveCli(cli)) return { refusal: `${cli} runs can't continue live.` };
  if (!isLiveSessionId(cli, row.sessionId)) return { refusal: BAD_SESSION_ID };
  if (surface === "desktop") {
    if (row.surface !== "desktop") return { refusal: "I have no record of that run." };
  } else if (row.surface === "desktop") return { refusal: "That run started in Bean's desktop chat — continue it there." };
  if (!exists(row.projectPath)) return { refusal: "That project folder no longer exists." };
  return { run: { ...row, cli } };
}
