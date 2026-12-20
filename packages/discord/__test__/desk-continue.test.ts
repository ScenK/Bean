import { ChannelType, MessagePayload, PermissionFlagsBits, ThreadAutoArchiveDuration, type MessageCreateOptions } from "discord.js";
import { expect, test } from "vitest";
import { DEFAULT_ALLOWED_MENTIONS, linkableThread, openContinueThread, ownerOnly, quietPost } from "../src/desk-continue.js";

const me = { id: "bot" };
const home = (type: ChannelType, perms: bigint[]) => {
  const created: object[] = [];
  return {
    created,
    channel: {
      type,
      permissionsFor: (u: { id: string }) => (u === me ? { has: (want: bigint[]) => want.every((p) => perms.includes(p)) } : null),
      threads: { create: async (o: object) => { created.push(o); return { id: "th1" }; } },
    },
  };
};
const both = [PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.SendMessagesInThreads];

test("opens a one-day public thread named by the title (cut to 100)", async () => {
  const h = home(ChannelType.GuildText, both);
  await expect(openContinueThread(h.channel, me, "t".repeat(150))).resolves.toEqual({ id: "th1" });
  expect(h.created).toEqual([{ name: "t".repeat(100), autoArchiveDuration: ThreadAutoArchiveDuration.OneDay }]);
});

test("no fallback: a non-text channel or a missing permission throws without creating anything", async () => {
  for (const h of [
    home(ChannelType.GuildText, [PermissionFlagsBits.CreatePublicThreads]),
    home(ChannelType.GuildText, [PermissionFlagsBits.SendMessagesInThreads]),
    home(ChannelType.GuildAnnouncement, both), home(ChannelType.DM, both),
  ]) {
    await expect(openContinueThread(h.channel, me, "x")).rejects.toThrow();
    expect(h.created).toEqual([]);
  }
  await expect(openContinueThread(null, me, "x")).rejects.toThrow();
  await expect(openContinueThread(home(ChannelType.GuildText, both).channel, null, "x")).rejects.toThrow();
});

test("the first post may ping the owner only, whatever the text holds", () => {
  expect(ownerOnly("u1", "<@u1> hi @everyone <@u2> <@&r1>"))
    .toEqual({ content: "<@u1> hi @everyone <@u2> <@&r1>", allowedMentions: { parse: [], users: ["u1"] } });
});

// What discord.js puts on the wire for a channel send from a Client built with the default: the
// reply/post/postResult/postStream text of `effectsFor` sets no allowedMentions of its own.
const wireMentions = (options: string | MessageCreateOptions) =>
  (MessagePayload.create({ client: { options: { allowedMentions: DEFAULT_ALLOWED_MENTIONS } } } as never, options)
    .resolveBody().body as { allowed_mentions?: unknown }).allowed_mentions;

test("by default no mention in Bean's text is parsed; only the replied-to author is pinged (#1297)", () => {
  for (const text of ["@everyone look", "@here look", "<@&r1> look", "<@u2> look"]) {
    expect(wireMentions(text)).toEqual({ parse: [], replied_user: true });
    expect(wireMentions({ content: text })).toEqual({ parse: [], replied_user: true });
  }
  // An explicit per-message setting still wins over the client default.
  expect(wireMentions(ownerOnly("u1", "<@u1> @everyone"))).toEqual({ parse: [], users: ["u1"] });
});

test("the continue excerpt is sent with no mention parsed and no buzz (#1189)", async () => {
  const sent: object[] = [];
  await quietPost(async (o) => { sent.push(o); return { id: "m1" }; }, { record: () => {} })("> 🖥 **Scen**\n> ping <@u2>");
  expect(sent).toEqual([expect.objectContaining({ content: "> 🖥 **Scen**\n> ping <@u2>", allowedMentions: { parse: [] } })]);
  expect(sent[0]).toHaveProperty("flags");
});

// #1579: a relink verifies the thread an earlier try opened — never opens one.
test("linkableThread: a thread under the named channel where Bean may post, nothing else", () => {
  const thread = (over: object = {}) => ({
    isThread: () => true, parentId: "c1",
    permissionsFor: (u: { id: string }) => (u === me ? { has: (want: bigint[]) => want.every((p) => p === PermissionFlagsBits.SendMessagesInThreads) } : null),
    ...over,
  });
  const ok = thread();
  expect(linkableThread(ok, me, "c1")).toBe(ok);
  expect(() => linkableThread(null, me, "c1")).toThrow();
  expect(() => linkableThread(ok, null, "c1")).toThrow();
  expect(() => linkableThread(ok, me, "other")).toThrow("not a linkable thread");
  expect(() => linkableThread(thread({ isThread: () => false }), me, "c1")).toThrow("not a linkable thread");
  expect(() => linkableThread(thread({ permissionsFor: () => ({ has: () => false }) }), me, "c1")).toThrow("missing thread permissions");
});
