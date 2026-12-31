import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { closeDb, openDb } from "../src/db.js";
import { saveDesktopChat } from "../src/desktop-chats.js";
import { findDelegateRun, isValidSessionId, takeChatRuns, recordDelegateSession, resumeCommand, type DelegateRunRow } from "../src/delegate-runs.js";

const row: DelegateRunRow = { surface: "desktop", cli: "claude", sessionId: "3f2a-uuid", projectPath: "/p", instruction: "fix it" };

test("isValidSessionId accepts CLI ids and rejects option-like, control-char and over-long values", () => {
  for (const ok of ["3f2a9c1e-0b7d-4e8a-9c6f-1d2e3f4a5b6c", "ses_abc123", "t:1.2"]) expect(isValidSessionId(ok)).toBe(true);
  for (const bad of ["--help", "-x", "", "a b", "a\nb", "a\u0007", "a".repeat(129), "a;rm -rf ~"]) expect(isValidSessionId(bad)).toBe(false);
});

test("resumeCommand uses each CLI's interactive resume form", () => {
  expect(resumeCommand("claude", "id1")).toBe("claude --resume id1");
  expect(resumeCommand("codex", "id1")).toBe("codex resume id1");
  expect(resumeCommand("opencode", "id1")).toBe("opencode -s id1");
  expect(resumeCommand("agy", "id1")).toBe("agy --conversation id1");
});

test("records rows (repeated ids are distinct rows) and skips invalid ids", () => {
  const file = join(mkdtempSync(join(tmpdir(), "bean-dr-")), "bean.db");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(recordDelegateSession(file, row, () => new Date("2026-09-30T00:00:00Z"))).toBe(true);
  expect(recordDelegateSession(file, row)).toBe(true);
  expect(recordDelegateSession(file, { ...row, sessionId: "--help" })).toBe(false);
  const rows = openDb(file).prepare("SELECT started_at, surface, session_id FROM delegate_runs ORDER BY id").all();
  expect(rows).toHaveLength(2);
  expect({ ...rows[0] }).toEqual({ started_at: "2026-09-30T00:00:00.000Z", surface: "desktop", session_id: "3f2a-uuid" });
  expect(JSON.stringify(warn.mock.calls)).not.toContain("--help");
  warn.mockRestore();
  closeDb(file);
});

test("a DB failure is swallowed and logged without the row's values", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // A directory where the db file should be: openDb throws.
  const dir = mkdtempSync(join(tmpdir(), "bean-dr-"));
  expect(recordDelegateSession(dir, row)).toBe(false);
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/3f2a|fix it|"\/p"/);
  warn.mockRestore();
});

const MINE = "b0000000-0000-4000-8000-000000000001";
const OTHER = "b0000000-0000-4000-8000-000000000002";

test("taking a chat's runs removes its own desktop rows; a session another chat names or a bot has too stays, without what was asked (#1971)", () => {
  const file = join(mkdtempSync(join(tmpdir(), "bean-dr-")), "bean.db");
  recordDelegateSession(file, { ...row, sessionId: "a", model: "opus" });
  recordDelegateSession(file, { ...row, sessionId: "handed" });
  recordDelegateSession(file, { ...row, sessionId: "handed", surface: "discord" });
  recordDelegateSession(file, { ...row, sessionId: "b" });
  recordDelegateSession(file, { ...row, sessionId: "shared" });
  saveDesktopChat(file, { id: MINE, title: "m", itemsJson: JSON.stringify([{ kind: "delegate", receipt: { sessionId: "a" } }]) });
  saveDesktopChat(file, { id: OTHER, title: "o", itemsJson: JSON.stringify([{ kind: "delegate", receipt: { sessionId: "shared" } }]) });
  expect(takeChatRuns(file, MINE, [])).toEqual([]);
  expect(takeChatRuns(file, MINE, ["a", "handed", "shared"])).toEqual([{ ...row, sessionId: "a", model: "opus", instruction: "" }]);
  const rows = openDb(file).prepare("SELECT session_id AS id, surface, instruction FROM delegate_runs").all().map((r) => `${r.id}:${r.surface}:${r.instruction}`);
  expect(rows.sort()).toEqual(["b:desktop:fix it", "handed:desktop:", "handed:discord:", "shared:desktop:"]);
  expect(findDelegateRun(file, "shared", () => true, "desktop")).toEqual({ run: { ...row, sessionId: "shared", instruction: "" } });
  closeDb(file);
});

test("a failed take is logged without the rows' values", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(takeChatRuns(mkdtempSync(join(tmpdir(), "bean-dr-")), MINE, ["3f2a-uuid"])).toEqual([]);
  expect(error).toHaveBeenCalledOnce();
  expect(JSON.stringify(error.mock.calls)).not.toContain("3f2a");
  error.mockRestore();
});

test("an existing bean.db without the table gains it on open", () => {
  const file = join(mkdtempSync(join(tmpdir(), "bean-dr-")), "bean.db");
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE notes (slug TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, project TEXT, updated TEXT NOT NULL, version INTEGER NOT NULL, source TEXT NOT NULL)");
  old.close();
  expect(recordDelegateSession(file, row)).toBe(true);
  closeDb(file);
});

