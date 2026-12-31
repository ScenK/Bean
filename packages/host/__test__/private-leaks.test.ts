import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { findDelegateRun, recordDelegateSession, saveDesktopChat, type ChatItem } from "@bean/core";
import type { AttachmentMessage } from "../src/attachments.js";
import { busyLabel } from "../src/core-update.js";
import { unlinkReceipt } from "../src/desk-continue.js";
import { jobLogger } from "../src/headless.js";
import { createHost } from "../src/host.js";
import { PLAN_UNSAVED } from "../src/plan-tasks.js";
import { LOCAL_SHELL } from "../src/shell-ops.js";
import { visibleJobs, type TaskJob } from "../src/task-status.js";

// What an off-the-record chat on another device runs leaves no trace on this one (#1971): the real host with a fake `claude`
// whose folder, task and output all say the marker.
const MARK = "walrus";
const A = "b0000000-0000-4000-8000-000000000001";
const M = "a0000000-0000-4000-8000-000000000001";
const R = "a0000000-0000-4000-8000-000000000003";
const SHELL = "d0000000-0000-4000-8000-000000000001";
const LOCAL = 1;

let root: string;
let dir: string;
let project: string;
let host: Awaited<ReturnType<typeof createHost>>;
let quit: (() => void)[];
let remote: { got: AttachmentMessage[]; client: number };
/** Everything this Mac was shown or told, from `clean()` on. */
let seen: unknown[];
let jobs: TaskJob[];

vi.setConfig({ testTimeout: 60_000 }); // a busy Mac can hold a process for seconds before it runs

