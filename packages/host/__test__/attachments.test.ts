import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatRequest, ConverseResult } from "@bean/core";
import {
  createAttachments, shellClientId, DISCONNECT_GRACE_MS, HEARTBEAT_TIMEOUT_MS, IDLE_TAKEOVER_S, REPLAY_LIMIT, StaleAttachmentError,
  type AttachmentMessage, type AttachResult,
} from "../src/attachments.js";
import { createChatSessions } from "../src/chat-sessions.js";
import { noRooms } from "./no-rooms.js";

const SHELL_A = "5a000000-0000-4000-8000-00000000000a";
const SHELL_B = "5b000000-0000-4000-8000-00000000000b";
const LOCAL = 1; // the in-process chat window (a webContents id)
const L = "a0000000-0000-4000-8000-000000000001";
const R = "a0000000-0000-4000-8000-000000000002";
const R2 = "a0000000-0000-4000-8000-000000000003";

// Real chat sessions + attachments, as createHost wires them; the registries behind them are spies.
function setup() {
  let chatImpl = async (_req: ChatRequest, _c: number, _k: string, _signal: AbortSignal): Promise<ConverseResult> => ({ reply: "ok" });
  const memory = {
    open: vi.fn(), release: vi.fn(), isIncognito: vi.fn(() => false), setIncognito: vi.fn(),
  };
  const delegateTasks = { start: vi.fn(async () => "t"), cancelMount: vi.fn(), hasMount: vi.fn((_id: string) => false) };
  const liveTasks = {
    start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), releaseMount: vi.fn(),
    hasWorkingClient: vi.fn((_c: number) => false),
  };
  const local = vi.fn();
  const attachments = createAttachments({
    holder: (id) => sessions.holder(id), clientOf: (id) => sessions.clientOf(id), ofClient: (c) => sessions.ofClient(c),
    expire: (c) => sessions.expireClient(c), release: (c) => sessions.releaseClient(c),
    // As createHost wires it.
    working: (c) => liveTasks.hasWorkingClient(c) || sessions.ofClient(c).some((id) => sessions.hasBeanTurn(id) || delegateTasks.hasMount(id)),
  });
  const push = attachments.push(local);
  const sessions = createChatSessions({
    rooms: noRooms(),
    isChatClient: (c) => c === LOCAL || attachments.isClient(c),
    chat: ((req: ChatRequest, c: number, k: string, signal: AbortSignal) => chatImpl(req, c, k, signal)) as never,
    memory: memory as never,
    threads: { release: vi.fn(), setIncognito: vi.fn(), pinnedOf: () => undefined, holdersOf: () => [] } as never,
    delegateTasks, liveTasks: liveTasks as never, push,
  });
  const inbox = (): { msgs: AttachmentMessage[]; send: (m: AttachmentMessage) => void } => {
    const msgs: AttachmentMessage[] = [];
    return { msgs, send: (m) => msgs.push(m) };
  };
  return { sessions, attachments, push, local, memory, delegateTasks, liveTasks, inbox, setChat: (fn: typeof chatImpl) => { chatImpl = fn; } };
}

// An attach that must succeed.
const ok = (r: AttachResult): { generation: number; clientId: number } => {
  if (!r.ok) throw new Error(`busy: ${JSON.stringify(r.busy)}`);
  return r;
};

const seqs = (msgs: AttachmentMessage[]): number[] => msgs.flatMap((m) => (m.type === "push" ? [m.seq] : []));

