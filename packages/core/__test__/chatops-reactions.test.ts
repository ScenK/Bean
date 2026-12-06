import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { closeDb, openDb } from "../src/db.js";
import { claimReactionReceipt, lookupBeanMessage, outboxBeanMessage, recordBeanMessage } from "../src/chatops/bean-messages.js";
import { makeChatter } from "../src/chatops/chatter.js";
import { ConversationStore } from "../src/chatops/conversation.js";
import {
  dispatchReaction, HUSH_MS, parseReactionEmoji, reactionVerb,
  type ReactionDeps, type ReactionEvent, type ReactionTarget,
} from "../src/chatops/reactions.js";
import type { Role } from "../src/chatops/roles.js";
import { OWNER_SUBJECT } from "../src/memory/memory.js";
import { getMindItem, plantMindItem } from "../src/mind-store.js";
import { loadReminders, saveReminders, SNOOZE_DEFAULT_MS, snoozeReminder } from "../src/reminders.js";

let dir: string;
let file: string;
let remFile: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-react-")); file = join(dir, "bean.db"); remFile = join(dir, "reminders.json"); });
afterEach(() => { closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const NOW = new Date("2026-12-06T12:00:00.000Z");
const ROLES: Record<string, Role> = { own: "owner", own_aad: "owner", adm: "admin", mia: "member", gus: "guest" };

function harness(over: Partial<ReactionDeps> = {}) {
  const store = new ConversationStore(file);
  const chatter = makeChatter({ dbPath: file, surface: "discord" });
  const remember = vi.fn<NonNullable<ReactionDeps["remember"]>>(async () => "saved");
  const plantSeed = vi.fn<NonNullable<ReactionDeps["plantSeed"]>>(async (seed) => plantMindItem(file, seed, NOW));
  const errors: unknown[] = [];
  const deps: ReactionDeps = {
    dbFile: file, roleOf: (s) => ROLES[s.fromId] ?? "guest", remember, plantSeed, remindersFile: remFile, chatter,
    appendTurn: (c, t, o) => store.append(c, t, o), now: () => NOW, onError: (e) => errors.push(e), ...over,
  };
  const target = vi.fn(async (): Promise<ReactionTarget | undefined> => ({ text: "Deploys move to Thursday", authorName: "Mia" }));
  const react = vi.fn(async () => {});
  const ev = (o: Partial<ReactionEvent> = {}): ReactionEvent => ({
    surface: "discord", conversationId: "chan-1", scopeId: "chan-1", title: "#general", messageId: "m1", emoji: "🧠",
    actor: { id: "mia", name: "Mia" }, botId: "bean", target, react, ...o,
  });
  return { deps, store, chatter, remember, plantSeed, target, react, ev, errors };
}

describe("schema and message store", () => {
  test("openDb creates bean_messages and reaction_receipts with no message text column", () => {
    const db = openDb(file);
    const cols = (t: string): string[] => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    expect(cols("bean_messages")).toEqual(["surface", "message_id", "kind", "ref", "version", "created_at"]);
    expect(cols("reaction_receipts")).toEqual(["surface", "message_id", "actor_id", "verb", "created_at"]);
  });

  test("records every chunk id, looks up per surface, prunes after 30 days", () => {
    recordBeanMessage(file, "teams", ["a", "b"], { kind: "pulse", ref: "seed-1", version: 3 }, new Date(NOW.getTime() - 31 * 86_400_000));
    expect(lookupBeanMessage(file, "teams", "b")).toEqual({ kind: "pulse", ref: "seed-1", version: 3 });
    expect(lookupBeanMessage(file, "discord", "b")).toBeUndefined();
    recordBeanMessage(file, "teams", ["c"], { kind: "reply" }, NOW);
    expect(lookupBeanMessage(file, "teams", "a")).toBeUndefined();
    expect(lookupBeanMessage(file, "teams", "c")).toEqual({ kind: "reply" });
  });

  test("a receipt claims once", () => {
    const k = { surface: "discord" as const, messageId: "m", actorId: "a", verb: "plant" };
    expect(claimReactionReceipt(file, k, NOW)).toBe(true);
    expect(claimReactionReceipt(file, k, NOW)).toBe(false);
  });
});

describe("emoji and verb mapping", () => {
  test("parses emoji, variation selectors, skin tones and semantic names; rejects the rest", () => {
    expect(parseReactionEmoji("❤️")).toBe("heart");
    expect(parseReactionEmoji("❤")).toBe("heart");
    expect(parseReactionEmoji("👍🏽")).toBe("thumbs_up");
    expect(parseReactionEmoji("alarm")).toBe("alarm");
    expect(parseReactionEmoji("😂")).toBeUndefined();
    expect(parseReactionEmoji("toString")).toBeUndefined();
  });

  test("each emoji acts only on its own target kind", () => {
    expect(reactionVerb(undefined, "brain")).toBe("remember");
    expect(reactionVerb(undefined, "seedling")).toBe("plant");
    expect(reactionVerb({ kind: "pulse", ref: "s", version: 1 }, "check")).toBe("resolve");
    expect(reactionVerb({ kind: "pulse" }, "check")).toBeUndefined(); // a multi-Seed post
    expect(reactionVerb({ kind: "reply" }, "check")).toBeUndefined();
    expect(reactionVerb({ kind: "reminder", ref: "r" }, "alarm")).toBe("snooze");
    expect(reactionVerb({ kind: "pulse", ref: "s", version: 1 }, "alarm")).toBeUndefined();
    expect(reactionVerb({ kind: "chime-in" }, "shush")).toBe("hush");
    expect(reactionVerb({ kind: "reply" }, "shush")).toBeUndefined();
    for (const k of ["reply", "sprout", "pulse"] as const) expect(reactionVerb({ kind: k }, "thumbs_down")).toBe("feedback");
    expect(reactionVerb(undefined, "thumbs_up")).toBeUndefined();
    expect(reactionVerb({ kind: "reminder", ref: "r" }, "heart")).toBeUndefined();
  });
});

describe("silent denials: no fetch, no model call, no write, no receipt", () => {
  const cases: [string, (h: ReturnType<typeof harness>) => ReactionEvent][] = [
    ["a removal", (h) => h.ev({ removed: true })],
    ["a bot", (h) => h.ev({ actor: { id: "other-bot", name: "CI", bot: true } })],
    ["Bean's own receipt", (h) => h.ev({ actor: { id: "bean", name: "Bean" } })],
    ["an unknown emoji", (h) => h.ev({ emoji: "😂" })],
    ["a guest's 🧠", (h) => h.ev({ actor: { id: "gus", name: "Gus" } })],
    ["a member's 🌱", (h) => h.ev({ emoji: "🌱" })],
    ["an admin's 🌱", (h) => h.ev({ emoji: "🌱", actor: { id: "adm", name: "Ada" } })],
    ["✅ on a plain reply", (h) => { recordBeanMessage(file, "discord", ["m1"], { kind: "reply" }); return h.ev({ emoji: "✅", actor: { id: "own", name: "O" } }); }],
    ["⏰ on a reply", (h) => { recordBeanMessage(file, "discord", ["m1"], { kind: "reply" }); return h.ev({ emoji: "⏰", actor: { id: "own", name: "O" } }); }],
    ["🤫 on a reply", (h) => { recordBeanMessage(file, "discord", ["m1"], { kind: "reply" }); return h.ev({ emoji: "🤫" }); }],
    ["🤫 on a chime-in with no channel", (h) => { recordBeanMessage(file, "discord", ["m1"], { kind: "chime-in" }); return h.ev({ emoji: "🤫", scopeId: undefined }); }],
    ["👍 on someone else's message", (h) => h.ev({ emoji: "👍" })],
    ["a guest's 👍 in a channel", (h) => { recordBeanMessage(file, "discord", ["m1"], { kind: "reply" }); return h.ev({ emoji: "👍", actor: { id: "gus", name: "Gus" } }); }],
    ["a member's 👍 in a DM", (h) => { recordBeanMessage(file, "discord", ["m1"], { kind: "reply" }); return h.ev({ emoji: "👍", scopeId: undefined, conversationId: "dm" }); }],
    ["a guest's ⏰", (h) => { recordBeanMessage(file, "discord", ["m1"], { kind: "reminder", ref: "r1" }); return h.ev({ emoji: "⏰", actor: { id: "gus", name: "Gus" } }); }],
  ];
  test.each(cases)("%s", async (_name, make) => {
    const h = harness();
    const out = await dispatchReaction(make(h), h.deps);
    expect("ignored" in out).toBe(true);
    expect(h.target).not.toHaveBeenCalled();
    expect(h.remember).not.toHaveBeenCalled();
    expect(h.plantSeed).not.toHaveBeenCalled();
    expect(h.react).not.toHaveBeenCalled();
    expect(h.store.history("chan-1")).toEqual([]);
    expect(h.store.history("dm")).toEqual([]);
    expect(openDb(file).prepare("SELECT COUNT(*) AS n FROM reaction_receipts").get()).toEqual({ n: 0 });
  });
});

describe("🧠 remember", () => {
  test("a channel save is shared under the channel's scope, with the 1 → 2 receipt; a replay does nothing", async () => {
    const h = harness();
    expect(await dispatchReaction(h.ev(), h.deps)).toEqual({ verb: "remember", done: true });
    expect(h.remember).toHaveBeenCalledWith({
      conversationId: "chan-1", scopeId: "chan-1", title: "#general", text: "Deploys move to Thursday", author: { name: "Mia" },
    });
    expect(h.react).toHaveBeenCalledWith("brain");
    expect(await dispatchReaction(h.ev(), h.deps)).toEqual({ ignored: "replay" });
    expect(h.remember).toHaveBeenCalledTimes(1);
  });

  test("a DM save is private: the owner as OWNER_SUBJECT, a member as their own id", async () => {
    const h = harness();
    await dispatchReaction(h.ev({ scopeId: undefined, conversationId: "main", actor: { id: "own", altId: "own_aad", name: "O" } }), h.deps);
    expect(h.remember.mock.calls[0]?.[0].subject).toEqual({ id: OWNER_SUBJECT, dedupe: [OWNER_SUBJECT, "own", "own_aad"] });
    await dispatchReaction(h.ev({ scopeId: undefined, conversationId: "dm-mia", messageId: "m2" }), h.deps);
    expect(h.remember.mock.calls[1]?.[0].subject).toEqual({ id: "mia", dedupe: ["mia"] });
    expect(h.remember.mock.calls[1]?.[0].scopeId).toBeUndefined();
  });

  test("nothing saved (memory off, capped, nothing worth keeping) gives the claim back and adds no receipt", async () => {
    const h = harness();
    h.remember.mockResolvedValueOnce("off");
    expect(await dispatchReaction(h.ev(), h.deps)).toEqual({ verb: "remember", done: false });
    expect(h.react).not.toHaveBeenCalled();
    expect(await dispatchReaction(h.ev(), h.deps)).toEqual({ verb: "remember", done: true });
  });

  test("a failed model call is reported, never thrown, and releases the claim", async () => {
    const h = harness();
    h.remember.mockRejectedValueOnce(new Error("boom"));
    expect(await dispatchReaction(h.ev(), h.deps)).toEqual({ verb: "remember", done: false });
    expect(h.errors).toHaveLength(1);
    expect(openDb(file).prepare("SELECT COUNT(*) AS n FROM reaction_receipts").get()).toEqual({ n: 0 });
  });
});

describe("🌱 plant", () => {
  test("the owner plants a bounded Seed naming its source", async () => {
    const h = harness();
    const out = await dispatchReaction(h.ev({ emoji: "🌱", actor: { id: "own", name: "O" }, messageId: "1234/AB" }), h.deps);
    expect(out).toEqual({ verb: "plant", done: true });
    expect(h.plantSeed).toHaveBeenCalledWith({
      topicKey: "reaction-discord-1234-ab",
      text: 'Keep an eye on what Mia said: "Deploys move to Thursday" (🌱 on discord)',
    });
    expect(h.react).toHaveBeenCalledWith("seedling");
  });

  test("Seeds off or full: nothing planted, no receipt", async () => {
    const h = harness();
    h.plantSeed.mockResolvedValueOnce("off");
    expect(await dispatchReaction(h.ev({ emoji: "🌱", actor: { id: "own", name: "O" } }), h.deps)).toEqual({ verb: "plant", done: false });
    h.plantSeed.mockResolvedValueOnce({ full: true });
    expect(await dispatchReaction(h.ev({ emoji: "🌱", actor: { id: "own", name: "O" } }), h.deps)).toEqual({ verb: "plant", done: false });
    expect(h.react).not.toHaveBeenCalled();
  });
});

describe("✅ resolve", () => {
  const owner = { id: "own", name: "O" };
  test("crosses off the post's one Seed at the version it showed", async () => {
    const h = harness();
    const planted = plantMindItem(file, { topicKey: "bill", text: "Power bill" }, NOW);
    const seed = "added" in planted ? planted.added : undefined;
    recordBeanMessage(file, "discord", ["m1"], { kind: "pulse", ref: seed!.id, version: seed!.version });
    expect(await dispatchReaction(h.ev({ emoji: "✅", scopeId: undefined, actor: owner }), h.deps)).toEqual({ verb: "resolve", done: true });
    expect(getMindItem(file, seed!.id)?.status).toBe("done");
    expect(h.react).toHaveBeenCalledWith("check");
  });

  test("refuses a Seed reworded since the post (stale version) and a non-owner", async () => {
    const h = harness();
    plantMindItem(file, { topicKey: "bill", text: "Power bill" }, NOW);
    const id = listId();
    recordBeanMessage(file, "discord", ["m1"], { kind: "pulse", ref: id, version: 1 });
    plantMindItem(file, { topicKey: "bill", text: "Power bill — due Friday" }, NOW); // version 2
    expect(await dispatchReaction(h.ev({ emoji: "✅", scopeId: undefined, actor: { id: "mia", name: "Mia" } }), h.deps)).toEqual({ ignored: "forbidden" });
    expect(await dispatchReaction(h.ev({ emoji: "✅", scopeId: undefined, actor: owner }), h.deps)).toEqual({ verb: "resolve", done: false });
    expect(getMindItem(file, id)?.status).toBe("active");
    expect(h.react).not.toHaveBeenCalled();
  });

  const listId = (): string => (openDb(file).prepare("SELECT id FROM mind_items").get() as { id: string }).id;
});

describe("⏰ snooze", () => {
  const fired = { id: "r1", text: "stretch", at: "2026-12-06T11:00:00.000Z", firedAt: "2026-12-06T11:00:00.000Z", setBy: "mia", target: { transport: "discord" as const, channelId: "chan-1" } };

  test("snoozeReminder re-arms a fired reminder an hour out under a fresh id, keeping text, setBy and target", async () => {
    await saveReminders(remFile, [fired]);
    const out = await snoozeReminder(remFile, "r1", undefined, { ids: ["mia"], owner: false }, NOW);
    expect(out).toEqual({ outcome: "snoozed", id: expect.any(String), at: new Date(NOW.getTime() + SNOOZE_DEFAULT_MS).toISOString() });
    const id = (out as { id: string }).id;
    expect(id).not.toBe("r1");
    expect(await loadReminders(remFile)).toEqual([{ id, text: "stretch", at: "2026-12-06T13:00:00.000Z", setBy: "mia", target: fired.target }]);
  });

  test("the old post never snoozes a later firing: its id is gone even after the reminder fires again", async () => {
    await saveReminders(remFile, [fired]);
    const out = await snoozeReminder(remFile, "r1", undefined, { ids: ["mia"], owner: false }, NOW);
    const id = (out as { id: string }).id;
    await saveReminders(remFile, (await loadReminders(remFile)).map((r) => ({ ...r, firedAt: "2026-12-06T13:00:00.000Z" })));
    expect(await snoozeReminder(remFile, "r1", undefined, { ids: ["own"], owner: true }, NOW)).toEqual({ outcome: "missing" });
    expect((await snoozeReminder(remFile, id, undefined, { ids: ["own"], owner: true }, NOW)).outcome).toBe("snoozed");
  });

  test("only the setter or the owner may snooze; an owner reminder (no setBy) is the owner's", async () => {
    await saveReminders(remFile, [fired, { id: "r2", text: "call", at: fired.at, firedAt: fired.at }]);
    expect(await snoozeReminder(remFile, "r1", undefined, { ids: ["adm"], owner: false }, NOW)).toEqual({ outcome: "forbidden" });
    expect(await snoozeReminder(remFile, "r2", undefined, { ids: ["mia"], owner: false }, NOW)).toEqual({ outcome: "forbidden" });
    expect((await snoozeReminder(remFile, "r2", undefined, { ids: ["own"], owner: true }, NOW)).outcome).toBe("snoozed");
  });

  test("the dispatcher snoozes for the setter with a receipt; another member's ⏰ is silently refused", async () => {
    const h = harness({ roleOf: (s) => (s.fromId === "bob" ? "member" : ROLES[s.fromId] ?? "guest") });
    await saveReminders(remFile, [fired]);
    recordBeanMessage(file, "discord", ["m1"], { kind: "reminder", ref: "r1" });
    expect(await dispatchReaction(h.ev({ emoji: "⏰", actor: { id: "bob", name: "Bob" } }), h.deps)).toEqual({ verb: "snooze", done: false });
    expect(h.react).not.toHaveBeenCalled();
    expect(await dispatchReaction(h.ev({ emoji: "⏰" }), h.deps)).toEqual({ verb: "snooze", done: true });
    expect(h.react).toHaveBeenCalledWith("alarm");
    expect((await loadReminders(remFile))[0]?.firedAt).toBeUndefined();
  });
});

describe("🤫 hush", () => {
  test("anyone in the channel mutes chime-ins for 30 minutes; memory capture is untouched", async () => {
    const h = harness();
    h.chatter.setEnabled("chan-1", true);
    recordBeanMessage(file, "discord", ["m1"], { kind: "chime-in" });
    expect(await dispatchReaction(h.ev({ emoji: "🤫", actor: { id: "gus", name: "Gus" } }), h.deps)).toEqual({ verb: "hush", done: true });
    expect(h.chatter.get("chan-1").mutedUntil).toBe(NOW.getTime() + HUSH_MS);
    expect(h.chatter.memoryOn("chan-1")).toBe(true);
    expect(h.react).toHaveBeenCalledWith("shush");
  });

  test("never shortens a longer mute", async () => {
    const h = harness();
    h.chatter.setEnabled("chan-1", true);
    const later = NOW.getTime() + 4 * HUSH_MS;
    h.chatter.setMutedUntil("chan-1", later);
    recordBeanMessage(file, "discord", ["m1"], { kind: "chime-in" });
    await dispatchReaction(h.ev({ emoji: "🤫" }), h.deps);
    expect(h.chatter.get("chan-1").mutedUntil).toBe(later);
  });
});

describe("👍 ❤️ 👎 feedback", () => {
  test("writes one framed user-role line — no receipt, no reaction, nothing else; a replay adds nothing", async () => {
    const h = harness();
    recordBeanMessage(file, "discord", ["m1"], { kind: "sprout" });
    h.target.mockResolvedValue({ text: 'Your "weekly" digest\nis here', authorName: "Bean", authorIsBot: true });
    const ev = h.ev({ emoji: "👎", scopeId: undefined, conversationId: "main", actor: { id: "own", name: "Scen [x]" } });
    expect(await dispatchReaction(ev, h.deps)).toEqual({ verb: "feedback", done: true });
    expect(await dispatchReaction(ev, h.deps)).toEqual({ verb: "feedback", done: true });
    expect(h.store.history("main")).toEqual([{ role: "user", content: `[reaction: 👎 from Scen x on "Your 'weekly' digest is here"]` }]);
    expect(h.react).not.toHaveBeenCalled();
    expect(openDb(file).prepare("SELECT COUNT(*) AS n FROM reaction_receipts").get()).toEqual({ n: 0 });
    expect(openDb(file).prepare("SELECT COUNT(*) AS n FROM mind_items").get()).toEqual({ n: 0 });
  });

  test("a member may rate in a channel", async () => {
    const h = harness();
    recordBeanMessage(file, "discord", ["m1"], { kind: "reply" });
    expect(await dispatchReaction(h.ev({ emoji: "❤️" }), h.deps)).toEqual({ verb: "feedback", done: true });
    expect(h.store.history("chan-1")[0]?.content).toBe('[reaction: ❤️ from Mia on "Deploys move to Thursday"]');
  });
});

test("outboxBeanMessage: reminder, Pulse (with its one Seed), sprout; anything else untracked (#1284)", () => {
  const m = { id: "o", transport: "discord" as const, body: "b", createdAt: "2026-01-01T00:00:00Z" };
  expect(outboxBeanMessage({ ...m, title: "⏰ Reminder", reminderId: "r1" })).toEqual({ kind: "reminder", ref: "r1" });
  expect(outboxBeanMessage({ ...m, kind: "pulse", seed: { seedId: "s1", seedVersion: 3 } })).toEqual({ kind: "pulse", ref: "s1", version: 3 });
  expect(outboxBeanMessage({ ...m, kind: "pulse" })).toEqual({ kind: "pulse" });
  expect(outboxBeanMessage({ ...m, sprout: "Daily" })).toEqual({ kind: "sprout" });
  expect(outboxBeanMessage({ ...m, displayBody: "interrupted" })).toBeUndefined();
});
