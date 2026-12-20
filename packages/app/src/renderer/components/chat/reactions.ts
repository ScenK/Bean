import type { ChatItem, ReactionName } from "../../shared/chat-types.js";

// Desktop reactions (#1287): which emoji a Bean reply or Home post offers, what `chatReact` gets,
// and how the item keeps the owner's picks. Pure and node-free (tests without a DOM).

export const REACTION_GLYPH: Record<ReactionName, string> = {
  thumbs_up: "👍", heart: "❤️", thumbs_down: "👎", seedling: "🌱", check: "✅", alarm: "⏰",
};
export const REACTION_LABEL: Record<ReactionName, string> = {
  thumbs_up: "Thumbs up", heart: "Love it", thumbs_down: "Thumbs down",
  seedling: "Plant a Seed", check: "Mark the Seed done", alarm: "Snooze 1 h",
};
/** 👍❤️👎: inert toggles, a second click takes the pick back. The rest are one-shot actions. */
export const FEEDBACK: readonly ReactionName[] = ["thumbs_up", "heart", "thumbs_down"];
/** The host refuses a longer excerpt (core HOME_POST_MAX_CHARS, = chat-thread's TEXT_MAX). */
const TEXT_MAX = 20_000;
export const isFeedback = (r: ReactionName): boolean => FEEDBACK.includes(r);

/** Kept picks from a saved item: known names only, deduped; undefined when none. */
export function validReactions(raw: unknown): ReactionName[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ok = [...new Set(raw.filter((r): r is ReactionName => typeof r === "string" && Object.hasOwn(REACTION_GLYPH, r)))];
  return ok.length ? ok : undefined;
}

type Reactable = Extract<ChatItem, { kind: "reply" } | { kind: "post" } | { kind: "dm" }>;

/** What a reaction on `it` reaches the core as: a Home post by its post key, Bean's reply by its
 * main-log turn key (`target`, set as the reply lands), Bean's DM reply by its log seq (#1309; the core
 * re-reads its text). Undefined = it takes no reactions (a live
 * agent's turn, a reply still streaming, an older reply saved before #1287). */
export function reactionRequest(it: ChatItem): { messageId: string; text: string } | undefined {
  if (it.kind === "post") return { messageId: `post:${it.postId}`, text: it.text.slice(0, TEXT_MAX) };
  if (it.kind === "dm") return it.role === "bean" && it.gen === undefined ? { messageId: `main:${it.seq}`, text: it.text.slice(0, TEXT_MAX) } : undefined;
  if (it.kind !== "reply" || !it.target || it.streaming || (it.agent && it.agent !== "bean")) return undefined;
  return { messageId: it.target, text: it.text.slice(0, TEXT_MAX) };
}

/** The bar's emoji for `it`, in order: 👍❤️👎 except on a reminder post (the core takes no feedback
 * there), 🌱 off the record never, ✅ only on a check-in that showed exactly one Seed, ⏰ only on a
 * fired reminder's Home post (#1345). Empty = no bar. */
export function offeredReactions(it: ChatItem, incognito: boolean): ReactionName[] {
  if (!reactionRequest(it)) return [];
  const reminder = it.kind === "post" && it.postKind === "reminder";
  return [
    ...(reminder ? [] : FEEDBACK),
    ...(incognito ? [] : (["seedling"] as const)),
    ...(it.kind === "post" && it.postKind === "pulse" && it.seed ? (["check"] as const) : []),
    ...(reminder ? (["alarm"] as const) : []),
  ];
}

/** `it` with `r` picked (`on`) or taken back. */
export function withReaction<T extends Reactable>(it: T, r: ReactionName, on: boolean): T {
  const rest = (it.reactions ?? []).filter((x) => x !== r);
  const next = on ? [...rest, r] : rest;
  const { reactions: _r, ...base } = it;
  return (next.length ? { ...base, reactions: next } : base) as T;
}

/** Whether the core's answer means an action took (or already had, `replay`): its pill stays. */
export const actionTook = (out: unknown): boolean => {
  const o = out as { done?: unknown; ignored?: unknown } | null;
  return typeof o === "object" && o !== null && (o.done === true || o.ignored === "replay");
};
