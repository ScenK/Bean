import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { makeChatter, parseChatterCommand } from "../src/chatops/chatter.js";

const db = (): string => join(mkdtempSync(join(tmpdir(), "bean-chatter-")), "bean.db");

test("parser: chatty on/off/status, unmute, and whole-message mutes with clamped durations", () => {
  expect(parseChatterCommand("chatty on")).toEqual({ kind: "chatty", arg: "on" });
  expect(parseChatterCommand("/Chatty OFF")).toEqual({ kind: "chatty", arg: "off" });
  expect(parseChatterCommand("chatty")).toEqual({ kind: "chatty", arg: "status" });
  expect(parseChatterCommand("unmute!")).toEqual({ kind: "unmute" });
  expect(parseChatterCommand("memory off")).toEqual({ kind: "memory", arg: "off" });
  expect(parseChatterCommand("/Memory status.")).toEqual({ kind: "memory", arg: "status" });
  expect(parseChatterCommand("memory")).toBeUndefined();
  expect(parseChatterCommand("quiet 5m")).toEqual({ kind: "mute", minutes: 5 });
  expect(parseChatterCommand("hush 30m")).toEqual({ kind: "mute", minutes: 30 });
  expect(parseChatterCommand("be quiet")).toEqual({ kind: "mute", minutes: 30 });
  expect(parseChatterCommand("Stay quiet for 2 hours.")).toEqual({ kind: "mute", minutes: 120 });
  expect(parseChatterCommand("mute 0m")).toEqual({ kind: "mute", minutes: 1 });
  expect(parseChatterCommand("mute 48h")).toEqual({ kind: "mute", minutes: 1440 });
  for (const t of ["be quiet about X and do Y", "quiet please", "mute the mac 5m", "chatty maybe", "hush 5 days", `mute${"!".repeat(30_000)}x`]) {
    expect(parseChatterCommand(t), t).toBeUndefined();
  }
});

test("state: missing row is off; on clears a mute; it survives a reopen", () => {
  const dbPath = db();
  const a = makeChatter({ dbPath, surface: "discord" });
  expect(a.get("s1")).toEqual({ enabled: false });
  a.setEnabled("s1", true);
  a.setMutedUntil("s1", 123);
  expect(makeChatter({ dbPath, surface: "discord" }).get("s1")).toEqual({ enabled: true, mutedUntil: 123 });
  expect(makeChatter({ dbPath, surface: "teams" }).get("s1")).toEqual({ enabled: false });
  a.setEnabled("s1", true);
  expect(a.get("s1")).toEqual({ enabled: true });
  a.setEnabled("s1", false);
  expect(a.get("s1")).toEqual({ enabled: false });
});

// --- chime-in engine (#445) ---

import { vi } from "vitest";
import { CHIME_COOLDOWN_MS, makeChimeIn, parseChimeEmoji, trimChimeIn, type ChimeEmoji, type ChimeInDeps, type ChimeInFx } from "../src/chatops/chatter.js";
import { ConversationStore } from "../src/chatops/conversation.js";
import type { Memory } from "../src/memory/memory.js";

