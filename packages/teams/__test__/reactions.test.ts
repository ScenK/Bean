import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { CHIME_EMOJI, dbFile, lookupBeanMessage, outboxBeanMessage, REACTION_EMOJI } from "@bean/core";
import { makeSentLog, TEAMS_REACTION, teamsReactionEmoji, teamsReactions, type ReactionActivity } from "../src/reactions.js";
import { emojiReactor, type ReactionsFor } from "../src/teams-transport.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const POST = "19:abc@thread.tacv2;messageid=1700";
const reaction = (o: Partial<ReactionActivity> = {}): ReactionActivity => ({
  id: "r1", replyToId: "1712", serviceUrl: "https://smba.trafficmanager.net/amer/",
  from: { id: "29:alice", aadObjectId: "aad-alice", name: "Alice" }, recipient: { id: "28:bean" },
  conversation: { id: POST, conversationType: "channel", name: "General" },
  reactionsAdded: [{ type: "like" }], ...o,
});

function recorder(add: () => Promise<unknown> = async () => {}) {
  const calls: { serviceUrl: string; args: unknown[] }[] = [];
  const reactionsFor: ReactionsFor = (serviceUrl) => ({ add: async (...args) => { calls.push({ serviceUrl, args }); return add(); } });
  return { calls, reactionsFor };
}
const ctx = (o: Partial<Parameters<typeof teamsReactions>[1]> = {}) =>
  ({ ownerId: "aad-own", ownerName: "Scen", reactionsFor: recorder().reactionsFor, sentText: () => undefined, ...o });

test("maps Microsoft's documented reaction IDs (and skin tones) to the core vocabulary; others are undefined", () => {
  for (const [id, name] of [
    ["like", "thumbs_up"], ["yes", "thumbs_up"], ["yes-tone3", "thumbs_up"], ["heart", "heart"],
    ["no", "thumbs_down"], ["no-tone5", "thumbs_down"], ["seedling", "seedling"],
    ["2705_whiteheavycheckmark", "check"], ["23f0_alarmclock", "alarm"], ["lipssealed", "shush"],
  ] as const) expect(teamsReactionEmoji(id)).toBe(name);
  for (const t of ["laugh", "cwl", "tmi", "cactuslove", "2714_heavycheckmark", "1f440_eyes", "1f9e0_brain", "launch", "ffffff_bogus", "brain", "thumbs_up", ""]) {
    expect(teamsReactionEmoji(t)).toBeUndefined();
  }
  // Every outbound ID reads back as the name it came from (receipts), and every chime-in name has one.
  for (const k of Object.keys(REACTION_EMOJI) as (keyof typeof REACTION_EMOJI)[]) expect(teamsReactionEmoji(TEAMS_REACTION[k])).toBe(k);
  expect(Object.keys(CHIME_EMOJI).every((k) => k in TEAMS_REACTION)).toBe(true);
  expect([TEAMS_REACTION.joy, TEAMS_REACTION.tada]).toEqual(["cwl", "1f389_partypopper"]);
});

test("a channel reaction becomes one event on the reacted message, with scope and ids", async () => {
  const sentText = vi.fn((id: string) => (id === "1712" ? "we ship Friday" : undefined));
  const [ev, ...rest] = teamsReactions(reaction({ reactionsAdded: [{ type: "like" }, { type: "yes-tone2" }, { type: "laugh" }] }), ctx({ sentText }));
  expect(rest).toEqual([]);
  expect(ev).toMatchObject({
    surface: "teams", conversationId: POST, scopeId: "19:abc@thread.tacv2", messageId: "1712",
    emoji: "thumbs_up", actor: { id: "29:alice", altId: "aad-alice", name: "Alice" }, botId: "28:bean",
  });
  expect(sentText).not.toHaveBeenCalled();
  expect(await ev!.target()).toEqual({ text: "we ship Friday", authorName: "Bean", authorIsBot: true });
  expect(await teamsReactions(reaction({ replyToId: "9" }), ctx({ sentText }))[0]!.target()).toBeUndefined();
  // A mirror (#1308) reads as Bean's reply, not its generated header quote.
  const mirror = teamsReactions(reaction(), ctx({ sentText: () => "> 📱 **You, on Discord**\n> hi\n\nHello back" }))[0]!;
  expect((await mirror.target())?.text).toBe("Hello back");
});

