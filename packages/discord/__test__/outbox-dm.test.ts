import { expect, test, vi } from "vitest";
import type { OutboxMessage } from "@bean/core";
import { MessageFlags } from "discord.js";
import { deliverOutboxDm } from "../src/outbox-dm.js";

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
