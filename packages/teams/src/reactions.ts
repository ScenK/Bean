import { mirrorReplyText, parseReactionEmoji, recordBeanMessage, type BeanMessage, type ChimeEmoji, type ReactionEmoji, type ReactionEvent } from "@bean/core";
import { refScope } from "./proactive.js";
import { emojiReactor, type ReactionsFor, type RefActivity } from "./teams-transport.js";

// Inbound reactions (#1285): a Teams `messageReaction` activity as core's ReactionEvents. Teams
// delivers one only for a message Bean sent (1:1 chats and channels), with no text — so the text
// of what Bean sent is kept here, in memory, for the excerpt a 👍 line or a 🌱 needs.

/** The Teams reaction ID for each semantic name Bean reacts with (receipts and chime-ins), per
 * Microsoft's Teams reactions reference. */
export const TEAMS_REACTION: Record<ReactionEmoji | ChimeEmoji, string> = {
  seedling: "seedling", check: "2705_whiteheavycheckmark", alarm: "23f0_alarmclock",
  shush: "lipssealed", thumbs_up: "like", heart: "heart", thumbs_down: "no",
  joy: "cwl", tada: "1f389_partypopper",
};

// Teams' plain-name IDs in the vocabulary (`yes` is the hand-gesture 👍 beside the `like` reaction).
const NAMED: Readonly<Record<string, ReactionEmoji>> = {
  like: "thumbs_up", yes: "thumbs_up", heart: "heart", no: "thumbs_down", seedling: "seedling", lipssealed: "shush",
};

/** An inbound reaction ID in the core vocabulary: a plain name (`seedling`, `lipssealed`) or the
 * `<hex codepoint>_<name>` form (`2705_whiteheavycheckmark`), with any skin tone (`yes-tone3`) ignored; else undefined. */
export function teamsReactionEmoji(type: string): ReactionEmoji | undefined {
  const id = type.replace(/-tone[1-5]$/, "");
  if (Object.hasOwn(NAMED, id)) return NAMED[id];
  const hex = /^([0-9a-f]{2,6})_/.exec(id)?.[1];
  if (!hex) return undefined;
  try {
    return parseReactionEmoji(String.fromCodePoint(parseInt(hex, 16)));
  } catch {
    return undefined; // not a code point
  }
}

/** What Bean sent on Teams: each activity id bound in `bean_messages` (metadata only), its text
 * kept in memory. shortcut: the text is lost on restart (a reaction on an older post then has no
 * excerpt, so 👍/🌱 skip it while ✅/⏰/🤫 still work); persist it only if that bites. */
export function makeSentLog(file: string, cap = 500): {
  /** Only logs on failure — throwing after delivery would make the outbox resend the post. */
  record: (id: string | undefined, msg: BeanMessage | undefined, text: string) => void;
  text: (id: string) => string | undefined;
} {
  const texts = new Map<string, string>();
  return {
    record(id, msg, text) {
      if (!id || !msg) return;
      texts.set(id, text);
      if (texts.size > cap) texts.delete(texts.keys().next().value!);
      try {
        recordBeanMessage(file, "teams", [id], msg);
      } catch (err) {
        console.error("bean: bean_messages record failed:", err instanceof Error ? err.message : String(err));
      }
    },
    text: (id) => texts.get(id),
  };
}

/** The `messageReaction` fields read here; `replyToId` is the reacted message. */
export interface ReactionActivity extends RefActivity {
  replyToId?: string;
  reactionsAdded?: { type: string }[];
}

/** One event per added reaction in the vocabulary. Removals are never read (they undo nothing);
 * Bean's own receipts and bots stop here, before core runs. */
export function teamsReactions(
  a: ReactionActivity,
  ctx: { ownerId?: string; ownerName?: string; reactionsFor: ReactionsFor; sentText: (id: string) => string | undefined },
): ReactionEvent[] {
  const messageId = a.replyToId;
  if (!messageId || a.from.role === "bot" || a.from.id === a.recipient.id) return [];
  const ref = { conversation: a.conversation, bot: a.recipient };
  const scopeId = refScope(ref);
  const react = emojiReactor({ serviceUrl: a.serviceUrl, conversationId: a.conversation.id, activityId: messageId }, ctx.reactionsFor);
  const isOwner = !!ctx.ownerId && (a.from.id === ctx.ownerId || a.from.aadObjectId === ctx.ownerId);
  const emojis = new Set((a.reactionsAdded ?? []).map((r) => teamsReactionEmoji(r.type)));
  return [...emojis].filter((e): e is ReactionEmoji => e !== undefined).map((emoji) => ({
    surface: "teams", conversationId: a.conversation.id, ...(scopeId ? { scopeId } : {}),
    messageId, emoji,
    actor: { id: a.from.id, ...(a.from.aadObjectId ? { altId: a.from.aadObjectId } : {}), name: a.from.name ?? (isOwner ? ctx.ownerName : undefined) ?? "someone" },
    botId: a.recipient.id,
    // Only Bean's own messages reach here, and only those it still remembers have text.
    target: async () => {
      const text = ctx.sentText(messageId);
      // A mirrored exchange (#1308) reacts on Bean's reply, not the generated header quote.
      return text === undefined ? undefined : { text: mirrorReplyText(text), authorName: "Bean", authorIsBot: true };
    },
    ...(react ? { react: (e: ReactionEmoji) => react(TEAMS_REACTION[e]) } : {}),
  }));
}
