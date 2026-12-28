import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dbFile } from "../src/config.js";
import { closeDb, openDb } from "../src/db.js";
import { DESKTOP_CHAT_RETENTION_DAYS, deleteDesktopChat, getDesktopChat, listDesktopChats, renameDesktopChat, saveDesktopChat } from "../src/desktop-chats.js";
import { endChatLeg, entriesOf, hasChatWork, interruptLegs, openChatLeg, openChatPlan, saveChatPlan } from "../src/work-store.js";
import type { PlanProgress } from "../src/plan-progress.js";
import { workRunAct } from "../src/work-actions.js";
import { workAct, workGet, workList, WORK_CHANGED, type WorkFacts, type WorkRecordAction, type WorkRow } from "../src/work-view.js";

const CHAT = "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const facts: WorkFacts = { routines: [], signals: [], groups: [], running: () => undefined };
const T0 = Date.parse("2026-12-27T12:00:00.000Z");
let dir: string;
let file: string;
let clock: number;
const now = () => new Date((clock += 1000));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-chat-work-"));
  file = dbFile(dir);
  clock = T0;
  save();
});
afterEach(() => { closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const save = (id = CHAT, title = "Fix the login") => saveDesktopChat(file, { id, title, itemsJson: "[]" }, now());
let runs = 0;
const begin = (agent: "codex" | "claude" = "codex", threadId = CHAT) => {
  const runId = `run-${++runs}`;
  return { runId, ...openChatLeg(file, { threadId, agent, runId }, now)! };
};
const turn = (status: "ok" | "failed" | "stopped" = "ok", agent: "codex" | "claude" = "codex", summary?: string) => {
  const t = begin(agent);
  endChatLeg(file, t.legId, status, summary, now);
  return t;
};
const row = (id = CHAT): WorkRow => {
  const got = workGet(dir, id, facts, new Date(clock));
  if ("gone" in got) throw new Error("gone");
  return got.work;
};
const act = (id: string, action: WorkRecordAction) => workAct(dir, id, action, facts, now);

describe("a chat's work (#1792)", () => {
  it("is one per chat, named after it, with a leg per turn", () => {
    const a = begin();
    expect(row()).toMatchObject({ id: a.workId, title: "Fix the login", state: "moving", reason: "Codex is working", chat: { threadId: CHAT, agent: "codex", running: true } });
    expect(row().leg).toBeUndefined();
    endChatLeg(file, a.legId, "ok", "Fixed it", now);
    expect(turn("ok", "claude").workId).toBe(a.workId);
    expect(workList(dir, { section: "waiting" }, undefined, facts).items).toHaveLength(1);
    expect(entriesOf(openDb(file), a.workId)).toHaveLength(2);
    renameDesktopChat(file, CHAT, "Login");
    expect(row().title).toBe("Login");
    expect(act(a.workId, { kind: "rename", text: "x" })).toHaveProperty("refused");
  });

  it("isn't made for a chat that isn't saved", () => {
    expect(openChatLeg(file, { threadId: "00000000-0000-4000-8000-000000000000", agent: "codex", runId: "r" })).toBeUndefined();
    expect(workList(dir, { section: "moving" }, undefined, facts).items).toEqual([]);
  });

  it("is ready to read until its chat is looked at, then the owner's turn, for as long as it takes", () => {
    const { workId, legId } = turn("ok", "codex", "Fixed it");
    expect(row()).toMatchObject({ state: "waiting", ask: "read", entryId: legId, reason: "Codex finished", summary: "Fixed it" });
    expect(act(workId, { kind: "seen", entryId: legId })).toMatchObject({ ok: true, work: { state: "moving", reason: "Your turn" } });
    clock += 5 * 86_400_000;
    expect(row()).toMatchObject({ state: "moving", reason: "Your turn" });
    expect(act(workId, { kind: "seen", entryId: "nope" })).toMatchObject({ refused: WORK_CHANGED });
  });

  it("seeing the last of two agents' answers sees both", () => {
    const a = begin("codex");
    const b = begin("claude");
    endChatLeg(file, b.legId, "ok", undefined, now);
    expect(row()).toMatchObject({ ask: "read", reason: "Claude Code finished", entryId: b.legId });
    endChatLeg(file, a.legId, "ok", undefined, now);
    expect(row()).toMatchObject({ reason: "Codex finished", entryId: a.legId });
    act(a.workId, { kind: "seen", entryId: a.legId });
    expect(row().state).toBe("moving");
  });

  it("is stuck on a failed turn, also once seen, until the next one; a stopped turn asks nothing", () => {
    const { workId, legId } = turn("failed", "codex", "No quota left\nmore");
    expect(row()).toMatchObject({ ask: "stuck", stuck: "failed", reason: "Codex failed: No quota left" });
    act(workId, { kind: "seen", entryId: legId });
    expect(row().ask).toBe("stuck");
    turn("stopped");
    expect(row()).toMatchObject({ state: "moving", reason: "Your turn" });
  });

  it("a restart interrupts only a turn that was running", () => {
    const { workId, legId } = turn();
    act(workId, { kind: "seen", entryId: legId });
    interruptLegs(openDb(file), [], now);
    expect(row()).toMatchObject({ state: "moving", reason: "Your turn" });
    const { runId } = begin();
    interruptLegs(openDb(file), [runId], now);
    expect(row().chat).toMatchObject({ running: true });
    interruptLegs(openDb(file), [], now);
    expect(row()).toMatchObject({ ask: "stuck", stuck: "interrupted" });
  });

  it("closes with Done, not under a running agent or a newer answer, and the next turn opens it again", async () => {
    const first = begin();
    expect(act(first.workId, { kind: "done" })).toMatchObject({ refused: "An agent is still working in this chat" });
    endChatLeg(file, first.legId, "ok", undefined, now);
    const second = turn();
    expect(act(first.workId, { kind: "done", entryId: first.legId })).toMatchObject({ refused: WORK_CHANGED });
    expect(act(first.workId, { kind: "done", entryId: second.legId })).toMatchObject({ ok: true, work: { state: "closed", closeReason: "accepted" } });
    expect(act(first.workId, { kind: "done" })).toHaveProperty("ok");
    expect(act(first.workId, { kind: "reopen" })).toMatchObject({ work: { ask: "read", entryId: second.legId } });
    act(first.workId, { kind: "done" });
    expect(begin()).toMatchObject({ workId: first.workId });
    expect(row()).toMatchObject({ id: first.workId, state: "moving" });
    expect(await workRunAct(dir, first.workId, { kind: "retry", entryId: second.legId }, { facts: async () => facts } as never)).toMatchObject({ refused: "Go on with this work in its chat" });
  });

  it("keeps its chat past 90 days while it is open, and stays when the chat goes", () => {
    const { workId, legId } = turn();
    const late = new Date(T0 + (DESKTOP_CHAT_RETENTION_DAYS + 5) * 86_400_000);
    expect(listDesktopChats(file, late)).toMatchObject([{ id: CHAT, work: true }]);
    act(workId, { kind: "done", entryId: legId });
    expect(listDesktopChats(file, late)).toEqual([]);
    expect(row(workId)).toMatchObject({ closeReason: "accepted", chat: { agent: "codex" } });
    expect(row(workId).chat).not.toHaveProperty("threadId");
  });

  it("deleting the chat closes it without its link, for good", () => {
    const a = begin();
    deleteDesktopChat(file, CHAT);
    expect(row(a.workId)).toMatchObject({ state: "closed", closeReason: "dismissed" });
    expect(row(a.workId).chat).not.toHaveProperty("threadId");
    endChatLeg(file, a.legId, "ok", "late", now);
    expect(row(a.workId).state).toBe("closed");
    expect(act(a.workId, { kind: "reopen" })).toMatchObject({ refused: "Its chat was deleted" });
  });

  it("going off the record leaves nothing, and a late result is dropped", () => {
    const a = begin();
    deleteDesktopChat(file, CHAT, true);
    expect(getDesktopChat(file, CHAT)).toBeUndefined();
    expect(endChatLeg(file, a.legId, "ok", "late", now)).toBe(false);
    expect(hasChatWork(file, CHAT)).toBe(false);
    expect(openDb(file).prepare("SELECT (SELECT COUNT(*) FROM works) + (SELECT COUNT(*) FROM work_entries) AS n").get()).toEqual({ n: 0 });
  });
});

describe("a chat's plan (#1793)", () => {
  const at = (current: number, over: Partial<PlanProgress> = {}): PlanProgress => ({
    planId: "p1", steps: [{ id: "impl", who: "claude" }, { id: "test", who: "command" }, { id: "review", who: "codex" }],
    statuses: ["passed", "passed", "passed"].map((s, i) => (i < current ? s : i === current ? "running" : "pending")) as PlanProgress["statuses"],
    rounds: [0, 0, 0], current, state: "running", ...over,
  });
  const start = (p = at(0)) => openChatPlan(file, CHAT, p, now)!;
  const to = (id: string, p: PlanProgress) => saveChatPlan(file, id, p, now);
  const plan = () => entriesOf(openDb(file), row().id).findLast((e) => e.kind === "plan")!;

  it("is one entry that says where the plan is, whatever its agents' turns come to", () => {
    const { id, workId } = start();
    expect(row()).toMatchObject({ state: "moving", reason: "Step 1 of 3 · Claude Code", chat: { agent: "claude", running: true, threadId: CHAT } });
    turn("ok", "claude"); // its first step's turn: not "Ready to read"
    to(id, at(1));
    expect(row()).toMatchObject({ state: "moving", reason: "Step 2 of 3 · Check" });
    expect(row().chat).not.toHaveProperty("agent");
    expect(act(workId, { kind: "done" })).toMatchObject({ refused: "A plan is still on in this chat" });
    for (const state of ["checkpoint", "paused"] as const) {
      to(id, at(2, { state }));
      expect(row()).toMatchObject({ state: "waiting", ask: "decide", entryId: id, reason: "Plan is waiting for your OK at step 3 of 3" });
    }
    expect(entriesOf(openDb(file), workId).filter((e) => e.kind === "plan")).toHaveLength(1);
  });

  it("done is ready to read until the chat is looked at, stopped is the owner's turn", () => {
    const { id, workId } = start();
    to(id, at(2, { state: "done" }));
    expect(row()).toMatchObject({ ask: "read", entryId: id, reason: "Plan finished" });
    expect(act(workId, { kind: "seen", entryId: id })).toMatchObject({ ok: true, work: { state: "moving", reason: "Your turn" } });
    const next = start(at(0, { planId: "p2" }));
    to(next.id, at(0, { planId: "p2", state: "stopped" }));
    expect(row()).toMatchObject({ state: "moving", reason: "Your turn" });
    expect(act(workId, { kind: "done" })).toMatchObject({ ok: true, work: { state: "closed" } });
    start(at(0, { planId: "p3" })); // a new one opens it again
    expect(row()).toMatchObject({ state: "moving", reason: "Step 1 of 3 · Claude Code" });
  });

  it("expired or failed is stuck, and a later turn goes on from there", () => {
    const { id } = start();
    to(id, at(2, { state: "interrupted", expired: true }));
    expect(row()).toMatchObject({ ask: "stuck", stuck: "interrupted", reason: "Plan expired at step 3 of 3. Open the chat to go on." });
    to(id, at(2, { state: "failed" }));
    expect(row()).toMatchObject({ ask: "stuck", stuck: "failed", reason: "Plan failed at step 3 of 3" });
    turn("stopped");
    expect(row()).toMatchObject({ state: "moving", reason: "Your turn" });
  });

  it("a restart interrupts it at its step, but never one of this process", () => {
    const { id } = start();
    begin("codex"); // the agent of its third step
    to(id, at(2));
    interruptLegs(openDb(file), ["p1"], now);
    expect(plan()).toMatchObject({ payload: { state: "running" } });
    interruptLegs(openDb(file), [], now);
    expect(plan()).toMatchObject({ id, finishedAt: expect.any(String), payload: { state: "interrupted", current: 2, statuses: ["passed", "passed", "interrupted"] } });
    expect(row()).toMatchObject({ ask: "stuck", stuck: "interrupted", entryId: id, reason: "Interrupted at step 3 of 3. Nothing is running." });
  });

  it("a quit during an agent's step still says which step, also once the recovery ends that agent's turn", () => {
    const { id } = start();
    begin("claude");
    to(id, at(0, { state: "interrupted", statuses: ["interrupted", "pending", "pending"] }));
    interruptLegs(openDb(file), [], now);
    expect(row()).toMatchObject({ ask: "stuck", entryId: id, reason: "Interrupted at step 1 of 3. Nothing is running." });
    const later = begin("claude"); // the owner went on without the plan
    interruptLegs(openDb(file), [], now);
    expect(row()).toMatchObject({ ask: "stuck", entryId: later.legId, reason: "Bean stopped before Claude Code finished. Nothing was re-run." });
  });

  it("a restart at a checkpoint says the step never started, and one after a failed check keeps that", () => {
    const { id } = start();
    to(id, at(2, { state: "checkpoint", statuses: ["passed", "passed", "waiting"] }));
    interruptLegs(openDb(file), [], now);
    expect(plan()).toMatchObject({ payload: { statuses: ["passed", "passed", "pending"] } });
    const second = start(at(0, { planId: "p2" }));
    to(second.id, at(1, { planId: "p2", state: "paused", statuses: ["passed", "failed", "pending"] }));
    interruptLegs(openDb(file), [], now);
    expect(plan()).toMatchObject({ payload: { state: "interrupted", statuses: ["passed", "failed", "pending"] } });
  });

  it("goes with a chat that goes off the record, and isn't made for one that isn't saved", () => {
    const { id, workId } = start();
    deleteDesktopChat(file, CHAT, true);
    to(id, at(1));
    expect(entriesOf(openDb(file), workId)).toEqual([]);
    expect(openChatPlan(file, CHAT, at(1), now)).toBeUndefined();
    expect(hasChatWork(file, CHAT)).toBe(false);
  });
});
