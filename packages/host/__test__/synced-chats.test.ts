import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  formatSummaryBlock, mapSyncedTranscript, MAX_DESK_TEXT, speakerLine, type ChatopsConversation, ConversationCatalog, ConversationStore, recordDelegateSession,
  saveDesktopChat, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats, renameDesktopChatGroup, listDesktopChats, bindingFor,
} from "@bean/core";
import { buildChatThreadHandlers } from "../src/chat.js";
import { buildSyncedChatHandlers, type SyncedChatHandlerDeps } from "../src/synced-chats.js";
import { createChatSessions } from "../src/chat-sessions.js";
import { REMOTE_OPS } from "../src/remote.js";

describe("mapSyncedTranscript", () => {
  const turns = [
    { role: "user" as const, content: formatSummaryBlock("they talked about builds") },
    { role: "user" as const, content: speakerLine("Scen", "deploy it") },
    { role: "assistant" as const, content: "On it." },
    { role: "user" as const, content: speakerLine("Ana", "me too") },
    { role: "user" as const, content: "[Recent channel messages, for context …]\nAna: hi" },
    { role: "assistant" as const, content: "[live session] Deployed." },
    { role: "assistant" as const, content: "[delegate result] tests pass" },
  ];

  it("drops the owner's prefix, keeps other speakers, maps live finals and the summary", () => {
    expect(mapSyncedTranscript(turns, { kind: "thread", liveCli: "codex" }, "Scen")).toEqual([
      { role: "status", text: "Earlier messages were summarized." },
      { role: "user", text: "deploy it" },
      { role: "bean", text: "On it." },
      { role: "user", text: "me too", name: "Ana" },
      { role: "agent", text: "Deployed.", agent: "codex" },
      { role: "bean", text: "[delegate result] tests pass" },
    ]);
  });

  it("a card record line (#941) is a status row, not a Bean bubble", () => {
    expect(mapSyncedTranscript([{ role: "assistant", content: '[card: sprout "pr-digest" — running]' }], { kind: "dm" }, "Scen"))
      .toEqual([{ role: "status", text: 'Card: sprout "pr-digest" — running' }]);
  });

  it("a DM is all the owner's, whatever name the platform gave", () => {
    const rows = mapSyncedTranscript([{ role: "user", content: speakerLine("Scen K", "hi") }], { kind: "dm" }, "the owner");
    expect(rows).toEqual([{ role: "user", text: "hi" }]);
  });
});

const ROWS: ChatopsConversation[] = [
  { conversationId: "d1", surface: "discord", kind: "dm", title: "DM", ownerId: "u1", updatedAt: "2026-10-30T10:00:00.000Z" },
  { conversationId: "t1", surface: "teams", kind: "post", title: "Standup", ownerId: "29:x", liveCli: "claude", liveSessionId: "sess-1", updatedAt: "2026-10-30T09:00:00.000Z" },
];

function handlers(given: Partial<SyncedChatHandlerDeps> = {}) {
  const deps: SyncedChatHandlerDeps = {
    dbFile: "/db",
    owners: async () => [{ surface: "discord", ownerId: "u1", ownerName: "Scen" }, { surface: "teams", ownerId: "29:x", ownerName: "Scen" }],
    listConversations: vi.fn(() => ROWS),
    conversationTurns: vi.fn(() => [{ role: "user" as const, content: speakerLine("Scen", "hello") }]),
    liveIds: (s) => new Set(s === "teams" ? ["t1"] : []),
    deskTurn: vi.fn(async () => ({ ok: true as const })),
    deskResume: vi.fn(async () => ({ ok: true as const })),
    ...given,
  };
  return { deps, h: buildSyncedChatHandlers(deps) };
}

