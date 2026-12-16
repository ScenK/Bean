import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ConversationStore, deleteDesktopChat, getDesktopChat, groupDesktopChats, listDesktopChats, MAX_CONTINUE_TAIL, MAX_EXCERPT_FIELD,
  renameDesktopChat, renameDesktopChatGroup, saveDesktopChat, starDesktopChat,
  type DeskContinueBody, type DeskContinueResult, type Destination,
} from "@bean/core";
import { buildChatThreadHandlers, HOME_TARGET } from "../src/chat.js";
import { createChatSessions, HOME_CONTINUE_REFUSED } from "../src/chat-sessions.js";
import { buildDeskContinueHandler } from "../src/desk-continue.js";
import { buildCarryTail, type LiveHandover } from "../src/live-tasks.js";
import { REMOTE_OPS } from "../src/remote.js";

const A = { clientId: 1, mountId: "m1" };
const dest = (over: Partial<Destination>): Destination =>
  ({ surface: "discord", conversationId: "c1", kind: "channel", platformName: "general", lastSeen: "2026-11-05T00:00:00Z", ...over });

function harness(opts: { handover?: () => Promise<LiveHandover>; ack?: () => Promise<DeskContinueResult> } = {}) {
  const sent: DeskContinueBody[] = [];
  const release = vi.fn();
  const handover = vi.fn(opts.handover ?? (async (): Promise<LiveHandover> => ({ cliId: "cli-1", agent: "claude", release })));
  const handler = buildDeskContinueHandler({
    listDestinations: () => [dest({}), dest({ conversationId: "t1", kind: "thread" }), dest({ surface: "teams", conversationId: "x1" })],
    deskContinue: async (body) => { sent.push(body); return opts.ack ? opts.ack() : { ok: true, threadId: "th-1" }; },
    handover,
  });
  return { handler, sent, release, handover };
}
const history = [{ role: "user", text: "plan my week" }, { role: "reply", text: "Sure" }];

