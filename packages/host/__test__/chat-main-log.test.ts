import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  ConversationStore, deleteDesktopChat, formatSummaryBlock, getDesktopChat, groupDesktopChats, HOME_THREAD_ID, insertHomePost, listDesktopChats,
  listPendingHomePosts, lookupBeanMessage, MAIN_CONVERSATION_ID, MAX_DISPLAY_CHARS, renameDesktopChat, renameDesktopChatGroup, saveDesktopChat, saveDesktopChatDraining,
  starDesktopChat, type ChatMessage,
} from "@bean/core";
import { buildChatHandler, buildChatThreadHandlers, HOME_TARGET } from "../src/chat.js";

// Home on the main conversation's log (#997), over a real bean.db: dark until the cutover marker.
function setup(reach: { discord?: number; teams?: number } = {}) {
  const dbFile = join(mkdtempSync(join(tmpdir(), "bean-main-")), "bean.db");
  const flags = { cutover: false };
  let store: ConversationStore | undefined;
  const mainLog = (): ConversationStore | undefined => (flags.cutover ? (store ??= new ConversationStore(dbFile)) : undefined);
  const sent: { transport: string; body: string; mirror?: true; context?: boolean; channel?: string }[] = [];
  const mirror = { reach: async () => reach, enqueue: async (m: (typeof sent)[number]) => { sent.push(m); return "id"; } };
  const threads = buildChatThreadHandlers({
    dbFile, saveDesktopChat, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
    renameDesktopChatGroup, listDesktopChats, listPendingHomePosts: (f) => listPendingHomePosts(f), saveDesktopChatDraining, mainLog,
    personaName: () => "Pip", mirror,
  });
  const seen: ChatMessage[][] = [];
  // failAfterTool: the first call runs the `noop` action tool, the next one fails (#1421).
  const replies = { next: "reply", fail: false, failAfterTool: false };
  const chat = buildChatHandler({
    loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }),
    loadMemories: async () => [], appendMemories: async () => {}, deleteMemories: async () => [],
    converse: async ({ messages }) => {
      seen.push(messages);
      if (replies.fail) throw new Error("model down");
      if (replies.failAfterTool) {
        if (messages.at(-1)?.role === "tool") throw new Error("model down");
        return { content: "", toolCalls: [{ name: "noop", args: {} }] };
      }
      return { content: replies.next, toolCalls: [] };
    },
    actions: [{ spec: { name: "noop", description: "noop", parameters: { type: "object", properties: {} } }, run: async () => "done" }],
    getModel: () => "m", projectSkillsDir: "/x", skillsDir: "/x", projectsFile: "/x", personaFile: "/x", projectPersonaFile: "/x", dbFile,
    mainLog: (mountId) => (mountId !== undefined && threads.isMain(mountId) ? mainLog() : undefined),
    mirror,
  });
  const log = () => new ConversationStore(dbFile).history(MAIN_CONVERSATION_ID);
  return { dbFile, flags, threads, chat, seen, log, sent, replies };
}
const IMAGE = { data: "AAAA", mimeType: "image/png" };
const said = (msgs: ChatMessage[]): string[] => msgs.filter((m) => m.role !== "system").map((m) => String(m.content));

