import { describe, expect, it } from "vitest";
import type { LiveCli } from "@bean/core";
import { agentDelta, chatTurns, commitTurn, cursorOf, handoffItems, keyedTurns, lastExchange, resumableReceipt } from "../src/renderer/components/chat/agent-mode.js";
import { boundLive, normalizeForSave, restoreItems, THREAD_ITEMS_MAX, THREAD_LIVE_SLACK } from "../src/renderer/components/chat/chat-thread.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";
import { closeCard } from "../src/renderer/components/chat/ChatWindow.js";

// #1452: one live session per CLI in a chat, each caught up on what it missed by a completion-ordered cursor.
const u = (id: string, text: string, to?: LiveCli): ChatItem => ({ kind: "user", id, text, ...(to ? { to } : {}) });
const r = (id: string, text: string, agent?: LiveCli, extra: Partial<Extract<ChatItem, { kind: "reply" }>> = {}): ChatItem =>
  ({ kind: "reply", id, text, ...(agent ? { agent } : {}), ...extra });
const texts = (items: ChatItem[], agent: LiveCli, skip: string[] = []): string[] =>
  agentDelta(items, agent, cursorOf(items, agent, undefined), new Set(skip)).items.map((h) => h.text);

describe("catch-up cursors (#1452)", () => {
  it("reversed concurrent completions: a bubble finishing above the agent's turn later is still news to it", () => {
    // Codex starts streaming above Claude's turn; Claude finishes first, handed the chat so far.
    let items: ChatItem[] = [
      u("1", "hi bean"), r("2", "hello"),
      u("3", "review", "codex"), r("4", "", "codex", { streaming: true, session: "sa" }),
      u("5", "fix", "claude"), r("6", "fixed", "claude", { session: "sb" }),
    ];
    items = commitTurn(items, "sb", "claude", ["1", "2", "3"]);
    expect(cursorOf(items, "claude", undefined)).toEqual({ anchor: "3" }); // held at the bubble still streaming
    // Codex finishes later, in place; then the user talks to Bean.
    items = items.map((it) => (it.id === "4" && it.kind === "reply" ? { ...it, text: "lgtm", streaming: false } : it));
    items = [...items, u("7", "anything else?")];
    expect(texts(items, "claude")).toEqual(["lgtm", "anything else?"]);
    // Codex's own view: Claude's exchange is news to it; its own never is.
    expect(texts(items, "codex")).toEqual(["hi bean", "hello", "fix", "fixed", "anything else?"]);
  });

  it("seen messages past a streaming bubble are listed, so they're handed over once", () => {
    const items: ChatItem[] = [
      u("1", "q"), r("2", "", "codex", { streaming: true, session: "sa" }), u("3", "to bean"), r("4", "bean says"),
      u("5", "go", "claude"), r("6", "done", "claude", { session: "sb" }),
    ];
    const next = commitTurn(items, "sb", "claude", ["1", "3", "4"]);
    expect(cursorOf(next, "claude", undefined)).toEqual({ anchor: "1", seen: ["3", "4"] });
    expect(texts(next, "claude")).toEqual([]);
    const late = next.map((it) => (it.id === "2" && it.kind === "reply" ? { ...it, text: "late", streaming: false } : it));
    expect(texts(late, "claude")).toEqual(["late"]);
  });

  it("only another speaker's messages count: posts, DM rows, summaries, status rows and cards never; in-flight ids are skipped", () => {
    const items: ChatItem[] = [
      { kind: "summary", id: "s", text: "sum" },
      { kind: "post", id: "p", postId: "p1", sprout: "x", at: "2026-01-01T00:00:00Z", text: "post" },
      { kind: "dm", id: "d", seq: 1, via: "discord", role: "user", text: "dm" },
      { kind: "status", id: "st", text: "Caught Codex up on 2 messages", tone: "info" },
      u("1", "to claude", "claude"), r("2", "mine", "claude"), u("3", "to codex", "codex"), r("4", "codex said", "codex"), u("5", "to bean"),
    ];
    expect(agentDelta(items, "claude", undefined, new Set()).items).toEqual([
      { role: "user", text: "to codex", to: "codex" }, { role: "reply", text: "codex said", agent: "codex" }, { role: "user", text: "to bean" },
    ]);
    expect(texts(items, "claude", ["3", "4"])).toEqual(["to bean"]);
  });

  it("a trimmed anchor is a recap from the oldest kept item, disclosed; committing it starts the cursor over", () => {
    const items: ChatItem[] = [u("8", "kept"), r("9", "kept reply"), u("10", "go", "claude"), r("11", "ok", "claude", { session: "sb", cursor: { anchor: "gone" } })];
    const d = agentDelta(items, "claude", cursorOf(items, "claude", undefined), new Set());
    expect(d).toMatchObject({ lost: true, ids: ["8", "9"] });
    expect(agentDelta(items, "claude", undefined, new Set()).lost).toBe(false);
    expect(cursorOf(commitTurn(items, "sb", "claude", d.ids), "claude", undefined)).toEqual({ anchor: "11" });
  });

  it("restoreItems remaps a cursor to the restored ids; a trimmed anchor comes back as a recap; malformed ones are dropped", () => {
    const saved = normalizeForSave([u("a", "x"), r("b", "y"), u("c", "z", "claude"), r("d", "ok", "claude", { cursor: { anchor: "b", seen: ["e", "missing"] } }), r("e", "later")]);
    const back = restoreItems(saved);
    const reply = back.find((it) => it.kind === "reply" && it.agent === "claude");
    expect(reply).toMatchObject({ cursor: { anchor: back[1]!.id, seen: [back[4]!.id] } });
    expect(back[1]!.id).not.toBe("b");
    // Its delta after a restore: nothing new (the later Bean reply was already handed over).
    expect(texts(back, "claude")).toEqual([]);

    const lost = restoreItems([{ kind: "reply", id: "d", text: "ok", agent: "claude", cursor: { anchor: "zz" } }]);
    expect(cursorOf(lost, "claude", undefined)).toEqual({ anchor: "" });
    expect(agentDelta(lost, "claude", cursorOf(lost, "claude", undefined), new Set()).lost).toBe(true);
    expect(restoreItems([{ kind: "reply", id: "x", text: "t", agent: "claude", cursor: { anchor: 5 } }])[0]).not.toHaveProperty("cursor");
    expect(restoreItems([{ kind: "reply", id: "x", text: "t", cursor: { anchor: "a" } }])[0]).not.toHaveProperty("cursor");
  });

  it("a cursor belongs to its CLI session: another session of the same CLI never reads it", () => {
    let items: ChatItem[] = [u("1", "hi"), r("2", "hello"), u("3", "go", "codex"), r("4", "done", "codex", { session: "b1" })];
    items = commitTurn(items, "b1", "codex", ["1", "2"], "cx-A");
    expect(cursorOf(items, "codex", "cx-A")).toEqual({ session: "cx-A", anchor: "4" });
    expect(cursorOf(items, "codex", "cx-B")).toBeUndefined();
    items = [...items, u("5", "later"), u("6", "go", "codex"), r("7", "B's turn", "codex", { session: "b2" })];
    items = commitTurn(items, "b2", "codex", ["5"], "cx-B");
    // Reopening A: B's turn never moved A's cursor, so A still gets what it missed.
    expect(agentDelta(items, "codex", cursorOf(items, "codex", "cx-A"), new Set()).items.map((h) => h.text)).toEqual(["later"]);
    // A saved cursor names the session to reopen after a reload.
    expect(resumableReceipt(items, "codex", new Set())).toEqual({ sessionId: "cx-B", exiting: false });
    // A message the session confirmed records it (and its project) even when no turn completed.
    const confirmed: ChatItem[] = [...items, { kind: "user", id: "8", text: "go", to: "codex", live: { session: "cx-C", project: "/q" } }];
    expect(resumableReceipt(confirmed, "codex", new Set())).toEqual({ sessionId: "cx-C", exiting: false, project: "/q" });
    expect(restoreItems(normalizeForSave(confirmed)).at(-1)).toMatchObject({ live: { session: "cx-C", project: "/q" } });
  });

  it("the agent to auto-resume: its newest ended session's receipt, never a refused one's older sibling, never another CLI's", () => {
    const row = (id: string, sessionId: string, agent: LiveCli, exiting?: string): ChatItem =>
      ({ kind: "status", id, text: "ended", tone: "info", receipt: { sessionId, agent, label: "l" }, ...(exiting ? { exiting } : {}) });
    const items = [row("a", "old", "claude"), row("b", "cx", "codex"), row("c", "new", "claude", "s1")];
    expect(resumableReceipt(items, "claude", new Set())).toEqual({ sessionId: "new", exiting: true });
    expect(resumableReceipt(items, "codex", new Set())).toEqual({ sessionId: "cx", exiting: false });
    expect(resumableReceipt(items, "claude", new Set(["new"]))).toBeUndefined();
    expect(resumableReceipt(items, "agy", new Set())).toBeUndefined();
    // A delegate card's receipt is Continue live only.
    const card: ChatItem = { kind: "delegate", id: "d", proposal: { projectPath: "/p", instruction: "i", composedPrompt: "i" }, state: "done", tail: [], receipt: { label: "l", command: "c", sessionId: "dl", agent: "claude" } };
    expect(resumableReceipt([card], "claude", new Set())).toBeUndefined();
  });
});

