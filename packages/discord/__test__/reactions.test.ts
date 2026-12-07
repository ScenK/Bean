import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { dbFile, lookupBeanMessage, outboxBeanMessage } from "@bean/core";
import { discordReaction, recordSent, type ReactedMessage } from "../src/reactions.js";

const full = (o: Partial<ReactedMessage> = {}): ReactedMessage => ({
  id: "m1", partial: false, content: "we ship Friday", author: { id: "mia", bot: false, displayName: "mia" },
  member: { displayName: "Mia" }, fetch: vi.fn(async () => full()), react: vi.fn(async () => undefined), ...o,
});
const partial = (fetched: () => Promise<ReactedMessage>): ReactedMessage =>
  full({ partial: true, content: null, author: null, member: null, fetch: vi.fn(fetched) });
const user = (o: Partial<{ id: string; bot: boolean | null; displayName: string | null }> = {}) =>
  ({ id: "own", bot: false, displayName: "Scen", ...o });
const ctx = (o: Partial<Parameters<typeof discordReaction>[2]> = {}) => ({
  botId: "bean", ownerId: "own", ownerName: "Scen",
  place: vi.fn(() => ({ conversationId: "t1", scopeId: "c1" })), ...o,
});
const react = (name: string | null, message: ReactedMessage = full(), id: string | null = null) => ({ emoji: { id, name }, message });

test("normalizes emoji to the core vocabulary: variation selectors, ♥️ as heart, skin tones", () => {
  expect(discordReaction(react("🌱"), user(), ctx())?.emoji).toBe("seedling");
  expect(discordReaction(react("♥️"), user(), ctx())?.emoji).toBe("heart");
  expect(discordReaction(react("♥"), user(), ctx())?.emoji).toBe("heart");
  expect(discordReaction(react("❤"), user(), ctx())?.emoji).toBe("heart");
  expect(discordReaction(react("❤️"), user(), ctx())?.emoji).toBe("heart");
  expect(discordReaction(react("👍🏽"), user(), ctx())?.emoji).toBe("thumbs_up");
});

test("Bean's own receipts, other bots, custom and unknown emoji stop before anything is read", () => {
  const message = full();
  const c = ctx();
  for (const [r, u] of [
    [react("🌱", message), user({ id: "bean" })], // Bean's 1 → 2 receipt coming back
    [react("🌱", message), user({ id: "b2", bot: true })],
    [react("seedling", message, "123"), user()], // a server's custom emoji named "seedling"
    [react("🧠", message), user()],
    [react("🍕", message), user()],
    [react(null, message), user()],
  ] as const) expect(discordReaction(r, u, c)).toBeUndefined();
  expect(c.place).not.toHaveBeenCalled();
  expect(message.fetch).not.toHaveBeenCalled();
});

test("builds the event without any fetch; a partial message is fetched only when core reads the target", async () => {
  const m = partial(async () => full({ author: { id: "own", bot: false, displayName: "scen" }, member: null }));
  const ev = discordReaction(react("🌱", m), user(), ctx())!;
  expect(ev).toMatchObject({ surface: "discord", conversationId: "t1", scopeId: "c1", messageId: "m1", emoji: "seedling", actor: { id: "own", name: "Scen" }, botId: "bean" });
  expect(m.fetch).not.toHaveBeenCalled();
  expect(await ev.target()).toEqual({ text: "we ship Friday", authorName: "scen", authorIsOwner: true });
  expect(m.fetch).toHaveBeenCalledTimes(1);
  // A cached message is read as is.
  const cached = full({ author: { id: "bean", bot: true, displayName: "Bean" }, member: null });
  expect(await discordReaction(react("👍", cached), user(), ctx())!.target()).toEqual({ text: "we ship Friday", authorName: "Bean", authorIsBot: true });
  expect(cached.fetch).not.toHaveBeenCalled();
  // A mirror (#1308) reads as Bean's reply, not its generated header quote.
  const mirror = full({ content: "> 🖥 **You, at the desk**\n> hi\n\nHello back", author: { id: "bean", bot: true, displayName: "Bean" }, member: null });
  expect((await discordReaction(react("🌱", mirror), user(), ctx())!.target())?.text).toBe("Hello back");
});

test("an unreadable partial (deleted, no access) is undefined, never a throw", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const ev = discordReaction(react("🌱", partial(async () => { throw new Error("Unknown Message"); })), user(), ctx())!;
  await expect(ev.target()).resolves.toBeUndefined();
  warn.mockRestore();
});

test("a DM place has no scope; an unresolvable place is dropped; a partial DM user gets a label, not a fetch", () => {
  const dm = discordReaction(react("✅"), user({ displayName: null, bot: null }), ctx({ place: () => ({ conversationId: "dm1" }) }))!;
  expect(dm).toMatchObject({ conversationId: "dm1", actor: { id: "own", name: "Scen" } });
  expect(dm.scopeId).toBeUndefined();
  expect(discordReaction(react("👍"), user({ id: "mia", displayName: null, bot: null }), ctx())!.actor.name).toBe("someone");
  expect(discordReaction(react("👍"), user(), ctx({ place: () => undefined }))).toBeUndefined();
});

test("the receipt reacts with the platform emoji for the semantic name", async () => {
  const m = full();
  await discordReaction(react("⏰", m), user(), ctx())!.react!("alarm");
  expect(m.react).toHaveBeenCalledWith("⏰");
});

test("recordSent binds every chunk to its kind (outbox reminder, Pulse Seed, sprout); untracked and failures only log", () => {
  const file = dbFile(mkdtempSync(join(tmpdir(), "bean-discord-react-")));
  const out = { id: "o", transport: "discord" as const, body: "b", createdAt: "2026-01-01T00:00:00Z" };
  recordSent(file, [{ id: "a1" }, { id: "a2" }], outboxBeanMessage({ ...out, reminderId: "r1" }));
  recordSent(file, [{ id: "p1" }], outboxBeanMessage({ ...out, kind: "pulse", seed: { seedId: "s1", seedVersion: 2 } }));
  recordSent(file, [{ id: "s1" }], outboxBeanMessage({ ...out, sprout: "Daily" }));
  recordSent(file, [{ id: "x1" }], outboxBeanMessage(out));
  recordSent(file, [{ id: "c1" }], { kind: "chime-in" });
  expect(lookupBeanMessage(file, "discord", "a2")).toEqual({ kind: "reminder", ref: "r1" });
  expect(lookupBeanMessage(file, "discord", "p1")).toEqual({ kind: "pulse", ref: "s1", version: 2 });
  expect(lookupBeanMessage(file, "discord", "s1")).toEqual({ kind: "sprout" });
  expect(lookupBeanMessage(file, "discord", "x1")).toBeUndefined();
  expect(lookupBeanMessage(file, "discord", "c1")).toEqual({ kind: "chime-in" });
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(() => recordSent(join(file, "no", "such", "dir.db"), [{ id: "z" }], { kind: "reply" })).not.toThrow();
  expect(err).toHaveBeenCalled();
  err.mockRestore();
});