test("a DM reaction has no scope; the owner's missing name falls back to ownerName", () => {
  const [ev] = teamsReactions(reaction({ from: { id: "29:own", aadObjectId: "aad-own" }, conversation: { id: "a:1", conversationType: "personal" } }), ctx());
  expect(ev).toMatchObject({ conversationId: "a:1", actor: { id: "29:own", name: "Scen" } });
  expect(ev!.scopeId).toBeUndefined();
  expect(teamsReactions(reaction({ from: { id: "29:x" } }), ctx())[0]!.actor.name).toBe("someone");
});

test("Bean's own receipts, bots, no reacted id, removals-only and unknown types make no event", () => {
  for (const a of [
    reaction({ from: { id: "28:bean" } }),
    reaction({ from: { id: "28:other", role: "bot" } }),
    reaction({ replyToId: undefined }),
    reaction({ reactionsAdded: undefined }),
    reaction({ reactionsAdded: [{ type: "1f440_eyes" }] }),
  ]) expect(teamsReactions(a, ctx())).toEqual([]);
});

test("the receipt reacts with the Teams type on the reacted message at the ingress service URL", async () => {
  const r = recorder();
  await teamsReactions(reaction({ reactionsAdded: [{ type: "23f0_alarmclock" }] }), ctx({ reactionsFor: r.reactionsFor }))[0]!.react!("alarm");
  expect(r.calls).toEqual([{ serviceUrl: "https://smba.trafficmanager.net/amer/", args: [POST, "1712", "23f0_alarmclock"] }]);
  expect(teamsReactions(reaction({ serviceUrl: undefined }), ctx())[0]!.react).toBeUndefined();
});

test("emojiReactor never throws: a 403 and a hang both warn and resolve", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const target = { serviceUrl: "https://s/", conversationId: "c", activityId: "1" };
  await expect(emojiReactor(target, recorder(async () => { throw new Error("403 Forbidden"); }).reactionsFor)!("laugh")).resolves.toBeUndefined();
  vi.useFakeTimers();
  const done = emojiReactor(target, recorder(() => new Promise(() => {})).reactionsFor, 5000)!("like");
  await vi.advanceTimersByTimeAsync(5000);
  await expect(done).resolves.toBeUndefined();
  expect(warn.mock.calls).toEqual([["teams laugh reaction failed:", "403 Forbidden"], ["teams like reaction failed:", "timed out after 5000 ms"]]);
  expect(emojiReactor({ ...target, activityId: undefined }, recorder().reactionsFor)).toBeUndefined();
});

test("makeSentLog binds each kind in bean_messages and keeps a bounded text cache; failures only log", () => {
  const file = dbFile(mkdtempSync(join(tmpdir(), "bean-teams-react-")));
  const log = makeSentLog(file, 3);
  const out = { id: "o", transport: "teams" as const, body: "b", createdAt: "2026-01-01T00:00:00Z" };
  log.record("a1", outboxBeanMessage({ ...out, reminderId: "r1" }), "stretch");
  log.record("p1", outboxBeanMessage({ ...out, kind: "pulse", seed: { seedId: "s1", seedVersion: 2 } }), "check-in");
  log.record("c1", { kind: "chime-in" }, "fyi");
  log.record("x1", outboxBeanMessage(out), "untracked");
  log.record("m1", outboxBeanMessage({ ...out, mirror: true }), "mirrored");
  log.record(undefined, { kind: "reply" }, "no id");
  expect(lookupBeanMessage(file, "teams", "a1")).toEqual({ kind: "reminder", ref: "r1" });
  expect(lookupBeanMessage(file, "teams", "p1")).toEqual({ kind: "pulse", ref: "s1", version: 2 });
  expect(lookupBeanMessage(file, "teams", "c1")).toEqual({ kind: "chime-in" });
  expect(lookupBeanMessage(file, "teams", "x1")).toBeUndefined();
  expect(lookupBeanMessage(file, "teams", "m1")).toEqual({ kind: "reply" });
  expect([log.text("a1"), log.text("p1"), log.text("c1"), log.text("x1"), log.text("m1")]).toEqual([undefined, "check-in", "fyi", undefined, "mirrored"]);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(() => makeSentLog(join(file, "no", "such", "dir.db")).record("z", { kind: "reply" }, "t")).not.toThrow();
  expect(err).toHaveBeenCalled();
});
