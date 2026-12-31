import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatWorkSessions, dbFile, findDelegateRun, deleteDesktopChat, interruptLegs, HOME_THREAD_ID, saveDesktopChat, workGet, type LiveSessionCallbacks, type PlanProgress, type WorkFacts } from "@bean/core";
import { createChatWork } from "../src/chat-work.js";
import { createLiveTasks, type LiveBinding } from "../src/live-tasks.js";
import { createPlanTasks } from "../src/plan-tasks.js";

const CHAT = "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const facts: WorkFacts = { routines: [], signals: [], groups: [], running: () => undefined };
let dir: string;
let pins: Map<string, string>;
let work: ReturnType<typeof createChatWork>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-chat-work-"));
  pins = new Map();
  work = createChatWork({ dbFile: dbFile(dir), threadOf: (m) => pins.get(m), projectName: async (p) => (p === "/proj" ? "Proj" : undefined) });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const save = (mount = "m1") => {
  saveDesktopChat(dbFile(dir), { id: CHAT, title: "Fix it", itemsJson: "[]" });
  pins.set(mount, CHAT);
};
const detail = () => { const d = workGet(dir, CHAT, facts); return "gone" in d ? undefined : d; };
const legs = () => detail()?.entries.map((e) => (e.kind === "leg" ? e.status : e.kind)) ?? [];
const delegate = { runId: "t1", agent: "claude" as const, projectPath: "/proj", at: { mountId: "m1" } };

describe("a delegate's run", () => {
  it("goes on record as it begins, with the project it ran in", async () => {
    save();
    work.begin(delegate);
    expect(legs()).toEqual(["running"]);
    work.end("t1", { status: "ok", summary: "All done" });
    await new Promise((r) => setTimeout(r));
    expect(detail()).toMatchObject({ work: { ask: "read", summary: "All done", project: "Proj" } });
    expect(work.running()).toEqual([]);
  });

  it("keeps its CLI session (#1840)", () => {
    save();
    work.begin(delegate);
    work.session("t1", "sess-1");
    const db = new DatabaseSync(dbFile(dir));
    expect(chatWorkSessions(db, CHAT)).toEqual(["sess-1"]);
    work.begin({ ...delegate, runId: "t2" });
    work.session("t2", "sess-2");
    expect(chatWorkSessions(db, CHAT).sort()).toEqual(["sess-1", "sess-2"]);
    db.close();
  });

  it("is never written for Home, a released chat or a start that ran nothing", () => {
    pins.set("home", HOME_THREAD_ID);
    work.begin({ ...delegate, at: { mountId: "home" } });
    expect(work.running()).toEqual([]);
    work.begin({ ...delegate, runId: "t2" });
    work.release("m1");
    work.end("t3", { status: "failed" });
    save();
    expect(detail()).toBeUndefined();
  });
});

describe("a delegate's run named by its chat (#1920)", () => {
  const run = (threadId: string, runId = "t1") => ({ ...delegate, runId, at: { threadId } });

  it("goes on the chat's work with no window, never on Home's or an off-the-record chat's", () => {
    work.begin(run(CHAT));
    work.end("t1", { status: "ok" });
    saveDesktopChat(dbFile(dir), { id: CHAT, title: "Fix it", itemsJson: "[]" });
    expect(detail()).toBeUndefined(); // it had no saved row
    work.begin(run(HOME_THREAD_ID, "t2"));
    work.begin(run(CHAT, "t3"));
    work.release("m1", CHAT);
    expect(work.running()).toEqual(["t3"]);
    work.end("t3", { status: "ok", summary: "Done" });
    expect(legs()).toEqual(["ok"]);
  });
});

