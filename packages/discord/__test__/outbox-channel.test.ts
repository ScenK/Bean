import { expect, test } from "vitest";
import type { MirrorStatus, OutboxMessage } from "@bean/core";
import { ChannelType, MessageFlags } from "discord.js";
import { boundGiveUp, deliverOutboxChannel } from "../src/outbox-channel.js";

const msg = (o: Partial<OutboxMessage> = {}): OutboxMessage & { channel: string } =>
  ({ id: "m1", transport: "discord", channel: "th1", body: "hi", createdAt: "2026-01-01T00:00:00Z", ...o });

function setup(active: string | null = "g1", fail?: { code: number }) {
  const sent: unknown[] = [];
  const reports: MirrorStatus[] = [];
  const channel = {
    type: ChannelType.PublicThread,
    send: async (m: unknown) => {
      if (fail) throw Object.assign(new Error("Discord said no"), fail);
      sent.push(m);
      return { id: `m${sent.length}` };
    },
  };
  const deps = {
    fetchChannel: async () => channel, refusal: () => undefined, groups: { record: () => {} },
    activeGeneration: () => active ?? undefined, report: (s: MirrorStatus) => { reports.push(s); },
  };
  return { sent, reports, deps };
}

test("a bound mirror is silent and ping-free on every chunk, then reports `mirror-ok` (#1578)", async () => {
  const { sent, reports, deps } = setup();
  const long = `${"a".repeat(1990)}\n${"b".repeat(100)}`;
  const out = await deliverOutboxChannel(msg({ mirror: true, bindingGeneration: "g1" }), long, deps);
  expect("sent" in out && out.sent).toHaveLength(2);
  for (const m of sent) expect(m).toMatchObject({ flags: MessageFlags.SuppressNotifications, allowedMentions: { parse: [] } });
  expect(sent.map((m) => (m as { content: string }).content).join("\n")).toBe(long);
  expect(reports).toEqual([{ type: "mirror-ok", conversationId: "th1", generation: "g1" }]);
});

test("a plain channel message is sent as is and reports nothing", async () => {
  const { sent, reports, deps } = setup();
  await deliverOutboxChannel(msg(), "hi", deps);
  expect(sent).toEqual(["hi"]);
  expect(reports).toEqual([]);
});

test("a stale or unbound generation is dropped unsent and unreported", async () => {
  for (const active of ["g2", null]) {
    const { sent, reports, deps } = setup(active);
    expect(await deliverOutboxChannel(msg({ mirror: true, bindingGeneration: "g1" }), "hi", deps)).toEqual({ stale: true });
    expect(sent).toEqual([]);
    expect(reports).toEqual([]);
  }
});

test("10003 / 50001 on the first try reports `mirror-failed` with the generation and still throws for a retry; later tries don't re-report", async () => {
  for (const [code, name] of [[10003, "unknown-channel"], [50001, "missing-access"]] as const) {
    const { reports, deps } = setup("g1", { code });
    await expect(deliverOutboxChannel(msg({ mirror: true, bindingGeneration: "g1" }), "hi", deps)).rejects.toThrow("Discord said no");
    expect(reports).toEqual([{ type: "mirror-failed", conversationId: "th1", generation: "g1", code: name }]);
    await expect(deliverOutboxChannel(msg({ mirror: true, bindingGeneration: "g1", attempts: 1 }), "hi", deps)).rejects.toThrow();
    expect(reports).toHaveLength(1);
  }
  const other = setup("g1", { code: 50013 });
  await expect(deliverOutboxChannel(msg({ mirror: true, bindingGeneration: "g1" }), "hi", other.deps)).rejects.toThrow();
  expect(other.reports).toEqual([]);
});

test("a given-up bound mirror reports `gave-up` and skips the owner notice; any other message doesn't", () => {
  const reports: MirrorStatus[] = [];
  expect(boundGiveUp(msg({ bindingGeneration: "g1" }), (s) => reports.push(s))).toBe(true);
  expect(reports).toEqual([{ type: "mirror-failed", conversationId: "th1", generation: "g1", code: "gave-up" }]);
  expect(boundGiveUp(msg(), (s) => reports.push(s))).toBe(false);
  expect(reports).toHaveLength(1);
});