describe("Home on the main log", () => {
  it("without the marker, Home keeps the shell's history and the log stays empty", async () => {
    const { threads, chat, seen, log } = setup();
    const t = threads.get("a", HOME_TARGET);
    expect(t).toMatchObject({ home: { posts: [] } });
    expect((t as { home: { log?: true } }).home.log).toBeUndefined();
    expect(threads.isMain("a")).toBe(false);
    await chat({ history: [{ role: "user", content: "from the shell" }], message: "hi", turnId: "t1", delta: [{ key: "x", role: "user", content: "ignored" }] }, 1, "a");
    expect(said(seen[0]!)).toContain("from the shell");
    expect(log()).toEqual([]);
  });

  it("with the marker: history is the log, the delta and the turn append once, a re-sent delta appends nothing", async () => {
    const { flags, threads, chat, seen, log } = setup();
    flags.cutover = true;
    expect(threads.get("a", HOME_TARGET)).toMatchObject({ home: { posts: [], log: true } });
    const delta = [{ key: "c1:[card]", role: "assistant" as const, content: "[card: note — saved]" }];
    await chat({ history: [{ role: "user", content: "renderer history" }], message: "first", turnId: "t1", delta }, 1, "a");
    expect(said(seen[0]!)).not.toContain("renderer history");
    expect(log()).toEqual([
      { role: "assistant", content: "[card: note — saved]" },
      { role: "user", content: "first" },
      { role: "assistant", content: "reply" },
    ]);
    // Lost ack: the shell re-sends the delta and its own copy of t1 — nothing doubles.
    await chat({ history: [], message: "second", turnId: "t2", delta: [...delta, { key: "t1", role: "user", content: "first" }] }, 1, "a");
    expect(said(seen[1]!)).toEqual(expect.arrayContaining(["first", "reply", "[card: note — saved]"]));
    expect(log().map((t) => t.content)).toEqual(["[card: note — saved]", "first", "reply", "second", "reply"]);
  });

  it("a keyed turn compaction folded away is not re-appended when its delta is re-sent (#1590)", async () => {
    const { dbFile, flags, threads, chat, log } = setup();
    flags.cutover = true;
    threads.get("a", HOME_TARGET);
    const delta = [{ key: "c1:[card]", role: "assistant" as const, content: "[card: note — saved]" }];
    await chat({ history: [], message: "first", turnId: "t1", delta }, 1, "a");
    const store = new ConversationStore(dbFile);
    expect(store.replaceOldest(MAIN_CONVERSATION_ID, store.oldest(MAIN_CONVERSATION_ID, 3), { role: "user", content: formatSummaryBlock("s") })).toBe(true);
    // Lost ack after compaction: the same delta and t1's user line again — none of it comes back.
    await chat({ history: [], message: "second", turnId: "t2", delta: [...delta, { key: "t1", role: "user", content: "first" }] }, 1, "a");
    expect(log().map((t) => t.content)).toEqual([formatSummaryBlock("s"), "second", "reply"]);
  });

  it("Bean's Home reply is bound for reactions as it's logged (#1286), so compaction can't orphan it", async () => {
    const { dbFile, flags, threads, chat } = setup();
    flags.cutover = true;
    threads.get("a", HOME_TARGET);
    await chat({ history: [], message: "hi", turnId: "t1" }, 1, "a");
    expect(lookupBeanMessage(dbFile, "desktop", "desktop:t1:reply")).toEqual({ kind: "reply" });
    expect(lookupBeanMessage(dbFile, "desktop", "desktop:t1")).toBeUndefined();
  });

  it("a non-Home chat never touches the log", async () => {
    const { flags, chat, log } = setup();
    flags.cutover = true;
    await chat({ history: [], message: "elsewhere", turnId: "t1" }, 1, "b");
    expect(log()).toEqual([]);
  });

  it("the gap marker comes from the log's own times", async () => {
    const { dbFile, flags, threads, chat } = setup();
    flags.cutover = true;
    threads.get("a", HOME_TARGET);
    new ConversationStore(dbFile).append(MAIN_CONVERSATION_ID, { role: "user", content: "old" });
    new DatabaseSync(dbFile).prepare("UPDATE chatops_turns SET created_at = ?").run(new Date(Date.now() - 4 * 3600_000).toISOString());
    const res = await chat({ history: [], message: "back", turnId: "t1" }, 1, "a");
    expect(res.gapMarker).toMatch(/^\[— /);
    const again = await chat({ history: [], message: "still here", turnId: "t2", gap: true }, 1, "a");
    expect(again.gapMarker).toBeUndefined(); // the shell's own claim is ignored
  });

  it("bounds the log before the model sees it: past the byte budget the oldest fold into a summary in the log", async () => {
    const { dbFile, flags, threads, chat, seen, log } = setup();
    flags.cutover = true;
    threads.get("a", HOME_TARGET);
    const store = new ConversationStore(dbFile);
    const big = "x".repeat(60_000);
    for (let i = 0; i < 5; i++) store.append(MAIN_CONVERSATION_ID, { role: "user", content: `${i}${big}` }); // 300 KB, 5 turns
    await chat({ history: [], message: "short follow-up", turnId: "t1" }, 1, "a");
    const sent = said(seen.at(-1)!).join("").length;
    expect(sent).toBeLessThan(200_000);
    expect(log()[0]!.content).toMatch(/^\[Summary of the earlier conversation/);
    expect(log().map((t) => t.content).join("").length).toBeLessThan(200_000);
  });

  it("folds the log's own summary whole (not clipped as a turn) and replaces it with the turns", async () => {
    const { dbFile, flags, threads, chat, seen, log } = setup();
    flags.cutover = true;
    threads.get("a", HOME_TARGET);
    const store = new ConversationStore(dbFile);
    store.append(MAIN_CONVERSATION_ID, { role: "user", content: formatSummaryBlock(`${"s".repeat(3000)} END-OF-SUMMARY`) });
    for (let i = 0; i < 61; i++) store.append(MAIN_CONVERSATION_ID, { role: i % 2 ? "assistant" : "user", content: `turn ${i}` });
    await chat({ history: [], message: "next", turnId: "t1" }, 1, "a");
    const ask = seen.find((m) => String(m[0]?.content).startsWith("Summarize"))!;
    expect(String(ask[1]!.content)).toMatch(/^Summary so far:\n[\s\S]*END-OF-SUMMARY/);
    expect(String(ask[1]!.content)).not.toContain("[Summary of the earlier conversation");
    const after = log();
    expect(after.filter((t) => t.content.startsWith("[Summary of the earlier conversation"))).toHaveLength(1);
    expect(after[0]!.content).toBe(formatSummaryBlock("reply"));
  });

  it("a remote save (keepNote) never unlinks the chat's note", () => {
    const { dbFile, threads } = setup();
    saveDesktopChat(dbFile, { id: HOME_THREAD_ID, title: "Home", itemsJson: "[]", noteSlug: "n1" });
    threads.get("a", HOME_TARGET);
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items: [] }, { keepNote: true });
    expect(getDesktopChat(dbFile, HOME_THREAD_ID)?.noteSlug).toBe("n1");
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items: [] }); // a local unlink still unlinks
    expect(getDesktopChat(dbFile, HOME_THREAD_ID)?.noteSlug).toBeNull();
  });

  it("a drain replayed after compaction doesn't bring the post back", () => {
    const { dbFile, flags, threads, log } = setup();
    flags.cutover = true;
    const p1 = insertHomePost(dbFile, { sprout: "digest", body: "news" });
    threads.get("a", HOME_TARGET);
    const items = [{ kind: "post", id: "i1", postId: p1, sprout: "digest", at: new Date().toISOString(), text: "news" }];
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items });
    const store = new ConversationStore(dbFile);
    expect(store.replaceOldest(MAIN_CONVERSATION_ID, store.oldest(MAIN_CONVERSATION_ID, 1), { role: "user", content: "summary" })).toBe(true);
    saveDesktopChatDraining(dbFile, { id: HOME_THREAD_ID, title: "Home", itemsJson: "[]", noteSlug: null }, [p1], new Date(), { mainLog: true });
    expect(log()).toEqual([{ role: "user", content: "summary" }]);
  });

  it("a save flushes its turns once, and a re-run drain appends each post once", () => {
    const { dbFile, flags, threads, log } = setup();
    flags.cutover = true;
    const p1 = insertHomePost(dbFile, { sprout: "digest", body: "news" });
    threads.get("a", HOME_TARGET);
    const items = [{ kind: "post", id: "i1", postId: p1, sprout: "digest", at: new Date().toISOString(), text: "news" }];
    const turns = [{ key: "r1", role: "assistant" as const, content: "[Claude Code] done" }];
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items, turns });
    expect(log().map((t) => t.content)).toEqual(["[Claude Code] done", expect.stringContaining("news")]);
    // A re-run drain (the same posts, the same turns) appends nothing new.
    saveDesktopChatDraining(dbFile, { id: HOME_THREAD_ID, title: "Home", itemsJson: "[]", noteSlug: null }, [p1], new Date(), { mainLog: true });
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items: [...items, { kind: "status", id: "s" }], turns });
    expect(log()).toHaveLength(2);
  });

  it("#1000: Home pulls the owner's DM rows past its cursor; the cursor is kept beside the thread", async () => {
    const { dbFile, flags, threads } = setup();
    await expect(threads.mainSince("a", 0)).rejects.toThrow(/main conversation/); // nothing open
    threads.get("a", HOME_TARGET);
    await expect(threads.mainSince("a", 0)).rejects.toThrow(/main conversation/); // dark before the cutover
    flags.cutover = true;
    new DatabaseSync(dbFile).prepare("INSERT INTO memory_meta (key, value) VALUES ('mainConversationCutoverAt', ?)").run(new Date().toISOString());
    const store = new ConversationStore(dbFile);
    store.append(MAIN_CONVERSATION_ID, { role: "user", content: "at the desk" }, { surface: "desktop" });
    store.append(MAIN_CONVERSATION_ID, { role: "user", content: "[Scen]: on the bus" }, { surface: "teams" });
    expect(threads.get("a", HOME_TARGET)).toMatchObject({ home: { log: true, cursor: 0 } });
    const first = await threads.mainSince("a", 0);
    expect(first).toMatchObject({ cursor: 2, trimmed: false, rows: [{ seq: 2, via: "teams", row: { role: "user", text: "on the bus" } }] });
    expect(first.cutover).toBe("Your Discord and Teams DMs are now part of this conversation — Pip remembers them.");
    expect((await threads.mainSince("a", 2)).cutover).toBeUndefined(); // a DM already at or before the cursor: no line again
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items: [], mainCursor: 2 });
    expect(threads.get("a", HOME_TARGET)).toMatchObject({ home: { cursor: 2 } });
    // Another chat (not holding Home) is refused.
    threads.get("b", "6c1b2a9e-0f0e-4d6a-9b7c-1d2e3f4a5b6c");
    await expect(threads.mainSince("b", 0)).rejects.toThrow(/main conversation/);
  });
});