function harness(reply: () => Promise<{ content: string; toolCalls: { name: string; args: unknown }[] }> | { content: string; toolCalls: [] } = () => ({ content: "Try `pnpm why`. It lists the path.", toolCalls: [] }), extra: Partial<ChimeInDeps> = {}, fxExtra: { reactLatest?: ChimeInFx["reactLatest"] | null; postChimeIn?: ChimeInFx["postChimeIn"] } = {}) {
  const dbPath = db();
  const chatter = makeChatter({ dbPath, surface: "discord" });
  chatter.setEnabled("s", true);
  const conversations = new ConversationStore(dbPath);
  let clock = 1_800_000_000_000;
  const timers: { at: number; fn: () => void; dead: boolean }[] = [];
  const chat = vi.fn(async (_req: Parameters<ChimeInDeps["chat"]>[0]) => reply());
  const memories: Memory[] = [
    { id: "1", text: "household uses pnpm", createdAt: "2026-01-01T00:00:00Z", projectPath: "/Users/x/secret-proj" },
    { id: "2", text: "PRIVATE thing", createdAt: "2026-01-01T00:00:00Z", subjectId: "u1" },
  ];
  const loadMemories = vi.fn(async (_s: null) => memories);
  let live = false;
  const engine = makeChimeIn({
    chatter, chat, model: "m", conversations, loadMemories,
    loadPersona: async () => ({ name: "Bean", tags: ["friendly"] }) as never,
    liveSession: () => live,
    now: () => clock,
    setTimer: (fn, ms) => { const t = { at: clock + ms, fn, dead: false }; timers.push(t); return () => { t.dead = true; }; },
    ...extra,
  });
  const chatterMsgs: { fromName: string; text: string; at: number }[] = [];
  const posts: string[] = [];
  const reacts: ChimeEmoji[] = [];
  const fx: ChimeInFx = {
    fetchRecent: async (since: number) => chatterMsgs.filter((m) => m.at >= since), post: async (t: string) => { posts.push(t); },
    ...(fxExtra.postChimeIn ? { postChimeIn: fxExtra.postChimeIn } : {}),
    ...(fxExtra.reactLatest === null ? {} : { reactLatest: fxExtra.reactLatest ?? (async (e: ChimeEmoji) => { reacts.push(e); }) }),
  };
  const say = (text: string): void => { chatterMsgs.push({ fromName: "Ann", text, at: clock }); engine.onAmbient("c", "s", fx); };
  const advance = async (ms: number): Promise<void> => {
    clock += ms;
    for (const t of timers.filter((x) => !x.dead && x.at <= clock)) { t.dead = true; t.fn(); }
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  return { dbPath, chatter, conversations, chat, loadMemories, engine, posts, reacts, say, advance, setLive: (v: boolean) => { live = v; }, tick: (ms: number) => { clock += ms; } };
}

test("a burst gets one call after the lull; under 2 new messages gets none", async () => {
  const h = harness();
  h.say("one");
  await h.advance(31_000);
  expect(h.chat).not.toHaveBeenCalled();
  for (let i = 0; i < 9; i++) { h.say(`m${i}`); await h.advance(5_000); }
  await h.advance(31_000);
  expect(h.chat).toHaveBeenCalledTimes(1);
  expect(h.posts).toEqual(["Try `pnpm why`. It lists the path."]);
  const req = h.chat.mock.calls[0]![0];
  expect(req.tools).toEqual([]);
  expect(req.webSearch).toBe(false);
  const text = JSON.stringify(req.messages);
  expect(h.loadMemories).toHaveBeenCalledWith(null, { source: "discord:s" });
  expect(text).toContain("household uses pnpm");
  expect(text).not.toContain("PRIVATE");
  expect(text).not.toContain("secret-proj");
  // Recall is its own user-role message (never system), before the ambient block.
  expect(req.messages.map((m) => m.role)).toEqual(["system", "user", "user"]);
  expect(req.messages[0]!.content).not.toContain("household uses pnpm");
  expect(req.messages[1]!.content).toContain("household uses pnpm");
  expect(req.messages[2]!.content).not.toContain("household uses pnpm");
  // Spoke: window + reply persisted (recall never is), cutoff advanced.
  expect(h.conversations.history("c").map((t) => t.role)).toEqual(["user", "assistant"]);
  expect(JSON.stringify(h.conversations.history("c"))).not.toContain("household uses pnpm");
  expect(h.conversations.ambientCutoff("c")).toBeGreaterThan(0);
});

test("a text chime-in goes through postChimeIn when the surface gives one (#1284)", async () => {
  const own: string[] = [];
  const h = harness(undefined, {}, { postChimeIn: async (t) => { own.push(t); } });
  h.say("a"); h.say("b");
  await h.advance(31_000);
  expect(own).toEqual(["Try `pnpm why`. It lists the path."]);
  expect(h.posts).toEqual([]);
});

test("recall by meaning ranks shared rows only, against the chatter window", async () => {
  const seen: { ids: string[]; query: string }[] = [];
  const h = harness(undefined, { rankByMeaning: async (ms, query) => { seen.push({ ids: ms.map((m) => m.id), query }); return undefined; } });
  h.say("anyone used pnpm"); h.say("workspaces?");
  await h.advance(31_000);
  expect(seen).toEqual([{ ids: ["1"], query: "anyone used pnpm\nworkspaces?" }]);
  expect(h.chat).toHaveBeenCalledTimes(1);
});

test("a steady stream is forced at 2 minutes", async () => {
  const h = harness();
  for (let i = 0; i < 14; i++) { h.say(`m${i}`); await h.advance(10_000); }
  expect(h.chat).toHaveBeenCalledTimes(1);
});

test("<silent>, empty and tool calls leave history and the cutoff alone and post nothing", async () => {
  for (const r of [{ content: "<silent>", toolCalls: [] }, { content: "  ", toolCalls: [] }, { content: "Sure.", toolCalls: [{ name: "x", args: {} }] }]) {
    const h = harness(() => r as never);
    h.say("a"); h.say("b");
    await h.advance(31_000);
    expect(h.chat).toHaveBeenCalledTimes(1);
    expect(h.posts).toEqual([]);
    expect(h.conversations.history("c")).toEqual([]);
    expect(h.conversations.ambientCutoff("c")).toBe(0);
  }
});

test("a mute, new message, addressed turn or live session during the call drops the reply", async () => {
  const cases: ((h: ReturnType<typeof harness>) => void)[] = [
    (h) => h.chatter.setMutedUntil("s", Date.now() * 2),
    (h) => h.say("newer"),
    (h) => h.engine.cancel("c"),
    (h) => h.setLive(true),
  ];
  for (const during of cases) {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const h = harness(async () => { await gate; return { content: "Hi there.", toolCalls: [] }; });
    h.say("a"); h.say("b");
    await h.advance(31_000);
    during(h);
    release();
    await h.advance(0);
    expect(h.posts).toEqual([]);
    expect(h.conversations.history("c")).toEqual([]);
  }
});

test("claim: cooldown, daily caps and one attempt in flight hold", () => {
  const h = harness();
  const t = 1_800_000_000_000;
  expect(h.chatter.claim("s", t)).toBe(true);
  expect(h.chatter.claim("s", t)).toBe(false); // in flight
  h.chatter.release("s", "spoke", t);
  expect(h.chatter.claim("s", t + CHIME_COOLDOWN_MS - 1)).toBe(false); // cooldown
  expect(h.chatter.claim("s", t + CHIME_COOLDOWN_MS)).toBe(true);
  h.chatter.release("s", "silent", t + CHIME_COOLDOWN_MS);
  expect(h.chatter.claim("other", t)).toBe(false); // not enabled
  // Attempts cap: 2 used, 98 more, then refused for the day.
  let n = 0;
  while (h.chatter.claim("s", t + CHIME_COOLDOWN_MS)) { h.chatter.release("s", "silent", t + CHIME_COOLDOWN_MS); n++; }
  expect(n).toBe(98);
  expect(h.chatter.claim("s", t + 2 * 86_400_000)).toBe(true); // a new day resets
  // Expired claim (crash) is reclaimable.
  expect(h.chatter.claim("s", t + 2 * 86_400_000 + 6 * 60_000)).toBe(true);
});

test("spoken cap: 24 chime-ins a day", () => {
  const h = harness();
  let t = new Date(2027, 0, 5, 1, 0).getTime(); // local 1am: 30 tries at 10-min steps stay in one day
  let n = 0;
  for (let i = 0; i < 30; i++, t += CHIME_COOLDOWN_MS) if (h.chatter.claim("s", t)) { h.chatter.release("s", "spoke", t); n++; }
  expect(n).toBe(24);
});

test("trim stops at the last sentence end within 500 chars, never mid-sentence", () => {
  expect(trimChimeIn("One. Two!")).toBe("One. Two!");
  expect(trimChimeIn("no sentence end")).toBeUndefined();
  expect(trimChimeIn("Pi is 3.14 roughly")).toBeUndefined();
  const long = `${"a".repeat(480)}. ${"b".repeat(100)}.`;
  expect(trimChimeIn(long)).toBe(`${"a".repeat(480)}.`);
});

// --- emoji-only chime-ins (#1283) ---

test("parseChimeEmoji: only a whole-reply allowlisted emoji, variation selectors and skin tones ignored", () => {
  expect(parseChimeEmoji("👍")).toBe("thumbs_up");
  expect(parseChimeEmoji(" 👍🏽 ")).toBe("thumbs_up");
  expect(parseChimeEmoji("❤️")).toBe("heart");
  expect(parseChimeEmoji("❤")).toBe("heart");
  expect(parseChimeEmoji("😂")).toBe("joy");
  expect(parseChimeEmoji("🎉")).toBe("tada");
  for (const t of ["🔥", "🤫", "🧠", "👍👍", "👍 nice.", "thumbs_up", ":+1:", "", "️", "*"]) expect(parseChimeEmoji(t), t).toBeUndefined();
});

test("an allowlisted emoji reacts instead of posting: block kept, no assistant turn, cooldown but no spoken count", async () => {
  const h = harness(() => ({ content: "🎉", toolCalls: [] }));
  h.say("we shipped it"); h.say("finally");
  await h.advance(31_000);
  expect(h.reacts).toEqual(["tada"]);
  expect(h.posts).toEqual([]);
  expect(h.conversations.history("c").map((t) => t.role)).toEqual(["user"]);
  expect(h.conversations.ambientCutoff("c")).toBeGreaterThan(0);
  const at = 1_800_000_000_000 + 31_000;
  const row = new DatabaseSync(h.dbPath).prepare("SELECT spoken, last_spoke_at, inflight_until FROM chatops_chatty WHERE scope_id = 's'").get();
  expect({ ...row }).toEqual({ spoken: 0, last_spoke_at: at, inflight_until: null });
  expect(h.chatter.claim("s", at + CHIME_COOLDOWN_MS - 1)).toBe(false);
});

test("an emoji reply with no reactLatest, or a non-allowlisted emoji, is silent", async () => {
  for (const [content, fxExtra] of [["👍", { reactLatest: null }], ["🔥", {}], ["🤫", {}]] as const) {
    const h = harness(() => ({ content, toolCalls: [] }), {}, fxExtra);
    h.say("a"); h.say("b");
    await h.advance(31_000);
    expect(h.chat).toHaveBeenCalledTimes(1);
    expect(h.posts).toEqual([]);
    expect(h.reacts).toEqual([]);
    expect(h.conversations.history("c")).toEqual([]);
    expect(h.conversations.ambientCutoff("c")).toBe(0);
    expect(h.chatter.claim("s", 1_800_000_000_000 + 31_000)).toBe(true); // released, no cooldown
  }
});

test("a mute, turn-off, new message, addressed turn or live session during the call drops the reaction", async () => {
  const cases: ((h: ReturnType<typeof harness>) => void)[] = [
    (h) => h.chatter.setMutedUntil("s", Date.now() * 2),
    (h) => h.chatter.setEnabled("s", false),
    (h) => h.say("newer"),
    (h) => h.engine.cancel("c"),
    (h) => h.setLive(true),
  ];
  for (const during of cases) {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const h = harness(async () => { await gate; return { content: "😂", toolCalls: [] }; });
    h.say("a"); h.say("b");
    await h.advance(31_000);
    during(h);
    release();
    await h.advance(0);
    expect(h.reacts).toEqual([]);
    expect(h.conversations.history("c")).toEqual([]);
  }
});

test("a failing reactLatest is reported, never thrown, and the claim is released", async () => {
  const errors: unknown[] = [];
  const h = harness(() => ({ content: "👍", toolCalls: [] }), { onError: (e) => errors.push(e) },
    { reactLatest: async () => { throw new Error("no perms"); } });
  h.say("a"); h.say("b");
  await h.advance(31_000);
  expect(errors.map((e) => (e as Error).message)).toEqual(["no perms"]);
  expect(h.chatter.claim("s", 1_800_000_000_000 + 31_000 + CHIME_COOLDOWN_MS)).toBe(true); // released, not left in flight
});