describe("attachments", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("a reconnect inside the grace replays the missed events once, and the work keeps running", async () => {
    const t = setup();
    const a1 = t.inbox();
    const { generation: g1, clientId } = t.attachments.attach(SHELL_A, a1.send);
    t.attachments.resume(g1, {});
    t.sessions.attach(clientId, R);
    t.push(R, "delegate", { taskId: "t1", type: "output", line: "one" });
    expect(seqs(a1.msgs)).toEqual([1]);
    t.attachments.heartbeat(g1, { [R]: 1 });

    // Bean's own turn goes on without the shell (#1923), past the grace too.
    let signal: AbortSignal | undefined;
    t.setChat((_r, _c, _k, s) => { signal = s; return new Promise(() => {}); });
    void t.sessions.runTurn(R, { history: [], message: "hi", source: "typed", turnId: "x" }, new AbortController(), null);

    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS); // no heartbeat → disconnected
    expect(() => t.attachments.heartbeat(g1)).toThrow(StaleAttachmentError);
    t.push(R, "delegate", { taskId: "t1", type: "output", line: "two" });
    t.push(R, "delegate", { taskId: "t1", type: "done", result: "fixed" });
    expect(seqs(a1.msgs)).toEqual([1]); // nothing reaches a lost shell

    vi.advanceTimersByTime(DISCONNECT_GRACE_MS - HEARTBEAT_TIMEOUT_MS);
    expect(t.delegateTasks.cancelMount).not.toHaveBeenCalled();

    const a2 = t.inbox();
    const again = t.attachments.attach(SHELL_A, a2.send);
    expect(again.clientId).toBe(clientId); // same install, same chats
    expect(t.sessions.key(clientId, R)).toBe(R);
    t.attachments.resume(again.generation, { [R]: 1 });
    t.push(R, "delegate", { taskId: "t2", type: "started", projectPath: "/p", instruction: "go" });
    expect(seqs(a2.msgs)).toEqual([2, 3, 4]); // replayed 2–3 once, then 4 live

    vi.advanceTimersByTime(DISCONNECT_GRACE_MS); // the grace was cleared at reconnect (a new one starts after this drop)
    expect(t.delegateTasks.cancelMount).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS); // this drop's grace is over: the chat is released
    expect(t.delegateTasks.cancelMount).toHaveBeenCalled();
    expect(signal!.aborted).toBe(false);
  });

  it("expiry cancels only that client's work", async () => {
    const t = setup();
    t.sessions.attach(LOCAL, L);
    const { generation, clientId } = t.attachments.attach(SHELL_A, t.inbox().send);
    t.attachments.resume(generation, {});
    t.sessions.attach(clientId, R);
    await t.sessions.runTurn(R, { history: [], message: "I live in Camas", source: "typed", turnId: "u1" }, new AbortController(), null);

    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + DISCONNECT_GRACE_MS);
    expect(t.delegateTasks.cancelMount.mock.calls).toEqual([[R]]);
    expect(t.liveTasks.releaseMount.mock.calls).toEqual([[R]]);
    expect(() => t.sessions.key(clientId, R)).toThrow(/unknown chat session/);
    expect(t.sessions.key(LOCAL, L)).toBe(L); // the local window's chat is untouched
  });

  it("a second attach revokes the first before it is acknowledged; the displaced shell's late request is rejected", async () => {
    const t = setup();
    const log: string[] = [];
    const { generation: gA, clientId: cA } = t.attachments.attach(SHELL_A, (m) => log.push(`A:${m.type}`));
    t.attachments.resume(gA, {});
    t.sessions.attach(cA, R);
    let finish = (): void => {};
    const late = t.attachments.run(gA, () => new Promise<string>((resolve) => { finish = () => resolve("late"); }));

    const b = t.attachments.attach(SHELL_B, (m) => log.push(`B:${m.type}`));
    log.push("B:acked");
    expect(log).toEqual(["A:revoked", "B:acked"]);
    expect(b.clientId).not.toBe(cA); // A's chats are not adopted
    expect(() => t.sessions.key(b.clientId, R)).toThrow();

    finish();
    await expect(late).rejects.toBeInstanceOf(StaleAttachmentError); // rejected after its async work
    await expect(t.attachments.run(gA, () => "x")).rejects.toBeInstanceOf(StaleAttachmentError);
    t.attachments.check(b.generation);

    // A's chats keep their own grace; B keeps beating.
    for (let i = 0; i < DISCONNECT_GRACE_MS / 10_000; i++) {
      vi.advanceTimersByTime(10_000);
      t.attachments.heartbeat(b.generation);
    }
    expect(t.delegateTasks.cancelMount.mock.calls).toEqual([[R]]);
  });

  it("an explicit detach releases at once, with no grace", () => {
    const t = setup();
    const { generation, clientId } = t.attachments.attach(SHELL_A, t.inbox().send);
    t.sessions.attach(clientId, R);
    t.attachments.detach(generation);
    expect(t.delegateTasks.cancelMount.mock.calls).toEqual([[R]]);
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + DISCONNECT_GRACE_MS);
    expect(t.delegateTasks.cancelMount).toHaveBeenCalledTimes(1);
    expect(() => t.attachments.heartbeat(generation)).toThrow(StaleAttachmentError);
  });

  it("bounds the replay buffer by output lines only: results and a live turn's answer survive until acked", () => {
    const t = setup();
    const { generation, clientId } = t.attachments.attach(SHELL_A, t.inbox().send);
    t.attachments.resume(generation, {});
    t.sessions.attach(clientId, R);
    t.sessions.attach(clientId, R2);
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS);
    t.push(R, "delegate", { taskId: "t1", type: "done", result: "first" });
    t.push(R, "live", { sessionId: "s", type: "turn", result: "the answer" });
    for (let i = 0; i < REPLAY_LIMIT + 50; i++) t.push(R, "delegate", { taskId: "t2", type: "output", line: `${i}` });
    t.push(R, "live", { sessionId: "s", type: "ended", reason: "ended" });
    t.push(R2, "plan", { saved: [] });

    const back = t.inbox();
    const g2 = t.attachments.attach(SHELL_A, back.send).generation;
    t.attachments.resume(g2, { [R2]: 1 });
    const r = back.msgs.filter((m) => m.type === "push" && m.mountId === R);
    expect(r).toHaveLength(REPLAY_LIMIT);
    expect(r[0]).toMatchObject({ seq: 1, payload: { type: "done" } });
    expect(r[1]).toMatchObject({ seq: 2, kind: "live", payload: { type: "turn", result: "the answer" } });
    expect(r.at(-1)).toMatchObject({ kind: "live", payload: { type: "ended" } });
    expect(back.msgs.some((m) => m.type === "push" && m.mountId === R2)).toBe(false); // acked
    const n = back.msgs.length;
    t.attachments.resume(g2, {}); // a repeat on the same connection replays nothing
    expect(back.msgs).toHaveLength(n);
  });

  it("local windows' pushes pass through unnumbered", () => {
    const t = setup();
    t.sessions.attach(LOCAL, L);
    t.push(L, "plan", { saved: [] });
    expect(t.local).toHaveBeenCalledWith(L, "plan", { saved: [] });
    t.sessions.releaseClient(LOCAL); // window close still releases at once
    expect(t.delegateTasks.cancelMount).toHaveBeenCalledWith(L);
  });

  it("what comes late for a chat a remote shell let go of is dropped, never shown here (#1971)", () => {
    const t = setup();
    t.sessions.attach(LOCAL, L);
    const a = t.inbox();
    const { generation, clientId } = ok(t.attachments.attach(SHELL_A, a.send));
    t.attachments.resume(generation, {});
    t.sessions.attach(clientId, R);
    const row = { type: "room", chatId: "c", sync: { ops: [] } } as never;
    expect(t.attachments.room(R, row)).toBe(true);
    t.sessions.release(clientId, R);
    const n = a.msgs.length;
    t.push(R, "delegate", { taskId: "t1", type: "done", result: "secret" });
    t.push(R, "plan", { saved: [] });
    expect(t.attachments.room(R, row)).toBe(false);
    expect(t.local).not.toHaveBeenCalled();
    expect(a.msgs).toHaveLength(n);
    // A window of this computer that closed still gets its notices here.
    t.sessions.releaseClient(LOCAL);
    t.push(L, "plan", { saved: [] });
    expect(t.attachments.room(L, row)).toBeUndefined();
    expect(t.local.mock.calls).toEqual([[L, "plan", { saved: [] }]]);
  });

  it("what waits for a replay goes when its chat goes off the record elsewhere; the count runs on (#1971)", () => {
    const t = setup();
    const { generation, clientId } = ok(t.attachments.attach(SHELL_A, t.inbox().send));
    t.attachments.resume(generation, {});
    t.sessions.attach(clientId, R);
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS);
    t.push(R, "delegate", { taskId: "t1", type: "done", result: "secret" });
    t.attachments.dropReplay(R);
    t.push(R, "plan", { saved: [] });
    const back = t.inbox();
    t.attachments.resume(ok(t.attachments.attach(SHELL_A, back.send)).generation, {});
    expect(back.msgs.filter((m) => m.type === "push")).toMatchObject([{ seq: 2, kind: "plan" }]);
  });

  describe("safe attach (#1378)", () => {
    // A attached with chat R, its last heartbeat reporting `idleS`.
    const withA = (idleS?: unknown) => {
      const t = setup();
      const log: string[] = [];
      const a = ok(t.attachments.attach(SHELL_A, (m) => log.push(`A:${m.type}`)));
      t.attachments.resume(a.generation, {});
      t.sessions.attach(a.clientId, R);
      t.attachments.heartbeat(a.generation, {}, idleS);
      return { t, log, a };
    };

    it("an ifFree attach is busy while A's idle time is unknown or under the threshold, and takes over at it", () => {
      for (const idleS of [undefined, -1, Number.NaN, "900", IDLE_TAKEOVER_S - 1]) {
        const { t, log, a } = withA(idleS);
        const r = t.attachments.attach(SHELL_B, vi.fn(), { ifFree: true });
        expect(r).toEqual({ ok: false, busy: { generation: a.generation, working: false, ...(idleS === IDLE_TAKEOVER_S - 1 ? { idleS } : {}) } });
        expect(log).toEqual([]); // A undisturbed
        t.attachments.check(a.generation);
        expect(t.attachments.isClient(-2)).toBe(false); // no client allocated for B
      }
      const { t, log, a } = withA(IDLE_TAKEOVER_S);
      const b = ok(t.attachments.attach(SHELL_B, vi.fn(), { ifFree: true }));
      expect(log).toEqual(["A:revoked"]);
      expect(b.clientId).not.toBe(a.clientId);
      expect(() => t.attachments.check(a.generation)).toThrow(StaleAttachmentError);
    });

    it("A's running work keeps it from an ifFree takeover however idle the machine is", async () => {
      const { t, log, a } = withA(IDLE_TAKEOVER_S * 4);
      const busyFor = (): AttachResult => t.attachments.attach(SHELL_B, vi.fn(), { ifFree: true });
      t.delegateTasks.hasMount.mockImplementation((id) => id === R);
      expect(busyFor()).toMatchObject({ ok: false, busy: { working: true, idleS: IDLE_TAKEOVER_S * 4 } });
      t.delegateTasks.hasMount.mockReturnValue(false);
      t.liveTasks.hasWorkingClient.mockImplementation((c) => c === a.clientId);
      expect(busyFor()).toMatchObject({ ok: false, busy: { working: true } });
      t.liveTasks.hasWorkingClient.mockReturnValue(false);
      let finish = (): void => {};
      t.setChat(() => new Promise((resolve) => { finish = () => resolve({ reply: "done" }); }));
      const turn = t.sessions.runTurn(R, { history: [], message: "hi", source: "typed", turnId: "x" }, new AbortController(), null);
      expect(busyFor()).toMatchObject({ ok: false, busy: { working: true } });
      finish();
      await turn;
      expect(log).toEqual([]);
      expect(busyFor()).toMatchObject({ ok: true });
      expect(log).toEqual(["A:revoked"]);
    });

    it("a heartbeat without idleS resets it to unknown; a legacy attach still takes over", () => {
      const { t, log, a } = withA(IDLE_TAKEOVER_S);
      t.attachments.heartbeat(a.generation, {});
      vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS - 1); // never extrapolated from the last report
      expect(t.attachments.attach(SHELL_B, vi.fn(), { ifFree: true })).toMatchObject({ ok: false, busy: { working: false } });
      t.delegateTasks.hasMount.mockReturnValue(true); // even with work running
      ok(t.attachments.attach(SHELL_B, vi.fn()));
      expect(log).toEqual(["A:revoked"]);
    });

    it("a confirmed takeover displaces A only while its generation is current", () => {
      const { t, log, a } = withA();
      t.delegateTasks.hasMount.mockReturnValue(true);
      expect(t.attachments.attach(SHELL_B, vi.fn(), { ifFree: false, takeoverGeneration: a.generation + 1 }))
        .toEqual({ ok: false, busy: { generation: a.generation, working: true } });
      expect(log).toEqual([]);
      ok(t.attachments.attach(SHELL_B, vi.fn(), { ifFree: false, takeoverGeneration: a.generation }));
      expect(log).toEqual(["A:revoked"]);
      // The incumbent already left: a stale confirmation attaches.
      const t2 = withA();
      vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS);
      ok(t2.t.attachments.attach(SHELL_B, vi.fn(), { ifFree: false, takeoverGeneration: 1 }));
      expect(t2.log).toEqual([]);
    });

    it("the same install reattaching closes its old socket quietly: never busy, no revoked, no grace, its turn goes on", async () => {
      const log: string[] = [];
      const closeOld = vi.fn();
      const t2 = setup();
      const first = ok(t2.attachments.attach(SHELL_A, (m) => log.push(`A:${m.type}`), { close: closeOld }));
      t2.sessions.attach(first.clientId, R);
      let signal: AbortSignal | undefined;
      t2.setChat((_r, _c, _k, s) => { signal = s; return new Promise(() => {}); });
      void t2.sessions.runTurn(R, { history: [], message: "hi", source: "typed", turnId: "x" }, new AbortController(), null);
      const again = ok(t2.attachments.attach(SHELL_A, vi.fn(), { ifFree: true }));
      expect(signal!.aborted).toBe(false);
      expect(closeOld).toHaveBeenCalledTimes(1);
      expect(log).toEqual([]);
      expect(again.clientId).toBe(first.clientId);
      expect(again.generation).toBe(first.generation + 1);
      expect(() => t2.attachments.check(first.generation)).toThrow(StaleAttachmentError);
      for (let i = 0; i < DISCONNECT_GRACE_MS / 10_000 + 1; i++) {
        vi.advanceTimersByTime(10_000);
        t2.attachments.heartbeat(again.generation);
      }
      expect(t2.delegateTasks.cancelMount).not.toHaveBeenCalled(); // no grace was armed
      expect(t2.sessions.key(first.clientId, R)).toBe(R);
    });

    it("starts each core at a random generation", () => {
      const gens = Array.from({ length: 5 }, () => ok(setup().attachments.attach(SHELL_A, vi.fn())).generation);
      for (const g of gens) expect(Number.isSafeInteger(g) && g >= 1).toBe(true);
      expect(new Set(gens).size).toBeGreaterThan(1);
    });
  });

  it("refuses a malformed shell id", () => {
    expect(() => setup().attachments.attach("nope", () => {})).toThrow(/shell id/);
  });
});

