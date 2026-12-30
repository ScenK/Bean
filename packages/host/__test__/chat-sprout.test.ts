import { describe, expect, it, vi } from "vitest";
import type { Dispatch, TriggerOutcome } from "@bean/core";
import { buildChatThreadHandlers } from "../src/chat.js";
import { createChatSessions } from "../src/chat-sessions.js";
import { noRooms } from "./no-rooms.js";

const CLIENT = 1;
const A = "a0000000-0000-4000-8000-000000000001";
const B = "a0000000-0000-4000-8000-000000000002";
const THREAD = "c0000000-0000-4000-8000-000000000001";
const OTHER = "c0000000-0000-4000-8000-000000000002";

// Real chat sessions + thread pins (#921); the sprout trigger, history rows and push are fakes.
function setup(room?: { ephemeral: boolean; incognito: boolean }) {
  const saved = new Map<string, string>();
  const threads = buildChatThreadHandlers({
    blocksDelete: () => undefined,
    dbFile: "x",
    getDesktopChat: (_f, id) => (saved.has(id) ? { id, title: "t", itemsJson: saved.get(id)!, noteSlug: null } as never : undefined),
    deleteDesktopChat: (_f, id) => { saved.delete(id); },
    starDesktopChat: () => undefined, renameDesktopChat: () => undefined, groupDesktopChats: () => [],
    renameDesktopChatGroup: () => [], listDesktopChats: () => [],
  });
  const incognito = new Set<string>();
  const push = vi.fn();
  const sproutRun = vi.fn(async (_name: string, _origin: { channel?: string; keepBrief?: boolean }) =>
    ({ status: "started" as const, done: new Promise<TriggerOutcome>(() => {}), jobId: "job-1" }));
  const todoDispatch = vi.fn(async (_t: { routine: string; text: string }, _mode: "run" | "queue", _origin: { channel: string }) =>
    ({ jobId: "job-1", outcome: "next" as const }));
  const deliverSprout = vi.fn(() => false);
  const sessions = createChatSessions({
    rooms: noRooms({ deliverSprout, peek: () => room }),
    isChatClient: (c) => c === CLIENT,
    chat: (async () => ({ reply: "ok" })) as never,
    memory: { open: vi.fn(), release: vi.fn(), isIncognito: (k: string) => incognito.has(k), setIncognito: vi.fn() } as never,
    threads,
    delegateTasks: { start: vi.fn(), cancelMount: vi.fn() },
    liveTasks: { start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), stopMount: vi.fn() } as never,
    push,
    sproutRun: sproutRun as never,
    todoDispatch,
    sproutWork: () => ({ open: { work: "w1" }, asks: true as const }),
  });
  return { sessions, threads, incognito, push, deliverSprout, sproutRun, todoDispatch };
}

const ended = (over: Partial<Dispatch> = {}): Dispatch => ({
  id: "job-1", surface: "desktop", conversation: THREAD, routine: "digest", runIds: [], status: "ok", brief: "3 items",
  createdAt: "2026-11-16T00:00:00.000Z", ...over,
});

