import type { NotifyOptions } from "@bean/core";
import type { MessageCreateOptions } from "discord.js";

/** The message a turn's notify quote may point at (#1296): the triggering message, only when the
 * turn answers in that same channel — after `startThread` the turn lives in a child thread, and a
 * reference to the parent channel's message would be cross-channel. */
export function sameChannelReplyTo(turnChannelId: string, message: { id: string; channelId: string }): string | undefined {
  return turnChannelId === message.channelId ? message.id : undefined;
}

/** Chunk size under a notify: room for the `<@id> ` prefix (a snowflake is at most 20 digits). */
export const NOTIFY_CHUNK_LIMIT = 2000 - 24;

/** Wraps a chunk send so a delegate notify (#1296) @mentions its requester and quote-replies
 * `quoteId` on the first chunk. Every chunk pins `allowedMentions` to that one user, so model or
 * delegate text can't ping `@everyone`, `@here`, a role or anyone else. */
export function notifySend<T>(
  send: (o: MessageCreateOptions) => Promise<T>, notify: NotifyOptions, quoteId: string | undefined,
): (chunk: string) => Promise<T> {
  const { mention } = notify;
  let first = true;
  return (chunk) => {
    const lead = first;
    first = false;
    return send({
      content: mention && lead ? `<@${mention.id}> ${chunk}` : chunk,
      allowedMentions: { parse: [], users: mention ? [mention.id] : [] },
      // Only the first chunk quotes; the rest follow it.
      ...(quoteId && lead ? { reply: { messageReference: quoteId, failIfNotExists: false } } : {}),
    });
  };
}