describe("Home mirrored to the owner DMs (#1186)", () => {
  const home = (reach: { discord?: number; teams?: number } = { discord: 1, teams: 2 }) => {
    const ctx = setup(reach);
    ctx.flags.cutover = true;
    ctx.threads.get("a", HOME_TARGET);
    return ctx;
  };

  it("a typed turn: one silent, history-free message per reachable DM — the quote, a blank line, the reply", async () => {
    const { chat, sent } = home();
    await chat({ history: [], message: "hi *there*", source: "typed", turnId: "t1" }, 1, "a");
    expect(sent.map((m) => m.transport)).toEqual(["discord", "teams"]);
    for (const m of sent) {
      expect(m).toEqual({ transport: m.transport, body: "> 🖥 **You, at the desk**\n> hi \\*there\\*\n\nreply", mirror: true });
    }
  });

  it("a re-sent turn key enqueues nothing", async () => {
    const { chat, sent } = home();
    await chat({ history: [], message: "hi", source: "typed", turnId: "t1" }, 1, "a");
    await chat({ history: [], message: "hi", source: "typed", turnId: "t1" }, 1, "a");
    expect(sent).toHaveLength(2);
  });

  it("unreachable transports, incognito and non-Home chats enqueue nothing", async () => {
    const none = home({ discord: 0 });
    await none.chat({ history: [], message: "hi", source: "typed", turnId: "t1" }, 1, "a");
    expect(none.sent).toEqual([]);
    const { chat, sent } = home();
    await chat({ history: [], message: "secret", source: "typed", incognito: true, turnId: "t1" }, 1, "a");
    await chat({ history: [], message: "elsewhere", source: "typed", turnId: "t2" }, 1, "b");
    expect(sent).toEqual([]);
  });

  it("a loopback turn mirrors only the reply; an empty reply mirrors the quote alone; images are a placeholder", async () => {
    const { chat, sent, replies } = home({ discord: 1 });
    await chat({ history: [], message: "[delegate finished]", source: "loopback", turnId: "t1" }, 1, "a");
    expect(sent.map((m) => m.body)).toEqual(["reply"]);
    replies.next = "";
    await chat({ history: [], message: "", source: "typed", turnId: "t2", images: [IMAGE] }, 1, "a");
    expect(sent[1]?.body).toBe("> 🖥 **You, at the desk**\n> 🖼 image (on your Mac)");
  });

  it("the quote is the raw message, never the log's gap marker", async () => {
    const { dbFile, chat, sent } = home({ discord: 1 });
    new ConversationStore(dbFile).append(MAIN_CONVERSATION_ID, { role: "user", content: "old" });
    new DatabaseSync(dbFile).prepare("UPDATE chatops_turns SET created_at = ?").run(new Date(Date.now() - 4 * 3600_000).toISOString());
    const res = await chat({ history: [], message: "back", source: "typed", turnId: "t1" }, 1, "a");
    expect(res.gapMarker).toBeTruthy();
    expect(sent[0]?.body).toBe("> 🖥 **You, at the desk**\n> back\n\nreply");
  });

  it("an enqueue failure never fails the turn", async () => {
    const dbFile = join(mkdtempSync(join(tmpdir(), "bean-main-")), "bean.db");
    const store = new ConversationStore(dbFile);
    const chat = buildChatHandler({
      loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }),
      loadMemories: async () => [], appendMemories: async () => {}, deleteMemories: async () => [],
      converse: async () => ({ content: "reply", toolCalls: [] }),
      getModel: () => "m", projectSkillsDir: "/x", skillsDir: "/x", projectsFile: "/x", personaFile: "/x", projectPersonaFile: "/x", dbFile,
      mainLog: () => store,
      mirror: { reach: async () => ({ discord: 1 }), enqueue: async () => { throw new Error("disk full"); } },
    });
    await expect(chat({ history: [], message: "hi", source: "typed", turnId: "t1" }, 1, "a")).resolves.toMatchObject({ reply: "reply" });
  });
});