describe("a desktop chat's sprout run (#921)", () => {
  it("answers at admission with the job id; its thread is the origin; off the record keeps no brief", async () => {
    const t = setup();
    t.sessions.attach(CLIENT, A);
    expect(await t.sessions.sproutRun(CLIENT, A, "digest", THREAD)).toEqual({ jobId: "job-1" });
    expect(t.sproutRun).toHaveBeenLastCalledWith("digest", { channel: THREAD, keepBrief: true });
    t.incognito.add(A);
    await t.sessions.sproutRun(CLIENT, A, "digest", THREAD);
    expect(t.sproutRun).toHaveBeenLastCalledWith("digest", { channel: THREAD, keepBrief: false });
    t.sproutRun.mockResolvedValueOnce({ status: "refused", reason: "already running" } as never);
    expect(await t.sessions.sproutRun(CLIENT, A, "digest", THREAD)).toEqual({ reason: "already running" });
  });

  it("a window that never entered the private chat keeps no brief either", async () => {
    const t = setup({ ephemeral: true, incognito: true });
    t.sessions.attach(CLIENT, A);
    await t.sessions.sproutRun(CLIENT, A, "digest", THREAD);
    expect(t.sproutRun).toHaveBeenLastCalledWith("digest", { channel: THREAD, keepBrief: false });
  });

  it("refuses a thread another chat holds, and a chat that isn't attached", async () => {
    const t = setup();
    t.sessions.attach(CLIENT, A);
    t.sessions.attach(CLIENT, B);
    await t.sessions.sproutRun(CLIENT, A, "digest", THREAD);
    await expect(t.sessions.sproutRun(CLIENT, B, "digest", THREAD)).rejects.toThrow(/different chat thread/);
    t.threads.bind(B, OTHER);
    await expect(t.sessions.sproutRun(CLIENT, B, "digest", THREAD)).rejects.toThrow(/different chat thread/);
    await expect(t.sessions.sproutRun(CLIENT, "a0000000-0000-4000-8000-00000000000f", "digest", THREAD)).rejects.toThrow();
    expect(t.sproutRun).toHaveBeenCalledTimes(1);
  });

  it("its result goes to its chat with no window open, and is delivered only when that took it (#1927)", async () => {
    const t = setup();
    expect(t.sessions.deliverSprout(ended())).toBe(false); // still owed
    expect(t.deliverSprout.mock.calls).toEqual([[THREAD, { jobId: "job-1", status: "ok", text: expect.stringContaining("<<<\n3 items\n>>>"), open: { work: "w1" }, asks: true }, "digest"]]);
    t.deliverSprout.mockReturnValue(true);
    expect(t.sessions.deliverSprout(ended())).toBe(true);
    expect(t.push).not.toHaveBeenCalled();
  });
});

describe("a desktop todo card's Run now / Queue (#923)", () => {
  it("hands the task over with this chat's thread as origin; off the record it refuses (#1927)", async () => {
    const t = setup();
    t.sessions.attach(CLIENT, A);
    expect(await t.sessions.todoDispatch(CLIENT, A, "nightly", "fix it", "run", THREAD)).toEqual({ jobId: "job-1", outcome: "next" });
    expect(t.todoDispatch).toHaveBeenCalledWith({ routine: "nightly", text: "fix it" }, "run", { channel: THREAD });
    await expect(t.sessions.todoDispatch(CLIENT, A, "nightly", "fix it", "later", THREAD)).rejects.toThrow(/run or queue/);
    await expect(t.sessions.todoDispatch(CLIENT, B, "nightly", "fix it", "queue", THREAD)).rejects.toThrow();
    t.incognito.add(A);
    for (const mode of ["run", "queue"]) {
      expect(await t.sessions.todoDispatch(CLIENT, A, "nightly", "fix it", mode, THREAD)).toEqual({ reason: "This chat is off the record, so it can't queue tasks. Ask in a new chat." });
    }
    expect(t.todoDispatch).toHaveBeenCalledTimes(1);
  });
});

describe("a held sprout or task from a desktop chat (#1673)", () => {
  it("passes the hold back with its words, and force only when the tap asked for it", async () => {
    const t = setup();
    t.sessions.attach(CLIENT, A);
    const blocked = { text: "deploy = busy", canForce: true };
    t.sproutRun.mockResolvedValueOnce({ status: "refused", reason: "it's on hold", blocked } as never);
    expect(await t.sessions.sproutRun(CLIENT, A, "digest", THREAD)).toEqual({ reason: "it's on hold", blocked });
    expect(t.sproutRun).toHaveBeenLastCalledWith("digest", { channel: THREAD, keepBrief: true });
    await t.sessions.sproutRun(CLIENT, A, "digest", THREAD, true);
    expect(t.sproutRun).toHaveBeenLastCalledWith("digest", { channel: THREAD, keepBrief: true }, true);
    await t.sessions.todoDispatch(CLIENT, A, "nightly", "fix it", "run", THREAD, true);
    expect(t.todoDispatch).toHaveBeenLastCalledWith({ routine: "nightly", text: "fix it" }, "run", { channel: THREAD }, true);
  });
});
