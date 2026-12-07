/** Bean's own view of a Teams conversation reference — the schema `~/.bean/teams-conversations.json`
 * has always stored (core's `watch-io.ts` reads it directly: `bot.isTargeted`, `user.{id,aadObjectId}`,
 * `conversation.conversationType`). Structural on purpose: no SDK types leak past `server.ts`. */
export interface TeamsAccount {
  id: string;
  name?: string;
  aadObjectId?: string;
  role?: string;
  /** Set on a targeted message's recipient (a `/` pick). */
  isTargeted?: boolean;
}

export interface TeamsConversation {
  id: string;
  conversationType?: string;
  tenantId?: string;
  name?: string;
  isGroup?: boolean;
}

export interface TeamsConversationRef {
  bot?: TeamsAccount;
  user?: TeamsAccount;
  conversation?: TeamsConversation;
  serviceUrl?: string;
  channelId?: string;
  activityId?: string;
  locale?: string;
}

/** The inbound activity fields a ref is built from. */
export interface RefActivity {
  id?: string;
  from: TeamsAccount;
  recipient: TeamsAccount;
  conversation: TeamsConversation;
  serviceUrl?: string;
  channelId?: string;
  locale?: string;
}

/** The ref for an inbound activity, in the shape botbuilder's `getConversationReference` stored. */
export function refOf(a: RefActivity): TeamsConversationRef {
  return {
    activityId: a.id, user: a.from, bot: a.recipient, conversation: a.conversation,
    channelId: a.channelId, locale: a.locale, serviceUrl: a.serviceUrl,
  };
}

export interface OutboundActivity {
  type: "message" | "typing";
  text?: string;
  /** A quote reply's entity (MessageActivity.prependQuote) and a requester @mention (#1296). */
  entities?: (
    | { type: "quotedReply"; quotedReply: { messageId: string } }
    | { type: "mention"; mentioned: { id: string; name: string; role: "user" }; text: string }
  )[];
  attachments?: { contentType: string; content: unknown }[];
}

/** `POST`/`PUT /v3/conversations/{id}/activities` on one service URL. Rejects on an HTTP failure. */
export interface ConversationActivities {
  create(activity: OutboundActivity & Record<string, unknown>): Promise<{ id?: string }>;
  update(id: string, activity: OutboundActivity & Record<string, unknown>): Promise<unknown>;
}

/** The SDK seam: the activities client for one conversation on one regional service URL —
 * `app.api.clone({ serviceUrl }).conversations.activities(conversationId)` in production. Never
 * an app-wide default service URL: each stored ref carries its own region. */
export type ActivitiesFor = (serviceUrl: string, conversationId: string) => ConversationActivities;

function activitiesOf(ref: TeamsConversationRef, activitiesFor: ActivitiesFor): ConversationActivities {
  if (!ref.conversation?.id || !ref.serviceUrl) throw new Error("teams conversation reference has no conversation id or serviceUrl");
  return activitiesFor(ref.serviceUrl, ref.conversation.id);
}

/** Posts into the ref's conversation (bare channel id = new post, `;messageid=` = reply in that
 * post); resolves to the new activity id ("" when Teams returned none). */
export async function sendTo(ref: TeamsConversationRef, activitiesFor: ActivitiesFor, activity: OutboundActivity): Promise<string> {
  const res = await activitiesOf(ref, activitiesFor).create({ ...activity, from: ref.bot, conversation: ref.conversation });
  return res?.id ?? "";
}

/** Replaces activity `id` in the ref's conversation. */
export async function updateIn(ref: TeamsConversationRef, activitiesFor: ActivitiesFor, id: string, activity: OutboundActivity): Promise<void> {
  await activitiesOf(ref, activitiesFor).update(id, { ...activity, id, from: ref.bot, conversation: ref.conversation });
}

/** `PUT /v3/conversations/{id}/activities/{activityId}/reactions/{type}` on one service URL —
 * `app.api.clone({ serviceUrl }).reactions` in production. Rejects on an HTTP failure. */
export type ReactionsFor = (serviceUrl: string) => {
  add(conversationId: string, activityId: string, reactionType: string): Promise<unknown>;
};

export const BRAIN_REACTION = "1f9e0_brain";
const REACTION_TIMEOUT_MS = 5000;

/** Bean's own reaction of `reactionType` on one activity (the 1 → 2 receipts, emoji-only chime-ins,
 * the 🧠 capture receipt). The ids are captured now — callers fire it long after the turn. None
 * without an activity id or service URL. Cosmetic: one bounded try, no retry, and every failure
 * (403/404/timeout — bot reactions are preview) is logged, never thrown. */
export function emojiReactor(
  target: { serviceUrl?: string; conversationId: string; activityId?: string }, reactionsFor: ReactionsFor, timeoutMs = REACTION_TIMEOUT_MS,
): ((reactionType: string) => Promise<void>) | undefined {
  const { serviceUrl, conversationId, activityId } = target;
  if (!activityId || !serviceUrl) return undefined;
  return async (reactionType) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    try {
      await Promise.race([reactionsFor(serviceUrl).add(conversationId, activityId, reactionType), timeout]);
    } catch (error) {
      console.warn(`teams ${reactionType} reaction failed:`, error instanceof Error ? error.message : error);
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The 🧠 receipt core's ambient capture fires after it saves a household memory from this
 * message (`AmbientLine.react`). None on a targeted message (or see emojiReactor). */
export function brainReactor(a: RefActivity, reactionsFor: ReactionsFor, timeoutMs = REACTION_TIMEOUT_MS): (() => Promise<void>) | undefined {
  if (a.recipient.isTargeted === true) return undefined;
  const react = emojiReactor({ serviceUrl: a.serviceUrl, conversationId: a.conversation.id, activityId: a.id }, reactionsFor, timeoutMs);
  return react && (() => react(BRAIN_REACTION));
}