describe("desk-continue handler", () => {
  it("asks the chat's plan first (#1455): a running plan blocks the move before anything is held", async () => {
    const planHandover = vi.fn(async () => "A plan is running in this chat — pause or stop it first.");
    const sent: DeskContinueBody[] = [];
    const handover = vi.fn();
    const handler = buildDeskContinueHandler({
      listDestinations: () => [dest({})], deskContinue: async (b) => { sent.push(b); return { ok: true, threadId: "t" }; }, handover, planHandover,
    });
    expect(await handler(A, false, { channelId: "c1", title: "x", sessionId: "s1" })).toEqual({ failed: "A plan is running in this chat — pause or stop it first." });
    expect(planHandover).toHaveBeenCalledWith("m1");
    expect(handover).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    planHandover.mockResolvedValueOnce(undefined as never); // paused: ended by the guard, then the move goes on
    expect(await handler(A, false, { channelId: "c1", title: "x", history })).toEqual({ ok: true, threadId: "t" });
  });

  it("carries a plain chat's recent messages to a known Discord channel", async () => {
    const h = harness();
    expect(await h.handler(A, false, { channelId: "c1", title: "  Week plan ", history })).toEqual({ ok: true, threadId: "th-1" });
    expect(h.sent).toEqual([{ mode: "chat", channelId: "c1", title: "Week plan", tail: "User: plan my week\n\nBean: Sure", count: 2 }]);
    expect(h.handover).not.toHaveBeenCalled();
  });

  it("refuses off-the-record chats, threads, Teams rows, unknown channels, bad titles and empty chats before any send", async () => {
    const h = harness();
    expect(await h.handler(A, true, { channelId: "c1", title: "t", history })).toEqual({ failed: "Off-the-record chats stay on this Mac." });
    for (const channelId of ["t1", "x1", "nope"]) {
      expect(await h.handler(A, false, { channelId, title: "t", history })).toEqual({ failed: "Pick a Discord channel Bean knows." });
    }
    expect(await h.handler(A, false, { channelId: "c1", title: " ", history })).toHaveProperty("failed");
    expect(await h.handler(A, false, { channelId: "c1", title: "x".repeat(101), history })).toHaveProperty("failed");
    expect(await h.handler(A, false, { channelId: "c1", title: "t", history: [] })).toEqual({ failed: "Nothing to carry over yet." });
    expect(await h.handler(A, false, null)).toEqual({ failed: "Invalid request." });
    expect(h.sent).toEqual([]);
  });

  it("a double click sends one request", async () => {
    let ack!: (r: DeskContinueResult) => void;
    const h = harness({ ack: () => new Promise((r) => { ack = r; }) });
    const first = h.handler(A, false, { channelId: "c1", title: "t", history });
    expect(await h.handler(A, false, { channelId: "c1", title: "t", history })).toEqual({ failed: "This chat is already being continued." });
    ack({ partial: true, threadId: "th-2" });
    expect(await first).toEqual({ partial: true, threadId: "th-2" });
    expect(h.sent).toHaveLength(1);
  });

  it("agent mode hands over the session, sends its CLI id, and releases the hold after the ack", async () => {
    const h = harness();
    expect(await h.handler(A, false, { channelId: "c1", title: "t", sessionId: "s1" })).toEqual({ ok: true, threadId: "th-1" });
    expect(h.handover).toHaveBeenCalledWith(A, "s1");
    expect(h.sent).toEqual([{ mode: "agent", channelId: "c1", title: "t", sessionId: "cli-1" }]);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it("the last exchange rides along in both modes, cut to the wire cap; non-text or blank fields are dropped (#1189)", async () => {
    const h = harness();
    const long = "f".repeat(MAX_EXCERPT_FIELD + 50);
    await h.handler(A, false, { channelId: "c1", title: "t", sessionId: "s1", lastAsk: "fix it", lastFinal: long });
    await h.handler(A, false, { channelId: "c1", title: "t", history, lastAsk: 7, lastFinal: "  " });
    await h.handler(A, false, { channelId: "c1", title: "t", history, lastFinal: "Sure" });
    expect(h.sent[0]).toMatchObject({ mode: "agent", lastAsk: "fix it", lastFinal: "f".repeat(MAX_EXCERPT_FIELD) });
    expect(h.sent[1]).not.toHaveProperty("lastAsk");
    expect(h.sent[1]).not.toHaveProperty("lastFinal");
    expect(h.sent[2]).toMatchObject({ mode: "chat", lastFinal: "Sure" });
  });

  it("a refused hand-over (busy session) sends nothing; a failed send still releases the hold", async () => {
    const busy = harness({ handover: async () => ({ error: "Wait for Claude Code to finish its turn first." }) });
    expect(await busy.handler(A, false, { channelId: "c1", title: "t", sessionId: "s1" })).toEqual({ failed: "Wait for Claude Code to finish its turn first." });
    expect(busy.sent).toEqual([]);
    const down = harness({ ack: () => Promise.reject(new Error("discord bot is not running")) });
    expect(await down.handler(A, false, { channelId: "c1", title: "t", sessionId: "s1" })).toEqual({ failed: "discord bot is not running" });
    expect(down.release).toHaveBeenCalledTimes(1);
  });

  it("the carried tail names agents and keeps only well-formed items", () => {
    expect(buildCarryTail([{ role: "reply", text: "done", agent: "codex" }, { role: "bogus", text: "x" }, "junk"]))
      .toEqual({ tail: "Codex: done", count: 1 });
    expect(buildCarryTail(undefined)).toEqual({ tail: "", count: 0 });
  });

  it("carries far more than a handoff, led by the summary whenever there is one", () => {
    const long = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "reply" : "user", text: `m${i} ${"x".repeat(900)}` }));
    expect(buildCarryTail(long).count).toBe(30);
    expect(buildCarryTail(long).tail.startsWith("User: m0")).toBe(true);
    // A restored chat may have trimmed the summarized messages: the summary still leads.
    expect(buildCarryTail(long.slice(0, 2), "earlier plan").tail.startsWith("Summary of the earlier messages: earlier plan\n\nUser: m0")).toBe(true);
    const many = Array.from({ length: 80 }, (_, i) => ({ role: "user", text: `m${i}` }));
    const cut = buildCarryTail(many, "  earlier plan ");
    expect(cut.count).toBe(60);
    expect(cut.tail.startsWith("Summary of the earlier messages: earlier plan\n\nUser: m20")).toBe(true);
    expect(buildCarryTail(many, 42).tail.startsWith("User: m20")).toBe(true);
    expect(buildCarryTail([], "s")).toEqual({ tail: "", count: 0 });
    // The fullest carry (every cap hit, a full-size summary) still fits the wire.
    const full = buildCarryTail(Array.from({ length: 80 }, () => ({ role: "user", text: "y".repeat(994) })), "s".repeat(9000));
    expect(full.tail.length).toBeLessThanOrEqual(MAX_CONTINUE_TAIL);
  });
});

