import type { BotEffects, CardAction, ConversationPlace, NotifyOptions } from "@bean/core";
import { MessageActivity } from "@microsoft/teams.api";
import { teamsText } from "./teams-text.js";
import { sendTo, updateIn, type ActivitiesFor, type OutboundActivity, type RefActivity, type TeamsConversationRef } from "./teams-transport.js";

// Teams channel conversation ids carry the thread: `19:...@thread.tacv2;messageid=<rootPost>`.
// Sending to the bare id (no `;messageid=`) creates a NEW post in the channel; the full id
// replies in that thread. Channel refs are stored under the bare id so a routine sink can
// name the channel itself and get a fresh post per digest.
export const bareChannelId = (id: string): string => id.split(";")[0] ?? id;

/** Best-effort deep link to one message (the away capture's link, #904), in the shape Teams' own
 * "Copy link" uses: a chat link needs `context={"contextType":"chat"}` or Teams looks for a channel
 * and fails to open it; a channel link names its root post (`parentMessageId`, itself for a root)
 * plus the tenant and team group ids when the activity carried them. */
export function messageLink(
  conversation: { id: string; conversationType?: string }, messageId: string,
  channelData?: { tenant?: { id?: string }; team?: { aadGroupId?: string } },
): string {
  const base = `https://teams.microsoft.com/l/message/${bareChannelId(conversation.id)}/${encodeURIComponent(messageId)}`;
  const parent = /;messageid=([^;]+)/.exec(conversation.id)?.[1];
  // A channel reply may arrive without `conversationType`; its `;messageid=` suffix still marks it.
  if (conversation.conversationType !== "channel" && !parent) return `${base}?context=${encodeURIComponent(JSON.stringify({ contextType: "chat" }))}`;
  const query = new URLSearchParams({
    ...(channelData?.tenant?.id ? { tenantId: channelData.tenant.id } : {}),
    ...(channelData?.team?.aadGroupId ? { groupId: channelData.team.aadGroupId } : {}),
    parentMessageId: parent ?? messageId,
  });
  return `${base}?${query}`;
}

/** The stored ref for a conversation id, retargeted to exactly that id: a channel resolves via
 * its bare id but sends to the id given (bare = new post, `;messageid=` = reply in that post).
 * Undefined = Bean has never seen the conversation. */
export function refFor(
  refs: Record<string, TeamsConversationRef>, id: string,
): TeamsConversationRef | undefined {
  const known = refs[id] ?? refs[bareChannelId(id)];
  return known?.conversation ? { ...known, conversation: { ...known.conversation, id } } : undefined;
}

/** A real 1:1 DM with Bean. A `/` pick in a group chat, meeting chat or channel also arrives as
 * `personal` (its own `a:` id), but targeted (`bot.isTargeted`, the activity's `recipient`) —
 * it's a shared conversation: no private recall/capture, no guest-DM gate, no "DM" row (#551).
 * Microsoft only targets messages in shared conversations, so a real DM is never targeted. */
export function isDirect(ref: TeamsConversationRef): boolean {
  return ref.conversation?.conversationType === "personal" && ref.bot?.isTargeted !== true;
}

/** Why a sprout chat-sink message (`sproutSink`) must not go out, or undefined (#1221): no
 * channel (the retired DM-to-owner sink) or a known 1:1 conversation — owner news goes through
 * feedBrain, and Teams has no member DMs. Dropped by the drain with a log line, never retried. */
export function sproutSinkRefusal(msg: { sproutSink?: true; channel?: string }, known: TeamsConversationRef | undefined): string | undefined {
  if (!msg.sproutSink) return undefined;
  if (!msg.channel) return "it has no target (the retired DM-to-owner sink)";
  return known && isDirect(known) ? `conversation ${msg.channel} is a DM` : undefined;
}

/** The conversation catalog's kind and title (display only). A channel conversation id carrying
 * `;messageid=` is one post's reply chain. */
export function placeOf(ref: TeamsConversationRef): ConversationPlace {
  const c = ref.conversation;
  if (isDirect(ref)) return { kind: "dm", title: "DM" };
  if (c?.conversationType === "channel" && c.id.includes(";")) return { kind: "post", title: c.name || "Teams post" };
  return { kind: "channel", title: c?.name || "Teams chat" };
}

/** `placeOf` for a captured fact's source title: an unnamed group chat gets a short id instead of
 * the generic "Teams chat"/"Teams post" alone, so two unnamed chats stay tellable apart. */
export function capturePlace(ref: TeamsConversationRef): ConversationPlace {
  const place = placeOf(ref);
  const id = ref.conversation?.id.replace(/^\d+:/, "").slice(0, 8);
  return ref.conversation?.name || !id ? place : { ...place, title: `${place.title} ${id}` };
}

/** Admin scope for a ref'd conversation: bare channel id for a channel, the chat's id for a group
 * chat, none for a personal chat (same rule as the server's `scopeOf(activity)`). A targeted
 * `personal` conversation is shared but unscoped: its `a:` id isn't the shared chat's, and the
 * payload shows no parent id (yet), so no admins or `chatty` settings apply there. */
export function refScope(ref: TeamsConversationRef): string | undefined {
  const c = ref.conversation;
  if (!c || c.conversationType === "personal") return undefined;
  return c.conversationType === "channel" ? bareChannelId(c.id) : c.id;
}

