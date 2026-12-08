import { bareEmoji, mirrorReplyText, parseReactionEmoji, REACTION_EMOJI, recordBeanMessage, type BeanMessage, type ReactionEvent } from "@bean/core";

// Inbound reactions (#1284): a discord.js `messageReactionAdd` as core's ReactionEvent. The cheap drops
// happen here, before any Discord API call: Bean's own receipts and other bots, custom emoji and
// anything outside the vocabulary. The reacted message (a partial after a restart) is fetched only
// when core asks for its text, which it does only once its own gates passed.

/** The parts of a discord.js Message / PartialMessage read here (a partial has no author or content). */
export interface ReactedMessage {
  id: string;
  partial: boolean;
  content: string | null;
  author: { id: string; bot: boolean; displayName: string } | null;
  member?: { displayName: string } | null;
  fetch(): Promise<ReactedMessage>;
  react(emoji: string): Promise<unknown>;
}

/** Where the reacted message lives: its conversation, plus the channel scope unless a DM. */
export interface ReactionPlace { conversationId: string; scopeId?: string }

export function discordReaction(
  reaction: { emoji: { id: string | null; name: string | null }; message: ReactedMessage },
  // A partial user (an uncached DM reactor after a restart) has no name or bot flag.
  user: { id: string; bot: boolean | null; displayName: string | null },
  ctx: { botId?: string; ownerId?: string; ownerName?: string; place: () => ReactionPlace | undefined },
): ReactionEvent | undefined {
  if (user.bot || user.id === ctx.botId) return undefined;
  if (reaction.emoji.id !== null) return undefined; // a server's custom emoji
  const name = reaction.emoji.name ?? "";
  // Discord's ♥️ (`:hearts:`) reads as ❤️ (#1284).
  const emoji = parseReactionEmoji(name) ?? (bareEmoji(name) === "♥" ? "heart" : undefined);
  if (!emoji) return undefined;
  const place = ctx.place();
  if (!place) return undefined;
  const message = reaction.message;
  return {
    surface: "discord", ...place, messageId: message.id, emoji,
    // Never fetched for a name: the label falls back rather than cost an API call before core's gates.
    actor: { id: user.id, name: user.displayName ?? (user.id === ctx.ownerId ? ctx.ownerName : undefined) ?? "someone" },
    ...(ctx.botId ? { botId: ctx.botId } : {}),
    target: async () => {
      try {
        const m = message.partial ? await message.fetch() : message;
        if (!m.author) return undefined;
        return {
          // A mirrored exchange (#1308) reacts on Bean's reply, not the generated header quote.
          text: mirrorReplyText(m.content ?? ""), authorName: m.member?.displayName ?? m.author.displayName,
          ...(m.author.id === ctx.ownerId ? { authorIsOwner: true } : {}), ...(m.author.bot ? { authorIsBot: true } : {}),
        };
      } catch (err) {
        // Deleted, or no access: unreadable, so the action is skipped.
        console.warn("bean: reacted message unreadable:", err instanceof Error ? err.message : String(err));
        return undefined;
      }
    },
    react: async (e) => { await message.react(REACTION_EMOJI[e]); },
  };
}

/** Binds a delivered post's message ids to what it is (#1284); `msg` undefined = untracked. Only
 * logs on failure — throwing after delivery would make the outbox resend the post. */
export function recordSent(file: string, sent: readonly { id: string }[], msg: BeanMessage | undefined): void {
  if (!msg) return;
  try {
    recordBeanMessage(file, "discord", sent.map((m) => m.id), msg);
  } catch (err) {
    console.error("bean: bean_messages record failed:", err instanceof Error ? err.message : String(err));
  }
}
