import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ConversationCatalog, ConversationStore, deleteDesktopChat, findDelegateRun, getBinding, recordDelegateSession, insertBinding, MAX_SEED_CHARS, MAX_SEED_TURNS, getDesktopChat, groupDesktopChats, listDesktopChats, MAX_EXCERPT_FIELD,
  renameDesktopChat, renameDesktopChatGroup, saveDesktopChat, starDesktopChat,
  type ChatItem, type DeskContinueLinkBody, type DeskContinueResult, type Destination,
} from "@bean/core";
import { buildChatThreadHandlers, HOME_TARGET } from "../src/chat.js";
import { createChatSessions, HOME_CONTINUE_REFUSED } from "../src/chat-sessions.js";
import { buildDeskLinkHandlers, linkExcerpt, linkSeed, unlinkReceipt } from "../src/desk-continue.js";
import { REMOTE_OPS } from "../src/remote.js";
import { noRooms } from "./no-rooms.js";

const dest = (over: Partial<Destination>): Destination =>
  ({ surface: "discord", conversationId: "c1", kind: "channel", platformName: "general", lastSeen: "2026-11-05T00:00:00Z", ...over });

describe("chat.deskContinueLink (#1330): the host's guards, for a local window and a remote shell alike", () => {
  const CLIENT = 1;
  const HOME = "11111111-1111-4111-8111-111111111111";
  const TASK = "22222222-2222-4222-8222-222222222222";
  const req = { channelId: "c1", title: "t" };

  function setup(opts: { cutover?: boolean; withLink?: boolean } = {}) {
    const dbFile = join(mkdtempSync(join(tmpdir(), "bean-desk-")), "bean.db");
    const store = new ConversationStore(dbFile);
    const threads = buildChatThreadHandlers({
      blocksDelete: () => undefined,
      dbFile, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
      renameDesktopChatGroup, listDesktopChats, mainLog: () => (opts.cutover === false ? undefined : store),
    });
    const offRecord = new Set<string>();
    const link = vi.fn(async () => ({ unlinked: { threadId: "th-1" } }));
    const sessions = createChatSessions({
      rooms: noRooms(),
      isChatClient: (c) => c === CLIENT,
      chat: (async () => ({ reply: "ok" })) as never,
      memory: { open: vi.fn(), release: vi.fn(), isIncognito: (k: string) => offRecord.has(k) } as never,
      threads,
      delegateTasks: { start: vi.fn(), cancelMount: vi.fn() } as never,
      liveTasks: { start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), releaseMount: vi.fn() } as never,
      push: vi.fn(),
      ...(opts.withLink === false ? {} : { deskLink: { link } as never }),
    });
    return { sessions, link, offRecord };
  }

  it("refuses another client and an unattached chat before anything is sent", async () => {
    const { sessions, link } = setup();
    await expect(sessions.deskContinueLink(2, TASK, req)).rejects.toThrow(/chat window/);
    await expect(sessions.deskContinueLink(CLIENT, TASK, req)).rejects.toThrow(/unknown chat session/);
    expect(link).not.toHaveBeenCalled();
  });

  it("refuses Home, on the main log or not", async () => {
    for (const cutover of [true, false]) {
      const { sessions, link } = setup({ cutover });
      sessions.attach(CLIENT, HOME);
      sessions.threadGet(CLIENT, HOME, HOME_TARGET);
      expect(await sessions.deskContinueLink(CLIENT, HOME, req)).toEqual({ failed: HOME_CONTINUE_REFUSED });
      expect(link).not.toHaveBeenCalled();
    }
  });

  it("passes the chat's own incognito latch (never the request's)", async () => {
    const { sessions, link, offRecord } = setup();
    sessions.attach(CLIENT, TASK);
    expect(await sessions.deskContinueLink(CLIENT, TASK, { ...req, incognito: false })).toEqual({ unlinked: { threadId: "th-1" } });
    offRecord.add(TASK);
    await sessions.deskContinueLink(CLIENT, TASK, req);
    expect(link.mock.calls).toEqual([[TASK, false, { ...req, incognito: false }], [TASK, true, req]]);
  });

  it("no Discord bot to link through = refused, not thrown", async () => {
    const { sessions } = setup({ withLink: false });
    sessions.attach(CLIENT, TASK);
    expect(await sessions.deskContinueLink(CLIENT, TASK, req)).toEqual({ failed: "Continue in Discord isn't available." });
  });
});

