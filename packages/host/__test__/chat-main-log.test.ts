import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  ConversationStore, deleteDesktopChat, formatSummaryBlock, getDesktopChat, groupDesktopChats, HOME_THREAD_ID, insertHomePost, listDesktopChats,
  listPendingHomePosts, lookupBeanMessage, MAIN_CONVERSATION_ID, MAX_DISPLAY_CHARS, renameDesktopChat, renameDesktopChatGroup, saveDesktopChat, saveDesktopChatDraining,
  starDesktopChat, type ChatMessage, adoptBinding, appendMemories, ConversationCatalog, getBinding, loadMemories, OWNER_SUBJECT, formatCarriedBlock,
} from "@bean/core";
import { buildChatHandler, buildChatThreadHandlers, HOME_TARGET, routeSynced } from "../src/chat.js";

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

// A desk chat bound to a Discord thread (#1576): its Bean turns run on the thread's log, with the channel's recall.
describe("a bound desk chat (#1576)", () => {
  const DESK = "11111111-2222-4333-8444-555555555555";
  const CONV = "discord:th1";
  function bound() {
    const dbFile = join(mkdtempSync(join(tmpdir(), "bean-bound-")), "bean.db");
    const owner = { current: { ownerId: "u1", ownerName: "Scen" } as { ownerId: string; ownerName: string } | undefined };
    const reach = { offline: false, waiting: 0 };
    new ConversationCatalog(dbFile, "discord").upsert({
      conversationId: CONV, place: { kind: "thread", title: "Fix the build" }, ownerId: "u1", live: { cli: "claude", sessionId: "s1" }, scopeId: "chan1",
    });
    const binding = adoptBinding(dbFile, "discord", CONV, "u1", DESK)!;
    const sent: Array<Record<string, unknown>> = [];
    const mirror = { reach: async () => ({ discord: 1 }), enqueue: async (m: Record<string, unknown>) => { sent.push(m); return "id"; } };
    const threads = buildChatThreadHandlers({
      dbFile, saveDesktopChat, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
      renameDesktopChatGroup, listDesktopChats, mainLog: () => new ConversationStore(dbFile), discordOwner: () => owner.current, mirror,
      discordDelivery: () => reach,
    });
    const seen: ChatMessage[][] = [];
    const during = { run: () => {}, load: () => {} };
    const chat = buildChatHandler({
      loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }),
      loadMemories: async (...a: Parameters<typeof loadMemories>) => { const out = await loadMemories(...a); during.load(); return out; },
      appendMemories: async () => {}, deleteMemories: async () => [],
      converse: async ({ messages }) => { seen.push(messages); during.run(); return { content: "on it", toolCalls: [] }; },
      getModel: () => "m", projectSkillsDir: "/x", skillsDir: "/x", projectsFile: "/x", personaFile: "/x", projectPersonaFile: "/x", dbFile,
      mainLog: (mountId) => (mountId !== undefined && threads.isMain(mountId) ? new ConversationStore(dbFile) : undefined),
      boundLog: (mountId) => {
        const l = mountId === undefined ? undefined : threads.logOf(mountId);
        return l?.kind === "bound" ? l : undefined;
      },
      mirror,
    });
    const turns = (id: string) => new ConversationStore(dbFile).history(id).map((t) => t.content);
    // A Discord `/new` (core `clear` → endBinding): the binding becomes a tombstone.
    const tombstone = () => new DatabaseSync(dbFile).prepare("UPDATE conversation_bindings SET ended = 'reset'").run();
    return { dbFile, owner, binding, threads, chat, seen, turns, during, tombstone, sent, reach };
  }

  it("appends keyed desk turns and Bean's reply under the thread id, never `main`; Home is untouched", async () => {
    const { binding, threads, chat, seen, turns, dbFile } = bound();
    new ConversationStore(dbFile).append(CONV, { role: "user", content: "[Scen]: from discord" });
    expect(threads.get("a", DESK)).toMatchObject({
      binding: { surface: "discord", conversationId: CONV, title: "Fix the build", generation: binding.generation, cursor: 0, delivery: { state: "ok" } },
    });
    expect(threads.logOf("a")).toMatchObject({ kind: "bound", scopeId: "chan1", ref: { conversationId: CONV, ownerName: "Scen", liveCli: "claude" } });
    const delta = [{ key: "c1:[card]", role: "assistant" as const, content: "[card: note — saved]" }];
    const res = await chat({ history: [{ role: "user", content: "renderer" }], message: "hi", turnId: "t1", delta, bindingGeneration: binding.generation }, 1, "a");
    expect(res.unbound).toBeUndefined();
    expect(said(seen[0]!)).toEqual(expect.arrayContaining(["[Scen]: from discord", "[card: note — saved]"]));
    expect(said(seen[0]!)).not.toContain("renderer");
    expect(turns(CONV)).toEqual(["[Scen]: from discord", "[card: note — saved]", "hi", "on it"]);
    expect(turns(MAIN_CONVERSATION_ID)).toEqual([]);
    // A re-sent delta (lost ack) appends nothing; the bound pull leaves the desk's own rows out.
    await chat({ history: [], message: "again", turnId: "t2", delta: [...delta, { key: "t1", role: "user", content: "hi" }], bindingGeneration: binding.generation }, 1, "a");
    expect(turns(CONV)).toEqual(["[Scen]: from discord", "[card: note — saved]", "hi", "on it", "again", "on it"]);
    const pull = threads.boundSince("a", 0, binding.generation);
    expect(pull).toMatchObject({ generation: binding.generation, rows: [{ row: { role: "user", text: "from discord" } }] });
    expect(pull.unbound).toBeUndefined();
  });

  it("a bound session's rows (#1583): appended once with no window, a desk save re-sending the key adds nothing, a pull brings back exactly the missed ones", () => {
    const { binding, threads, turns, owner } = bound();
    threads.appendLive(DESK, binding.generation, "live:s9:1", "[Codex] seen at the desk");
    threads.appendLive(DESK, binding.generation, "live:s9:2", "[Codex] done while closed");
    threads.appendLive(DESK, binding.generation, "live:s9:2", "[Codex] done while closed"); // once only
    threads.appendLive(DESK, "old", "live:s9:3", "[Codex] stale"); // another generation's: dropped
    threads.appendLive(DESK, binding.generation, "live:s9:end", "[Codex session ended]");
    expect(turns(CONV)).toEqual(["[Codex] seen at the desk", "[Codex] done while closed", "[Codex session ended]"]);
    // A reopened desk's save carrying a live key appends nothing.
    threads.get("a", DESK);
    threads.save("a", { id: DESK, title: "t", items: [], turns: [{ key: "live:s9:1", role: "assistant", content: "[Codex] seen at the desk" }], bindingGeneration: binding.generation });
    expect(turns(CONV)).toHaveLength(3);
    // The pull carries each one under its key and CLI (the desk drops the one it holds); the end is a status row.
    expect(threads.boundSince("a", 0, binding.generation).rows).toEqual([
      { seq: 1, via: "discord", at: expect.any(String), row: { role: "agent", text: "seen at the desk", agent: "codex" }, turnKey: "live:s9:1" },
      { seq: 2, via: "discord", at: expect.any(String), row: { role: "agent", text: "done while closed", agent: "codex" }, turnKey: "live:s9:2" },
      { seq: 3, via: "discord", at: expect.any(String), row: { role: "status", text: "Codex session ended" }, turnKey: "live:s9:end" },
    ]);
    owner.current = { ownerId: "u2", ownerName: "Other" }; // another owner's thread now: nothing more is written
    threads.appendLive(DESK, binding.generation, "live:s9:4", "[Codex] after");
    expect(turns(CONV)).toHaveLength(3);
  });

  it("an unbound task chat still never touches a log", async () => {
    const { threads, chat, turns } = bound();
    const id = "99999999-2222-4333-8444-555555555555";
    threads.save("b", { id, title: "plain", items: [] });
    expect(threads.logOf("b")).toBeUndefined();
    await chat({ history: [], message: "elsewhere", turnId: "t1" }, 1, "b");
    expect([...turns(CONV), ...turns(MAIN_CONVERSATION_ID)]).toEqual([]);
  });

  it("recall is the channel's: its captures and shared facts — never owner-private ones or another channel's", async () => {
    const { binding, threads, chat, seen, dbFile } = bound();
    const at = new Date().toISOString();
    await appendMemories(dbFile, [
      { id: "m1", text: "SHARED-FACT", createdAt: at },
      { id: "m2", text: "CHANNEL-FACT", createdAt: at, sourceId: "discord:chan1" },
      { id: "m3", text: "OTHER-CHANNEL-FACT", createdAt: at, sourceId: "discord:chan2" },
      { id: "m4", text: "OWNER-PRIVATE-FACT", createdAt: at, subjectId: OWNER_SUBJECT },
    ]);
    threads.get("a", DESK);
    await chat({ history: [], message: "what do you know?", turnId: "t1", bindingGeneration: binding.generation }, 1, "a");
    const sent = JSON.stringify(seen[0]);
    expect(sent).toContain("SHARED-FACT");
    expect(sent).toContain("CHANNEL-FACT");
    expect(sent).not.toContain("OTHER-CHANNEL-FACT");
    expect(sent).not.toContain("OWNER-PRIVATE-FACT");
    // No scope id: shared facts only.
    new DatabaseSync(dbFile).prepare("UPDATE chatops_conversations SET scope_id = NULL").run();
    await chat({ history: [], message: "and now?", turnId: "t2", bindingGeneration: binding.generation }, 1, "a");
    const later = JSON.stringify(seen[1]);
    expect(later).toContain("SHARED-FACT");
    expect(later).not.toContain("CHANNEL-FACT");
    expect(later).not.toContain("OWNER-PRIVATE-FACT");
  });

  it("a stale generation runs the turn unbound and the save still lands, `unbound`; the cursor only moves forward", async () => {
    const { binding, threads, chat, seen, turns, dbFile } = bound();
    threads.get("a", DESK);
    const res = await chat({ history: [{ role: "user", content: "renderer" }], message: "hi", turnId: "t1", bindingGeneration: "old" }, 1, "a");
    expect(res.unbound).toBe(true);
    expect(said(seen[0]!)).toContain("renderer");
    expect(turns(CONV)).toEqual([]);
    const turn = [{ key: "k1", role: "user" as const, content: "kept?" }];
    expect(threads.save("a", { id: DESK, title: "t", items: [{ kind: "user" }], turns: turn, bindingCursor: 5 })).toMatchObject({ unbound: true });
    expect(getDesktopChat(dbFile, DESK)?.itemsJson).toBe('[{"kind":"user"}]');
    expect(turns(CONV)).toEqual([]);
    expect(getBinding(dbFile, DESK)?.cursor).toBe(0);
    // The current generation flushes and moves the cursor — forward only.
    const ok = threads.save("a", { id: DESK, title: "t", items: [], turns: turn, bindingGeneration: binding.generation, bindingCursor: 5 });
    expect(ok?.unbound).toBeUndefined();
    expect(turns(CONV)).toEqual(["kept?"]);
    threads.save("a", { id: DESK, title: "t", items: [], bindingGeneration: binding.generation, bindingCursor: 2 });
    expect(getBinding(dbFile, DESK)?.cursor).toBe(5);
    expect(threads.boundSince("a", 0, "old")).toEqual({ rows: [], cursor: 0, trimmed: false, generation: "old", unbound: true });
  });

  it("an owner change makes every bound op report `owner-changed` and behave as unbound; the pull says so, with no rows (#1581)", async () => {
    const { binding, owner, threads, chat, turns } = bound();
    owner.current = { ownerId: "u2", ownerName: "Someone" };
    expect(threads.get("a", DESK)).toMatchObject({ binding: { delivery: { state: "owner-changed" } } });
    const res = await chat({ history: [], message: "hi", turnId: "t1", bindingGeneration: binding.generation }, 1, "a");
    expect(res.unbound).toBe(true);
    expect(threads.save("a", { id: DESK, title: "t", items: [], turns: [{ key: "k", role: "user", content: "x" }], bindingGeneration: binding.generation }))
      .toMatchObject({ unbound: true });
    const pull = threads.boundSince("a", 0, binding.generation);
    expect(pull).toMatchObject({ rows: [], delivery: { state: "owner-changed" } });
    expect(pull).not.toHaveProperty("unbound");
    expect(threads.boundSince("a", 0, "old").unbound).toBe(true);
    expect(turns(CONV)).toEqual([]);
  });

  it("after `/new` tombstones the binding, the old generation runs unbound with the channel's recall only", async () => {
    const { binding, threads, chat, seen, turns, dbFile, tombstone } = bound();
    const at = new Date().toISOString();
    await appendMemories(dbFile, [
      { id: "m1", text: "SHARED-FACT", createdAt: at },
      { id: "m4", text: "OWNER-PRIVATE-FACT", createdAt: at, subjectId: OWNER_SUBJECT },
    ]);
    threads.get("a", DESK);
    tombstone();
    expect(threads.logOf("a")).toBeUndefined();
    const res = await chat({ history: [], message: "hi", turnId: "t1", bindingGeneration: binding.generation }, 1, "a");
    expect(res.unbound).toBe(true);
    const sent = JSON.stringify(seen[0]);
    expect(sent).toContain("SHARED-FACT");
    expect(sent).not.toContain("OWNER-PRIVATE-FACT");
    expect(turns(CONV)).toEqual([]);
  });

  it("a `/new` during the model call keeps the exchange out of the reset thread", async () => {
    const { binding, threads, chat, turns, during, tombstone } = bound();
    threads.get("a", DESK);
    during.run = tombstone;
    const delta = [{ key: "c1", role: "assistant" as const, content: "[card: note — saved]" }];
    const res = await chat({ history: [], message: "hi", turnId: "t1", delta, bindingGeneration: binding.generation }, 1, "a");
    expect(res.unbound).toBe(true);
    // The delta landed before the reset; the question and reply never do.
    expect(turns(CONV)).toEqual(["[card: note — saved]"]);
  });

  it("a `/new` while the turn loads keeps even its delta out of the reset thread; the turn runs on the shell's history", async () => {
    const { binding, threads, chat, seen, turns, during, tombstone } = bound();
    threads.get("a", DESK);
    during.load = tombstone;
    const delta = [{ key: "c1", role: "assistant" as const, content: "[card: note — saved]" }];
    const res = await chat({ history: [{ role: "user", content: "renderer" }], message: "hi", turnId: "t1", delta, bindingGeneration: binding.generation }, 1, "a");
    expect(res.unbound).toBe(true);
    expect(said(seen[0]!)).toContain("renderer");
    expect(turns(CONV)).toEqual([]);
  });

  describe("mirrored into its thread (#1578)", () => {
    const thread = (body: string, generation: string) => ({ transport: "discord", channel: CONV, mirror: true, bindingGeneration: generation, body });

    it("one silent message per newly stored display and per exchange, keyed: a re-sent delta or save enqueues nothing", async () => {
      const { binding, threads, chat, sent } = bound();
      threads.get("a", DESK);
      const g = binding.generation;
      const delta = [{ key: "c1:[card]", role: "assistant" as const, content: "[card: note — pending]", display: "🖥 Waiting on the desk: note" }];
      await chat({ history: [], message: "hi *there*", source: "typed", turnId: "t1", delta, bindingGeneration: g }, 1, "a");
      expect(sent).toEqual([
        thread("🖥 Waiting on the desk: note", g),
        thread("> 🖥 **Scen · from the desk**\n> hi \\*there\\*\n\non it", g),
      ]);
      await chat({ history: [], message: "again", source: "loopback", turnId: "t1", delta, bindingGeneration: g }, 1, "a");
      expect(sent).toHaveLength(2); // the same turn key and delta: nothing new
      const turns = [{ key: "c1:[card2]", role: "assistant" as const, content: "[card: note — saved]", display: "✅ note (at the desk)" }];
      threads.save("a", { id: DESK, title: "t", items: [], turns, bindingGeneration: g });
      threads.save("a", { id: DESK, title: "t", items: [], turns, bindingGeneration: g });
      await Promise.resolve();
      expect(sent.slice(2)).toEqual([thread("✅ note (at the desk)", g)]);
    });

    it("a quote heads its exchange, never alone; a failed turn mirrors nothing; incognito, stale and unbound chats enqueue nothing", async () => {
      const { binding, threads, chat, sent } = bound();
      threads.get("a", DESK);
      const g = binding.generation;
      const quote = { key: "t1:quote", role: "user" as const, content: "[quoted]", display: "QUOTE" };
      await chat({ history: [], message: "hi", source: "typed", turnId: "t1", delta: [quote], bindingGeneration: g }, 1, "a");
      expect(sent).toEqual([thread("QUOTE\n\n> 🖥 **Scen · from the desk**\n> hi\n\non it", g)]);
      await chat({ history: [], message: "psst", source: "typed", turnId: "t2", incognito: true, bindingGeneration: g }, 1, "a");
      await chat({ history: [], message: "old", source: "typed", turnId: "t3", bindingGeneration: "old" }, 1, "a");
      threads.save("b", { id: "99999999-2222-4333-8444-555555555555", title: "plain", items: [] });
      await chat({ history: [], message: "elsewhere", source: "typed", turnId: "t4" }, 1, "b");
      expect(sent).toHaveLength(1);
    });

    it("Home's DM mirror is unchanged: no channel, no generation", async () => {
      const { threads, chat, sent } = bound();
      threads.get("h", HOME_TARGET);
      await chat({ history: [], message: "hi", source: "typed", turnId: "t1" }, 1, "h");
      expect(sent).toEqual([{ transport: "discord", body: "> 🖥 **You, at the desk**\n> hi\n\non it", mirror: true }]);
    });

    it("a reported failure marks this generation `unreachable` and pings its chats; `mirror-ok` clears it; a stale one is ignored", () => {
      const { binding, threads } = bound();
      threads.get("a", DESK);
      const g = binding.generation;
      expect(threads.mirrorStatus({ type: "mirror-failed", conversationId: CONV, generation: "old", code: "gave-up" })).toEqual([]);
      expect(threads.get("a", DESK)).toMatchObject({ binding: { delivery: { state: "ok" } } });
      expect(threads.mirrorStatus({ type: "mirror-failed", conversationId: CONV, generation: g, code: "unknown-channel" })).toEqual(["a"]);
      expect(threads.mirrorStatus({ type: "mirror-failed", conversationId: CONV, generation: g, code: "gave-up" })).toEqual([]);
      expect(threads.get("a", DESK)).toMatchObject({ binding: { delivery: { state: "unreachable" } } });
      expect(threads.mirrorStatus({ type: "mirror-ok", conversationId: CONV, generation: "old" })).toEqual([]);
      expect(threads.get("a", DESK)).toMatchObject({ binding: { delivery: { state: "unreachable" } } });
      expect(threads.mirrorStatus({ type: "mirror-ok", conversationId: CONV, generation: g })).toEqual(["a"]);
      expect(threads.mirrorStatus({ type: "mirror-ok", conversationId: CONV, generation: g })).toEqual([]);
      expect(threads.get("a", DESK)).toMatchObject({ binding: { delivery: { state: "ok" } } });
    });
  });

  it("delivery (#1581): ok → offline with the waiting count → unreachable → owner-changed, on the restore and on every pull", () => {
    const { binding, owner, threads, reach } = bound();
    const g = binding.generation;
    const state = () => [(threads.get("a", DESK) as { binding?: { delivery: unknown } }).binding?.delivery, threads.boundSince("a", 0, g).delivery];
    expect(state()).toEqual([{ state: "ok" }, { state: "ok" }]);
    reach.waiting = 2; // queued while the bot runs: still ok
    expect(state()).toEqual([{ state: "ok" }, { state: "ok" }]);
    Object.assign(reach, { offline: true });
    expect(state()).toEqual([{ state: "offline", waiting: 2 }, { state: "offline", waiting: 2 }]);
    threads.mirrorStatus({ type: "mirror-failed", conversationId: CONV, generation: "old", code: "unknown-channel" }); // stale: ignored
    expect(state()[1]).toEqual({ state: "offline", waiting: 2 });
    threads.mirrorStatus({ type: "mirror-failed", conversationId: CONV, generation: g, code: "unknown-channel" });
    expect(state()).toEqual([{ state: "unreachable" }, { state: "unreachable" }]);
    Object.assign(reach, { offline: false, waiting: 0 });
    threads.mirrorStatus({ type: "mirror-ok", conversationId: CONV, generation: g });
    expect(state()).toEqual([{ state: "ok" }, { state: "ok" }]);
    owner.current = { ownerId: "u2", ownerName: "Someone" };
    expect(state()).toEqual([{ state: "owner-changed" }, { state: "owner-changed" }]);
    expect(threads.boundMounts()).toEqual(["a"]);
  });

  it("indexes the open chats bound to a conversation for the `saved` ping", () => {
    const { threads } = bound();
    expect(threads.mountsBoundTo(CONV)).toEqual([]);
    threads.get("a", DESK);
    expect(threads.mountsBoundTo(CONV)).toEqual(["a"]);
    threads.release("a");
    expect(threads.mountsBoundTo(CONV)).toEqual([]);
  });

  it("Unlink (#1580): a stale generation is refused; the current one ends the link and hands back the thread's context once", async () => {
    const { binding, threads, chat, turns, dbFile } = bound();
    new ConversationStore(dbFile).append(CONV, { role: "user", content: "[Scen]: from discord" }, { surface: "discord" });
    threads.get("a", DESK);
    expect(threads.unbind("a", "old")).toEqual({ failed: "This chat isn't linked any more." });
    expect(getBinding(dbFile, DESK)?.ended).toBeUndefined();
    const end = threads.unbind("a", binding.generation);
    expect(end).toMatchObject({ reason: "unlinked", title: "Fix the build" });
    expect("summary" in end && end.summary).toContain("[Scen]: from discord");
    expect(getBinding(dbFile, DESK)).toBeUndefined(); // the tombstone went with the materialization
    expect(threads.mountsBoundTo(CONV)).toEqual([]);
    expect(threads.unbind("a", binding.generation)).toMatchObject({ failed: expect.any(String) });
    // The desk no longer writes to the thread's log.
    expect((await chat({ history: [], message: "hi", turnId: "t1", bindingGeneration: binding.generation }, 1, "a")).unbound).toBe(true);
    expect(turns(CONV)).toEqual(["[Scen]: from discord"]);
  });

  it("a save ack names the thread the chat is linked to, and stops once it's unlinked (#1580)", () => {
    const { binding, threads } = bound();
    threads.get("a", DESK);
    expect(threads.save("a", { id: DESK, title: "t", items: [], bindingGeneration: binding.generation })?.linkedTo).toBe("Fix the build");
    threads.unbind("a", binding.generation);
    expect(threads.save("a", { id: DESK, title: "t", items: [] })).not.toHaveProperty("linkedTo");
  });

  it("a `/new` (#1580): the open chat's pull under its generation gets the archive's context once; the tombstone is gone", () => {
    const { binding, threads, dbFile } = bound();
    const log = new ConversationStore(dbFile);
    log.append(CONV, { role: "user", content: "[Scen]: before the reset" }, { surface: "discord" });
    threads.get("a", DESK);
    log.clear(CONV);
    const pull = threads.boundSince("a", 0, binding.generation);
    expect(pull.rows).toEqual([]);
    expect(pull.unbound).toMatchObject({ reason: "reset", title: "Fix the build" });
    expect(typeof pull.unbound === "object" && pull.unbound.summary).toContain("before the reset");
    expect(getBinding(dbFile, DESK)).toBeUndefined();
    expect(threads.boundSince("a", 0, binding.generation).unbound).toBe(true);
  });

  it("after an owner change (#1581): Unlink ends the link without reading the thread", () => {
    const { binding, owner, threads, dbFile } = bound();
    new ConversationStore(dbFile).append(CONV, { role: "user", content: "[Scen]: the old owner's words" }, { surface: "discord" });
    threads.get("a", DESK);
    owner.current = { ownerId: "u2", ownerName: "Someone" };
    expect(threads.unbind("a", "old")).toEqual({ failed: "This chat isn't linked any more." });
    expect(threads.unbind("a", binding.generation)).toEqual({ summary: "", reason: "unlinked", title: "Fix the build" });
    expect(getBinding(dbFile, DESK)).toBeUndefined();
    expect(threads.mountsBoundTo(CONV)).toEqual([]);
  });

  it("after an owner change (#1580): an ended link's thread history is never read", () => {
    const { binding, owner, threads, dbFile } = bound();
    const log = new ConversationStore(dbFile);
    log.append(CONV, { role: "user", content: "[Scen]: the old owner's words" }, { surface: "discord" });
    threads.get("a", DESK);
    owner.current = { ownerId: "u2", ownerName: "Someone" };
    log.clear(CONV); // the old owner's `/new`
    expect(threads.boundSince("a", 0, binding.generation).unbound).toBe(true);
    threads.release("a");
    const got = threads.get("a", DESK);
    expect(got).not.toHaveProperty("unbound");
    expect(JSON.stringify(got)).not.toContain("old owner's words");
    expect(getBinding(dbFile, DESK)?.ended).toBe("reset"); // kept: claimed only under its own owner
    owner.current = undefined; // no configured owner fails closed too
    expect(threads.boundSince("a", 0, binding.generation).unbound).toBe(true);
    owner.current = { ownerId: "u1", ownerName: "Scen" };
    expect(threads.boundSince("a", 0, binding.generation).unbound).toMatchObject({ reason: "reset" });
  });

  it("a `/new` while the chat was closed (#1580): its next open carries the context once, unbound", () => {
    const { threads, dbFile } = bound();
    const log = new ConversationStore(dbFile);
    log.append(CONV, { role: "user", content: "[Scen]: said in discord" }, { surface: "discord" });
    log.clear(CONV);
    const got = threads.get("a", DESK);
    expect(got).not.toHaveProperty("binding");
    expect(got).toMatchObject({ unbound: { reason: "reset", title: "Fix the build", summary: expect.stringContaining("said in discord") } });
    expect(getBinding(dbFile, DESK)).toBeUndefined();
    threads.release("a");
    expect(threads.get("a", DESK)).not.toHaveProperty("unbound");
  });
});