describe("a chat that goes off the record (#1971)", () => {
  const progress: PlanProgress = { planId: "p1", steps: [{ id: "s1", who: "claude" }], statuses: ["running"], rounds: [0], current: 0, state: "running" };
  const rows = (): number => {
    const db = new DatabaseSync(dbFile(dir));
    try { return (db.prepare("SELECT (SELECT COUNT(*) FROM works) + (SELECT COUNT(*) FROM work_entries) AS n").get() as { n: number }).n; } finally { db.close(); }
  };

  it("gets no late write, a project name still being looked up included", async () => {
    const dark = new Set<string>();
    let named = (_: string): void => {};
    work = createChatWork({
      dbFile: dbFile(dir), threadOf: (m) => pins.get(m), isPrivate: (id) => dark.has(id),
      projectName: () => new Promise((r) => { named = r; }),
    });
    save();
    work.begin({ runId: "r1", agent: "claude", projectPath: "/proj", at: { threadId: CHAT } });
    work.plan(CHAT, progress, "/proj");
    expect(work.running()).toEqual(["r1", "p1"]);
    const before = JSON.stringify(detail());
    // Its row couldn't be deleted, so its work is still there: nothing may change it.
    dark.add(CHAT);
    work.forget(CHAT);
    expect(work.running()).toEqual([]);
    named("Proj");
    await new Promise((r) => setImmediate(r));
    work.session("r1", "sess");
    work.end("r1", { status: "ok", summary: "walrus" });
    work.plan(CHAT, { ...progress, state: "done" }, "/proj");
    work.begin({ runId: "r2", agent: "claude", projectPath: "/proj", at: { mountId: "m1" } });
    work.plan(CHAT, { ...progress, planId: "p2" }, "/proj");
    expect(JSON.stringify(detail())).toBe(before);
    // Deleted at last: nothing brings it back.
    deleteDesktopChat(dbFile(dir), CHAT, true);
    work.begin({ runId: "r3", agent: "claude", projectPath: "/proj", at: { threadId: CHAT } });
    expect(rows()).toBe(0);
  });
});