describe("buildSyncedChatHandlers", () => {
  it("lists the current owner's rows with live state, without owner ids", async () => {
    const { h, deps } = handlers();
    const list = await h.list();
    expect(list).toEqual([
      { surface: "discord", conversationId: "d1", kind: "dm", title: "DM", updatedAt: ROWS[0]!.updatedAt, live: false, resumable: false, archived: false, adoptable: false },
      { surface: "teams", conversationId: "t1", kind: "post", title: "Standup", updatedAt: ROWS[1]!.updatedAt, live: true, liveCli: "claude", resumable: true, archived: false, adoptable: false },
    ]);
    expect(deps.listConversations).toHaveBeenCalledWith("/db", expect.arrayContaining([expect.objectContaining({ surface: "teams", ownerId: "29:x" })]));
  });

  it("an archive lists read-only: send and resume refuse it before the bot", async () => {
    const archive: ChatopsConversation = { ...ROWS[0]!, conversationId: "d1~a", archivedFrom: "d1" };
    const { h, deps } = handlers({ listConversations: vi.fn(() => [archive]) });
    expect(await h.list()).toEqual([expect.objectContaining({ conversationId: "d1~a", archived: true, archivedFrom: "d1", resumable: false })]);
    await expect(h.get("discord", "d1~a")).resolves.toEqual([{ role: "user", text: "hello" }]);
    expect(await h.send("discord", "d1~a", "hi")).toEqual({ refused: "no-record" });
    expect(await h.resume("discord", "d1~a")).toEqual({ refused: "no-record" });
    expect(deps.deskTurn).not.toHaveBeenCalled();
    expect(deps.deskResume).not.toHaveBeenCalled();
  });

  it("reads and sends only listed conversations", async () => {
    const { h, deps } = handlers();
    await expect(h.get("discord", "d1")).resolves.toEqual([{ role: "user", text: "hello" }]);
    await expect(h.get("discord", "t1")).rejects.toThrow(/not a synced chat/);
    await expect(h.get("slack", "d1")).rejects.toThrow(/malformed/);
    await expect(h.send("teams", "nope", "hi")).rejects.toThrow(/not a synced chat/);
    await expect(h.send("discord", "d1", "  ")).rejects.toThrow(/empty/);
    expect(deps.deskTurn).not.toHaveBeenCalled();
  });

  it("refuses an over-long text before the bot, passes acks through, and reports a missing ack", async () => {
    const deskTurn = vi.fn()
      .mockResolvedValueOnce({ refused: "queue-full" })
      .mockRejectedValueOnce(new Error("discord bot is not running"));
    const { h } = handlers({ deskTurn });
    await expect(h.send("discord", "d1", "x".repeat(MAX_DESK_TEXT + 1))).resolves.toEqual({ refused: "too-long" });
    expect(deskTurn).not.toHaveBeenCalled();
    await expect(h.send("discord", "d1", "hi")).resolves.toEqual({ refused: "queue-full" });
    expect(deskTurn).toHaveBeenCalledWith("discord", "d1", "hi");
    await expect(h.send("discord", "d1", "hi")).resolves.toEqual({ failed: "discord bot is not running" });
  });

  it("Continue live sends only the conversation id, for a listed row with a recorded session", async () => {
    const deskResume = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error("teams bot didn't answer"));
    const { h } = handlers({ deskResume });
    await expect(h.resume("discord", "d1")).resolves.toEqual({ refused: "no-record" });
    await expect(h.resume("discord", "t1")).rejects.toThrow(/not a synced chat/);
    expect(deskResume).not.toHaveBeenCalled();
    await expect(h.resume("teams", "t1")).resolves.toEqual({ ok: true });
    expect(deskResume).toHaveBeenCalledWith("teams", "t1");
    await expect(h.resume("teams", "t1")).resolves.toEqual({ failed: "teams bot didn't answer" });
  });
});


