import { isValidSessionId } from "../delegate-runs.js";

// Desk ingress: the desktop app sends a turn into a chatops conversation over the bot's Node IPC
// channel (see .memory/project-teams-bot.md → "Desk ingress"). Separate from
// parseChatopsActivity: these carry a request/ack pair and a history-changed ping.
// Privacy: text only ever goes app → bot. Nothing bot → app carries message text — an ack is a
// request id plus ok or a fixed refusal code, `saved` is a conversation id, and a sprout trigger
// (sprout-bridge.ts) is a sprout name, run/check and the asking conversation's id.

/** Why a bot refused a desk turn. A fixed set: the app maps each to its own UI line. */
export const DESK_REFUSALS = [
  "too-long", "not-eligible", "queue-full", "channel-busy", "cli-missing", "no-record", "post-failed", "bot-busy",
  "main-conversation",
] as const;
export type DeskRefusal = (typeof DESK_REFUSALS)[number];
/** Desk-continue's own refusals: no owner configured, the thread couldn't be opened, or this bot
 * can't take an agent session (live sessions off, or no way to record the move). */
export const DESK_CONTINUE_REFUSALS = ["no-owner", "thread-failed", "unsupported"] as const;
export type DeskContinueRefusal = (typeof DESK_CONTINUE_REFUSALS)[number];

export type DeskTurn = { type: "desk-turn"; requestId: string; conversationId: string; text: string };
/** App → bot: reopen the conversation's ended live session (Continue live). Only the
 * conversation id crosses — CLI, session id and project come from the bot's own records. */
export type DeskResume = { type: "desk-resume"; requestId: string; conversationId: string };
/** App → bot (#695): open a thread in a Discord channel and carry a desktop chat into it. Plain
 * chat carries `tail` (the recent turns, quoted as context; `count` = how many) and agent mode
 * carries the CLI session to move over. The owner is never named — it is the bot's config owner. */
/** `lastAsk` / `lastFinal` (#1189): the owner's last ask and the last finished reply, posted in the
 * thread as a visible excerpt (never fed to the CLI). Each at most `MAX_EXCERPT_FIELD`. */
export type DeskExcerpt = { lastAsk?: string; lastFinal?: string };
export type DeskContinueBody = DeskExcerpt & (
  | { mode: "chat"; channelId: string; title: string; tail: string; count: number }
  | { mode: "agent"; channelId: string; title: string; sessionId: string });
export type DeskContinue = { type: "desk-continue"; requestId: string } & DeskContinueBody;
/** A plain chat's context for a linked thread (#1579): its latest summary and keyed turns, keys already
 * `desktop:`-prefixed by the host — the bot stores them under those keys, so the desk's own first save
 * appends nothing again. */
export type DeskSeed = { summary?: string; turns: { key: string; role: "user" | "assistant"; content: string }[] };
/** App → bot (#1579): link a plain desktop chat to a thread — open one under `channelId`, or (`threadId`
 * set) relink the thread an earlier try opened. `desktopId` = the chat's id; the owner is the bot's. */
export type DeskContinueLinkBody = DeskExcerpt & { desktopId: string; channelId: string; title: string; seed: DeskSeed; threadId?: string };
export type DeskContinueLink = { type: "desk-continue-link"; requestId: string } & DeskContinueLinkBody;
export type DeskAckResult = { ok: true } | { refused: DeskRefusal };
/** A desk-continue's answer: the thread it opened, or `partial` = the thread exists but a later step
 * (catalog, seed or first post) failed. */
export type DeskContinueResult =
  | { ok: true; threadId: string } | { partial: true; threadId: string } | { refused: DeskRefusal | DeskContinueRefusal };
export type DeskAck = { type: "desk-ack"; requestId: string } & (DeskAckResult | DeskContinueResult);
export type DeskSaved = { type: "saved"; conversationId: string };

/** Longest desk turn a bot runs; longer is refused `too-long` (same cap as a chat instruction). */
export const MAX_DESK_TEXT = 4000;
// Transport ceilings: past these a message is malformed, dropped without an ack.
const MAX_ID = 200;
const MAX_WIRE_TEXT = 64_000;
/** A continued thread's name (Discord's thread-name limit). */
export const MAX_CONTINUE_TITLE = 100;
/** The carried tail: host's CARRY_CHARS plus its summary and separator lines. */
export const MAX_CONTINUE_TAIL = 42_000;
const MAX_CONTINUE_COUNT = 200;
/** A link seed's ceilings (#1579): turns, and summary + turn text together (the carried tail's budget). */
export const MAX_SEED_TURNS = MAX_CONTINUE_COUNT;
export const MAX_SEED_CHARS = MAX_CONTINUE_TAIL;
const MAX_SEED_KEY = 1000;
/** One excerpt field's wire cap; the app trims to it, the bot trims further to its post budget. */
export const MAX_EXCERPT_FIELD = 4000;