describe("multi-session lifecycle (#1452)", () => {
  it("boundLive keeps a message an agent hasn't picked up and Home's unacked turns", () => {
    const many = Array.from({ length: THREAD_ITEMS_MAX + THREAD_LIVE_SLACK + 1 }, (_, i) => u(`m${i}`, `t${i}`));
    many[0] = { kind: "user", id: "m0", text: "t0", pending: { claude: "k" } };
    many[2] = { kind: "user", id: "m2", text: "t2", pending: {} }; // an empty map pins nothing
    const out = boundLive(many, new Set(), () => new Set(["m1"]));
    expect(out.length).toBeLessThan(many.length);
    expect(out.some((it) => it.id === "m0")).toBe(true);
    expect(out.some((it) => it.id === "m1")).toBe(true);
    expect(out.some((it) => it.id === "m2")).toBe(false);
  });

  it("Home mirrors each agent's final once under its own name; catch-up and status rows never", () => {
    const items: ChatItem[] = [
      u("1", "go", "claude"), u("2", "go too", "codex"), r("3", "codex done", "codex"),
      { kind: "status", id: "s", text: "Caught Codex up on 2 messages", tone: "info", details: ["User: go"] },
      r("4", "claude done", "claude", { cursor: { anchor: "2" } }),
    ];
    const turns = keyedTurns(items);
    expect(turns.map((t) => t.key)).toEqual(["1", "2", "3", "4"]);
    expect(turns.find((t) => t.key === "3")?.display).toBe("**Codex**\ncodex done");
    expect(turns.find((t) => t.key === "4")?.display).toBe("**Claude Code**\nclaude done");
  });

  it("the window-close card counts every open session in a chat", () => {
    expect(closeCard([{ delegates: 0, live: ["claude", "codex"] }]).title).toBe("Closing stops 2 tasks in 1 chat.");
    expect(closeCard([{ delegates: 0, live: ["codex"] }]).stop).toBe("End Codex session & close");
  });
});