describe("a quoted Home turn mirrors its quote with the exchange (#1306)", () => {
  const home = () => {
    const ctx = setup({ discord: 1, teams: 1 });
    ctx.flags.cutover = true;
    ctx.threads.get("a", HOME_TARGET);
    return ctx;
  };
  const QUOTE = "> ↩️ **Replying to Bean**\n> the plan";
  const quoteTurn = (turnId: string) => ({ key: `${turnId}:quote`, role: "user" as const, content: "[framed]\n> the plan", display: QUOTE });

  it("one message per DM: the ↩️ block, the desk quote, then the reply; the log keeps the framed text", async () => {
    const { chat, sent, log } = home();
    await chat({ history: [], message: "do it", source: "typed", turnId: "t1", delta: [quoteTurn("t1")] }, 1, "a");
    expect(sent.map((m) => m.body)).toEqual(Array(2).fill(`${QUOTE}\n\n> 🖥 **You, at the desk**\n> do it\n\nreply`));
    expect(log()[0]).toEqual({ role: "user", content: "[framed]\n> the plan" });
  });

  it("a failed turn's exchange goes without the ↩️ block, and its re-sent key never brings it later", async () => {
    const { chat, sent, replies } = home();
    replies.fail = true;
    await chat({ history: [], message: "do it", source: "typed", turnId: "t1", delta: [quoteTurn("t1")] }, 1, "a");
    replies.fail = false;
    await chat({ history: [], message: "again", source: "typed", turnId: "t2", delta: [quoteTurn("t1")] }, 1, "a");
    expect(sent.some((m) => m.body.includes("↩️"))).toBe(false);
    expect(sent.at(-1)?.body).toBe("> 🖥 **You, at the desk**\n> again\n\nreply");
  });

  it("a stopped turn mirrors no ↩️ block either", async () => {
    const { chat, sent } = home();
    const signal = AbortSignal.abort();
    await chat({ history: [], message: "do it", source: "typed", turnId: "t1", delta: [quoteTurn("t1")] }, 1, "a", signal).catch(() => undefined);
    expect(sent.some((m) => m.body.includes("↩️"))).toBe(false);
  });
});