const fields = (v: unknown, type: string): Record<string, unknown> | undefined => {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  return o.type === type ? o : undefined;
};
const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ID;

/** App → bot, validated in the bot. */
export function parseDeskTurn(v: unknown): DeskTurn | undefined {
  const o = fields(v, "desk-turn");
  if (!o || !id(o.requestId) || !id(o.conversationId)) return undefined;
  if (typeof o.text !== "string" || !o.text.trim() || o.text.length > MAX_WIRE_TEXT) return undefined;
  return { type: "desk-turn", requestId: o.requestId, conversationId: o.conversationId, text: o.text };
}

/** App → bot, validated in the bot. */
export function parseDeskResume(v: unknown): DeskResume | undefined {
  const o = fields(v, "desk-resume");
  return o && id(o.requestId) && id(o.conversationId)
    ? { type: "desk-resume", requestId: o.requestId, conversationId: o.conversationId } : undefined;
}

/** App → bot, validated in the bot. Over-cap or mixed (one mode's fields on the other) payloads
 * are dropped, never trimmed. */
export function parseDeskContinue(v: unknown): DeskContinue | undefined {
  const o = fields(v, "desk-continue");
  if (!o || !id(o.requestId) || !id(o.channelId)) return undefined;
  if (typeof o.title !== "string" || !o.title.trim() || o.title.length > MAX_CONTINUE_TITLE) return undefined;
  const excerpt: DeskExcerpt = {};
  for (const k of ["lastAsk", "lastFinal"] as const) {
    const t = o[k];
    if (t === undefined) continue;
    if (typeof t !== "string" || t.length > MAX_EXCERPT_FIELD) return undefined;
    if (t.trim()) excerpt[k] = t;
  }
  const base = { type: "desk-continue" as const, requestId: o.requestId, channelId: o.channelId, title: o.title.trim(), ...excerpt };
  if (o.mode === "chat" && o.sessionId === undefined) {
    if (typeof o.tail !== "string" || !o.tail.trim() || o.tail.length > MAX_CONTINUE_TAIL) return undefined;
    if (!Number.isInteger(o.count) || (o.count as number) < 1 || (o.count as number) > MAX_CONTINUE_COUNT) return undefined;
    return { ...base, mode: "chat", tail: o.tail, count: o.count as number };
  }
  if (o.mode === "agent" && o.tail === undefined && o.count === undefined && typeof o.sessionId === "string" && isValidSessionId(o.sessionId)) {
    return { ...base, mode: "agent", sessionId: o.sessionId };
  }
  return undefined;
}

/** App → bot, validated in the bot (#1579). Over-cap or malformed is dropped, never trimmed; every seed
 * key must carry the `desktop:` prefix, so a seed can't write any other row's key. */
export function parseDeskContinueLink(v: unknown): DeskContinueLink | undefined {
  const o = fields(v, "desk-continue-link");
  if (!o || !id(o.requestId) || !id(o.desktopId) || !id(o.channelId)) return undefined;
  if (o.threadId !== undefined && !id(o.threadId)) return undefined;
  if (typeof o.title !== "string" || !o.title.trim() || o.title.length > MAX_CONTINUE_TITLE) return undefined;
  const excerpt: DeskExcerpt = {};
  for (const k of ["lastAsk", "lastFinal"] as const) {
    const t = o[k];
    if (t === undefined) continue;
    if (typeof t !== "string" || t.length > MAX_EXCERPT_FIELD) return undefined;
    if (t.trim()) excerpt[k] = t;
  }
  const seed = o.seed as { summary?: unknown; turns?: unknown } | null;
  if (typeof seed !== "object" || seed === null || !Array.isArray(seed.turns) || seed.turns.length > MAX_SEED_TURNS) return undefined;
  if (seed.summary !== undefined && typeof seed.summary !== "string") return undefined;
  let chars = typeof seed.summary === "string" ? seed.summary.length : 0;
  const turns: DeskSeed["turns"] = [];
  for (const t of seed.turns as unknown[]) {
    const r = t as { key?: unknown; role?: unknown; content?: unknown } | null;
    if (!r || typeof r.key !== "string" || !r.key.startsWith("desktop:") || r.key.length > MAX_SEED_KEY) return undefined;
    if ((r.role !== "user" && r.role !== "assistant") || typeof r.content !== "string") return undefined;
    chars += r.content.length;
    turns.push({ key: r.key, role: r.role, content: r.content });
  }
  if (chars > MAX_SEED_CHARS) return undefined;
  return {
    type: "desk-continue-link", requestId: o.requestId, desktopId: o.desktopId, channelId: o.channelId, title: o.title.trim(),
    seed: { ...(typeof seed.summary === "string" && seed.summary.trim() ? { summary: seed.summary } : {}), turns },
    ...(o.threadId !== undefined ? { threadId: o.threadId as string } : {}), ...excerpt,
  };
}