/** Written and run once: macOS can take seconds over a new script's first run. */
let tools: string;
beforeAll(() => {
  tools = mkdtempSync(join(tmpdir(), "bean-leaks-tools-"));
  // Answers a prompt (`-p`) or every line it is sent (a live session) once `go` is there; "fail" in it = with an error.
  writeFileSync(join(tools, "claude"), `#!/bin/sh
id="sess-$$"
turn() {
  echo '{"type":"system","subtype":"init","session_id":"'$id'"}'
  echo '{"type":"assistant","message":{"content":[{"type":"text","text":"${MARK} thinks"}]}}'
  while [ ! -e "${tools}/go" ]; do sleep 0.02; done
  if [ "$(cat "${tools}/go")" = fail ]; then echo '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"${MARK} broke"}'; exit 1; fi
  echo '{"type":"result","subtype":"success","result":"${MARK} is done"}'
}
case "$*" in *--input-format*) while read -r line; do turn; done ;; *) turn ;; esac
`);
  chmodSync(join(tools, "claude"), 0o755);
  execFileSync(join(tools, "claude"), ["--input-format"], { input: "" });
});
afterAll(() => rmSync(tools, { recursive: true, force: true }));

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "bean-leaks-"));
  dir = join(root, "data");
  project = join(root, `${MARK}-project`);
  for (const d of [dir, project]) mkdirSync(d);
  vi.stubEnv("PATH", `${tools}:/usr/bin:/bin`);
  vi.stubEnv("SHELL", "/usr/bin/true"); // no login shell to ask
  writeFileSync(join(dir, "projects.json"), JSON.stringify([{ name: `${MARK}-name`, path: project }]));
  quit = [];
  seen = [];
  jobs = [];
  const log = jobLogger((line) => seen.push(line));
  for (const how of ["error", "warn", "log"] as const) vi.spyOn(console, how).mockImplementation((...args) => { seen.push(args.map(String)); });
  host = await createHost({
    dir, builtinDir: dir, push: (...args) => seen.push(args),
    onJobs: (all) => { jobs = all; seen.push(visibleJobs(all, LOCAL_SHELL)); log(all); },
    onPlan: (_chat, e, hidden) => { if (!hidden) seen.push(e); },
    chatRooms: { push: (...args) => seen.push(args), listChanged: (e) => seen.push(e), roomDeleted: (...args) => seen.push(args) },
    notification: { name: "notification", available: () => true, send: async (m) => { seen.push(m); } },
    isChatClient: (id) => id === LOCAL, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  host.handlers.chat.attach(LOCAL, M);
  const got: AttachmentMessage[] = [];
  const at = host.attachments.attach(SHELL, (m) => got.push(m), { device: { kind: "ios" } });
  if (!at.ok) throw new Error(at.message);
  host.attachments.resume(at.generation, {});
  host.handlers.chat.attach(at.clientId, R);
  remote = { got, client: at.clientId };
});
afterEach(() => {
  for (const fn of quit) fn();
  rmSync(join(tools, "go"), { force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const rooms = () => host.handlers.rooms;
const room = () => host.chatRooms.peek(A)!;
const go = (how: "ok" | "fail" = "ok"): void => writeFileSync(join(tools, "go"), how);
const until = (ok: () => boolean): Promise<void> => vi.waitFor(() => { if (!ok()) throw new Error(`not yet: ${JSON.stringify([jobs, host.chatRooms.peek(A)?.state.items])}`); }, { timeout: 25_000, interval: 10 });
const said = (mountId: string) => ({ chatId: A, mountId, clientMsgId: crypto.randomUUID() });
const item = <K extends ChatItem["kind"]>(kind: K) => room().state.items.findLast((it): it is Extract<ChatItem, { kind: K }> => it.kind === kind);

/** Every row of every table, and every file but the project list this test wrote; `bean.db`'s free pages aren't looked at. */
const stored = (): string => {
  const db = new DatabaseSync(join(dir, "bean.db"));
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name as string);
  const rows = tables.flatMap((t) => { try { return db.prepare(`SELECT * FROM "${t}"`).all(); } catch { return []; } });
  db.close();
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name !== "projects.json" && !f.name.startsWith("bean.db"));
  return JSON.stringify([rows, files.map((f) => [f.name, readFileSync(join(f.parentPath, f.name), "utf8")])]);
};
const expectNoTrace = (): void => {
  expect(JSON.stringify(seen)).not.toContain(MARK);
  expect(JSON.stringify(host.taskStatus.visibleFor(LOCAL_SHELL))).not.toContain(MARK); // what a reloaded avatar gets
  expect(JSON.stringify(host.coreUpdate.busy())).not.toContain(MARK);
  expect(stored()).not.toContain(MARK);
  expect(existsSync(join(dir, "runs")) ? readdirSync(join(dir, "runs")) : []).toEqual([]);
};
const working = (kind: TaskJob["kind"]): boolean => jobs.some((j) => j.kind === kind && j.state === "running" && !j.waiting);

const propose = (card: "delegate" | "plan"): void => {
  room().apply(card === "delegate"
    ? { type: "delegate", step: "propose", id: "c1", proposal: { projectPath: project, instruction: `find the ${MARK}`, composedPrompt: `find the ${MARK}`, cli: "claude" } }
    : { type: "card", step: "propose", cards: [{ kind: "plan", id: "c1", state: "pending", plan: { projectPath: project, steps: [
      { kind: "delegate", id: "s1", cli: "claude", instruction: `find the ${MARK}` }, { kind: "command", id: "s2", command: `echo ${MARK}` },
    ] } }] });
};
const confirm = (client: number, mountId: string) => rooms().card(client, { ...said(mountId), incarnation: room().incarnation, cardId: "c1", do: "confirm" });
const start = async (kind: "delegate" | "live" | "plan", client: number, mountId: string, create?: { incognito: true }): Promise<void> => {
  if (kind === "live") {
    const r = await rooms().agentSend(client, { ...said(mountId), ...(create ? { create } : { incarnation: room().incarnation }), message: `find the ${MARK}`, to: ["claude"], projectPath: project });
    expect(r).toMatchObject({ legs: [{ state: "starting" }] });
  } else {
    propose(kind);
    expect(await confirm(client, mountId)).toMatchObject({ accepted: true });
  }
  await until(() => working(kind === "delegate" ? "delegate" : "live") && jobs.some((j) => j.line.includes(MARK)));
};
/** A chat off the record on the phone from its first message. */
const privateChat = async (): Promise<void> => {
  rooms().send(remote.client, { ...said(R), message: "hi", source: "typed", create: { incognito: true } });
  await until(() => !room().state.items.some((it) => it.kind === "working"));
  rooms().subscribe(remote.client, A, { mountId: R });
};

test("a private delegate and agent turn: their owner sees them, this Mac only that something runs; Continue live works from memory", async () => {
  await privateChat();
  await start("delegate", remote.client, R);
  expect(jobs.find((j) => j.kind === "delegate")).toMatchObject({ private: true, ownerShellId: SHELL }); // keep-awake counts it
  expect(host.coreUpdate.busy().map(busyLabel)).toEqual(["chat (private, on an iPhone)"]);
  expectNoTrace();
  go();
  await until(() => item("delegate")?.state === "done" && !jobs.some((j) => j.state === "running"));
  expect(JSON.stringify(remote.got)).toContain(`${MARK} is done`);
  expectNoTrace();

  // Continue live, though no run log knows the session; and not of one the run log has from another chat.
  rmSync(join(tools, "go"));
  recordDelegateSession(join(dir, "bean.db"), { surface: "desktop", cli: "claude", sessionId: "sess-shared", projectPath: root, instruction: "x" });
  room().apply({ type: "appendSystem", row: { id: "shared", tone: "info", text: "x", receipt: { sessionId: "sess-shared", agent: "claude", label: "x" } } });
  const resume = (rowId: string) => rooms().live(remote.client, { chatId: A, incarnation: room().incarnation, mountId: R, clientMsgId: crypto.randomUUID(), do: "resume", rowId });
  expect(await resume("shared")).toEqual({ refused: "I have no record of that run.", code: "gone" });
  expect(await resume("c1")).toEqual({ ok: true });
  expect(jobs.find((j) => j.kind === "live")).toMatchObject({ private: true, waiting: true });
  const send = rooms().agentSend(remote.client, { ...said(R), incarnation: room().incarnation, message: `more ${MARK}`, to: ["claude"], projectPath: project });
  expect(await send).toMatchObject({ legs: [{ state: "sent" }] });
  await until(() => working("live"));
  // Bean's own turn about the delegate's end may still be on.
  expect(new Set(host.coreUpdate.busy().map(busyLabel))).toEqual(new Set(["chat (private, on an iPhone)"]));
  expectNoTrace();
  // Its last window leaves: all of it is over.
  host.handlers.chat.release(remote.client, R);
  await until(() => !jobs.some((j) => j.state === "running"));
  expectNoTrace();
});

test("a private agent's turn that fails leaves no bubble that nobody could dismiss, and a private chat starts no plan", async () => {
  await start("live", remote.client, R, { incognito: true });
  rooms().subscribe(remote.client, A, { mountId: R });
  expectNoTrace();
  go("fail");
  await until(() => !jobs.some((j) => j.state === "running"));
  expect(host.taskStatus.visibleFor(SHELL).some((j) => j.state === "failed")).toBe(true);
  expect(host.taskStatus.visibleFor(LOCAL_SHELL)).toEqual([]);
  propose("plan");
  expect(await confirm(remote.client, R)).toMatchObject({ accepted: false, reason: PLAN_UNSAVED });
  expect(item("plan")?.state).toBe("pending");
  expect(host.coreUpdate.busy()).toEqual([]);
  expectNoTrace();
});

for (const kind of ["delegate", "live", "plan"] as const) {
  for (const outcome of ["finishes", "fails", "is stopped", "is cut by a quit"] as const) {
    test(`a saved chat's ${kind} that goes off the record on another device and then ${outcome} is forgotten here`, async () => {
      saveDesktopChat(join(dir, "bean.db"), { id: A, title: `About a ${MARK}`, itemsJson: "[]" });
      rooms().subscribe(LOCAL, A, { mountId: M });
      await start(kind, LOCAL, M);
      expect(stored()).toContain(MARK);
      rooms().subscribe(remote.client, A, { mountId: R });
      seen.length = 0;
      const on = await rooms().intent(remote.client, { ...room().cursor, clientMsgId: crypto.randomUUID(), intent: { type: "setIncognito", on: true } });
      expect(on).toMatchObject({ accepted: true });
      expect(jobs.filter((j) => j.state === "running").every((j) => j.private && j.ownerShellId === SHELL)).toBe(true);
      expect(working(kind === "delegate" ? "delegate" : "live")).toBe(true);
      expectNoTrace();
      if (outcome === "is cut by a quit") {
        host.killChildren();
        expectNoTrace();
        return;
      }
      if (outcome !== "is stopped") go(outcome === "fails" ? "fail" : "ok");
      else if (kind === "delegate") host.delegateTasks.cancel(jobs.find((j) => j.kind === "delegate")!.id);
      else host.liveTasks.stopChat(A);
      await until(() => !working("delegate") && !working("live"));
      await new Promise((r) => setTimeout(r, 30)); // what follows it: Bean's outcome turn, the plan's next move
      expectNoTrace();
    });
  }
}

test("a session Discord got with an unlinked thread is never continued off the record", async () => {
  const db = join(dir, "bean.db");
  saveDesktopChat(db, { id: A, title: "Old", itemsJson: "[]" });
  rooms().subscribe(remote.client, A, { mountId: R });
  await start("delegate", remote.client, R);
  go();
  await until(() => item("delegate")?.state === "done" && !jobs.some((j) => j.state === "running"));
  rmSync(join(tools, "go"));
  await start("live", remote.client, R);
  const receipts = () => room().state.items.flatMap((it) => ("receipt" in it && it.receipt ? [it.receipt.sessionId] : []));
  const ids = [...receipts(), host.liveTasks.cliIdOf(A, "claude")!];
  expect(new Set(ids).size).toBe(2);
  for (const id of ids) expect(unlinkReceipt(db, id, "77")).toBe(true); // what Unlink leaves the thread
  const on = await rooms().intent(remote.client, { ...room().cursor, clientMsgId: crypto.randomUUID(), intent: { type: "setIncognito", on: true } });
  expect(on).toMatchObject({ accepted: true });
  await until(() => !jobs.some((j) => j.kind === "live" && j.state === "running")); // the open one ends
  await until(() => new Set(receipts()).size === 2);
  const rowIds = room().state.items.flatMap((it) => ("receipt" in it && it.receipt ? [it.id] : []));
  for (const rowId of rowIds) {
    expect(await rooms().live(remote.client, { chatId: A, incarnation: room().incarnation, mountId: R, clientMsgId: crypto.randomUUID(), do: "resume", rowId }))
      .toEqual({ refused: "I have no record of that run.", code: "gone" });
  }
  for (const id of ids) expect(findDelegateRun(db, id)).toMatchObject({ run: { surface: "discord", instruction: "" } });
});

test("an idle session Discord also has ends as its chat goes off the record, and says nothing here", async () => {
  const db = join(dir, "bean.db");
  saveDesktopChat(db, { id: A, title: `About a ${MARK}`, itemsJson: "[]" });
  rooms().subscribe(LOCAL, A, { mountId: M });
  await start("delegate", LOCAL, M);
  go();
  await until(() => item("delegate")?.state === "done" && !jobs.some((j) => j.state === "running"));
  // Continued, nothing sent yet: it has no process, so its end comes at once.
  expect(await rooms().live(LOCAL, { chatId: A, incarnation: room().incarnation, mountId: M, clientMsgId: crypto.randomUUID(), do: "resume", rowId: "c1" })).toEqual({ ok: true });
  expect(jobs.find((j) => j.kind === "live")).toMatchObject({ waiting: true });
  expect(unlinkReceipt(db, host.liveTasks.cliIdOf(A, "claude")!, "77")).toBe(true);
  rooms().subscribe(remote.client, A, { mountId: R });
  seen.length = 0;
  const on = await rooms().intent(remote.client, { ...room().cursor, clientMsgId: crypto.randomUUID(), intent: { type: "setIncognito", on: true } });
  expect(on).toMatchObject({ accepted: true });
  expect(host.liveTasks.cliIdOf(A, "claude")).toBeUndefined();
  expect(JSON.stringify(seen)).not.toContain(MARK);
  expect(JSON.stringify(host.taskStatus.visibleFor(LOCAL_SHELL))).not.toContain(MARK);
});

test("a saved row that couldn't be deleted is in no list or search, gets no late work, and goes once asked again", async () => {
  const db = join(dir, "bean.db");
  saveDesktopChat(db, { id: A, title: "Old", itemsJson: JSON.stringify([{ kind: "user", id: "u1", text: "zebra", source: "typed" }]) });
  rooms().subscribe(remote.client, A, { mountId: R });
  await start("delegate", remote.client, R);
  const sql = new DatabaseSync(db);
  sql.exec("CREATE TRIGGER no BEFORE DELETE ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const works = (): string => JSON.stringify([sql.prepare("SELECT * FROM works").all(), sql.prepare("SELECT * FROM work_entries").all()]);
  const before = works();
  seen.length = 0;
  const turnOn = () => rooms().intent(remote.client, { ...room().cursor, clientMsgId: crypto.randomUUID(), intent: { type: "setIncognito", on: true } });
  expect(await turnOn()).toMatchObject({ accepted: false, reason: expect.stringMatching(/disk full/) });
  expect(room().meta.saveError).toMatch(/disk full/);
  const history = host.handlers.chat.history(LOCAL);
  expect(history.list()).toEqual([]);
  expect(history.search("zebra")).toEqual([]);
  expect(seen).toContainEqual({ kind: "delete", id: A });
  expect(host.chatRooms.hasPrivate(LOCAL_SHELL)).toBe(false);
  expect(host.chatRooms.hasPrivate(SHELL)).toBe(true);
  go();
  await until(() => !working("delegate"));
  expect(works()).toBe(before);
  sql.exec("DROP TRIGGER no");
  expect(await turnOn()).toMatchObject({ accepted: true });
  sql.close();
  expect(stored()).not.toContain(MARK);
  expect(stored()).not.toContain("zebra");
});
