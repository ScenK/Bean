import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isValidSessionId } from "../delegate-runs.js";
import { DEVICES, type DeviceKind } from "../chat-transcript.js";
import { isLiveCli, type LiveCli } from "../live-session.js";

// Desk ingress: the desktop app sends a turn into a chatops conversation over the bot's Node IPC
// channel (see .memory/project-teams-bot.md → "Desk ingress"). Separate from
// parseChatopsActivity: these carry a request/ack pair and a history-changed ping.
// Privacy: text only ever goes app → bot. Nothing bot → app carries message text — an ack is a
// request id plus ok or a fixed refusal code, `saved` is a conversation id, and a sprout trigger
// (sprout-bridge.ts) is a sprout name, run/check and the asking conversation's id.

/** Why a bot refused a desk turn. A fixed set: the app maps each to its own UI line. */
export const DESK_REFUSALS = [
  "too-long", "not-eligible", "queue-full", "channel-busy", "cli-missing", "no-record", "post-failed", "bot-busy",
  "main-conversation", "stale-generation", "no-session",
] as const;
export type DeskRefusal = (typeof DESK_REFUSALS)[number];
/** Desk-continue's own refusals: no owner configured, the thread couldn't be opened, or this bot
 * can't take an agent session (live sessions off, or no way to record the move). */
export const DESK_CONTINUE_REFUSALS = ["no-owner", "thread-failed", "unsupported"] as const;
export type DeskContinueRefusal = (typeof DESK_CONTINUE_REFUSALS)[number];

/** `generation` (#1589): a linked desk chat steering the session its thread's bot holds — only that binding's
 * generation, and only into a running session (`stale-generation` / `no-session`), never a Bean turn.
 * `device` = what it was typed on, for the echo's header; absent = not known. */
export type DeskTurn = { type: "desk-turn"; requestId: string; conversationId: string; text: string; generation?: string; device?: DeviceKind };
/** App → bot: reopen the conversation's ended live session (Continue live). Only the
 * conversation id crosses — CLI, session id and project come from the bot's own records. */
export type DeskResume = { type: "desk-resume"; requestId: string; conversationId: string };
/** App → bot (#695): open a thread in a Discord channel and carry a desktop chat into it: `tail` (the
 * recent turns, quoted as context; `count` = how many). An older shell's plain Continue — this core links
 * instead (`desk-continue-link`), an agent chat too (#1587). The owner is never named — it is the bot's
 * config owner. */
/** `lastAsk` / `lastFinal` (#1189): the owner's last ask and the last finished reply, posted in the
 * thread as a visible excerpt (never fed to the CLI). Each at most `MAX_EXCERPT_FIELD`. */
export type DeskExcerpt = { lastAsk?: string; lastFinal?: string };
export type DeskContinueBody = DeskExcerpt & { mode: "chat"; channelId: string; title: string; tail: string; count: number };
export type DeskContinue = { type: "desk-continue"; requestId: string } & DeskContinueBody;
/** A plain chat's context for a linked thread (#1579): its latest summary and keyed turns, keys already
 * `desktop:`-prefixed by the host — the bot stores them under those keys, so the desk's own first save
 * appends nothing again. */
export type DeskSeed = { summary?: string; turns: { key: string; role: "user" | "assistant"; content: string }[] };
/** App → bot (#1579): link a desktop chat to a thread — open one under `channelId`, or (`threadId`
 * set) relink the thread an earlier try opened. `desktopId` = the chat's id; the owner is the bot's.
 * `threadAgent` (#1587): an agent chat's addressed CLI (+ its CLI `sessionId` once reported) — the thread is
 * catalogued as that session's; the session itself keeps running on the host. */
export type DeskContinueLinkBody = DeskExcerpt & {
  desktopId: string; channelId: string; title: string; seed: DeskSeed; threadId?: string; threadAgent?: LiveCli; sessionId?: string;
};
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
/** The carried tail, with its summary and separator lines. */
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
  if (o.generation !== undefined && !id(o.generation)) return undefined;
  return {
    type: "desk-turn", requestId: o.requestId, conversationId: o.conversationId, text: o.text,
    ...(o.generation !== undefined ? { generation: o.generation as string } : {}),
    ...(typeof o.device === "string" && Object.hasOwn(DEVICES, o.device) ? { device: o.device as DeviceKind } : {}),
  };
}

/** App → bot, validated in the bot. */
export function parseDeskResume(v: unknown): DeskResume | undefined {
  const o = fields(v, "desk-resume");
  return o && id(o.requestId) && id(o.conversationId)
    ? { type: "desk-resume", requestId: o.requestId, conversationId: o.conversationId } : undefined;
}

