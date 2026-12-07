import type { ChunkGroups, OutboxMessage } from "@bean/core";
import { ChannelType, MessageFlags } from "discord.js";
import { sendChunks } from "./chunk.js";

/** A mirrored chunk (#1185): no notification buzz, no mention parsed. */
export type MirrorSend = { content: string; flags: MessageFlags.SuppressNotifications; allowedMentions: { parse: [] } };

export interface DmUser {
  send(message: string | MirrorSend): Promise<{ channelId: string; id: string }>;
}

/** Delivers a channel-less outbox message as a DM to `msg.userId ?? ownerId`. Returns the DM
 * channel id (the conversation id), the last message sent and every chunk's id. Throws on failure — the outbox drain retries, then sends the
 * owner one notice. */
export async function deliverOutboxDm(
  msg: OutboxMessage,
  text: string,
  deps: {
    ownerId: string;
    fetchUser: (id: string) => Promise<DmUser>;
    groups: Pick<ChunkGroups, "record">;
  },
): Promise<{ channelId: string; messageId?: string; messageIds: string[] }> {
  const user = await deps.fetchUser(msg.userId ?? deps.ownerId);
  // The DM channel id is only learned from a sent message — capture it rather than resolving it up front.
  const sent = await sendChunks(text, (chunk) => user.send(msg.mirror ? mirrorSend(chunk) : chunk), deps.groups, msg.sprout);
  const last = sent.at(-1);
  return { channelId: last?.channelId ?? "", ...(last ? { messageId: last.id } : {}), messageIds: sent.map((m) => m.id) };
}

export const mirrorSend = (content: string): MirrorSend =>
  ({ content, flags: MessageFlags.SuppressNotifications, allowedMentions: { parse: [] } });

/** Household members a sprout may DM: never the owner, even when listed in memberIds (#1221). */
export const sinkMembers = (cfg: { ownerId: string; memberIds: readonly string[] }): string[] =>
  cfg.memberIds.filter((id) => id !== cfg.ownerId);

/** Why a sprout chat-sink message (`sproutSink`) must not go out, or undefined (#1221): no target
 * (the retired DM-to-owner sink), the owner or a non-member as `userId`, or a DM channel. The drain
 * drops it with a log line — refused once, never retried. Other messages are never refused here. */
export function sproutSinkRefusal(
  msg: OutboxMessage, cfg: { ownerId: string; memberIds: readonly string[] }, channelType?: ChannelType,
): string | undefined {
  if (!msg.sproutSink) return undefined;
  if (msg.channel) return channelType === ChannelType.DM ? `channel ${msg.channel} is a DM` : undefined;
  if (!msg.userId) return "it has no target (the retired DM-to-owner sink)";
  return sinkMembers(cfg).includes(msg.userId) ? undefined : `user ${msg.userId} is the owner or not a household member`;
}
