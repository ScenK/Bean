import type { ChunkGroups, MirrorStatus, OutboxMessage } from "@bean/core";
import type { ChannelType } from "discord.js";
import { sendChunks } from "./chunk.js";
import { mirrorSend, type MirrorSend } from "./outbox-dm.js";

export interface OutboxChannel {
  type: ChannelType;
  send(message: string | MirrorSend): Promise<{ id: string }>;
}

/** What Discord's error code means for a bound mirror (#1578), else undefined. */
const UNREACHABLE: Record<number, "unknown-channel" | "missing-access"> = { 10003: "unknown-channel", 50001: "missing-access" };

/** Delivers an outbox message to `msg.channel`. A bound desk mirror (`bindingGeneration`, #1578) goes
 * only while that generation is the thread's active binding — else `stale`, dropped unsent — and reports
 * how it went to the host (`report`, ids only): `mirror-ok` on success, `mirror-failed` when Discord says
 * the thread is gone or unreachable on the first try (it still throws, so the drain retries). A `mirror`
 * message is sent silently on every chunk. `refusal` = why a sprout sink may not post here. */
export async function deliverOutboxChannel<C extends OutboxChannel>(
  msg: OutboxMessage & { channel: string },
  text: string,
  deps: {
    fetchChannel: (id: string) => Promise<C>;
    refusal: (type: ChannelType) => string | undefined;
    groups: Pick<ChunkGroups, "record">;
    activeGeneration: (conversationId: string) => string | undefined;
    report: (s: MirrorStatus) => void;
  },
): Promise<{ stale: true } | { refused: string } | { channel: C; sent: Array<{ id: string }> }> {
  const generation = msg.bindingGeneration;
  if (generation !== undefined && deps.activeGeneration(msg.channel) !== generation) return { stale: true };
  try {
    const channel = await deps.fetchChannel(msg.channel);
    const refused = deps.refusal(channel.type);
    if (refused) return { refused };
    const sent = await sendChunks(text, (chunk) => channel.send(msg.mirror ? mirrorSend(chunk) : chunk), deps.groups, msg.sprout);
    if (generation !== undefined) deps.report({ type: "mirror-ok", conversationId: msg.channel, generation });
    return { channel, sent };
  } catch (err) {
    const code = UNREACHABLE[(err as { code?: unknown } | null)?.code as number];
    if (generation !== undefined && !msg.attempts && code) {
      deps.report({ type: "mirror-failed", conversationId: msg.channel, generation, code });
    }
    throw err;
  }
}

/** A bound mirror the outbox gave up on (#1578): reported to the host as `gave-up`, and true — the
 * caller then skips the generic owner-DM notice. */
export function boundGiveUp(msg: OutboxMessage, report: (s: MirrorStatus) => void): boolean {
  if (msg.bindingGeneration === undefined) return false;
  if (msg.channel) report({ type: "mirror-failed", conversationId: msg.channel, generation: msg.bindingGeneration, code: "gave-up" });
  return true;
}
