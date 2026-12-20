import type { ChunkGroups } from "@bean/core";
import { ChannelType, PermissionFlagsBits, ThreadAutoArchiveDuration, type MessageCreateOptions, type MessageMentionOptions } from "discord.js";
import { sendChunks } from "./chunk.js";
import { mirrorSend, type MirrorSend } from "./outbox-dm.js";

/** The slice of a fetched channel `openContinueThread` reads (a discord.js GuildText channel fits). */
export interface ThreadHome<T> {
  type: ChannelType;
  permissionsFor(user: { id: string }): { has(perms: bigint[]): boolean } | null;
  threads: { create(o: { name: string; autoArchiveDuration: ThreadAutoArchiveDuration }): Promise<T> };
}

/** Opens a desk-continue thread (#695). Unlike `/live-session` there is no channel fallback: any
 * channel that isn't a text channel where Bean may open public threads and post in them throws. */
export async function openContinueThread<T>(
  channel: ThreadHome<T> | { type: ChannelType } | null, me: { id: string } | null, title: string,
): Promise<T> {
  if (!channel || channel.type !== ChannelType.GuildText || !("threads" in channel) || !me) throw new Error("not a text channel");
  if (!channel.permissionsFor(me)?.has([PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.SendMessagesInThreads])) {
    throw new Error("missing thread permissions");
  }
  return channel.threads.create({ name: title.slice(0, 100), autoArchiveDuration: ThreadAutoArchiveDuration.OneDay });
}

/** The slice of a fetched channel `linkableThread` reads (a discord.js ThreadChannel fits). */
export interface LinkTarget {
  isThread(): boolean;
  parentId: string | null;
  permissionsFor(user: { id: string }): { has(perms: bigint[]): boolean } | null;
}

/** A relink's thread (#1579): it must be a thread under the channel the link names, where Bean may post. */
export function linkableThread<T extends LinkTarget>(channel: T | null, me: { id: string } | null, channelId: string): T {
  if (!channel || !channel.isThread() || channel.parentId !== channelId || !me) throw new Error("not a linkable thread");
  if (!channel.permissionsFor(me)?.has([PermissionFlagsBits.SendMessagesInThreads])) throw new Error("missing thread permissions");
  return channel;
}

/** The Client-wide default for every send that sets no `allowedMentions` of its own (#1297): text
 * Bean posts (model replies, delegate output, echoed user words) parses no `@everyone`, `@here`, role
 * or user mention. A reply still pings the author it answers, as before — that target is chosen by
 * code, not by the text. */
export const DEFAULT_ALLOWED_MENTIONS: MessageMentionOptions = { parse: [], repliedUser: true };

/** A post that can ping the owner and nobody else, whatever its text holds (`@everyone`, a role
 * or another user's mention). */
export const ownerOnly = (ownerId: string, content: string): MessageCreateOptions =>
  ({ content, allowedMentions: { parse: [], users: [ownerId] } });

/** The continue excerpt's send (#1189): quoted words of the owner's and the agent's, so nothing in
 * it may ping — no mention parsed, no notification buzz. */
export const quietPost = (send: (o: MirrorSend) => Promise<{ id: string }>, groups: Pick<ChunkGroups, "record">) =>
  async (text: string): Promise<void> => { await sendChunks(text, (chunk) => send(mirrorSend(chunk)), groups); };
