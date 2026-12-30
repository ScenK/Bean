// Node-free, part of `@bean/core/chat-transcript`: what a saved transcript's quotes, reactions, agent images and
// report names must look like to be kept, and the quotes a chat offers.
import { THREAD_TEXT_MAX } from "./chat-transcript.js";
import type { ChatItem, ChatQuote, ReactionName } from "./chat-transcript.js";
import { LIVE_AGENT_NAMES } from "./handoff.js";
import type { MindItem } from "./mind-store.js";

/** How much of the quoted message is kept (and shown to the model); the UI clamps it to two lines. */
export const CHAT_QUOTE_MAX = 2000;
const CUT = "…";

const capTo = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - CUT.length)}${CUT}` : text);
const capQuote = (text: string): string => capTo(text, CHAT_QUOTE_MAX);

const quoted = (id: string, from: ChatQuote["from"], text: string): ChatQuote | undefined =>
  (text.trim() ? { id, from, text: capQuote(text.trim()) } : undefined);

/** The quote a user/reply bubble, a Home post or a pulled DM line (#1307) offers, or undefined (other
 * items, a DM status row, a reply still streaming, no text). `selected` (#1865) stands in for the whole text. */
export function quoteOf(it: ChatItem, selected?: string): ChatQuote | undefined {
  const part = (whole: string): string => (selected?.trim() ? selected : whole);
  if (it.kind === "post") return quoted(it.id, "bean", part(it.text));
  if (it.kind === "dm") return it.role === "status" ? undefined : quoted(it.id, it.role === "user" ? "user" : it.role === "agent" ? it.agent ?? "bean" : "bean", part(it.text));
  if (it.kind !== "user" && it.kind !== "reply") return undefined;
  if (it.kind === "reply" && it.streaming) return undefined;
  return quoted(it.id, it.kind === "user" ? "user" : it.agent ?? "bean", part(it.display ?? it.text));
}

/** A Seed's quote (#1327): its text plus its evidence excerpt, the two together within CHAT_QUOTE_MAX. */
export function seedQuote(seed: Pick<MindItem, "text" | "excerpt">, excerpt = seed.excerpt): ChatQuote | undefined {
  const text = seed.text.trim();
  if (!text) return undefined;
  const capped = capQuote(text);
  const room = CHAT_QUOTE_MAX - capped.length;
  const ex = typeof excerpt === "string" && room > CUT.length ? capTo(excerpt.trim(), room) : "";
  return { id: "", from: "seed", text: capped, ...(ex ? { excerpt: ex } : {}) };
}

const FROMS = new Set<string>(["user", "bean", ...Object.keys(LIVE_AGENT_NAMES)]);

/** A saved quote kept only when well-formed (known author, non-empty text), its text re-capped. */
export function validQuote(q: unknown): ChatQuote | undefined {
  const o = q as Partial<ChatQuote> | null | undefined;
  if (typeof o !== "object" || o === null || typeof o.text !== "string" || !o.text.trim()) return undefined;
  if (o.from === "seed") return seedQuote({ text: o.text }, o.excerpt);
  if (!FROMS.has(o.from as string)) return undefined;
  return { id: typeof o.id === "string" && o.id.length <= 100 ? o.id : "", from: o.from as ChatQuote["from"], text: capQuote(o.text) };
}

const REACTION_NAMES: Record<ReactionName, true> = { thumbs_up: true, heart: true, thumbs_down: true, seedling: true, check: true, alarm: true };

/** Kept picks from a saved item: known names only, deduped; undefined when none. */
export function validReactions(raw: unknown): ReactionName[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ok = [...new Set(raw.filter((r): r is ReactionName => typeof r === "string" && Object.hasOwn(REACTION_NAMES, r)))];
  return ok.length ? ok : undefined;
}

type Reactable = Extract<ChatItem, { kind: "reply" | "post" | "dm" }>;
/** `it` with `r` picked (`on`) or taken back. */
export function withReaction<T extends Reactable>(it: T, r: ReactionName, on: boolean): T {
  const rest = (it.reactions ?? []).filter((x) => x !== r);
  const next = on ? [...rest, r] : rest;
  const { reactions: _r, ...base } = it;
  return (next.length ? { ...base, reactions: next } : base) as T;
}

/** 👍❤️👎: inert toggles, a second click takes the pick back. The rest are one-shot actions. */
export const FEEDBACK: readonly ReactionName[] = ["thumbs_up", "heart", "thumbs_down"];
export const isFeedback = (r: ReactionName): boolean => FEEDBACK.includes(r);

/** What a reaction on `it` reaches the core as: a Home post by its post key, Bean's reply by its
 * main-log turn key (`target`, set as the reply lands), Bean's DM reply by its log seq (#1309; the core
 * re-reads its text). Undefined = it takes no reactions (a live
 * agent's turn, a reply still streaming, an older reply saved before #1287). */
export function reactionRequest(it: ChatItem): { messageId: string; text: string } | undefined {
  if (it.kind === "post") return { messageId: `post:${it.postId}`, text: it.text.slice(0, THREAD_TEXT_MAX) };
  if (it.kind === "dm") return it.role === "bean" && it.gen === undefined ? { messageId: `main:${it.seq}`, text: it.text.slice(0, THREAD_TEXT_MAX) } : undefined;
  if (it.kind !== "reply" || !it.target || it.streaming || (it.agent && it.agent !== "bean")) return undefined;
  return { messageId: it.target, text: it.text.slice(0, THREAD_TEXT_MAX) };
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

/** Whether the core's answer means an action took (or already had, `replay`): its pill stays. */
export const actionTook = (out: unknown): boolean => {
  const o = out as { done?: unknown; ignored?: unknown } | null;
  return typeof o === "object" && o !== null && (o.done === true || o.ignored === "replay");
};

/** Saved `agentImages`, validated on restore: absolute paths only, at most 4 (the core's own cap). */
export function validAgentImages(v: unknown): { agentImages?: string[] } {
  if (!Array.isArray(v)) return {};
  const paths = v.filter((p): p is string => typeof p === "string" && p.startsWith("/") && p.length <= 4096 && !/\p{Cc}/u.test(p)).slice(0, 4);
  return paths.length ? { agentImages: paths } : {};
}

const REPORT_FILE_RE = / report \d{4}-\d{2}-\d{2} \d{2}-\d{2}\.md$/;
/** A sprout report's file name, as the shell's reportFileName builds it (#1715). */
export const isReportFile = (name: string): boolean => REPORT_FILE_RE.test(name);