describe("chat.synced* (#1331): one guard path for a local window and a remote shell", () => {
  const A = "a0000000-0000-4000-8000-000000000001";
  const B = "b0000000-0000-4000-8000-000000000002";
  const CHAT = 1, OTHER = 2;

  // Every dep the test doesn't give is a no-op: the synced ops only use isChatClient and the mounts.
  const fallback = <T extends object>(given: Partial<T>): T =>
    new Proxy(given, { get: (t, k) => (k in t ? t[k as keyof typeof t] : vi.fn()) }) as T;
  function setup(withSynced = true) {
    const { h, deps } = handlers();
    const sessions = createChatSessions(fallback<Parameters<typeof createChatSessions>[0]>({
      isChatClient: (c) => c === CHAT, memory: { open: vi.fn() } as never, ...(withSynced ? { synced: h } : { synced: undefined }),
    }));
    sessions.attach(CHAT, A);
    return { sessions, deps };
  }

  it("the list needs the chat window; a transcript, a send and a resume need a mount attached to it", async () => {
    const { sessions, deps } = setup();
    expect(() => sessions.syncedList(OTHER)).toThrow(/chat window/);
    await expect(sessions.syncedList(CHAT)).resolves.toHaveLength(2);
    expect(() => sessions.syncedGet(OTHER, A, "discord", "d1")).toThrow(/chat window/);
    expect(() => sessions.syncedGet(CHAT, B, "discord", "d1")).toThrow(/unknown chat session/);
    expect(() => sessions.syncedSend(CHAT, B, "discord", "d1", "hi")).toThrow(/unknown chat session/);
    expect(() => sessions.syncedResume(OTHER, A, "teams", "t1")).toThrow(/chat window/);
    expect(deps.deskTurn).not.toHaveBeenCalled();
    expect(deps.deskResume).not.toHaveBeenCalled();
    await expect(sessions.syncedGet(CHAT, A, "discord", "d1")).resolves.toHaveLength(1);
    await expect(sessions.syncedSend(CHAT, A, "discord", "d1", "hi")).resolves.toEqual({ ok: true });
    await expect(sessions.syncedResume(CHAT, A, "teams", "t1")).resolves.toEqual({ ok: true });
    // The owner's catalog still scopes an attached chat's ids.
    await expect(sessions.syncedGet(CHAT, A, "discord", "t1")).rejects.toThrow(/not a synced chat/);
  });

  it("no handlers = refused, not a crash", () => {
    const { sessions } = setup(false);
    expect(() => sessions.syncedList(CHAT)).toThrow(/aren't available/);
  });

  it("REMOTE_OPS: the four ops take a known surface, string ids and text, and the chat's mount", () => {
    const ok = (name: string, ...args: unknown[]): boolean => {
      const op = REMOTE_OPS[name]!;
      return op.args.length === args.length && op.args.every((g, i) => g(args[i]));
    };
    expect(ok("syncedChatList")).toBe(true);
    expect(ok("syncedChatList", A)).toBe(false);
    expect(ok("syncedChatGet", "discord", "d1", A)).toBe(true);
    expect(ok("syncedChatGet", "slack", "d1", A)).toBe(false);
    expect(ok("syncedChatGet", "discord", 5, A)).toBe(false);
    expect(ok("syncedChatGet", "discord", "d1")).toBe(false);
    expect(ok("syncedChatSend", "teams", "t1", "hi", A)).toBe(true);
    expect(ok("syncedChatSend", "teams", "t1", { text: "hi" }, A)).toBe(false);
    expect(ok("syncedChatResume", "teams", "t1", A)).toBe(true);
    expect(ok("syncedChatResume", "teams", null, A)).toBe(false);
  });

  it("REMOTE_OPS run through the same session guards", async () => {
    const { sessions } = setup();
    const handlers = { chat: sessions } as never;
    const run = (name: string, client: number, ...args: unknown[]): unknown => REMOTE_OPS[name]!.run({ handlers } as never, client, ...args);
    await expect(run("syncedChatList", CHAT)).resolves.toHaveLength(2);
    expect(() => run("syncedChatList", OTHER)).toThrow(/chat window/);
    await expect(run("syncedChatGet", CHAT, "discord", "d1", A)).resolves.toHaveLength(1);
    expect(() => run("syncedChatSend", CHAT, "discord", "d1", "hi", B)).toThrow(/unknown chat session/);
    await expect(run("syncedChatSend", CHAT, "discord", "d1", "hi", A)).resolves.toEqual({ ok: true });
    await expect(run("syncedChatResume", CHAT, "teams", "t1", A)).resolves.toEqual({ ok: true });
  });
});

describe("adoption (#1588)", () => {
  const thread = (over: Partial<ChatopsConversation> = {}): ChatopsConversation => ({
    conversationId: "th1", surface: "discord", kind: "thread", title: "Fix CI", ownerId: "u1", liveCli: "claude", liveSessionId: "s1",
    updatedAt: "2026-10-30T10:00:00.000Z", ...over,
  });

  it("adoptable only for the owner's live thread, not archived; a bound one names its desk chat", async () => {
    const rows = [
      thread(),
      thread({ conversationId: "th2", liveCli: undefined, liveSessionId: undefined }),
      thread({ conversationId: "th1~a", archivedFrom: "th1" }),
      thread({ conversationId: "c1", kind: "channel" }),
      { ...thread({ conversationId: "t9" }), surface: "teams" as const, kind: "post" as const },
    ];
    const boundDesktop = vi.fn((id: string, owner: string) => (owner !== "u1" ? undefined : id === "th1" ? "desk-1" : id === "th2" ? "desk-2" : undefined));
    const { h } = handlers({ listConversations: vi.fn(() => rows), boundDesktop });
    const list = await h.list();
    expect(list.map((r) => [r.conversationId, r.adoptable, r.boundDesktopId])).toEqual([
      ["th1", true, "desk-1"], ["th2", false, "desk-2"], ["th1~a", false, undefined], ["c1", false, undefined], ["t9", false, undefined], // th2: linked though not adoptable (a plain Continue in Discord)
    ]);
    // Bindings not wired: nothing adopts.
    expect((await handlers({ listConversations: vi.fn(() => rows) }).h.list()).some((r) => r.adoptable)).toBe(false);
  });

  const CONV = "discord:th1";
  const SESSION = "11111111-2222-4333-8444-555555555555";
  function setup(row: { ownerId?: string; live?: false; kind?: "thread" | "channel" } = {}) {
    const dbFile = join(mkdtempSync(join(tmpdir(), "bean-adopt-")), "bean.db");
    new ConversationCatalog(dbFile, "discord").upsert({
      conversationId: CONV, place: { kind: row.kind ?? "thread", title: "Fix CI" }, ownerId: row.ownerId ?? "u1",
      ...(row.live === false ? {} : { live: { cli: "claude" as const, sessionId: SESSION } }),
    });
    recordDelegateSession(dbFile, { surface: "discord", cli: "claude", sessionId: SESSION, projectPath: "/work/app", instruction: "fix" });
    new ConversationStore(dbFile).append(CONV, { role: "user", content: "[Scen]: fix the build" }, { surface: "discord" });
    const threads = buildChatThreadHandlers({
      dbFile, saveDesktopChat, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
      renameDesktopChatGroup, listDesktopChats, mainLog: () => new ConversationStore(dbFile),
      discordOwner: () => ({ ownerId: "u1", ownerName: "Scen" }),
    });
    return { dbFile, threads };
  }

  it("chatAdopt opens a new bound desk chat with the thread's session and project; the log pulls from 0", () => {
    const { dbFile, threads } = setup();
    const t = threads.adopt("m1", CONV);
    expect(t).toMatchObject({ title: "Fix CI", items: [], binding: { conversationId: CONV, cursor: 0 },
      adopted: { session: { agent: "claude", sessionId: SESSION } } });
    expect(t).toMatchObject({ binding: { project: "/work/app" } });
    const id = "missing" in t ? "" : t.id;
    expect(bindingFor(dbFile, "discord", CONV)?.desktopId).toBe(id);
    expect(threads.pinnedOf("m1")).toBe(id);
    const g = "missing" in t ? "" : t.binding!.generation;
    expect(threads.boundSince("m1", 0, g).rows.map((r) => r.row.text)).toEqual(["fix the build"]);
    // Opening it again (a released mount, a second window): the same chat, no second one, no new `adopted`.
    threads.release("m1");
    const again = threads.adopt("m2", CONV);
    expect("missing" in again ? "" : again.id).toBe(id);
    expect(again).not.toHaveProperty("adopted");
    expect(listDesktopChats(dbFile)).toHaveLength(1);
  });

  it("concurrent adopts → one chat: the second mount is refused while the first holds it", () => {
    const { dbFile, threads } = setup();
    threads.adopt("m1", CONV);
    expect(() => threads.adopt("m2", CONV)).toThrow(/already open/);
    expect(listDesktopChats(dbFile)).toHaveLength(1);
  });

  it("refuses another owner's thread, a thread without a live session, a channel, and a pinned mount", () => {
    for (const row of [{ ownerId: "u9" }, { live: false as const }, { kind: "channel" as const }]) {
      const { dbFile, threads } = setup(row);
      expect(() => threads.adopt("m1", CONV)).toThrow();
      expect(listDesktopChats(dbFile)).toHaveLength(0);
    }
    const { threads } = setup();
    threads.get("m1", "home");
    expect(() => threads.adopt("m1", CONV)).toThrow();
    expect(() => setup().threads.adopt("m1", 7)).toThrow();
  });
});
