import type { ChatTurn } from "../converse.js";
import { OWNER_SUBJECT, speakerLabel } from "../memory/memory.js";
import { resolveMindItem, type PlantOutcome } from "../mind-store.js";
import { snoozeReminder, SNOOZE_DEFAULT_MS } from "../reminders.js";
import type { AmbientCapture } from "./ambient-capture.js";
import {
  claimReactionReceipt, lookupBeanMessage, releaseReactionReceipt,
  type BeanMessage, type MessageSurface, type ReceiptKey,
} from "./bean-messages.js";
import type { Chatter } from "./chatter.js";
import type { AppendOpts } from "./conversation.js";
import { atLeast, can, type Role, type Speaker } from "./roles.js";

// Inbound reactions (#1282): one policy for Discord, Teams and the desktop. A reaction only does
// something cheap and reversible, one emoji means one thing everywhere, and anything that doesn't
// apply — or comes from someone without the right — is ignored silently, before any fetch or model call.

export const REACTION_EMOJI = {
  brain: "🧠", seedling: "🌱", check: "✅", alarm: "⏰", shush: "🤫",
  thumbs_up: "👍", heart: "❤️", thumbs_down: "👎",
} as const;
export type ReactionEmoji = keyof typeof REACTION_EMOJI;

/** An emoji with variation selectors and skin tones stripped, for comparing. */
export const bareEmoji = (s: string): string => s.replace(/[︎️]|\p{Emoji_Modifier}/gu, "").trim();

/** A semantic name or the emoji itself (variation selectors and skin tones ignored); else undefined. */
export function parseReactionEmoji(raw: string): ReactionEmoji | undefined {
  if (Object.hasOwn(REACTION_EMOJI, raw)) return raw as ReactionEmoji;
  const t = bareEmoji(raw);
  return (Object.keys(REACTION_EMOJI) as ReactionEmoji[]).find((k) => bareEmoji(REACTION_EMOJI[k]) === t);
}

/** remember = 🧠, plant = 🌱 (a Seed), resolve = ✅ (a single-Seed Pulse post's Seed done),
 * snooze = ⏰ (a fired reminder, 1 h), hush = 🤫 (a chime-in's channel, 30 min), feedback = 👍❤️👎
 * (an inert line in the conversation's history). */
export type ReactionVerb = "remember" | "plant" | "resolve" | "snooze" | "hush" | "feedback";

const FEEDBACK_KINDS: ReadonlySet<BeanMessage["kind"]> = new Set(["reply", "sprout", "pulse"]);

/** What `emoji` means on `target` (undefined = not a recorded Bean message); undefined = nothing. */
export function reactionVerb(target: BeanMessage | undefined, emoji: ReactionEmoji): ReactionVerb | undefined {
  switch (emoji) {
    case "brain": return "remember";
    case "seedling": return "plant";
    case "check": return target?.kind === "pulse" && target.ref !== undefined && target.version !== undefined ? "resolve" : undefined;
    case "alarm": return target?.kind === "reminder" && target.ref !== undefined ? "snooze" : undefined;
    case "shush": return target?.kind === "chime-in" ? "hush" : undefined;
    case "thumbs_up": case "heart": case "thumbs_down": return target && FEEDBACK_KINDS.has(target.kind) ? "feedback" : undefined;
    default: { const never: never = emoji; return never; }
  }
}

export const HUSH_MS = 30 * 60_000;

/** The reacted message as the surface read it. Names are labels only. */
export interface ReactionTarget {
  text: string;
  authorName: string;
  authorIsOwner?: boolean;
  authorIsBot?: boolean;
}

export interface ReactionEvent {
  surface: MessageSurface;
  /** The history this message belongs to (`MAIN_CONVERSATION_ID` for Home and the owner's DMs). */
  conversationId: string;
  /** Channel scope (admins, chatty, `memory off`); absent = a DM or Home. */
  scopeId?: string;
  /** The channel's display name, for a 🧠 memory's source title. */
  title?: string;
  messageId: string;
  /** As the platform gave it: an emoji or a semantic name (the surface maps its own reaction types). */
  emoji: string;
  /** A removal: never undoes anything. */
  removed?: boolean;
  /** Identity is the platform ids only. */
  actor: { id: string; altId?: string; name: string; bot?: boolean };
  /** Bean's own id on this surface — its own receipts come back as reaction events. */
  botId?: string;
  /** The reacted message, read only once every gate passed (a Discord partial costs a fetch);
   * undefined = unreadable. */
  target: () => Promise<ReactionTarget | undefined>;
  /** Bean adds the same emoji (the 1 → 2 receipt). Best-effort. */
  react?: (emoji: ReactionEmoji) => Promise<void>;
}

export interface ReactionDeps {
  dbFile: string;
  /** The surface's roles (the desktop: always the owner). */
  roleOf: (s: Speaker) => Role;
  /** Absent = no 🧠 here. */
  remember?: AmbientCapture["remember"];
  /** Resolves "off" while the proactivity dial hides Seeds. Absent = no 🌱 here. */
  plantSeed?: (seed: { topicKey: string; text: string }) => Promise<PlantOutcome | "off">;
  /** Absent = no ⏰ here. */
  remindersFile?: string;
  /** Absent = no 🤫 here. */
  chatter?: Pick<Chatter, "get" | "setMutedUntil">;
  appendTurn: (conversationId: string, turn: ChatTurn, opts: AppendOpts) => unknown;
  now?: () => Date;
  onError?: (err: unknown) => void;
}

export type ReactionOutcome =
  | { verb: ReactionVerb; done: boolean }
  | { ignored: "removed" | "self" | "unknown" | "no-verb" | "forbidden" | "replay" };