/** Bot → app, validated in the app. Rebuilt from known fields, so nothing extra crosses. */
export function parseDeskAck(v: unknown): DeskAck | undefined {
  const o = fields(v, "desk-ack");
  if (!o || !id(o.requestId)) return undefined;
  const requestId = o.requestId;
  if (o.ok === true && o.refused === undefined && o.partial === undefined) {
    if (o.threadId === undefined) return { type: "desk-ack", requestId, ok: true };
    return id(o.threadId) ? { type: "desk-ack", requestId, ok: true, threadId: o.threadId } : undefined;
  }
  if (o.partial === true && o.ok === undefined && o.refused === undefined && id(o.threadId)) {
    return { type: "desk-ack", requestId, partial: true, threadId: o.threadId };
  }
  if (o.ok === undefined && o.partial === undefined && ([...DESK_REFUSALS, ...DESK_CONTINUE_REFUSALS] as readonly unknown[]).includes(o.refused)) {
    return { type: "desk-ack", requestId, refused: o.refused as DeskRefusal | DeskContinueRefusal };
  }
  return undefined;
}

/** Bot → app, validated in the app. */
export function parseDeskSaved(v: unknown): DeskSaved | undefined {
  const o = fields(v, "saved");
  return o && id(o.conversationId) ? { type: "saved", conversationId: o.conversationId } : undefined;
}

/** Why a bound thread mirror (#1578) didn't land: Discord said the thread is gone (10003) or the bot
 * can't reach it (50001) on the first try, or the outbox gave up. */
export const MIRROR_FAILURES = ["unknown-channel", "missing-access", "gave-up"] as const;
export type MirrorFailure = (typeof MIRROR_FAILURES)[number];
/** Bot → app (#1578): a bound mirror's outcome, ids only — never message text. */
export type MirrorStatus =
  | { type: "mirror-failed"; conversationId: string; generation: string; code: MirrorFailure }
  | { type: "mirror-ok"; conversationId: string; generation: string };

/** Bot → app, validated in the app. Rebuilt from known fields, so nothing extra crosses. */
export function parseMirrorStatus(v: unknown): MirrorStatus | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (!id(o.conversationId) || !id(o.generation)) return undefined;
  const base = { conversationId: o.conversationId, generation: o.generation };
  if (o.type === "mirror-ok") return { type: "mirror-ok", ...base };
  if (o.type === "mirror-failed" && (MIRROR_FAILURES as readonly unknown[]).includes(o.code)) {
    return { type: "mirror-failed", ...base, code: o.code as MirrorFailure };
  }
  return undefined;
}

// Same guard as parentActivitySink: no parent = standalone bot, a no-op; the callback form keeps
// a closed channel from surfacing as a process 'error' event that would kill the bot.
const toParent = (m: DeskAck | DeskSaved | MirrorStatus | BindingEnded): void => {
  if (process.send && process.connected) process.send(m, undefined, {}, () => {});
};

/** Answers a desk turn to the parent app. */
export const parentDeskAck = (requestId: string, r: DeskAckResult | DeskContinueResult): void => toParent({ type: "desk-ack", requestId, ...r });

/** `ConversationStore`'s `onChange` for a bot server: tells the app this history changed. */
export const parentSavedSink = (conversationId: string): void => toParent({ type: "saved", conversationId });

/** Tells the app how a bound thread mirror went (#1578). */
export const parentMirrorStatus = (m: MirrorStatus): void => toParent(m);

/** Bot → app (#1580): a `/new` in a bound thread ended its desktop binding (a `reset` tombstone). Ids
 * only — the host pings the chat holding `desktopId`, which reads the tombstone itself. */
export type BindingEnded = { type: "binding-ended"; conversationId: string; desktopId: string; generation: string };

/** Bot → app, validated in the app. Rebuilt from known fields, so nothing extra crosses. */
export function parseBindingEnded(v: unknown): BindingEnded | undefined {
  const o = fields(v, "binding-ended");
  return o && id(o.conversationId) && id(o.desktopId) && id(o.generation)
    ? { type: "binding-ended", conversationId: o.conversationId, desktopId: o.desktopId, generation: o.generation } : undefined;
}

/** Tells the app a `/new` ended a thread's desktop binding (#1580). */
export const parentBindingEnded = (e: Omit<BindingEnded, "type">): void => toParent({ type: "binding-ended", ...e });