test("findDelegateRun returns the newest row and refuses ids that can't continue live", () => {
  const file = join(mkdtempSync(join(tmpdir(), "bean-dr-")), "bean.db");
  const exists = (p: string): boolean => p !== "/gone";
  recordDelegateSession(file, { ...row, surface: "discord", projectPath: "/old", instruction: "first" });
  recordDelegateSession(file, { ...row, surface: "discord", instruction: "follow-up" });
  recordDelegateSession(file, { ...row, sessionId: "cx", cli: "codex", surface: "teams" });
  const uuid = "019a6b1e-7c3d-7f00-9a1b-2c3d4e5f6a7b";
  recordDelegateSession(file, { ...row, sessionId: uuid, cli: "codex", surface: "routine" });
  recordDelegateSession(file, { ...row, sessionId: "oc", cli: "opencode", surface: "teams" });
  recordDelegateSession(file, { ...row, sessionId: "ses_Ab12", cli: "opencode", surface: "teams" });
  recordDelegateSession(file, { ...row, sessionId: "desk" });
  const agyId = "c90b8b9c-97a9-44cb-a2cf-cf0e28b56144";
  recordDelegateSession(file, { ...row, sessionId: agyId, cli: "agy", surface: "teams" });
  recordDelegateSession(file, { ...row, sessionId: "gone", surface: "routine", projectPath: "/gone" });
  expect(findDelegateRun(file, "3f2a-uuid", exists)).toEqual({ run: { ...row, surface: "discord", instruction: "follow-up" } });
  expect(findDelegateRun(file, "--help", exists)).toEqual({ refusal: "Copy the session id from the resume line on the finished card." });
  expect(findDelegateRun(file, "nope", exists)).toEqual({ refusal: "I have no record of that run." });
  // codex needs a UUID: a non-UUID id would start a new thread instead of resuming.
  expect(findDelegateRun(file, "cx", exists)).toEqual({ refusal: "Copy the session id from the resume line on the finished card." });
  expect(findDelegateRun(file, uuid, exists)).toEqual({ run: { ...row, sessionId: uuid, cli: "codex", surface: "routine" } });
  // opencode needs its `ses_` shape.
  expect(findDelegateRun(file, "oc", exists)).toEqual({ refusal: "Copy the session id from the resume line on the finished card." });
  expect(findDelegateRun(file, "ses_Ab12", exists)).toEqual({ run: { ...row, sessionId: "ses_Ab12", cli: "opencode", surface: "teams" } });
  // agy needs a UUID, like codex.
  expect(findDelegateRun(file, agyId, exists)).toEqual({ run: { ...row, sessionId: agyId, cli: "agy", surface: "teams" } });
  expect(findDelegateRun(file, "desk", exists)).toEqual({ refusal: "That run started in Bean's desktop chat — continue it there." });
  expect(findDelegateRun(file, "gone", exists)).toEqual({ refusal: "That project folder no longer exists." });
  // The desktop card asks for desktop rows only: its own run resumes, a chatops/routine id is unknown to it.
  expect(findDelegateRun(file, "desk", exists, "desktop")).toEqual({ run: { ...row, sessionId: "desk" } });
  expect(findDelegateRun(file, "3f2a-uuid", exists, "desktop")).toEqual({ refusal: "I have no record of that run." });
  expect(findDelegateRun(file, "nope", exists, "desktop")).toEqual({ refusal: "I have no record of that run." });
  closeDb(file);
});

test("findDelegateRun returns the run's recorded model (#613); none recorded = no model", () => {
  const file = join(mkdtempSync(join(tmpdir(), "bean-dr-")), "bean.db");
  recordDelegateSession(file, { ...row, sessionId: "m1", model: "opus" });
  recordDelegateSession(file, { ...row, sessionId: "m2" });
  expect(findDelegateRun(file, "m1", () => true, "desktop")).toEqual({ run: { ...row, sessionId: "m1", model: "opus" } });
  expect(findDelegateRun(file, "m2", () => true, "desktop")).toEqual({ run: { ...row, sessionId: "m2" } });
  closeDb(file);
});

test("a bean.db from before delegate_runs.model gains it on open; its rows resume on the default model", () => {
  const file = join(mkdtempSync(join(tmpdir(), "bean-dr-")), "bean.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE delegate_runs (id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, surface TEXT NOT NULL,
    cli TEXT NOT NULL, session_id TEXT NOT NULL, project_path TEXT NOT NULL, instruction TEXT NOT NULL)`);
  legacy.exec("INSERT INTO delegate_runs VALUES (1, '2026-10-30T00:00:00.000Z', 'desktop', 'claude', 'old', '/p', 'fix it')");
  legacy.close();
  expect(findDelegateRun(file, "old", () => true, "desktop")).toEqual({ run: { ...row, sessionId: "old" } });
  expect(recordDelegateSession(file, { ...row, sessionId: "new", model: "opus" })).toBe(true);
  expect(findDelegateRun(file, "new", () => true, "desktop")).toEqual({ run: { ...row, sessionId: "new", model: "opus" } });
  closeDb(file);
});