describe("a failed Home turn stays out of the log and the DMs (#1421)", () => {
  const home = () => {
    const ctx = setup({ discord: 1 });
    ctx.flags.cutover = true;
    ctx.threads.get("a", HOME_TARGET);
    return ctx;
  };
  const quoteTurn = (turnId: string) => ({ key: `${turnId}:quote`, role: "user" as const, content: "[framed]\n> the plan", display: "> ↩️ the plan" });
  const card = { key: "c1", role: "assistant" as const, content: "[card: note — saved]" };

  it("a clean failure logs and mirrors nothing of the turn, but the model still read its quote; earlier delta turns land", async () => {
    const { chat, log, sent, seen, replies } = home();
    replies.fail = true;
    const res = await chat({ history: [], message: "do it", source: "typed", turnId: "t1", delta: [card, quoteTurn("t1")] }, 1, "a");
    expect(res.error).toBe("model down");
    expect(res.actionsRan).toBeUndefined();
    expect(said(seen[0]!)).toEqual(expect.arrayContaining(["[framed]\n> the plan"]));
    expect(log()).toEqual([card].map(({ role, content }) => ({ role, content })));
    expect(sent).toEqual([]);
  });

  it("a retry after a clean failure, with a fresh turn id, logs the question once", async () => {
    const { chat, log, sent, replies } = home();
    replies.fail = true;
    await chat({ history: [], message: "do it", source: "typed", turnId: "t1", delta: [quoteTurn("t1")] }, 1, "a");
    replies.fail = false;
    await chat({ history: [], message: "do it", source: "typed", turnId: "t2", delta: [quoteTurn("t2")] }, 1, "a");
    expect(log().map((t) => t.content)).toEqual(["[framed]\n> the plan", "do it", "reply"]);
    expect(sent).toHaveLength(1);
  });

  it("a failure after an action tool ran logs and mirrors the user line only", async () => {
    const { chat, log, sent, replies } = home();
    replies.failAfterTool = true;
    const res = await chat({ history: [], message: "do it", source: "typed", turnId: "t1" }, 1, "a");
    expect(res).toMatchObject({ error: "model down", actionsRan: true });
    expect(log()).toEqual([{ role: "user", content: "do it" }]);
    expect(sent.map((m) => m.body)).toEqual(["> 🖥 **You, at the desk**\n> do it"]);
  });

  it("a stopped turn still logs its user line and quote, as before", async () => {
    const { chat, log } = home();
    await chat({ history: [], message: "do it", source: "typed", turnId: "t1", delta: [quoteTurn("t1")] }, 1, "a", AbortSignal.abort()).catch(() => undefined);
    expect(log().map((t) => t.content)).toEqual(["[framed]\n> the plan", "do it"]);
  });
});