describe("Reconnect here (#1581)", () => {
  const DESK = "21111111-2222-4333-8444-555555555555";
  const CONV = "discord:old-thread";
  function legacy(row: { ownerId?: string; live?: true } = {}) {
    const dbFile = join(mkdtempSync(join(tmpdir(), "bean-reconnect-")), "bean.db");
    new ConversationCatalog(dbFile, "discord").upsert({
      conversationId: CONV, place: { kind: "thread", title: "Old plan" }, ownerId: row.ownerId ?? "u1",
      ...(row.live ? { live: { cli: "claude" as const, sessionId: "s1" } } : {}),
    });
    const log = new ConversationStore(dbFile);
    log.append(CONV, { role: "user", content: formatCarriedBlock("user: plan it\nassistant: sure", 2) });
    log.append(CONV, { role: "user", content: "[Scen]: later, in discord" }, { surface: "discord" });
    const items = [
      { kind: "user", id: "u", text: "plan it", at: "2026-01-01T00:00:00.000Z" },
      { kind: "continued", id: "c", surface: "discord", conversationId: CONV, title: "Old plan" },
    ];
    saveDesktopChat(dbFile, { id: DESK, title: "Old plan", itemsJson: JSON.stringify(items), noteSlug: null });
    const threads = buildChatThreadHandlers({
      dbFile, saveDesktopChat, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
      renameDesktopChatGroup, listDesktopChats, mainLog: () => new ConversationStore(dbFile),
      discordOwner: () => ({ ownerId: "u1", ownerName: "Scen" }),
    });
    return { dbFile, threads, log };
  }

  it("offers it on the current owner's plain thread, binds at the carried block, and the first pull shows only later rows", () => {
    const { dbFile, threads, log } = legacy();
    expect(threads.get("a", DESK)).toMatchObject({ reconnectable: true });
    const carried = (new DatabaseSync(dbFile).prepare("SELECT MIN(seq) AS s FROM chatops_turns WHERE conversation_id = ?").get(CONV) as { s: number }).s;
    const res = threads.reconnect("a", CONV);
    expect(res).toMatchObject({ linked: { conversationId: CONV, title: "Old plan", cursor: carried, delivery: { state: "ok" } } });
    expect(getBinding(dbFile, DESK)?.cursor).toBe(carried);
    const g = "linked" in res ? res.linked.generation : "";
    expect(threads.boundSince("a", carried, g).rows.map((r) => r.row.text)).toEqual(["later, in discord"]);
    expect(threads.mountsBoundTo(CONV)).toEqual(["a"]);
    // Bound now: the next save holds no historical deltas, so the log keeps only what was there.
    threads.save("a", { id: DESK, title: "Old plan", items: [], turns: [], bindingGeneration: g });
    expect(log.history(CONV)).toHaveLength(2);
  });

  it("refuses another owner's thread and a pointer naming another conversation; an agent-mode thread reconnects (#1589)", () => {
    const other = legacy({ ownerId: "u9" });
    expect(other.threads.get("a", DESK)).not.toHaveProperty("reconnectable");
    expect(other.threads.reconnect("a", CONV)).toMatchObject({ failed: expect.any(String) });
    expect(getBinding(other.dbFile, DESK)).toBeUndefined();
    const live = legacy({ live: true });
    expect(live.threads.get("a", DESK)).toMatchObject({ reconnectable: true });
    expect(live.threads.reconnect("a", CONV)).toMatchObject({ linked: expect.any(Object), session: { agent: "claude", sessionId: "s1" } });
    const mine = legacy();
    mine.threads.get("a", DESK);
    new ConversationCatalog(mine.dbFile, "discord").upsert({ conversationId: "discord:else", place: { kind: "thread", title: "Else" }, ownerId: "u1" });
    expect(mine.threads.reconnect("a", "discord:else")).toMatchObject({ failed: expect.any(String) });
    expect(getBinding(mine.dbFile, DESK)).toBeUndefined();
    expect(() => mine.threads.reconnect("a", 7)).toThrow();
  });
});