// #1579: Continue in Discord from a plain chat links it to a thread — the binding (re-read) decides.
describe("desk link (#1579)", () => {
  const ID = "33333333-3333-4333-8333-333333333333";
  const KEY = "m-link";

  function linkSetup(send: (body: DeskContinueLinkBody, dbFile: string) => Promise<DeskContinueResult>, cliIdOf?: (k: string, cli: string) => string | undefined, items: ChatItem[] = chat) {
    const dbFile = join(mkdtempSync(join(tmpdir(), "bean-link-")), "bean.db");
    const threads = buildChatThreadHandlers({
      blocksDelete: () => undefined,
      dbFile, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
      renameDesktopChatGroup, listDesktopChats, discordOwner: () => ({ ownerId: "u1", ownerName: "Scen" }),
    });
    const sent: DeskContinueLinkBody[] = [];
    const link = buildDeskLinkHandlers({
      listDestinations: () => [dest({})],
      send: (body) => { sent.push(body); return send(body, dbFile); },
      pinned: (k) => threads.pinnedOf(k),
      bound: (k) => threads.bindingOf(k),
      ...(cliIdOf ? { cliIdOf } : {}),
      items: () => items,
    });
    return { dbFile, threads, link, sent };
  }
  // What the bot's commit leaves behind: the catalog row and the binding.
  const commit = (dbFile: string, desktopId: string, threadId: string): void => {
    new ConversationCatalog(dbFile, "discord").upsert({ conversationId: threadId, place: { kind: "thread", title: "Week plan" }, ownerId: "u1" });
    insertBinding(new DatabaseSync(dbFile), { desktopId, surface: "discord", conversationId: threadId, ownerId: "u1" });
  };
  const req = { channelId: "c1", title: "Week plan" };
  const chat: ChatItem[] = [
    { kind: "user", id: "old", text: "older" },
    { kind: "summary", id: "s", text: "earlier" },
    { kind: "user", id: "a", text: "plan my week" },
    { kind: "reply", id: "b", text: "Sure" },
  ];

  it("desktopId comes from the pin; seed keys are desktop:-prefixed exactly once; linked = the re-read binding", async () => {
    const { threads, link, sent } = linkSetup(async (body, dbFile) => { commit(dbFile, body.desktopId, "th-1"); return { ok: true, threadId: "th-1" }; });
    expect(await link.link(KEY, false, req)).toEqual({ failed: "Nothing to continue yet." });
    threads.bind(KEY, ID);
    const r = await link.link(KEY, false, req);
    expect(r).toMatchObject({ linked: { conversationId: "th-1", title: "Week plan", cursor: 0, delivery: { state: "ok" } } });
    expect(sent[0]).toMatchObject({ desktopId: ID, channelId: "c1", title: "Week plan", seed: { summary: "earlier" }, lastAsk: "plan my week", lastFinal: "Sure" });
    expect(sent[0]!.seed.turns.map((t) => t.key)).toEqual(["desktop:a", "desktop:b"]);
    // Bound now: refused, nothing sent; a bot `saved` ping for the thread reaches this chat.
    expect(await link.link(KEY, false, req)).toEqual({ failed: "This chat is already linked to a Discord thread." });
    expect(sent).toHaveLength(1);
  });

  it("an agent chat links too (#1587): the addressed CLI and its reported session id ride along; nothing is stopped", async () => {
    const asked: string[] = [];
    const { threads, link, sent } = linkSetup(
      async (body, dbFile) => { commit(dbFile, body.desktopId, "th-1"); return { ok: true, threadId: "th-1" }; },
      (k, cli) => { asked.push(`${k}/${cli}`); return cli === "claude" ? "11111111-1111-4111-8111-111111111111" : undefined; },
    );
    threads.bind(KEY, ID);
    expect(await link.link(KEY, false, { ...req, threadAgent: "bogus" })).toEqual({ failed: "Invalid request." });
    expect(await link.link(KEY, false, { ...req, threadAgent: "claude" })).toMatchObject({ linked: { conversationId: "th-1" } });
    expect(asked).toEqual([`${KEY}/claude`]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ threadAgent: "claude", sessionId: "11111111-1111-4111-8111-111111111111" });
  });

  it("an agent whose session id isn't reported yet links with the CLI alone; a plain chat carries neither", async () => {
    const { threads, link, sent } = linkSetup(async () => ({ partial: true, threadId: "th-1" }), () => undefined);
    threads.bind(KEY, ID);
    await link.link(KEY, false, { ...req, threadAgent: "codex" });
    expect(sent[0]).toMatchObject({ threadAgent: "codex" });
    expect(sent[0]).not.toHaveProperty("sessionId");
    link.release(KEY);
    await link.link(KEY, false, req);
    expect(sent[1]).not.toHaveProperty("threadAgent");
  });

  it("a late commit after an ack timeout reads as linked", async () => {
    const { threads, link } = linkSetup(async (body, dbFile) => { commit(dbFile, body.desktopId, "th-1"); throw new Error("discord bot didn't answer"); });
    threads.bind(KEY, ID);
    expect(await link.link(KEY, false, req)).toMatchObject({ linked: { conversationId: "th-1" } });
  });

  it("a timeout with no binding is unknown, and Check again only re-reads — never a new thread", async () => {
    const { threads, link, sent } = linkSetup(async () => { throw new Error("discord bot didn't answer"); });
    threads.bind(KEY, ID);
    expect(await link.link(KEY, false, req)).toEqual({ unknown: true });
    expect(await link.relink(KEY, false)).toEqual({ failed: "It isn't linked — continue in Discord again." });
    expect(sent).toHaveLength(1);
  });

  it("a thread without a binding is unlinked; relink resends to that thread and is idempotent", async () => {
    let ok = false;
    const { threads, link, sent } = linkSetup(async (body, dbFile) => {
      if (!ok) return { partial: true, threadId: "th-1" };
      if (body.threadId !== "th-1") throw new Error("opened a second thread");
      commit(dbFile, body.desktopId, body.threadId);
      return { ok: true, threadId: body.threadId };
    });
    threads.bind(KEY, ID);
    expect(await link.link(KEY, false, req)).toEqual({ unlinked: { threadId: "th-1" } });
    expect(await link.relink(KEY, false)).toEqual({ unlinked: { threadId: "th-1" } });
    ok = true;
    expect(await link.relink(KEY, false)).toMatchObject({ linked: { conversationId: "th-1" } });
    // Linked: a further relink only re-reads.
    expect(await link.relink(KEY, false)).toMatchObject({ linked: { conversationId: "th-1" } });
    expect(sent.map((b) => b.threadId)).toEqual([undefined, "th-1", "th-1"]);
    expect(sent.every((b) => b.seed.turns.every((t) => t.key.split("desktop:").length === 2))).toBe(true);
  });

  it("a retry after going off the record drops the kept thread and sends nothing", async () => {
    const { threads, link, sent } = linkSetup(async () => ({ partial: true, threadId: "th-1" }));
    threads.bind(KEY, ID);
    expect(await link.link(KEY, false, req)).toEqual({ unlinked: { threadId: "th-1" } });
    expect(await link.relink(KEY, true)).toEqual({ failed: "Off-the-record chats can't continue in Discord." });
    expect(await link.relink(KEY, false)).toEqual({ failed: "It isn't linked — continue in Discord again." });
    expect(sent).toHaveLength(1);
  });

  it("refuses off the record, unknown channels and bad titles before any send; a refusal passes through", async () => {
    const { threads, link, sent } = linkSetup(async () => ({ refused: "thread-failed" }));
    threads.bind(KEY, ID);
    expect(await link.link(KEY, true, req)).toEqual({ failed: "Off-the-record chats can't continue in Discord." });
    expect(await link.link(KEY, false, { ...req, channelId: "nope" })).toEqual({ failed: "Pick a Discord channel Bean knows." });
    expect(await link.link(KEY, false, { ...req, title: " " })).toMatchObject({ failed: expect.stringMatching(/title/) });
    expect(sent).toHaveLength(0);
    expect(await link.link(KEY, false, req)).toEqual({ refused: "thread-failed" });
  });

  it("the seed keeps the newest turns within the caps", () => {
    const turns = Array.from({ length: MAX_SEED_TURNS + 5 }, (_, i) => ({ key: `k${i}`, role: "user", content: "x" }));
    const seed = linkSeed(undefined, turns);
    expect(seed.turns).toHaveLength(MAX_SEED_TURNS);
    expect(seed.turns.at(-1)!.key).toBe(`desktop:k${MAX_SEED_TURNS + 4}`);
    const big = linkSeed("s", [{ key: "old", role: "user", content: "y".repeat(MAX_SEED_CHARS) }, { key: "new", role: "assistant", content: "z" }]);
    expect(big.turns.map((t) => t.key)).toEqual(["desktop:new"]);
  });

  it("the thread opens with the target speaker's last ask and last finished reply, never a sibling's (#1189, #1452)", () => {
    const items: ChatItem[] = [
      { kind: "user", id: "1", text: "plan" },
      { kind: "reply", id: "2", text: "Bean's plan" },
      { kind: "user", id: "3", text: "fix it", to: "claude" },
      { kind: "reply", id: "4", text: "fixed", agent: "claude" },
      { kind: "user", id: "6", text: "review it", to: "codex" },
      { kind: "reply", id: "7", text: "lgtm", agent: "codex" },
      { kind: "reply", id: "5", text: "still typ", agent: "claude", streaming: true },
    ];
    expect(linkExcerpt(items, "claude")).toEqual({ lastAsk: "fix it", lastFinal: "fixed" });
    expect(linkExcerpt(items, "codex")).toEqual({ lastAsk: "review it", lastFinal: "lgtm" });
    expect(linkExcerpt(items)).toEqual({ lastAsk: "plan", lastFinal: "Bean's plan" });
    expect(linkExcerpt([])).toEqual({});
    // A plan's steps stay off the thread (#1587).
    expect(linkExcerpt([{ kind: "plan", id: "p", state: "starting", plan: { steps: [] } } as unknown as ChatItem, ...items], "claude")).toEqual({});
  });

  it("the context comes from the chat's own transcript: what a window sends along is ignored (#1944)", async () => {
    const { threads, link, sent } = linkSetup(async () => ({ partial: true, threadId: "th-1" }));
    threads.bind(KEY, ID);
    await link.link(KEY, false, { ...req, summary: "forged", lastAsk: "forged", turns: [{ key: "x", role: "user", content: "forged" }] });
    expect(JSON.stringify(sent[0])).not.toContain("forged");
    expect(sent[0]!.seed.turns.map((t) => t.content)).toEqual(["plan my week", "Sure"]);
  });

  it("REMOTE_OPS: deskContinueLink takes a channel, a title and the agent, and lets an older shell's turns pass; deskContinueRelink only the mount; the two reads nothing", () => {
    const ok = (name: string, ...args: unknown[]): boolean => {
      const op = REMOTE_OPS[name]!;
      return op.args.length === args.length && op.args.every((g, i) => g(args[i]));
    };
    expect(ok("deskContinueLink", req, ID)).toBe(true);
    expect(ok("deskContinueLink", { ...req, threadAgent: "claude" }, ID)).toBe(true);
    expect(ok("deskContinueLink", { ...req, threadAgent: 5 }, ID)).toBe(false);
    expect(ok("deskContinueLink", { ...req, turns: [{ key: "a", role: "user", content: "x" }] }, ID)).toBe(true);
    expect(ok("deskContinueRelink", ID)).toBe(true);
    expect(ok("chatopsStatus")).toBe(true);
    expect(ok("destinationsList")).toBe(true);
  });
});