describe("a live session's turns", () => {
  const live = (agent: "claude" | "codex", bound?: LiveBinding) => {
    const cbs: LiveSessionCallbacks[] = [];
    const link = { on: bound };
    let n = 0;
    const tasks = createLiveTasks({
      dir, enabledClis: () => ["claude", "codex"], cliModels: () => [], projectAllowed: async () => true, newId: () => `s${++n}`, send: () => {},
      boundOf: () => link.on, bindingActive: () => true, onTurnBegin: work.begin, onTurnEnd: work.end, onTurnSession: work.session,
      engine: (_req, cb) => { cbs.push(cb); return { pid: undefined, send: () => true, stop: () => {}, interrupt: () => true } as never; },
    });
    return { tasks, cbs, start: () => tasks.start({ chatId: CHAT, clientId: 1, mountId: "m1" }, { agent, projectPath: "/proj", ask: "go", history: [] }) };
  };
  const owner = { chatId: CHAT, clientId: 1, mountId: "m1" };
  const done = (cb: LiveSessionCallbacks, result = "ok", more = {}) => cb.onTurnComplete?.({ result, ...more } as never);

  it("are one leg each, however many signs of a turn there are", async () => {
    save();
    const { cbs, start, tasks } = live("claude");
    const r = await start() as { sessionId: string };
    cbs[0]!.onTurnStart?.();
    cbs[0]!.onConsumed?.(1);
    cbs[0]!.onText?.("hm");
    expect(legs()).toEqual(["running"]);
    expect(work.running()).toHaveLength(1);
    done(cbs[0]!);
    expect(legs()).toEqual(["ok"]);
    // Idle between turns: an end is no failure.
    tasks.send(owner, r.sessionId, "more");
    cbs[0]!.onTurnStart?.();
    done(cbs[0]!, "", { interrupted: true });
    cbs[0]!.onExit?.();
    expect(legs()).toEqual(["ok", "stopped"]);
  });

  it("keep their CLI session, so a plan chat reopened after a restart still leaves the run log off the record (#1840)", async () => {
    save();
    const { cbs, start, tasks } = live("claude");
    const r = await start() as { sessionId: string };
    cbs[0]!.onSessionId?.("sess-plan");
    done(cbs[0]!);
    tasks.send(owner, r.sessionId, "more");
    tasks.forceKillAll(); // no end, so no receipt; the saved transcript ("[]") names no session
    const db = new DatabaseSync(dbFile(dir));
    expect(chatWorkSessions(db, CHAT)).toEqual(["sess-plan", "sess-plan"]);
    db.close();
    const run = () => findDelegateRun(dbFile(dir), "sess-plan", () => true, "desktop");
    expect(run()).toMatchObject({ run: { instruction: "go" } });
    expect(deleteDesktopChat(dbFile(dir), CHAT, true)).toMatchObject([{ sessionId: "sess-plan", instruction: "" }]);
    expect(run()).toMatchObject({ refusal: expect.any(String) });
  });

  it("go on record with no window in the chat; one with no saved chat goes with it", async () => {
    save();
    const { start, cbs } = live("codex");
    pins.clear(); // no window has it
    await start();
    expect(legs()).toEqual(["running"]);
    done(cbs[0]!);
    expect(legs()).toEqual(["ok"]);
    deleteDesktopChat(dbFile(dir), CHAT, true);
    const off = live("claude");
    await off.start();
    work.release("m1", CHAT);
    save(); // a chat saved under that id later gets nothing of it
    done(off.cbs[0]!);
    expect(detail()).toBeUndefined();
  });

  it("fail with the session, stop with it, and stay running when the host quits", async () => {
    save();
    const { cbs, start, tasks } = live("codex");
    await start();
    cbs[0]!.onExit?.(new Error("crashed"));
    const r = await start() as { sessionId: string };
    tasks.stop(owner, r.sessionId);
    cbs[1]!.onExit?.();
    await start();
    tasks.forceKillAll();
    cbs[2]!.onExit?.();
    expect(legs()).toEqual(["failed", "stopped", "running"]);
  });

  it("stay on the chat's one work while a linked session runs without its window, and after it is back", async () => {
    save();
    const bound = { desktopId: CHAT, generation: "g1" };
    const { cbs, start, tasks } = live("codex", bound);
    const r = await start() as { sessionId: string };
    tasks.releaseMount("m1"); // the window (a remote shell) went away mid-turn
    work.release("m1");
    pins.clear();
    done(cbs[0]!);
    expect(tasks.boundSend(bound, r.sessionId, "and this")).toEqual({ ok: true });
    done(cbs[0]!);
    pins.set("m2", CHAT);
    tasks.attachBound({ chatId: CHAT, clientId: 2, mountId: "m2" });
    tasks.send({ chatId: CHAT, clientId: 2, mountId: "m2" }, r.sessionId, "last");
    expect(legs()).toEqual(["ok", "ok", "running"]);
    expect(detail()!.entries.map((e) => e.workId)).toEqual(Array(3).fill(detail()!.work.id));
  });
});

