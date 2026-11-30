import type { ChunkGroups, OutboxMessage } from "@bean/core";
import { MessageFlags } from "discord.js";
import { sendChunks } from "./chunk.js";

/** A mirrored chunk (#1185): no notification buzz, no mention parsed. */
export type MirrorSend = { content: string; flags: MessageFlags.SuppressNotifications; allowedMentions: { parse: [] } };

export interface DmUser {
  send(message: string | MirrorSend): Promise<{ channelId: string; id: string }>;
}

/** Delivers a channel-less outbox message as a DM to `msg.userId ?? ownerId`. Returns the DM
 * channel id (the conversation id) and the last message sent. Throws on failure — the outbox drain retries, then sends the
 * owner one notice. */
export async function deliverOutboxDm(
  msg: OutboxMessage,
  text: string,
  deps: {
    ownerId: string;
    fetchUser: (id: string) => Promise<DmUser>;
    groups: Pick<ChunkGroups, "record">;
  },
): Promise<{ channelId: string; messageId?: string }> {
  const user = await deps.fetchUser(msg.userId ?? deps.ownerId);
  // The DM channel id is only learned from a sent message — capture it rather than resolving it up front.
  const sent = await sendChunks(text, (chunk) => user.send(msg.mirror ? mirrorSend(chunk) : chunk), deps.groups, msg.sprout);
  const last = sent.at(-1);
  return { channelId: last?.channelId ?? "", ...(last ? { messageId: last.id } : {}) };
}

export const mirrorSend = (content: string): MirrorSend =>
  ({ content, flags: MessageFlags.SuppressNotifications, allowedMentions: { parse: [] } });