describe("shellClientId", () => {
  it("is created once (0600) and then read back", () => {
    const file = join(mkdtempSync(join(tmpdir(), "bean-shell-")), "shell-id");
    const id = shellClientId(file);
    expect(shellClientId(file)).toBe(id);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, "garbage");
    const fresh = shellClientId(file);
    expect(fresh).not.toBe(id);
    expect(readFileSync(file, "utf8").trim()).toBe(fresh);
  });
});

it("a room's push goes straight to the shell holding the chat, unnumbered and never replayed (#1885)", () => {
  const { sessions, attachments, inbox } = setup();
  const m = { type: "room" as const, chatId: L, incarnation: R2, rev: 1, ops: [] };
  sessions.attach(LOCAL, L);
  expect(attachments.room(L, m)).toBeUndefined(); // the local window's
  const a = inbox();
  const { generation, clientId } = ok(attachments.attach(SHELL_A, a.send));
  sessions.attach(clientId, R);
  expect(attachments.room(R, m)).toBe(true);
  expect(a.msgs).toEqual([m]);
  attachments.attach(SHELL_B, inbox().send); // displaces it
  expect(attachments.room(R, m)).toBe(false);
  const back = inbox();
  const again = ok(attachments.attach(SHELL_A, back.send));
  expect(again.generation).not.toBe(generation);
  attachments.resume(again.generation, {});
  expect(back.msgs).toEqual([]);
});