describe("a plan (#1793)", () => {
  const at = (over: Partial<PlanProgress> = {}): PlanProgress =>
    ({ planId: "p1", steps: [{ id: "a", who: "command" }], statuses: ["running"], rounds: [0], current: 0, state: "running", ...over });

  it("is one entry of its chat's work, with the project, and is this process's own until it is over", async () => {
    save();
    work.plan(CHAT, at(), "/proj");
    work.plan(CHAT, at({ state: "paused" }), "/proj");
    await new Promise((r) => setTimeout(r));
    expect(detail()).toMatchObject({ work: { ask: "decide", project: "Proj" }, entries: [{ kind: "plan", runId: "p1" }] });
    expect(work.running()).toEqual(["p1"]);
    work.plan(CHAT, at({ state: "done", statuses: ["passed"] }), "/proj");
    expect(work.running()).toEqual([]);
    work.plan(CHAT, at({ state: "done", statuses: ["passed"] }), "/proj"); // its note was undone: pushed again
    expect(legs()).toEqual(["plan"]);
  });

  it("given to another agent (#1849): the old plan's entry has ended, and the finished one leaves nothing waiting on it", async () => {
    save();
    let n = 0;
    const cbs: LiveSessionCallbacks[] = [];
    const tasks = createLiveTasks({
      dir, enabledClis: () => ["claude", "codex"], cliModels: () => [], projectAllowed: async () => true, newId: () => `s${++n}`, send: (e) => plans.observe(CHAT, e),
      onTurnBegin: work.begin, onTurnEnd: work.end, onTurnSession: work.session,
      engine: (_req, cb) => { cbs.push(cb); return { pid: undefined, send: () => true, stop: () => {}, interrupt: () => true } as never; },
    });
    const unused = async (): Promise<never> => { throw new Error("not in this plan"); };
    let last: import("@bean/core").PlanUpdate | undefined;
    let ids = 0;
    const plans = createPlanTasks({
      live: tasks, ownerOf: (chatId) => ({ chatId, clientId: 1, mountId: "m1" }), saved: () => true, enabledClis: () => ["claude", "codex"], projectAllowed: async () => true,
      runCommand: unused, evaluate: unused, summarize: unused, saveNote: unused, archiveNote: unused, record: work.plan, push: (_k, e) => { last = e; }, newId: () => `p${++ids}`,
    });
    const tick = () => new Promise((r) => setTimeout(r, 5));
    await plans.start(CHAT, { projectPath: "/proj", steps: [{ kind: "delegate", id: "a", cli: "codex", instruction: "go" }] });
    await tick();
    cbs[0]!.onTurnComplete({ result: "", failed: "no credits" } as never);
    await tick();
    expect(detail()!.work).toMatchObject({ state: "waiting", ask: "decide" });
    expect(await plans.reassign(CHAT, "p1", "a", "claude", last!.generation)).toEqual({ ok: true });
    await tick();
    const planEntries = () => detail()!.entries.filter((e) => e.kind === "plan");
    expect(planEntries().map((e) => [e.runId, e.finishedAt !== undefined])).toEqual([["p1", true], ["p2", false]]);
    expect(work.running()).toContain("p2");
    expect(work.running()).not.toContain("p1");
    cbs[1]!.onTurnComplete({ result: "done" } as never);
    await tick();
    expect(last).toMatchObject({ planId: "p2", state: "done" });
    expect(detail()!.work).toMatchObject({ ask: "read" }); // the finished plan, not a decision or a failure
  });

  it("cut off by a quit during a live agent's step says which step after the restart", async () => {
    save();
    const tasks = createLiveTasks({
      dir, enabledClis: () => ["codex"], cliModels: () => [], projectAllowed: async () => true, newId: () => "s1", send: () => {},
      onTurnBegin: work.begin, onTurnEnd: work.end, onTurnSession: work.session,
      engine: () => ({ pid: undefined, send: () => true, stop: () => {}, interrupt: () => true }) as never,
    });
    const unused = async (): Promise<never> => { throw new Error("not in this plan"); };
    const plans = createPlanTasks({
      live: tasks, ownerOf: (chatId) => ({ chatId, clientId: 1, mountId: "m1" }), saved: () => true, enabledClis: () => ["codex"], projectAllowed: async () => true,
      runCommand: unused, evaluate: unused, summarize: unused, saveNote: unused, archiveNote: unused, record: work.plan, push: () => {}, newId: () => "p1",
    });
    await plans.start(CHAT, { projectPath: "/proj", steps: [{ kind: "delegate", id: "a", cli: "codex", instruction: "go" }, { kind: "command", id: "b", command: "true" }] });
    await new Promise((r) => setTimeout(r, 20));
    expect(legs()).toEqual(["plan", "running"]);
    plans.releaseAll(); // the host's order on quit
    tasks.forceKillAll();
    await new Promise((r) => setTimeout(r, 5));
    interruptLegs(new DatabaseSync(dbFile(dir)));
    expect(detail()!.work).toMatchObject({ ask: "stuck", reason: "Interrupted at step 1 of 2. Nothing is running." });
    expect(legs()).toEqual(["plan", "interrupted"]);
  });

  it("leaves nothing once its chat went off the record, also when that is saved again", () => {
    save();
    work.plan(CHAT, at(), "/proj");
    deleteDesktopChat(dbFile(dir), CHAT, true);
    save();
    work.plan(CHAT, at({ state: "paused" }), "/proj");
    work.plan(CHAT, at({ state: "interrupted" }), "/proj");
    expect(detail()).toBeUndefined();
  });
});