describe("multi-recipient user rows (#1510)", () => {
  const stamp = (session: string) => ({ session, project: "/p" });
  const both: ChatItem = { kind: "user", id: "m", text: "review this", targets: ["claude", "codex"], lives: { claude: stamp("cs"), codex: stamp("xs") } };
  const items: ChatItem[] = [u("1", "hi bean"), both, r("2", "on it", "claude"), u("3", "just codex", "codex")];

  it("one row, one turn: never duplicated in Bean's history or the Home log", () => {
    expect(chatTurns(items).filter((t) => t.role === "user").map((t) => t.content))
      .toEqual(["hi bean", "[to Claude Code, Codex] review this", "[to Codex] just codex"]);
    expect(keyedTurns(items).filter((t) => t.key === "m")).toHaveLength(1);
  });

  it("the wire keeps HandoffItem.to singular: a multi row names its recipients in its text", () => {
    expect(handoffItems(items).filter((h) => h.role === "user")).toEqual([
      { role: "user", text: "hi bean" },
      { role: "user", text: "[to Claude Code, Codex] review this" },
      { role: "user", text: "just codex", to: "codex" },
    ]);
  });

  it("an addressed agent never gets it again as catch-up; anyone else does", () => {
    expect(texts(items, "claude")).toEqual(["hi bean", "just codex"]);
    expect(texts(items, "codex")).toEqual(["hi bean", "on it"]);
    expect(texts(items, "agy")).toEqual(["hi bean", "[to Claude Code, Codex] review this", "on it", "just codex"]);
  });

  it("each recipient's session is resumable from it, and its last ask reads it", () => {
    expect(resumableReceipt(items, "claude", new Set())).toEqual({ sessionId: "cs", exiting: false, project: "/p" });
    expect(resumableReceipt([both], "codex", new Set())).toEqual({ sessionId: "xs", exiting: false, project: "/p" });
    expect(resumableReceipt([both], "agy", new Set())).toBeUndefined();
    expect(lastExchange(items, "claude")).toEqual({ lastAsk: "[to Claude Code, Codex] review this", lastFinal: "on it" });
    expect(lastExchange(items, "codex").lastAsk).toBe("just codex");
    expect(lastExchange(items).lastAsk).toBe("hi bean");
  });
});

describe("a linked chat's Discord rows in an agent's catch-up (#1583)", () => {
  it("bound rows are news (bar the agent's own finals and status rows); Home's DM rows never are; a held final isn't re-sent", () => {
    const items = [
      { kind: "dm", id: "d1", seq: 1, via: "discord", role: "user", text: "from the phone", gen: "g" },
      { kind: "dm", id: "d2", seq: 2, via: "discord", role: "user", text: "me too", name: "Alex", gen: "g" },
      { kind: "dm", id: "d3", seq: 3, via: "discord", role: "agent", text: "my own", agent: "claude", gen: "g", turnKey: "live:s:1" },
      { kind: "dm", id: "d4", seq: 4, via: "discord", role: "status", text: "Claude Code session ended", gen: "g", turnKey: "live:s:end" },
      { kind: "dm", id: "d5", seq: 5, via: "discord", role: "bean", text: "Home DM" },
      { kind: "reply", id: "r1", text: "held", agent: "claude", turnKey: "live:s:2" },
    ] as never[];
    expect(agentDelta(items, "claude", undefined, new Set()).items).toEqual([
      { role: "user", text: "from the phone" },
      { role: "user", text: "Alex (in Discord): me too" },
    ]);
    expect(agentDelta(items, "codex", undefined, new Set()).ids).toEqual(["d1", "d2", "d3", "r1"]);
    expect(keyedTurns(items, true)).toEqual([]);
    expect(keyedTurns(items).map((t) => t.key)).toEqual(["r1"]);
  });
});