/** The triggering message to quote on Bean's turn reply (#1273), or undefined. Only a shared flat
 * chat (`groupChat`: group and meeting chats) needs the anchor — a channel threads replies already
 * and a DM has one asker. Never a card submit or a targeted `/` pick, and only a real (numeric,
 * non-zero) Teams message id, so no malformed `quotedReply` entity goes out. */
export function quoteMessageIdFor(a: RefActivity & { value?: unknown }): string | undefined {
  if (a.conversation.conversationType !== "groupChat" || a.recipient.isTargeted === true) return undefined;
  if ((a.value as { beanAction?: unknown } | undefined)?.beanAction) return undefined;
  return a.id && /^\d+$/.test(a.id) && !/^0+$/.test(a.id) ? a.id : undefined;
}

/** A card submit's CardAction. Teams merges every `Input.*` into the submit, so only these value
 * fields are copied (an unlisted field never reaches core); `direct` is the real-DM flag (#689). */
export function cardActionOf(a: RefActivity, value: Record<string, string | undefined>): CardAction {
  const ref = { conversation: a.conversation, bot: a.recipient };
  return {
    conversationId: a.conversation.id,
    fromId: a.from.id, // session owner for live-session steering (restricted by default)
    fromAltId: a.from.aadObjectId,
    scopeId: refScope(ref),
    fromName: a.from.name ?? "someone",
    place: placeOf(ref),
    direct: isDirect(ref),
    value: {
      beanAction: value.beanAction, proposalId: value.proposalId, projectPath: value.projectPath, runId: value.runId,
      cli: value.cli, model: value.model,
      skillName: value.skillName, steering: value.steering, instruction: value.instruction, destination: value.destination,
    },
  };
}

/** The `<at>` tag for a requester @mention (#1296). The SDK's `addMention` doesn't escape the
 * display name, and a name is user-controlled: `&`, `<`, `>` would otherwise inject markup. */
export const mentionTag = (name: string): string =>
  `<at>${name.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</at>`;

/** Every effect posted on `ref`'s own service URL via `activitiesFor` — for a live turn, a desk turn,
 * and whatever streams in after the triggering turn ends. Never the SDK's `ctx.send`/`ctx.reply`:
 * those auto-target the reply when the inbound message was targeted (a `/` pick), and Bean's replies
 * stay public. Every send rejects on an HTTP failure (the outbox retries on that). */
export function proactiveEffects(
  ref: TeamsConversationRef, activitiesFor: ActivitiesFor, quoteId?: string,
  /** Bean's answer was posted (`reply`/`post`): its activity id and plain text, for reactions (#1285). */
  onReply?: (id: string, text: string) => void,
): BotEffects {
  const send = (activity: OutboundActivity): Promise<string> => sendTo(ref, activitiesFor, activity);
  const update = (id: string, activity: OutboundActivity): Promise<void> => updateIn(ref, activitiesFor, id, activity);
  const card = (content: object): OutboundActivity => ({
    type: "message",
    attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content }],
  });
  const text = (t: string): OutboundActivity => ({ type: "message", text: teamsText(t) });
  // teamsText first, so its newline doubling never touches the `<quoted .../>` placeholder.
  const quoted = (t: string, quote: string | undefined): OutboundActivity => {
    if (!quote) return text(t);
    const m = new MessageActivity(teamsText(t)).prependQuote(quote);
    return { type: "message", text: m.text, entities: m.entities as OutboundActivity["entities"] };
  };
  // A delegate notify (#1296): quote `quote`, then @mention the requester. Text messages only —
  // never an Adaptive Card.
  const notified = (t: string, notify: NotifyOptions, quote: string | undefined): OutboundActivity => {
    const { mention } = notify;
    if (!mention) return quoted(t, quote);
    const at = mentionTag(mention.name);
    const out = quoted(`${at} ${t}`, quote);
    return { ...out, entities: [...(out.entities ?? []), { type: "mention", mentioned: { id: mention.id, name: mention.name, role: "user" }, text: at }] };
  };
  const sendText = async (t: string, activity: OutboundActivity): Promise<void> => { const id = await send(activity); onReply?.(id, t); };
  return {
    // Only the turn's own reply quotes its trigger (`quoteId`, see quoteMessageIdFor); core keeps the
    // plain text in history.
    reply: (t, notify) => sendText(t, notify ? notified(t, notify, notify.replyToId ?? quoteId) : quoted(t, quoteId)),
    // A run's result: quoted and @mentioned only under a notify (a shared chat's requester).
    postResult: (t, notify) => sendText(t, notify ? notified(t, notify, notify.replyToId) : text(t)),
    post: (t) => sendText(t, text(t)),
    postCard: (c) => send(card(c)),
    updateCard: (id, c) => update(id, card(c)),
    // Live-session streaming rides these (not postCard, which is adaptive-card-only on Teams):
    // real text messages. postStream returns the activity id so editStream can revise it.
    postStream: (t) => send(text(t)),
    editStream: (id, t) => update(id, text(t)),
    // Live-session turn indicator: fire-and-forget. The registry re-pings it.
    // No sendFile on purpose: Teams rejects large inline base64 activities, and hosting the
    // file (public route + auth tokens + rate limiting) isn't worth it — core's fallback
    // posts the saved file's path instead, and the user opens it locally.
    sendTyping: () => { send({ type: "typing" }).catch(() => {}); },
  };
}