describe("Home card outcomes and live finals mirrored to the owner DMs (#1187)", () => {
  const home = () => {
    const ctx = setup({ discord: 1, teams: 1 });
    ctx.flags.cutover = true;
    ctx.threads.get("a", HOME_TARGET);
    return ctx;
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const final = { key: "r1", role: "assistant" as const, content: "[Claude Code] done", display: "**Claude Code**\ndone, in full" };

  it("a saved turn with `display` mirrors once per DM; the log keeps the model text", async () => {
    const { threads, sent, log } = home();
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items: [], turns: [final] });
    await tick();
    expect(sent).toEqual([
      { transport: "discord", body: "**Claude Code**\ndone, in full", mirror: true },
      { transport: "teams", body: "**Claude Code**\ndone, in full", mirror: true },
    ]);
    expect(log()).toEqual([{ role: "assistant", content: "[Claude Code] done" }]);
  });

  it("a chat delta's `display` mirrors before the turn's own exchange", async () => {
    const { chat, sent } = home();
    const card = { key: "c1:[card: note — saved]", role: "assistant" as const, content: "[card: note — saved]", display: "[card: note — saved]" };
    await chat({ history: [], message: "hi", source: "typed", turnId: "t1", delta: [card] }, 1, "a");
    expect(sent.filter((m) => m.transport === "discord").map((m) => m.body)).toEqual(["[card: note — saved]", expect.stringContaining("hi")]);
  });

  it("no `display`, a re-sent key or an incognito turn enqueues nothing", async () => {
    const { threads, chat, sent } = home();
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items: [], turns: [{ key: "c1", role: "assistant", content: "[card: note — pending]" }] });
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items: [], turns: [final] });
    await tick();
    expect(sent).toHaveLength(2);
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items: [], turns: [final] });
    await chat({ history: [], message: "", turnId: "t1", incognito: true, delta: [{ ...final, key: "r2" }] }, 1, "a");
    await tick();
    expect(sent).toHaveLength(2);
  });

  it("an oversized `display` is dropped and the turn still lands", async () => {
    const { threads, sent, log } = home();
    threads.save("a", { id: HOME_THREAD_ID, title: "Home", items: [], turns: [{ ...final, display: "x".repeat(MAX_DISPLAY_CHARS + 1) }] });
    await tick();
    expect(sent).toEqual([]);
    expect(log()).toEqual([{ role: "assistant", content: "[Claude Code] done" }]);
  });
});