it("the thread a chat wrote is known after its release, unless it went off the record (#1887)", () => {
  const { threads } = setup();
  const [T, U] = ["11111111-2222-4333-8444-555555555555", "21111111-2222-4333-8444-555555555555"];
  threads.save("a", { id: T, title: "x", items: [] });
  threads.save("b", { id: U, title: "y", items: [] });
  threads.setIncognito("b", true);
  for (const k of ["a", "b"]) threads.release(k);
  expect([threads.threadOf("a"), threads.threadOf("b"), threads.pinnedOf("a")]).toEqual([T, undefined, undefined]);
});

describe("routeSynced (#1000, #1576)", () => {
  it("a `saved` ping for a bound conversation pushes `main` to its chats and still emits the sidebar event; the main log only pings Home", () => {
    const threads = { holderOf: () => "home", isMain: (k: string) => k === "home", mountsBoundTo: (id: string) => (id === "discord:th1" ? ["a", "b"] : []) };
    const sidebar: unknown[] = [];
    const pings: string[] = [];
    const saved: string[] = [];
    const out = { sidebar: (e: unknown) => sidebar.push(e), ping: (k: string) => pings.push(k), saved: (id: string) => saved.push(id) };
    routeSynced({ surface: "discord", conversationId: "discord:th1", saved: true }, threads, out);
    expect(pings).toEqual(["a", "b"]);
    expect(sidebar).toEqual([{ surface: "discord", conversationId: "discord:th1", saved: true }]);
    routeSynced({ surface: "discord", conversationId: "discord:th1" }, threads, out); // a live start/stop: sidebar only
    routeSynced({ surface: "discord", conversationId: "discord:other", saved: true }, threads, out);
    expect(pings).toEqual(["a", "b"]);
    expect(sidebar).toHaveLength(3);
    routeSynced({ surface: "discord", conversationId: MAIN_CONVERSATION_ID, saved: true }, threads, out);
    expect(pings).toEqual(["a", "b", "home"]);
    expect(sidebar).toHaveLength(3);
    expect(saved).toEqual(["discord:th1", "discord:other", MAIN_CONVERSATION_ID]); // the rooms, #1887
  });
});