function allowed(verb: ReactionVerb, role: Role, ev: ReactionEvent): boolean {
  switch (verb) {
    case "remember": return can(role, "memory");
    case "plant": case "resolve": return role === "owner";
    // The setter check is snoozeReminder's, under the reminders lock.
    case "snooze": return can(role, "reminders");
    // Open to anyone in the channel, like a typed `quiet`.
    case "hush": return ev.scopeId !== undefined;
    case "feedback": return ev.scopeId === undefined ? role === "owner" : atLeast(role, "member");
  }
}

const excerpt = (text: string, max: number): string => {
  const t = text.replace(/\s+/g, " ").replace(/"/g, "'").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/** Handles one inbound reaction. Never rejects; a failed action is reported to `onError` and its
 * receipt claim given back. */
export async function dispatchReaction(ev: ReactionEvent, deps: ReactionDeps): Promise<ReactionOutcome> {
  if (ev.removed) return { ignored: "removed" };
  if (ev.actor.bot || (ev.botId !== undefined && ev.actor.id === ev.botId)) return { ignored: "self" };
  const emoji = parseReactionEmoji(ev.emoji);
  if (!emoji) return { ignored: "unknown" };
  const msg = lookupBeanMessage(deps.dbFile, ev.surface, ev.messageId);
  const verb = reactionVerb(msg, emoji);
  if (!verb) return { ignored: "no-verb" };
  const role = deps.roleOf({ fromId: ev.actor.id, ...(ev.actor.altId ? { fromAltId: ev.actor.altId } : {}), ...(ev.scopeId ? { scopeId: ev.scopeId } : {}) });
  if (!allowed(verb, role, ev)) return { ignored: "forbidden" };
  const now = deps.now?.() ?? new Date();

  if (verb === "feedback") {
    // Inert by design: one framed user-role line, no score, no receipt; the turn key absorbs replays.
    try {
      const target = await ev.target();
      if (!target) return { verb, done: false };
      const line = `[reaction: ${REACTION_EMOJI[emoji]} from ${speakerLabel(ev.actor.name)} on "${excerpt(target.text, 120)}"]`;
      deps.appendTurn(ev.conversationId, { role: "user", content: line },
        { surface: ev.surface, turnKey: `reaction:${ev.surface}:${ev.messageId}:${ev.actor.id}:${emoji}` });
      return { verb, done: true };
    } catch (err) {
      deps.onError?.(err);
      return { verb, done: false };
    }
  }

  const key: ReceiptKey = { surface: ev.surface, messageId: ev.messageId, actorId: ev.actor.id, verb };
  if (!claimReactionReceipt(deps.dbFile, key, now)) return { ignored: "replay" };
  let done = false;
  try {
    done = await act(verb, ev, deps, role, msg, now);
  } catch (err) {
    deps.onError?.(err);
  }
  if (!done) {
    releaseReactionReceipt(deps.dbFile, key);
    return { verb, done };
  }
  await ev.react?.(emoji).catch(() => {});
  return { verb, done };
}

async function act(verb: Exclude<ReactionVerb, "feedback">, ev: ReactionEvent, deps: ReactionDeps, role: Role, msg: BeanMessage | undefined, now: Date): Promise<boolean> {
  switch (verb) {
    case "remember": {
      if (!deps.remember) return false;
      const target = await ev.target();
      if (!target) return false;
      // A DM save is private to whoever reacted (the owner as OWNER_SUBJECT); a channel's is shared.
      const ids = [ev.actor.id, ...(ev.actor.altId ? [ev.actor.altId] : [])];
      const subject = ev.scopeId !== undefined ? undefined
        : role === "owner" ? { id: OWNER_SUBJECT, dedupe: [OWNER_SUBJECT, ...ids] } : { id: ev.actor.id, dedupe: ids };
      const out = await deps.remember({
        conversationId: ev.conversationId, text: target.text,
        author: { name: target.authorName, ...(target.authorIsOwner ? { owner: true } : {}), ...(target.authorIsBot ? { bot: true } : {}) },
        ...(ev.scopeId !== undefined ? { scopeId: ev.scopeId } : {}), ...(ev.title ? { title: ev.title } : {}), ...(subject ? { subject } : {}),
      });
      return out === "saved";
    }
    case "plant": {
      if (!deps.plantSeed) return false;
      const target = await ev.target();
      if (!target?.text.trim()) return false;
      const topicKey = `reaction-${ev.surface}-${ev.messageId}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
      const text = `Keep an eye on what ${speakerLabel(target.authorName)} said: "${excerpt(target.text, 200)}" (🌱 on ${ev.surface})`;
      const out = await deps.plantSeed({ topicKey, text });
      return out !== "off" && !("full" in out);
    }
    case "resolve":
      // Only the Seed the post showed, at the version it showed.
      return msg?.ref !== undefined && msg.version !== undefined &&
        resolveMindItem(deps.dbFile, msg.ref, "done", undefined, now, msg.version) !== undefined;
    case "snooze": {
      if (!deps.remindersFile || msg?.ref === undefined) return false;
      const ids = [ev.actor.id, ...(ev.actor.altId ? [ev.actor.altId] : [])];
      return (await snoozeReminder(deps.remindersFile, msg.ref, SNOOZE_DEFAULT_MS, { ids, owner: role === "owner" }, now)).outcome === "snoozed";
    }
    case "hush": {
      if (!deps.chatter || ev.scopeId === undefined) return false;
      // Never shortens a longer mute already set.
      const until = Math.max(now.getTime() + HUSH_MS, deps.chatter.get(ev.scopeId).mutedUntil ?? 0);
      deps.chatter.setMutedUntil(ev.scopeId, until);
      return true;
    }
  }
}
