import { expect, test, vi } from "vitest";
import type { OutboxMessage } from "@bean/core";
import { ChannelType, MessageFlags } from "discord.js";
import { deliverOutboxDm, sinkMembers, sproutSinkRefusal } from "../src/outbox-dm.js";

const msg = (o: Partial<OutboxMessage> = {}): OutboxMessage =>
  ({ id: "m1", transport: "discord", body: "hi", createdAt: "2026-01-01T00:00:00Z", ...o });
const groups = { record: () => {} };
const okUser = (sent: string[]) => ({ send: async (t: string) => { sent.push(t); return { channelId: "dm1", id: `m${sent.length}` }; } });

test("DMs msg.userId when set, else the owner", async () => {
  const fetchUser = vi.fn(async () => okUser([]));
  expect(await deliverOutboxDm(msg({ userId: "u1" }), "hi", { ownerId: "own", fetchUser, groups })).toMatchObject({ channelId: "dm1" });
  await deliverOutboxDm(msg(), "hi", { ownerId: "own", fetchUser, groups });
  expect(fetchUser.mock.calls.map((c) => (c as unknown[])[0])).toEqual(["u1", "own"]);
});

test("a failed DM throws so the outbox drain can retry it", async () => {
  const fetchUser = async () => ({ send: async (): Promise<{ channelId: string; id: string }> => { throw new Error("Cannot send messages to this user"); } });
  await expect(deliverOutboxDm(msg({ userId: "u1" }), "hi", { ownerId: "own", fetchUser, groups })).rejects.toThrow("Cannot send messages");
});

test("a mirror DM is silent and ping-free on every chunk; a plain one is sent as is", async () => {
  const sent: unknown[] = [];
  const user = { send: async (m: unknown) => { sent.push(m); return { channelId: "dm1", id: `m${sent.length}` }; } };
  const long = `${"a".repeat(1990)}\n${"b".repeat(100)}`;
  await deliverOutboxDm(msg({ mirror: true }), long, { ownerId: "own", fetchUser: async () => user, groups });
  expect(sent).toHaveLength(2);
  for (const m of sent) expect(m).toMatchObject({ flags: MessageFlags.SuppressNotifications, allowedMentions: { parse: [] } });
  expect(sent.map((m) => (m as { content: string }).content).join("\n")).toBe(long);
  sent.length = 0;
  await deliverOutboxDm(msg(), "hi", { ownerId: "own", fetchUser: async () => user, groups });
  expect(sent).toEqual(["hi"]);
});

test("sprout sinks never DM the owner, a non-member or a DM channel (#1221); other messages pass", () => {
  const cfg = { ownerId: "own", memberIds: ["own", "mia"] };
  expect(sinkMembers(cfg)).toEqual(["mia"]); // the owner, even listed as a member, is never a recipient
  const sprout = (o: Partial<OutboxMessage>) => msg({ sproutSink: true, ...o });
  expect(sproutSinkRefusal(sprout({}), cfg)).toMatch(/no target/);
  expect(sproutSinkRefusal(sprout({ userId: "own" }), cfg)).toMatch(/owner or not a household member/);
  expect(sproutSinkRefusal(sprout({ userId: "stranger" }), cfg)).toMatch(/not a household member/);
  expect(sproutSinkRefusal(sprout({ channel: "dm1" }), cfg, ChannelType.DM)).toMatch(/is a DM/);
  expect(sproutSinkRefusal(sprout({ userId: "mia" }), cfg)).toBeUndefined();
  expect(sproutSinkRefusal(sprout({ channel: "c1" }), cfg, ChannelType.GuildText)).toBeUndefined();
  // propose_send, Pulse copies, dispatch and system notices carry no sproutSink.
  expect(sproutSinkRefusal(msg(), cfg)).toBeUndefined();
  expect(sproutSinkRefusal(msg({ channel: "dm1" }), cfg, ChannelType.DM)).toBeUndefined();
});
