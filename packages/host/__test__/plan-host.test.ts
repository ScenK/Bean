import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { claimSchedulerLease, releaseSchedulerLease, type ChatItem, type InteractivePlan, type PlanUpdate } from "@bean/core";
import { DISCONNECT_GRACE_MS, HEARTBEAT_TIMEOUT_MS } from "../src/attachments.js";
import { busyLabel, LEASE_LOST } from "../src/core-update.js";
import { createHost } from "../src/host.js";

// #1948: the whole host, one real plan of two commands: whatever it tells by chat, not by window.
test("a waiting plan is told by its chat, counted apart from a running one, and keeps its chat", async () => {
  const [A, M] = ["a0000000-0000-4000-8000-000000000001", "c0000000-0000-4000-8000-000000000001"];
  const dir = mkdtempSync(join(tmpdir(), "bean-plan-host-"));
  const project = join(dir, "project");
  mkdirSync(project);
  writeFileSync(join(dir, "projects.json"), JSON.stringify([{ name: "p", path: project }]));
  const quit: (() => void)[] = [];
  const moves: [string, PlanUpdate][] = [];
  const pushes: unknown[][] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: (...p) => { pushes.push(p); }, onPlan: (chatId, e) => { moves.push([chatId, e]); }, onJobs: vi.fn(),
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === 1, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    const { chat } = host.handlers;
    const busy = (): string[] => host.coreUpdate.busy().filter((b) => b.kind === "plan").map(busyLabel);
    chat.attach(1, M);
    host.handlers.rooms!.send(1, { chatId: A, mountId: M, clientMsgId: crypto.randomUUID(), message: "ship it", source: "typed", create: {} });
    await vi.waitFor(() => expect(host.coreUpdate.busy()).toEqual([])); // no API key: Bean's turn fails
    const room = host.chatRooms.open(A)!;
    const plan: InteractivePlan = { projectPath: project, steps: [{ kind: "command", id: "a", command: "true" }, { kind: "command", id: "b", command: "sleep 30", checkpoint: "push" }] };
    room.apply({ type: "card", step: "propose", cards: [{ kind: "plan", id: "card", plan, state: "pending" } as ChatItem] });
    const said = () => ({ chatId: A, incarnation: room.incarnation, mountId: M, clientMsgId: crypto.randomUUID() });
    host.handlers.rooms.subscribe(1, A, { mountId: M });
    expect(await host.handlers.rooms.card(1, { ...said(), cardId: "card", do: "confirm" })).toMatchObject({ accepted: true });
    await vi.waitFor(() => expect(room.activity.plan).toBe("checkpoint"));
    expect(room.activity).toMatchObject({ working: false, awaiting: true, planNotice: { stepId: "b", step: 2, state: "checkpoint", cause: "system" } });
    const [chatId, at] = moves.at(-1)!;
    expect(chatId).toBe(A);
    expect(at).toMatchObject({ state: "checkpoint", expiresAt: room.meta.plan!.expiresAt });
    expect(pushes.at(-1)).toEqual([M, "plan", { ...at, mountId: M }]);
    expect(busy()).toEqual(["plan 1 chat plan(s) waiting for approval"]);
    expect(chat.history(1).delete(A, { force: true })).toMatchObject({ running: true });

    // Another computer in the chat approves at the same moment: one of them does it (#1972).
    const R = "c0000000-0000-4000-8000-000000000002";
    const shell = host.attachments.attach("5a000000-0000-4000-8000-00000000000a", vi.fn());
    if (!shell.ok) throw new Error(shell.message);
    chat.attach(shell.clientId, R);
    host.handlers.rooms.subscribe(shell.clientId, A, { mountId: R });
    const approve = { ...said(), do: "approve" as const, planId: at.planId, generation: at.generation, stepId: "b" };
    const both = await Promise.all([host.handlers.rooms.plan(1, approve), host.handlers.rooms.plan(shell.clientId, { ...approve, mountId: R })]);
    expect(both).toEqual([{ ok: true }, { refused: expect.any(String), actedBy: "mac" }]);
    await vi.waitFor(() => expect(room.activity).toMatchObject({ working: true, awaiting: false }));
    expect(busy()).toEqual(["plan 1 chat plan(s) running"]);
    expect(await host.handlers.rooms.plan(1, { ...said(), do: "stop", planId: at.planId })).toEqual({ ok: true });
    expect(busy()).toEqual([]);
  } finally {
    for (const fn of quit) fn();
  }
});

