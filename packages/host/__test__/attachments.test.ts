import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOME_THREAD_ID, type ChatRequest, type ConverseResult } from "@bean/core";
import {
  createAttachments, shellClientId, DISCONNECT_GRACE_MS, HEARTBEAT_TIMEOUT_MS, MAX_REMOTE_SHELLS, MAX_RETAINED_SHELLS, REPLAY_LIMIT, REPLAY_MAX_BYTES, StaleAttachmentError,
  type AttachmentMessage, type AttachResult,
} from "../src/attachments.js";
import { HOST_CLIENT, LOCAL_SHELL, UNKNOWN_SHELL } from "../src/shell-ops.js";
import { createChatSessions } from "../src/chat-sessions.js";
import { noRooms } from "./no-rooms.js";

const SHELL_A = "5a000000-0000-4000-8000-00000000000a";
const SHELL_B = "5b000000-0000-4000-8000-00000000000b";
const nth = (n: number): string => `5c000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SECRET = "c0000000-0000-4000-8000-00000000000a"; // off the record on SHELL_A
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
  const delegateTasks = { start: vi.fn(async () => "t"), cancelMount: vi.fn() };
  const liveTasks = {
    start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), releaseMount: vi.fn(),
  };
  const local = vi.fn();
  const attachments = createAttachments({
    holder: (id) => sessions.holder(id), clientOf: (id) => sessions.clientOf(id), ofClient: (c) => sessions.ofClient(c),
    expire: (c) => sessions.expireClient(c), release: (c) => sessions.releaseClient(c),
    mayView: (shell, chat) => chat !== SECRET || shell === SHELL_A,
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
  if (!r.ok) throw new Error(r.message);
  return r;
};

const seqs = (msgs: AttachmentMessage[]): number[] => msgs.flatMap((m) => (m.type === "push" ? [m.seq] : []));

describe("attention (#1975)", () => {
  const CHAT = "c0000000-0000-4000-8000-000000000001";
  const REPORT = "c0000000-0000-4000-8000-000000000002";
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const looking = { foreground: true, idleS: 0, activeChatId: CHAT };

  it("goes stale at 30 s, and idle at 120 s counting the time since", () => {
    const t = setup();
    t.attachments.localAttention({ ...looking, idleS: 10 });
    vi.advanceTimersByTime(29_000);
    expect(t.attachments.isViewingChat(CHAT)).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(t.attachments.isViewingChat(CHAT)).toBe(false);
    t.attachments.localAttention({ ...looking, idleS: 100 });
    vi.advanceTimersByTime(19_000);
    expect(t.attachments.isViewingChat(CHAT)).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(t.attachments.isViewingChat(CHAT)).toBe(false);
    t.attachments.localAttention({ ...looking, foreground: false });
    expect(t.attachments.isViewingChat(CHAT)).toBe(false);
  });

  it("any device counts for a chat; Home and a report are asked of one", () => {
    const t = setup();
    const a = ok(t.attachments.attach(SHELL_A, () => {}));
    t.attachments.heartbeat(a.generation, {}, { type: "heartbeat", acks: {}, ...looking });
    expect([t.attachments.isViewingChat(CHAT), t.attachments.isViewingChat(REPORT)]).toEqual([true, false]);
    t.attachments.heartbeat(a.generation, {}, { ...looking, activeChatId: HOME_THREAD_ID });
    t.attachments.localAttention({ foreground: true, idleS: 0, activeReportId: REPORT });
    expect([SHELL_A, LOCAL_SHELL, SHELL_B, UNKNOWN_SHELL].map((s) => t.attachments.shellViewingHome(s))).toEqual([true, false, false, false]);
    expect([SHELL_A, LOCAL_SHELL].map((s) => t.attachments.shellViewingReport(s, REPORT))).toEqual([false, true]);
    expect(t.attachments.shellViewingReport(LOCAL_SHELL, CHAT)).toBe(false);
  });

  it.each([
    ["none", {}], ["an older app's", { idleS: 3 }], ["both targets", { ...looking, activeReportId: REPORT }], ["no uuid", { ...looking, activeChatId: "home" }],
    ["null target", { ...looking, activeChatId: null }], ["foreground", { ...looking, foreground: 1 }], ["negative idle", { ...looking, idleS: -1 }],
    ["huge idle", { ...looking, idleS: 86_401 }], ["no idle", { foreground: true, activeChatId: CHAT }], ["another shell's private chat", { ...looking, activeChatId: SECRET }],
  ])("bad fields (%s) clear only that shell's snapshot; its acks still count", (_n, bad) => {
    const t = setup();
    const a = ok(t.attachments.attach(SHELL_A, () => {}));
    const b = ok(t.attachments.attach(SHELL_B, () => {}));
    t.attachments.resume(b.generation, {});
    t.sessions.attach(b.clientId, R);
    t.push(R, "delegate", { type: "done" });
    t.push(R, "delegate", { type: "done" });
    t.attachments.heartbeat(a.generation, {}, { ...looking, activeChatId: SECRET });
    t.attachments.heartbeat(b.generation, {}, looking);
    expect([CHAT, SECRET].map((c) => t.attachments.isViewingChat(c))).toEqual([true, true]);
    t.attachments.heartbeat(b.generation, { [R]: 1 }, bad);
    expect(t.attachments.isViewingChat(CHAT)).toBe(false);
    expect(t.attachments.isViewingChat(SECRET)).toBe(true); // A's own
    t.attachments.heartbeat(a.generation, {}, {});
    expect(t.attachments.isViewingChat(SECRET)).toBe(false);
    const back = t.inbox();
    t.attachments.resume(ok(t.attachments.attach(SHELL_B, back.send)).generation, {});
    expect(seqs(back.msgs)).toEqual([2]);
  });

  it("goes with its connection: closed, replaced, silent or detached", () => {
    const t = setup();
    const look = (): number => {
      const { generation } = ok(t.attachments.attach(SHELL_A, () => {}));
      t.attachments.heartbeat(generation, {}, looking);
      expect(t.attachments.isViewingChat(CHAT)).toBe(true);
      return generation;
    };
    t.attachments.disconnected(look());
    expect(t.attachments.isViewingChat(CHAT)).toBe(false);
    look();
    t.attachments.attach(SHELL_A, () => {});
    expect(t.attachments.isViewingChat(CHAT)).toBe(false);
    t.attachments.detach(look());
    expect(t.attachments.isViewingChat(CHAT)).toBe(false);
  });
});

describe("attachments", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("a reconnect inside the grace replays the missed events once, and the work keeps running", async () => {
    const t = setup();
    const a1 = t.inbox();
    const { generation: g1, clientId } = ok(t.attachments.attach(SHELL_A, a1.send));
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
    const again = ok(t.attachments.attach(SHELL_A, a2.send));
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
    const { generation, clientId } = ok(t.attachments.attach(SHELL_A, t.inbox().send));
    t.attachments.resume(generation, {});
    t.sessions.attach(clientId, R);
    await t.sessions.runTurn(R, { history: [], message: "I live in Camas", source: "typed", turnId: "u1" }, new AbortController(), null);

    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + DISCONNECT_GRACE_MS);
    expect(t.delegateTasks.cancelMount.mock.calls).toEqual([[R]]);
    expect(t.liveTasks.releaseMount.mock.calls).toEqual([[R]]);
    expect(() => t.sessions.key(clientId, R)).toThrow(/unknown chat session/);
    expect(t.sessions.key(LOCAL, L)).toBe(L); // the local window's chat is untouched
  });

  it("two shells are attached at once; one's lost socket starts only its own grace, and its late request is rejected (#1972)", async () => {
    const t = setup();
    const [ia, ib] = [t.inbox(), t.inbox()];
    const a = ok(t.attachments.attach(SHELL_A, ia.send));
    const b = ok(t.attachments.attach(SHELL_B, ib.send));
    t.attachments.resume(a.generation, {});
    t.attachments.resume(b.generation, {});
    t.sessions.attach(a.clientId, R);
    t.sessions.attach(b.clientId, R2);
    expect(b.clientId).not.toBe(a.clientId);
    expect(() => t.sessions.key(b.clientId, R)).toThrow();
    // A chat's own push goes to its shell alone, a core-wide event to all.
    t.push(R, "plan", { saved: [] });
    t.attachments.event("synced", { surface: "discord" });
    expect(ia.msgs.map((m) => m.type)).toEqual(["push", "event"]);
    expect(ib.msgs.map((m) => m.type)).toEqual(["event"]);

    let finish = (): void => {};
    const late = t.attachments.run(a.generation, () => new Promise<string>((resolve) => { finish = () => resolve("late"); }));
    expect([R, R2].map(t.attachments.connected)).toEqual([true, true]);
    t.attachments.disconnected(a.generation);
    expect([R, R2].map(t.attachments.connected)).toEqual([false, true]);
    finish();
    await expect(late).rejects.toBeInstanceOf(StaleAttachmentError); // rejected after its async work
    await expect(t.attachments.run(a.generation, () => "x")).rejects.toBeInstanceOf(StaleAttachmentError);
    expect(await t.attachments.run(b.generation, () => "x")).toBe("x");

    for (let i = 0; i < DISCONNECT_GRACE_MS / 10_000; i++) {
      expect(t.delegateTasks.cancelMount).not.toHaveBeenCalled();
      vi.advanceTimersByTime(10_000);
      t.attachments.heartbeat(b.generation);
    }
    expect(t.delegateTasks.cancelMount.mock.calls).toEqual([[R]]);
  });

  it("an 11th shell is refused and leaves nothing; the same install still reconnects at 10 (#1972)", () => {
    const t = setup();
    t.sessions.attach(LOCAL, L); // takes no place
    const at = Array.from({ length: MAX_REMOTE_SHELLS }, (_, i) => ok(t.attachments.attach(nth(i), vi.fn(), { device: { kind: "mac" } })));
    const no = { ok: false, code: "shell_limit", message: "10 devices are already connected." };
    expect(t.attachments.attach(SHELL_B, vi.fn(), { device: { kind: "windows" } })).toEqual(no);
    expect(t.attachments.deviceOf(SHELL_B)).toBeUndefined();
    expect(t.attachments.isClient(at.at(-1)!.clientId - 1)).toBe(false); // no client for it
    const again = ok(t.attachments.attach(nth(3), vi.fn()));
    expect(again.clientId).toBe(at[3]!.clientId);
    expect(t.attachments.attach(SHELL_B, vi.fn())).toEqual(no);
    t.attachments.disconnected(at[0]!.generation); // a place is free at once
    expect(ok(t.attachments.attach(SHELL_B, vi.fn())).clientId).toBe(at.at(-1)!.clientId - 1);
    expect(t.attachments.attach(nth(0), vi.fn())).toEqual(no); // the one that left waits its turn, and keeps its grace
  });

  it("keeps a bounded number of lost shells: one more lets go of the one that left first (#1972)", () => {
    const t = setup();
    const mount = (i: number): string => `a1000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    for (let i = 0; i <= MAX_RETAINED_SHELLS; i++) {
      expect(t.delegateTasks.cancelMount).not.toHaveBeenCalled();
      const a = ok(t.attachments.attach(nth(i), vi.fn()));
      t.sessions.attach(a.clientId, mount(i));
      t.attachments.disconnected(a.generation);
    }
    expect(t.delegateTasks.cancelMount.mock.calls).toEqual([[mount(0)]]);
  });

  it("a request that waited changes nothing once its connection is over; a window here always may (#1972)", async () => {
    const t = setup();
    const a = ok(t.attachments.attach(SHELL_A, vi.fn()));
    const did = vi.fn();
    let go = (): void => {};
    const late = t.attachments.run(a.generation, async () => {
      await new Promise<void>((resolve) => { go = resolve; });
      t.attachments.recheck();
      did();
    });
    ok(t.attachments.attach(SHELL_A, vi.fn())); // the same install, on a new connection
    go();
    await expect(late).rejects.toBeInstanceOf(StaleAttachmentError);
    expect(did).not.toHaveBeenCalled();
    expect(() => t.attachments.recheck()).not.toThrow();
  });

  it("a client or chat nobody has is the unknown shell, never this computer (#1972)", () => {
    const t = setup();
    t.sessions.attach(LOCAL, L);
    const a = ok(t.attachments.attach(SHELL_A, vi.fn()));
    t.sessions.attach(a.clientId, R);
    expect([L, R, R2].map(t.attachments.shellOf)).toEqual([LOCAL_SHELL, SHELL_A, UNKNOWN_SHELL]);
    expect([LOCAL, a.clientId, HOST_CLIENT, -99].map(t.attachments.installOf)).toEqual([LOCAL_SHELL, SHELL_A, UNKNOWN_SHELL, UNKNOWN_SHELL]);
    t.attachments.detach(a.generation);
    expect(t.attachments.shellOf(R)).toBe(UNKNOWN_SHELL);
    expect(t.attachments.installOf(a.clientId)).toBe(UNKNOWN_SHELL);
    expect(t.attachments.isClient(a.clientId)).toBe(true); // still not a window here: what it started gets no local-only offers
    t.push(R, "plan", { saved: [] });
    expect(t.local).not.toHaveBeenCalled();
  });

  it("an explicit detach releases at once, with no grace", () => {
    const t = setup();
    const { generation, clientId } = ok(t.attachments.attach(SHELL_A, t.inbox().send));
    t.sessions.attach(clientId, R);
    t.attachments.detach(generation);
    expect(t.delegateTasks.cancelMount.mock.calls).toEqual([[R]]);
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + DISCONNECT_GRACE_MS);
    expect(t.delegateTasks.cancelMount).toHaveBeenCalledTimes(1);
    expect(() => t.attachments.heartbeat(generation)).toThrow(StaleAttachmentError);
  });

  it("bounds the replay buffer by output lines only: results and a live turn's answer survive until acked", () => {
    const t = setup();
    const { generation, clientId } = ok(t.attachments.attach(SHELL_A, t.inbox().send));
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
    const g2 = ok(t.attachments.attach(SHELL_A, back.send)).generation;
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

  it("bounds what else waits for a replay by its bytes, the oldest first (#1972)", () => {
    const t = setup();
    const a = ok(t.attachments.attach(SHELL_A, vi.fn()));
    t.sessions.attach(a.clientId, R);
    t.attachments.disconnected(a.generation);
    t.push(R, "delegate", { taskId: "t", type: "output", line: "kept" });
    for (let i = 0; i < 5; i++) t.push(R, "delegate", { taskId: "t", type: "done", result: "x".repeat(REPLAY_MAX_BYTES / 3) });
    const back = t.inbox();
    t.attachments.resume(ok(t.attachments.attach(SHELL_A, back.send)).generation, {});
    expect(seqs(back.msgs)).toEqual([1, 5, 6]);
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

  it("the same install reattaching closes its old socket quietly: no grace, and its turn goes on", async () => {
    const t = setup();
    const a = t.inbox();
    const closeOld = vi.fn(() => t.attachments.disconnected(first.generation)); // as its socket's close does
    const first = ok(t.attachments.attach(SHELL_A, a.send, { close: closeOld }));
    t.sessions.attach(first.clientId, R);
    let signal: AbortSignal | undefined;
    t.setChat((_r, _c, _k, s) => { signal = s; return new Promise(() => {}); });
    void t.sessions.runTurn(R, { history: [], message: "hi", source: "typed", turnId: "x" }, new AbortController(), null);
    const again = ok(t.attachments.attach(SHELL_A, vi.fn()));
    expect(signal!.aborted).toBe(false);
    expect(closeOld).toHaveBeenCalledTimes(1);
    expect(a.msgs).toEqual([]);
    expect(again.clientId).toBe(first.clientId);
    expect(again.generation).not.toBe(first.generation);
    expect(() => t.attachments.check(first.generation)).toThrow(StaleAttachmentError);
    expect(t.attachments.connected(R)).toBe(true);
    for (let i = 0; i < DISCONNECT_GRACE_MS / 10_000 + 1; i++) {
      vi.advanceTimersByTime(10_000);
      t.attachments.heartbeat(again.generation);
    }
    expect(closeOld).toHaveBeenCalledTimes(1); // nor did the old one's watchdog run
    expect(t.delegateTasks.cancelMount).not.toHaveBeenCalled(); // no grace was armed
    expect(t.sessions.key(first.clientId, R)).toBe(R);
  });

  it("a shell that stops beating has its socket closed", () => {
    const t = setup();
    const close = vi.fn();
    ok(t.attachments.attach(SHELL_A, vi.fn(), { close }));
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS - 1);
    expect(close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(close).toHaveBeenCalledTimes(1);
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
  attachments.disconnected(generation);
  expect(attachments.room(R, m)).toBe(false);
  const back = inbox();
  const again = ok(attachments.attach(SHELL_A, back.send));
  expect(again.generation).not.toBe(generation);
  attachments.resume(again.generation, {});
  expect(back.msgs).toEqual([]);
});
