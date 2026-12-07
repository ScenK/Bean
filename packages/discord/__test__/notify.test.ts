import type { MessageCreateOptions } from "discord.js";
import { expect, test } from "vitest";
import { sendChunks } from "../src/chunk.js";
import { NOTIFY_CHUNK_LIMIT, notifySend, sameChannelReplyTo } from "../src/notify.js";

const groups = { record: () => {} };

async function sent(text: string, quoteId?: string): Promise<MessageCreateOptions[]> {
  const out: MessageCreateOptions[] = [];
  const send = async (o: MessageCreateOptions): Promise<{ id: string }> => { out.push(o); return { id: `m${out.length}` }; };
  await sendChunks(text, notifySend(send, { mention: { id: "42", name: "Ann" } }, quoteId), groups, undefined, NOTIFY_CHUNK_LIMIT);
  return out;
}

test("a notify mentions only its requester on every chunk, even when the text pings everyone (#1296)", async () => {
  const hostile = `@everyone @here <@&99> <@7> done\n${"x".repeat(1990)}\nmore @everyone`;
  const out = await sent(hostile, "m-1");
  expect(out.length).toBeGreaterThan(1);
  expect(out[0]?.content).toMatch(/^<@42> @everyone/);
  for (const o of out) {
    expect(o.allowedMentions).toEqual({ parse: [], users: ["42"] });
    expect(String(o.content).length).toBeLessThanOrEqual(2000);
  }
  expect(out.slice(1).every((o) => !String(o.content).startsWith("<@42>"))).toBe(true);
});

test("a notify quotes its request on the first chunk only, never failing on a deleted one", async () => {
  const out = await sent(`a\n${"y".repeat(1990)}`, "m-1");
  expect(out[0]?.reply).toEqual({ messageReference: "m-1", failIfNotExists: false });
  expect(out.slice(1).every((o) => o.reply === undefined)).toBe(true);
  expect((await sent("hi"))[0]?.reply).toBeUndefined();
});

test("the quote target is the triggering message only when the turn stays in its channel", () => {
  const message = { id: "m-1", channelId: "chan" };
  expect(sameChannelReplyTo("chan", message)).toBe("m-1");
  // startThread moved the turn into a new child thread: never quote across channels.
  expect(sameChannelReplyTo("thread-9", message)).toBeUndefined();
  // A turn inside an existing thread answers in that thread, so it quotes.
  expect(sameChannelReplyTo("thread-9", { id: "m-2", channelId: "thread-9" })).toBe("m-2");
});