// #1951: a real command in a real plan, seen as a process.
const running = async () => {
  const [A, M, R] = ["a0000000-0000-4000-8000-000000000001", "c0000000-0000-4000-8000-000000000001", "c0000000-0000-4000-8000-000000000002"];
  const dir = mkdtempSync(join(tmpdir(), "bean-plan-host-"));
  const project = join(dir, "project");
  mkdirSync(project);
  writeFileSync(join(dir, "projects.json"), JSON.stringify([{ name: "p", path: project }]));
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === 1, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  const { chat } = host.handlers;
  const at = host.attachments.attach("5a000000-0000-4000-8000-00000000000a", vi.fn());
  if (!at.ok) throw new Error(at.message);
  chat.attach(at.clientId, R);
  const say = (mountId: string, message: string, create?: object) => host.handlers.rooms.send(at.clientId, { chatId: A, mountId, clientMsgId: crypto.randomUUID(), message, source: "typed", ...(create ? { create } : {}) });
  say(R, "ship it", {});
  await vi.waitFor(() => expect(host.coreUpdate.busy()).toEqual([]));
  host.handlers.rooms.subscribe(at.clientId, A, { mountId: R });
  const room = host.chatRooms.open(A)!;
  const plan: InteractivePlan = { projectPath: project, steps: [{ kind: "command", id: "a", command: "echo $$ > pid; exec sleep 30" }] };
  room.apply({ type: "card", step: "propose", cards: [{ kind: "plan", id: "card", plan, state: "pending" } as ChatItem] });
  const start = () => host.handlers.rooms.card(at.clientId, { chatId: A, incarnation: room.incarnation, mountId: R, clientMsgId: crypto.randomUUID(), cardId: "card", do: "confirm" });
  const pid = (): number => Number(readFileSync(join(project, "pid"), "utf8"));
  const alive = (): boolean => { try { process.kill(pid(), 0); return true; } catch { return false; } };
  return { host, chat, room, A, M, R, client: at.clientId, dir, start, alive, done: () => { for (const fn of quit) fn(); } };
};

test("a saved chat's plan runs on past a lost shell's grace, and the next window finds it (#1951)", async () => {
  const t = await running();
  try {
    expect(await t.start()).toMatchObject({ accepted: true });
    await vi.waitFor(() => expect(t.alive()).toBe(true));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    t.host.attachments.heartbeat(t.host.attachments.attach("5a000000-0000-4000-8000-00000000000a", vi.fn()).generation);
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + DISCONNECT_GRACE_MS);
    vi.useRealTimers();
    expect(t.chat.holder(t.R)).toBeUndefined();
    expect(t.alive()).toBe(true);
    t.chat.attach(1, t.M);
    expect(t.host.handlers.rooms.subscribe(1, t.A, { mountId: t.M })).toMatchObject({ meta: { plan: { cardId: "card" } } });
    expect(t.room.activity.working).toBe(true);
  } finally { vi.useRealTimers(); t.done(); }
});

test("a lost lease ends a running plan and its command, and refuses the next start (#1951)", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const t = await running();
  const stops = [vi.spyOn(t.host.liveTasks, "stopAll"), vi.spyOn(t.host.delegateTasks, "cancelAll")];
  try {
    expect(await t.start()).toMatchObject({ accepted: true });
    await vi.waitFor(() => expect(t.alive()).toBe(true));
    const db = join(t.dir, "bean.db");
    releaseSchedulerLease(db, t.host.schedulerLease.holderId());
    claimSchedulerLease(db, "other", "bean-core", Date.now(), 90_000);
    vi.advanceTimersByTime(30_000);
    expect(t.host.schedulerLease.held()).toBe(false);
    for (const stop of stops) expect(stop).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(t.alive()).toBe(false));
    expect(t.host.coreUpdate.busy().filter((b) => b.kind === "plan")).toEqual([]);
    expect(t.room.activity.working).toBe(false);
    expect(await t.start()).toMatchObject({ accepted: false, reason: LEASE_LOST });
  } finally { vi.useRealTimers(); t.done(); }
});