// #1587: Unlink with no session running hands the chat's last session to the thread's Continue live.
describe("unlink receipt (#1587)", () => {
  const ID = "44444444-4444-4444-8444-444444444444";
  const CLI = "11111111-1111-4111-8111-111111111111";
  const tmpDb = (): string => join(mkdtempSync(join(tmpdir(), "bean-unlink-")), "bean.db");

  it("appends a discord row for the desktop session and catalogs it as the thread's; the desk's own lookup refuses it", () => {
    const dbFile = tmpDb();
    const project = mkdtempSync(join(tmpdir(), "bean-proj-"));
    new ConversationCatalog(dbFile, "discord").upsert({ conversationId: "th-1", place: { kind: "thread", title: "t" }, ownerId: "u1" });
    expect(unlinkReceipt(dbFile, CLI, "th-1")).toBe(false); // no record
    recordDelegateSession(dbFile, { surface: "desktop", cli: "claude", sessionId: CLI, projectPath: project, instruction: "go" });
    expect(unlinkReceipt(dbFile, CLI, "th-1")).toBe(true);
    expect(findDelegateRun(dbFile, CLI)).toMatchObject({ run: { surface: "discord", cli: "claude", projectPath: project } });
    expect(findDelegateRun(dbFile, CLI, undefined, "desktop")).toHaveProperty("refusal");
    expect(new ConversationCatalog(dbFile, "discord").get("th-1")).toMatchObject({ liveCli: "claude", liveSessionId: CLI });
    expect(unlinkReceipt(dbFile, CLI, "th-1")).toBe(true); // already Discord's: no second row needed
  });

  it("chat.unbind reports a successful Unlink of the current generation, before the sweep", () => {
    const dbFile = tmpDb();
    const threads = buildChatThreadHandlers({
      blocksDelete: () => undefined,
      dbFile, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
      renameDesktopChatGroup, listDesktopChats, discordOwner: () => ({ ownerId: "u1", ownerName: "Scen" }),
    });
    const M = "55555555-5555-4555-8555-555555555555";
    const order: string[] = [];
    const onUnlinked = vi.fn(() => { order.push("unlinked"); });
    const sessions = createChatSessions({
      rooms: noRooms(),
      isChatClient: (c) => c === 1,
      chat: (async () => ({ reply: "ok" })) as never,
      memory: { open: vi.fn(), release: vi.fn(), isIncognito: () => false } as never,
      threads,
      delegateTasks: { start: vi.fn(), cancelMount: vi.fn() } as never,
      liveTasks: { start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), releaseMount: vi.fn(), sweepBound: () => { order.push("sweep"); } } as never,
      push: vi.fn(),
      onUnlinked,
    });
    sessions.attach(1, M);
    threads.bind(M, ID);
    new ConversationCatalog(dbFile, "discord").upsert({ conversationId: "th-1", place: { kind: "thread", title: "t" }, ownerId: "u1" });
    insertBinding(new DatabaseSync(dbFile), { desktopId: ID, surface: "discord", conversationId: "th-1", ownerId: "u1" });
    const generation = getBinding(dbFile, ID)!.generation;
    expect(sessions.unbind(1, M, "stale")).toHaveProperty("failed");
    expect(onUnlinked).not.toHaveBeenCalled();
    sessions.unbind(1, M, generation);
    expect(onUnlinked).toHaveBeenCalledWith({ desktopId: ID, generation, conversationId: "th-1" });
    expect(order).toEqual(["sweep", "unlinked", "sweep"]);
  });
});