describe("chat.deskContinue (#1330): the host's guards, for a local window and a remote shell alike", () => {
  const CLIENT = 1;
  const HOME = "11111111-1111-4111-8111-111111111111";
  const TASK = "22222222-2222-4222-8222-222222222222";
  const req = { channelId: "c1", title: "t", history };

  function setup(opts: { cutover?: boolean; withHandler?: boolean } = {}) {
    const dbFile = join(mkdtempSync(join(tmpdir(), "bean-desk-")), "bean.db");
    const store = new ConversationStore(dbFile);
    const threads = buildChatThreadHandlers({
      dbFile, saveDesktopChat, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
      renameDesktopChatGroup, listDesktopChats, mainLog: () => (opts.cutover === false ? undefined : store),
    });
    const offRecord = new Set<string>();
    const deskContinue = vi.fn(async () => ({ ok: true, threadId: "th-1" }) as const);
    const sessions = createChatSessions({
      isChatClient: (c) => c === CLIENT,
      chat: (async () => ({ reply: "ok" })) as never,
      memory: { release: vi.fn(), isIncognito: (k: string) => offRecord.has(k) } as never,
      threads,
      delegateTasks: { start: vi.fn(), cancelMount: vi.fn() } as never,
      liveTasks: { start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), stopMount: vi.fn() } as never,
      push: vi.fn(),
      ...(opts.withHandler === false ? {} : { deskContinue }),
    });
    return { sessions, deskContinue, offRecord };
  }

  it("refuses another client and an unattached chat before the handler", async () => {
    const { sessions, deskContinue } = setup();
    await expect(sessions.deskContinue(2, TASK, req)).rejects.toThrow(/chat window/);
    await expect(sessions.deskContinue(CLIENT, TASK, req)).rejects.toThrow(/unknown chat session/);
    expect(deskContinue).not.toHaveBeenCalled();
  });

  it("refuses Home, on the main log or not", async () => {
    for (const cutover of [true, false]) {
      const { sessions, deskContinue } = setup({ cutover });
      sessions.attach(CLIENT, HOME);
      sessions.threadGet(CLIENT, HOME, HOME_TARGET);
      expect(await sessions.deskContinue(CLIENT, HOME, req)).toEqual({ failed: HOME_CONTINUE_REFUSED });
      expect(deskContinue).not.toHaveBeenCalled();
    }
  });

  it("passes the chat's own incognito latch (never the request's) and its owner", async () => {
    const { sessions, deskContinue, offRecord } = setup();
    sessions.attach(CLIENT, TASK);
    expect(await sessions.deskContinue(CLIENT, TASK, { ...req, incognito: false })).toEqual({ ok: true, threadId: "th-1" });
    offRecord.add(TASK);
    await sessions.deskContinue(CLIENT, TASK, req);
    expect(deskContinue.mock.calls).toEqual([[{ clientId: CLIENT, mountId: TASK }, false, { ...req, incognito: false }], [{ clientId: CLIENT, mountId: TASK }, true, req]]);
  });

  it("no handler = refused, not thrown", async () => {
    const { sessions } = setup({ withHandler: false });
    sessions.attach(CLIENT, TASK);
    expect(await sessions.deskContinue(CLIENT, TASK, req)).toEqual({ failed: "Continue in Discord isn't available." });
  });

  it("REMOTE_OPS: deskContinue's guard takes the carried history and summary; the two reads take nothing", () => {
    const ok = (name: string, ...args: unknown[]): boolean => {
      const op = REMOTE_OPS[name]!;
      return op.args.length === args.length && op.args.every((g, i) => g(args[i]));
    };
    expect(ok("deskContinue", { ...req, summary: "s", lastAsk: "a", lastFinal: "f" }, TASK)).toBe(true);
    expect(ok("deskContinue", { channelId: "c1", title: "t", sessionId: "s1" }, TASK)).toBe(true);
    expect(ok("deskContinue", { ...req, summary: 5 }, TASK)).toBe(false);
    expect(ok("deskContinue", { ...req, history: [{ role: "bogus", text: "x" }] }, TASK)).toBe(false);
    expect(ok("deskContinue", { ...req, history: "x" }, TASK)).toBe(false);
    expect(ok("deskContinue", { title: "t" }, TASK)).toBe(false);
    expect(ok("deskContinue", req)).toBe(false);
    expect(ok("chatopsStatus")).toBe(true);
    expect(ok("destinationsList")).toBe(true);
  });
});