/** App → bot, validated in the bot. Over-cap or mixed (an agent mode's `sessionId`, gone since #1587)
 * payloads are dropped, never trimmed. */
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
  return undefined;
}

/** App → bot, validated in the bot (#1579). Over-cap or malformed is dropped, never trimmed; every seed
 * key must carry the `desktop:` prefix, so a seed can't write any other row's key. */
export function parseDeskContinueLink(v: unknown): DeskContinueLink | undefined {
  const o = fields(v, "desk-continue-link");
  if (!o || !id(o.requestId) || !id(o.desktopId) || !id(o.channelId)) return undefined;
  if (o.threadId !== undefined && !id(o.threadId)) return undefined;
  if (o.threadAgent !== undefined && !isLiveCli(o.threadAgent)) return undefined;
  if (o.sessionId !== undefined && (o.threadAgent === undefined || typeof o.sessionId !== "string" || !isValidSessionId(o.sessionId))) return undefined;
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
    ...(o.threadAgent !== undefined ? { threadAgent: o.threadAgent as LiveCli } : {}),
    ...(o.sessionId !== undefined ? { sessionId: o.sessionId as string } : {}),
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

// ── Hand-over (#1589): an adopted thread's bot-held session moves to the host. Ids only, both ways. ──
/** Host → bot: stop the thread's idle session, record it as the desk's and answer `release-ack`. */
export type ReleaseLive = { type: "release-live"; requestId: string; conversationId: string; generation: string };
/** Why the bot kept its session: a turn is running (`busy`), a resume is in flight (`resuming`), it has no
 * session of record there (`no-record`), or the thread isn't linked under that generation (`stale-generation`). */
export const RELEASE_REFUSALS = ["busy", "resuming", "no-record", "stale-generation"] as const;
export type ReleaseRefusal = (typeof RELEASE_REFUSALS)[number];
export type ReleaseAckResult = { ok: true } | { refused: ReleaseRefusal };
export type ReleaseAck = { type: "release-ack"; requestId: string } & ReleaseAckResult;

/** Host → bot, validated in the bot. */
export function parseReleaseLive(v: unknown): ReleaseLive | undefined {
  const o = fields(v, "release-live");
  return o && id(o.requestId) && id(o.conversationId) && id(o.generation)
    ? { type: "release-live", requestId: o.requestId, conversationId: o.conversationId, generation: o.generation } : undefined;
}

/** Bot → host, validated in the host. Rebuilt from known fields, so nothing extra crosses. */
export function parseReleaseAck(v: unknown): ReleaseAck | undefined {
  const o = fields(v, "release-ack");
  if (!o || !id(o.requestId)) return undefined;
  if (o.ok === true && o.refused === undefined) return { type: "release-ack", requestId: o.requestId, ok: true };
  if (o.ok === undefined && (RELEASE_REFUSALS as readonly unknown[]).includes(o.refused)) {
    return { type: "release-ack", requestId: o.requestId, refused: o.refused as ReleaseRefusal };
  }
  return undefined;
}

// Same guard as parentActivitySink: no parent = standalone bot, a no-op; the callback form keeps
// a closed channel from surfacing as a process 'error' event that would kill the bot.
const toParent = (m: DeskAck | DeskSaved | MirrorStatus | BindingEnded | ReleaseAck): void => {
  if (process.send && process.connected) process.send(m, undefined, {}, () => {});
};

/** Answers a hand-over (#1589) to the parent app. */
export const parentReleaseAck = (requestId: string, r: ReleaseAckResult): void => toParent({ type: "release-ack", requestId, ...r });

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

// ── Bound live sessions (#1585): Discord steers and stops a linked chat's host-held session. ──
// Host → bot: `bound-live` (the thread agent's state, ids only) and its answers (`bound-ack`).
// Bot → host: `bound-ready`, `bound-steer` (a log row's seq — the host reads the text from the DB —
// plus staged image paths) and `bound-stop`. No bot → host message carries message text.

/** A host-held thread agent's state: `running` = a turn is running or owed, `ended` = it's gone. */
export const BOUND_LIVE_STATES = ["running", "idle", "ended"] as const;
export type BoundLiveState = (typeof BOUND_LIVE_STATES)[number];
/** Host → bot: the session Discord steers in a linked thread changed (on every change, and for every
 * linked thread with one when the bot reports ready). `sessionId` = Bean's own id, never the CLI's. */
export type BoundLive = { type: "bound-live"; conversationId: string; generation: string; sessionId: string; state: BoundLiveState; cli: LiveCli };
/** Bot → host: the bot can route linked threads now — the host answers with a `bound-live` per thread agent. */
export type BoundReady = { type: "bound-ready" };
type BoundTarget = { conversationId: string; generation: string; sessionId: string };
/** Bot → host: the owner's line at `seq` in the thread's log goes to the thread agent. `images` = paths
 * the bot staged under `liveImagesDirFor(conversationId)` — the host checks they are. */
export type BoundSteerBody = BoundTarget & { seq: number; images?: string[] };
export type BoundSteer = { type: "bound-steer"; requestId: string } & BoundSteerBody;
export type BoundStop = { type: "bound-stop"; requestId: string } & BoundTarget;
/** Why the host refused a bound steer or stop. A fixed set: the bot words each itself. */
/** #1586 adds a bound start's own: `invalid-selection` (CLI off, model not offered, project not registered,
 * skill missing), `busy` (the chat can't open that session now) and `no-record` (nothing on the host to resume). */
export const BOUND_REFUSALS = ["no-session", "stopping", "queue-full", "stale-generation", "invalid-selection", "busy", "no-record"] as const;
export type BoundRefusal = (typeof BOUND_REFUSALS)[number];
export type BoundAckResult = { ok: true } | { refused: BoundRefusal };
export type BoundAck = { type: "bound-ack"; requestId: string } & BoundAckResult;

/** Bot → host (#1586): start or resume the linked chat's session on the host — the bot never spawns in a
 * bound conversation. `selection` = the card's picks (start only; the host re-validates every one). `seq` = the
 * owner's opening line, already in the thread's log (the host reads it there, like a steer). */
export type BoundSelection = { cli: LiveCli; model?: string; project?: string; skill?: string };
/** `sessionId` (resume only) = the CLI session a confirmed Continue live card names; absent = the one the host last ran there. */
export type BoundStartBody = { conversationId: string; generation: string; action: "start" | "resume"; selection?: BoundSelection; seq?: number; sessionId?: string };
export type BoundStart = { type: "bound-start"; requestId: string } & BoundStartBody;

/** One render event of a linked chat's host-held session (#1586), host → bot — text allowed in this direction.
 * Tool lines, file links and a plan step's output never cross. `started` also re-sends on the bot's ready. */
export type BoundRenderEvent =
  | { type: "started"; cli: LiveCli; project: string }
  | { type: "turn-start" }
  | { type: "text"; text: string }
  | { type: "turn"; result: string; images?: string[] }
  | { type: "ended"; reason: "stopped" | "ended" | "failed" };
/** `n` counts up per session (a repeat or an older one is dropped). */
export type BoundLiveEvent = { type: "bound-live-event"; conversationId: string; generation: string; sessionId: string; n: number; event: BoundRenderEvent };

/** Most images one steer stages (Discord allows 10 attachments). */
export const MAX_BOUND_IMAGES = 10;
const MAX_PATH = 4096;

/** Where a bot stages a conversation's live-session images: one directory per conversation under
 * `root` (default `<os.tmpdir()>/bean-live-images`). The host checks a bound steer's paths against it. */
export function liveImagesDirFor(conversationId: string, root?: string): string {
  return join(root ?? join(tmpdir(), "bean-live-images"), createHash("sha256").update(conversationId).digest("hex").slice(0, 16));
}

const target = (o: Record<string, unknown>): o is Record<string, unknown> & BoundTarget & { requestId: string } =>
  id(o.requestId) && id(o.conversationId) && id(o.generation) && id(o.sessionId);

/** Host → bot, validated in the bot. */
export function parseBoundLive(v: unknown): BoundLive | undefined {
  const o = fields(v, "bound-live");
  if (!o || !id(o.conversationId) || !id(o.generation) || !id(o.sessionId) || !isLiveCli(o.cli)) return undefined;
  if (!(BOUND_LIVE_STATES as readonly unknown[]).includes(o.state)) return undefined;
  return { type: "bound-live", conversationId: o.conversationId, generation: o.generation, sessionId: o.sessionId, state: o.state as BoundLiveState, cli: o.cli };
}

/** Bot → host, validated in the host. */
export function parseBoundReady(v: unknown): BoundReady | undefined {
  return fields(v, "bound-ready") ? { type: "bound-ready" } : undefined;
}

/** Bot → host, validated in the host. Rebuilt from known fields: no text crosses, only ids, a seq and paths. */
export function parseBoundSteer(v: unknown): BoundSteer | undefined {
  const o = fields(v, "bound-steer");
  if (!o || !target(o) || !Number.isSafeInteger(o.seq) || (o.seq as number) < 1) return undefined;
  if (o.images !== undefined) {
    if (!Array.isArray(o.images) || o.images.length === 0 || o.images.length > MAX_BOUND_IMAGES) return undefined;
    if (!o.images.every((p) => typeof p === "string" && isAbsolute(p) && p.length <= MAX_PATH)) return undefined;
  }
  return {
    type: "bound-steer", requestId: o.requestId, conversationId: o.conversationId, generation: o.generation, sessionId: o.sessionId,
    seq: o.seq as number, ...(o.images !== undefined ? { images: [...(o.images as string[])] } : {}),
  };
}

const MAX_NAME = 200;
const MAX_RENDER_TEXT = 64_000;
const optName = (v: unknown): boolean => v === undefined || (typeof v === "string" && v.length > 0 && v.length <= MAX_PATH);

/** Bot → host, validated in the host (#1586). Rebuilt from known fields: ids, a seq and the card's picks. */
export function parseBoundStart(v: unknown): BoundStart | undefined {
  const o = fields(v, "bound-start");
  if (!o || !id(o.requestId) || !id(o.conversationId) || !id(o.generation)) return undefined;
  if (o.action !== "start" && o.action !== "resume") return undefined;
  if (o.seq !== undefined && (!Number.isSafeInteger(o.seq) || (o.seq as number) < 1)) return undefined;
  let selection: BoundSelection | undefined;
  if (o.selection !== undefined) {
    const sel = o.selection as Record<string, unknown> | null;
    if (typeof sel !== "object" || sel === null || !isLiveCli(sel.cli) || !optName(sel.project)) return undefined;
    if (sel.model !== undefined && (typeof sel.model !== "string" || !sel.model || sel.model.length > MAX_NAME)) return undefined;
    if (sel.skill !== undefined && (typeof sel.skill !== "string" || !sel.skill || sel.skill.length > MAX_NAME)) return undefined;
    selection = {
      cli: sel.cli, ...(sel.model !== undefined ? { model: sel.model as string } : {}),
      ...(sel.project !== undefined ? { project: sel.project as string } : {}), ...(sel.skill !== undefined ? { skill: sel.skill as string } : {}),
    };
  }
  // A resume takes the binding and at most a card's session id: the host picks the session it last ran there otherwise.
  if (o.action === "resume" && (selection || o.seq !== undefined)) return undefined;
  if (o.sessionId !== undefined && (o.action !== "resume" || typeof o.sessionId !== "string" || !isValidSessionId(o.sessionId))) return undefined;
  return {
    type: "bound-start", requestId: o.requestId, conversationId: o.conversationId, generation: o.generation, action: o.action,
    ...(selection ? { selection } : {}), ...(o.seq !== undefined ? { seq: o.seq as number } : {}),
    ...(o.sessionId !== undefined ? { sessionId: o.sessionId as string } : {}),
  };
}

const renderEvent = (v: unknown): BoundRenderEvent | undefined => {
  const e = v as Record<string, unknown> | null;
  if (typeof e !== "object" || e === null) return undefined;
  const text = (t: unknown): t is string => typeof t === "string" && t.length <= MAX_RENDER_TEXT;
  switch (e.type) {
    case "started": return isLiveCli(e.cli) && typeof e.project === "string" && e.project.length <= MAX_PATH ? { type: "started", cli: e.cli, project: e.project } : undefined;
    case "turn-start": return { type: "turn-start" };
    case "text": return text(e.text) ? { type: "text", text: e.text } : undefined;
    case "turn": {
      if (!text(e.result)) return undefined;
      if (e.images === undefined) return { type: "turn", result: e.result };
      const ok = Array.isArray(e.images) && e.images.length <= MAX_BOUND_IMAGES && e.images.every((p) => typeof p === "string" && isAbsolute(p) && p.length <= MAX_PATH);
      return ok ? { type: "turn", result: e.result, images: [...(e.images as string[])] } : undefined;
    }
    case "ended": return e.reason === "stopped" || e.reason === "ended" || e.reason === "failed" ? { type: "ended", reason: e.reason } : undefined;
    default: return undefined;
  }
};

/** Host → bot, validated in the bot (#1586). */
export function parseBoundLiveEvent(v: unknown): BoundLiveEvent | undefined {
  const o = fields(v, "bound-live-event");
  if (!o || !id(o.conversationId) || !id(o.generation) || !id(o.sessionId) || !Number.isSafeInteger(o.n) || (o.n as number) < 1) return undefined;
  const event = renderEvent(o.event);
  return event && { type: "bound-live-event", conversationId: o.conversationId, generation: o.generation, sessionId: o.sessionId, n: o.n as number, event };
}

/** Bot → host, validated in the host. */
export function parseBoundStop(v: unknown): BoundStop | undefined {
  const o = fields(v, "bound-stop");
  return o && target(o)
    ? { type: "bound-stop", requestId: o.requestId, conversationId: o.conversationId, generation: o.generation, sessionId: o.sessionId } : undefined;
}

/** Host → bot, validated in the bot. */
export function parseBoundAck(v: unknown): BoundAck | undefined {
  const o = fields(v, "bound-ack");
  if (!o || !id(o.requestId)) return undefined;
  if (o.ok === true && o.refused === undefined) return { type: "bound-ack", requestId: o.requestId, ok: true };
  if (o.ok === undefined && (BOUND_REFUSALS as readonly unknown[]).includes(o.refused)) return { type: "bound-ack", requestId: o.requestId, refused: o.refused as BoundRefusal };
  return undefined;
}

/** Tells the app the bot routes linked threads now (Discord's `clientReady`). */
export const parentBoundReady = (): void => {
  if (process.send && process.connected) process.send({ type: "bound-ready" } satisfies BoundReady, undefined, {}, () => {});
};

/** A bound request's answer on the bot: the host's, or `unreachable` (no app, it went away, or no answer in time). */
export type BoundAnswer = BoundAckResult | { refused: "unreachable" };
/** The bot's side of bound steering: one request/answer per call over its IPC slot to the app. */
export interface HostBoundClient {
  steer(body: BoundSteerBody): Promise<BoundAnswer>;
  stop(body: BoundTarget): Promise<BoundAnswer>;
  /** #1586: start or resume the linked chat's session on the host. */
  start(body: BoundStartBody): Promise<BoundAnswer>;
}
/** The bot's IPC slot to the app (`process` in a real bot). */
export interface BoundPort {
  connected(): boolean;
  send(msg: BoundSteer | BoundStop | BoundStart, cb: (err: Error | null) => void): void;
  onMessage(cb: (raw: unknown) => void): void;
  onDisconnect(cb: () => void): void;
}
const processBoundPort: BoundPort = {
  connected: () => Boolean(process.send && process.connected),
  send: (m, cb) => { process.send?.(m, undefined, {}, cb); },
  onMessage: (cb) => { process.on("message", cb); },
  onDisconnect: (cb) => { process.on("disconnect", cb); },
};
/** How long a bound request waits for the host: a send to a CLI's stdin, never a turn. */
export const BOUND_ACK_TIMEOUT_MS = 15_000;

/** Bot side: bound steer/stop over the parent port. An ack settles only a request still waiting (a
 * duplicate or late one is ignored); no automatic resend — a lost ack may still have been acted on. */
export function parentBoundClient(port: BoundPort = processBoundPort, timeoutMs = BOUND_ACK_TIMEOUT_MS, newId: () => string = randomUUID): HostBoundClient {
  const pending = new Map<string, (a: BoundAnswer) => void>();
  port.onMessage((raw) => {
    const a = parseBoundAck(raw);
    if (!a) return;
    const { type: _type, requestId, ...result } = a;
    pending.get(requestId)?.(result);
  });
  port.onDisconnect(() => { for (const settle of [...pending.values()]) settle({ refused: "unreachable" }); });
  const ask = (msg: (requestId: string) => BoundSteer | BoundStop | BoundStart, wait = timeoutMs): Promise<BoundAnswer> => {
    if (!port.connected()) return Promise.resolve({ refused: "unreachable" });
    const requestId = newId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle({ refused: "unreachable" }), wait);
      const settle = (a: BoundAnswer): void => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer);
        resolve(a);
      };
      pending.set(requestId, settle);
      try {
        port.send(msg(requestId), (err) => { if (err) settle({ refused: "unreachable" }); });
      } catch {
        settle({ refused: "unreachable" });
      }
    });
  };
  return {
    steer: (body) => ask((requestId) => ({ type: "bound-steer", requestId, ...body })),
    stop: (body) => ask((requestId) => ({ type: "bound-stop", requestId, ...body })),
    // A start awaits the host's project check, not just a stdin write: twice the wait.
    start: (body) => ask((requestId) => ({ type: "bound-start", requestId, ...body }), timeoutMs * 2),
  };
}
