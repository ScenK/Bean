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
