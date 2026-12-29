import type { LiveCli } from "@bean/core";
import type { SproutEvent } from "@bean/host";
import { sproutFailureAsk } from "@bean/core/prompt";
import { RUN_ONCE_UNKNOWN } from "@bean/core/sprout-trigger";
import { documentMarker } from "@bean/core/text-document";
import { hasPending, newId, type AgentCursor, type AgentId, type ChatItem, type ChatQuote, type LiveStamp, type PerLive, type ReactionName, type UserItem } from "../../shared/chat-types.js";
import { isReportFile } from "../../shared/report-file.js";
import { validQuote } from "./quote.js";
import { validReactions } from "./reactions.js";
import { validAgentImages, withImageLinks, withoutImageLinks } from "./agent-images.js";

// A desktop chat thread's saved form — pure and node-free, so it tests without a DOM. Every save and
// every restore passes through normalizeForSave: nothing transient (task ids, live session ids,
// streaming flags, image bytes) reaches bean.db, and nothing restored can act — pending cards come
// back "expired", running work "interrupted", memory and forget receipts without Undo. See
// .memory/project-desktop-chat-history.md.

export const THREAD_TEXT_MAX = 20_000;
// core main-cutover.ts keeps a copy (node-free bundle rule) — keep in step.
export const SPROUT_UNKNOWN = "Started — see the Dashboard for how it went";
export const THREAD_ITEMS_MAX = 500;
// Renderer copy of core's DESKTOP_CHAT_MAX_BYTES (node-free bundle rule) — keep in step.
export const THREAD_MAX_BYTES = 2 * 1024 * 1024;
export const IMAGE_PLACEHOLDER = "[image attached]";
const DOC_PLACEHOLDER_RE = /(?:^|\n)\[(?:PDF|File) attached: (.+)\]$/; // documentMarker, on its own last line
const TITLE_MAX = 60;
// Renderer copy of core's HOME_THREAD_ID (node-free bundle rule; chat-thread test keeps it in step).
export const HOME_THREAD_ID = "4b33a5fb-dfbf-241c-ba3c-4b234da5abbf";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cap = (s: string): string => (s.length > THREAD_TEXT_MAX ? `${s.slice(0, THREAD_TEXT_MAX)}…` : s);
// A live agent's display is its progress prose ending in the final answer: keep the end.
const capEnd = (s: string): string => (s.length > THREAD_TEXT_MAX ? `…${s.slice(-THREAD_TEXT_MAX)}` : s);
const withPlaceholder = (text: string, had: boolean): string => (had ? `${text}\n${IMAGE_PLACEHOLDER}` : text);
// An instant, not a wall time: ISO with an explicit zone, so it means the same moment in any zone.
const ISO_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
/** A saved `at` that is an ISO instant, or nothing — a bad one never reaches the divider rule. */
const validAt = (at: unknown): { at?: string } =>
  (typeof at === "string" && ISO_AT.test(at) && !Number.isNaN(Date.parse(at)) ? { at } : {});

/** A reply's reaction key (`desktop:<turn>:reply`, bounded like the host's id check) and kept picks
 * (#1287); anything malformed is dropped, never half-kept. */
const validReactionFields = (target: unknown, reactions: unknown): { target?: string; reactions?: ReactionName[] } => {
  const r = validReactions(reactions);
  return {
    ...(typeof target === "string" && target.length > 0 && target.length <= 200 ? { target } : {}),
    ...(r ? { reactions: r } : {}),
  };
};
const isLiveCli = (a: unknown): a is LiveCli => a === "claude" || a === "codex" || a === "opencode" || a === "agy";
const ITEM_ID_MAX = 200;
const isItemId = (x: unknown): x is string => typeof x === "string" && x.length <= ITEM_ID_MAX;
/** A live agent's reply's catch-up cursor (#1452): ids only, bounded; anything malformed is dropped. */
const validCursor = (agent: unknown, c: unknown): { cursor?: AgentCursor } => {
  const o = c as { session?: unknown; anchor?: unknown; seen?: unknown } | null | undefined;
  if (!isLiveCli(agent) || typeof o !== "object" || o === null) return {};
  if (o.anchor !== undefined && !isItemId(o.anchor)) return {};
  if (o.session !== undefined && !(typeof o.session === "string" && o.session.length > 0 && o.session.length <= ITEM_ID_MAX)) return {};
  if (o.seen !== undefined && !(Array.isArray(o.seen) && o.seen.length <= THREAD_ITEMS_MAX + THREAD_LIVE_SLACK && o.seen.every(isItemId))) return {};
  return { cursor: { ...(o.session !== undefined ? { session: o.session } : {}), ...(o.anchor !== undefined ? { anchor: o.anchor } : {}), ...(o.seen?.length ? { seen: [...(o.seen as string[])] } : {}) } };
};
const validSeed = (s: unknown): s is { seedId: string; seedVersion: number } => {
  const o = s as { seedId?: unknown; seedVersion?: unknown } | null | undefined;
  return typeof o === "object" && o !== null && typeof o.seedId === "string" && o.seedId.length > 0 && o.seedId.length <= 100
    && Number.isSafeInteger(o.seedVersion) && (o.seedVersion as number) > 0;
};

const isAgentId = (a: unknown): a is AgentId => a === "bean" || isLiveCli(a);
// A confirmed session stamp (#1452): `project` "" = Scratch.
const validStamp = (l: unknown): LiveStamp | undefined => {
  const o = l as { session?: unknown; project?: unknown } | null | undefined;
  return typeof o === "object" && o !== null && typeof o.session === "string" && o.session.length > 0 && o.session.length <= ITEM_ID_MAX
    && typeof o.project === "string" && o.project.length <= 4096 ? { session: o.session, project: o.project } : undefined;
};
/** Renderer bound on a message's recipients (#1510). */
export const MAX_TARGETS = 5;
/** A user row's addressing (#1510), written in its one canonical form: one recipient as `to`/`live` (a
 * Bean-only row carries neither), two or more as `targets`/`lives`. A bad legacy `to`/`live` is dropped
 * as before; malformed or inconsistent `targets`/`lives` (unknown or repeated agents, a stamp for an
 * agent it wasn't sent to) → undefined: the caller drops the row. */
function validRouting(it: UserItem): Pick<UserItem, "to" | "live" | "targets" | "lives"> | undefined {
  let targets: AgentId[];
  if (it.targets !== undefined) {
    const t = it.targets as unknown;
    if (!Array.isArray(t) || t.length === 0 || t.length > MAX_TARGETS || !t.every(isAgentId) || new Set(t).size !== t.length) return undefined;
    if (it.to !== undefined && !t.includes(it.to)) return undefined;
    targets = [...t];
  } else targets = isLiveCli(it.to) ? [it.to] : ["bean"];
  const lives: PerLive<LiveStamp> = {};
  if (it.lives !== undefined) {
    const o = it.lives as unknown;
    if (typeof o !== "object" || o === null || Array.isArray(o)) return undefined;
    for (const [cli, l] of Object.entries(o)) {
      const stamp = validStamp(l);
      if (!isLiveCli(cli) || !targets.includes(cli) || !stamp) return undefined;
      lives[cli] = stamp;
    }
  }
  const only = targets.length === 1 ? targets[0]! : undefined;
  if (only === undefined) return { targets, ...(Object.keys(lives).length ? { lives } : {}) };
  if (!isLiveCli(only)) return {}; // Bean: no `to` ("bean" is dropped, as ever), no session
  const live = lives[only] ?? (it.targets === undefined ? validStamp(it.live) : undefined);
  return { to: only, ...(live ? { live } : {}) };
}

// A pulled DM line's quote (#1307): owner lines only, validated like a typed one, never a jump target.
const dmQuote = (role: string, q: unknown): { quote?: ChatQuote } => {
  const v = role === "user" ? validQuote(q) : undefined;
  return v ? { quote: { ...v, id: "" } } : {};
};

function normalizeItem(it: ChatItem): ChatItem | undefined {
  switch (it.kind) {
    case "working":
      return undefined;
    case "user": {
      const routing = validRouting(it);
      if (!routing) return undefined; // malformed addressing: dropped, never half-kept
      const { images, pdf, quote } = it;
      const text = withPlaceholder(it.text, !!images?.length);
      const q = validQuote(quote);
      // Known fields only: transient `pending`/`beanQueued` (and anything unknown) never reach the save.
      return {
        kind: "user", id: it.id, ...validAt(it.at), ...(q ? { quote: q } : {}), text: cap(pdf ? `${text}\n${documentMarker(pdf.name)}` : text),
        ...(it.display !== undefined ? { display: cap(it.display) } : {}),
        ...(it.source !== undefined ? { source: it.source } : {}),
        ...(typeof it.marker === "string" && it.marker.length <= 100 ? { marker: it.marker } : {}),
        ...routing,
      };
    }
    case "reply": {
      const { images, agentImages, session: _s, tail: _t, stepCount: _sc, streaming, at, target, reactions, cursor, ...rest } = it;
      // An agent's images: their paths, plus their links appended after the caps (agent-image-links).
      // `it` is the in-memory form — its text is the agent's own (restoreItems takes saved links off).
      const paths = validAgentImages(agentImages).agentImages;
      return {
        ...rest, ...validAt(at), ...validReactionFields(target, reactions), ...(paths ? { agentImages: paths } : {}), ...validCursor(it.agent, cursor),
        text: withImageLinks(cap(withPlaceholder(it.text, !!images?.length && !paths)), paths),
        ...(it.display !== undefined ? { display: withImageLinks(capEnd(it.display), paths) } : {}),
        ...(streaming ? { footer: "— turn interrupted" } : {}),
      };
    }
    case "delegate": {
      // Images are saved as paths only — never `images` (data URLs); a restored card shows their links.
      const { taskId: _t, images: _i, agentImages, ...rest } = it;
      const state = it.state === "pending" ? "expired" : it.state === "starting" || it.state === "running" ? "interrupted" : it.state;
      return {
        ...rest, ...validAgentImages(agentImages), state, tail: [],
        ...(it.result !== undefined ? { result: cap(it.result) } : {}),
        ...(it.error !== undefined ? { error: cap(it.error) } : {}),
        ...(it.final !== undefined ? { final: cap(it.final) } : {}),
      };
    }
    case "note": {
      const { images: _i, ...rest } = it;
      return it.state === "pending" ? { ...rest, state: "expired" } : it.state === "saving" ? { ...rest, state: "unknown" } : rest;
    }
    case "todo":
      // Like a sprout card: one with a job id settles on restore; a tap never answered can't say. (A
      // "queued" card without one predates #923's report-back and stays as it was.)
      return it.state === "pending" ? { ...it, state: "expired" }
        : it.state === "sending" || (it.state === "running" && !it.jobId) ? { ...it, state: "done", result: SPROUT_UNKNOWN } : it;
    case "skill": // a save in flight when the chat closed may have landed (#1540)
      return it.state === "pending" ? { ...it, state: "expired" } : it.state === "saving" ? { ...it, state: "unknown" } : it;
    case "proposal":
    case "offer":
      return it.state === "pending" ? { ...it, state: "expired" } : it;
    case "plan": {
      // The host's grant died with the old mount: read-only now, and a plan that hadn't ended reads interrupted.
      if (!Array.isArray(it.plan?.steps) || (it.run !== undefined && !Array.isArray(it.run?.steps))) return undefined; // malformed: dropped, never half-drawn
      const { planId, error: _e, ...saved } = it;
      const rest = planId === undefined ? saved : { ...saved, ranAs: planId };
      if (it.state === "pending" || it.state === "starting") return { ...rest, state: "expired" };
      if (!it.run || ["done", "stopped", "failed"].includes(it.run.state)) return rest;
      const { active: _a, ...run } = it.run;
      // Nothing is on any more, as in core's interruptedProgress: a step that only waited for approval never started.
      const steps = run.steps.map((s) => (s.status === "running" ? { ...s, status: "interrupted" as const } : s.status === "waiting" ? { ...s, status: "pending" as const } : s));
      return { ...rest, run: { ...run, steps, state: "interrupted" } };
    }
    case "send": // main's pending proposal is gone after a reload; one in flight may have gone through (#1540)
    case "routine":
    case "coordination":
      return it.state === "pending" ? { ...it, state: "expired" } : it.state === "sending" ? { ...it, state: "unknown" } : it;
    case "sprout":
      // An admitted run keeps its job id and stays running: the restore settles it from main's record
      // (settleRestoredSprouts). Anything else running (a check, a start never answered) can't say.
      return it.state === "pending" ? { ...it, state: "expired" }
        : it.state === "sending" ? { ...it, state: "done", result: RUN_ONCE_UNKNOWN }
        : it.state === "running" && !it.jobId ? { ...it, state: "done", result: SPROUT_UNKNOWN } : it;
    case "status": {
      // The child is long gone; a restored turn has lost its images, so it offers no retry (nor a fan-out leg's: plain text after reload).
      const { exiting: _e, retry: _r, deliveryRetry: _d, link, ...rest } = it;
      // Only a linked row's Open survives a reload; Retry link / Check again ask a host that has forgotten.
      const open = link?.action === "open" && typeof link.conversationId === "string" ? { link: { action: "open" as const, conversationId: link.conversationId.slice(0, 200) } } : {};
      return { ...rest, text: cap(it.text), ...open };
    }
    case "memory":
      return { ...it, state: it.state === "undone" ? "undone" : "kept" };
    case "forgot": // only the receipt's text — never the deleted row's other fields
      return { kind: "forgot", id: it.id, text: cap(it.text), state: it.state === "restored" ? "restored" : "kept" };
    case "continued": // known fields only; a malformed pointer is dropped, never half-kept
      return it.surface === "discord" && typeof it.conversationId === "string" && it.conversationId && typeof it.title === "string"
        ? { kind: "continued", id: it.id, surface: "discord", conversationId: it.conversationId.slice(0, 200), title: it.title.slice(0, 100) }
        : undefined;
    case "task-link": // known fields only; never a pointer to Home itself
      return typeof it.threadId === "string" && UUID.test(it.threadId) && it.threadId.toLowerCase() !== HOME_THREAD_ID && typeof it.title === "string"
        ? { kind: "task-link", id: it.id, threadId: it.threadId, title: it.title.slice(0, 100) }
        : undefined;
    case "post": // known fields only, like `continued`: sprout output never brings extra keys back
      return typeof it.postId === "string" && typeof it.sprout === "string" && typeof it.at === "string" && typeof it.text === "string"
        ? {
          kind: "post", id: it.id, postId: it.postId.slice(0, 100), sprout: it.sprout.slice(0, 100), at: it.at.slice(0, 40), text: cap(it.text),
          ...(typeof it.batch === "string" ? { batch: it.batch.slice(0, 100) } : {}),
          // Kept in step with host chat.ts postShape: an unknown postKind is dropped, never half-kept.
          ...(it.postKind === "sprout" || it.postKind === "pulse" || it.postKind === "reminder" ? { postKind: it.postKind } : {}),
          ...(it.postKind === "pulse" && validSeed(it.seed) ? { seed: { seedId: it.seed.seedId, seedVersion: it.seed.seedVersion } } : {}),
          ...validReactionFields(undefined, it.reactions),
        }
        : undefined;
    case "summary":
      return typeof it.text === "string" && it.text ? { kind: "summary", id: it.id, text: cap(it.text) } : undefined;
    case "dm": // known fields only, like `post`: pulled DM text never brings extra keys back
      return Number.isSafeInteger(it.seq) && (it.via === "discord" || it.via === "teams") && typeof it.text === "string"
        && (it.role === "user" || it.role === "bean" || it.role === "agent" || it.role === "status")
        ? {
          kind: "dm", id: it.id, seq: it.seq, via: it.via, role: it.role, text: cap(it.text), ...validAt(it.at),
          ...(it.agent === "claude" || it.agent === "codex" || it.agent === "opencode" || it.agent === "agy" ? { agent: it.agent } : {}),
          ...dmQuote(it.role, it.quote),
          ...(typeof it.gen === "string" && it.gen ? { gen: it.gen } : {}),
          ...(it.role === "user" && typeof it.name === "string" && it.name ? { name: cap(it.name) } : {}),
          ...(typeof it.turnKey === "string" && it.turnKey ? { turnKey: it.turnKey } : {}),
          ...(it.role === "bean" && typeof it.gen !== "string" ? validReactionFields(undefined, it.reactions) : {}),
        }
        : undefined;
  }
}

/** The one fixed line atop a transcript the trim has dropped older items from (#976). A status row:
 * shown, saved, never model history. Shown as `trimNoticeText(<persona name>)` (#1001); the stored
 * text stays fixed, since it's how a notice is found again. */
export const trimNoticeText = (name: string): string => `Older messages aren't kept here — ${name} remembers what mattered.`;
export const TRIM_NOTICE = trimNoticeText("Bean");
const isTrimNotice = (it: ChatItem): boolean => it.kind === "status" && it.text === TRIM_NOTICE;

/** Drops the oldest items to at most `max` (and `maxBytes` as JSON) — never one `keep` holds, nor the
 * latest summary (#975), which stands for what was dropped. Once anything is dropped (now, or by an
 * earlier trim: `items` holds the notice), TRIM_NOTICE leads, counted in both bounds. `items` itself
 * when nothing can go, so a caller can tell "no change"; no byte limit = never serialized. */
function trimOldest(items: ChatItem[], max: number, keep: (it: ChatItem) => boolean, maxBytes = Infinity): ChatItem[] {
  const had = items.some(isTrimNotice);
  const all = items.filter((it) => !isTrimNotice(it));
  const s = all.findLastIndex((it) => it.kind === "summary");
  const droppable = all.flatMap((it, i) => (i === s || keep(it) ? [] : [i]));
  const view = (drop: number): ChatItem[] => {
    const gone = new Set(droppable.slice(0, drop));
    const body = all.filter((_, i) => !gone.has(i));
    return drop > 0 || had ? [{ kind: "status", id: "trim-notice", tone: "info", text: TRIM_NOTICE }, ...body] : body;
  };
  let drop = Math.min(droppable.length, all.length + (had ? 1 : 0) > max ? all.length + 1 - max : 0);
  const bytes = (xs: ChatItem[]): number => new TextEncoder().encode(JSON.stringify(xs)).length;
  // ponytail: re-encodes per drop of a tenth; fine at ≤500 items.
  while (maxBytes < Infinity && drop < droppable.length && bytes(view(drop)) > maxBytes) drop = Math.min(droppable.length, drop + Math.max(1, Math.floor((droppable.length - drop) / 10)));
  // Nothing dropped and the notice (if any) already one line on top: unchanged.
  const same = drop === 0 && (!had || (isTrimNotice(items[0]!) && all.length === items.length - 1));
  return same ? items : view(drop);
}

/** The transcript as it is saved: transient state dropped, actions made inert, each text capped, at
 * most THREAD_ITEMS_MAX items (oldest dropped) and under THREAD_MAX_BYTES as JSON. Only the latest
 * rolling summary is kept, and never trimmed away: cut past, it stays first after the notice,
 * standing for what was dropped (#975). Never mutates. */
export function normalizeForSave(items: readonly ChatItem[]): ChatItem[] {
  const all = items.flatMap((it) => normalizeItem(it) ?? []);
  const latest = all.findLastIndex((it) => it.kind === "summary");
  return trimOldest(all.filter((it, i) => it.kind !== "summary" || i === latest), THREAD_ITEMS_MAX, () => false, THREAD_MAX_BYTES);
}

/** How far past THREAD_ITEMS_MAX a live transcript grows before it's trimmed back, so a long-running
 * chat (Home never ends) trims now and then, not on every new item. */
export const THREAD_LIVE_SLACK = 50;
const UNSETTLED = new Set(["pending", "saving", "sending", "starting", "running", "queued", "undoing"]);
/** Still in motion: a card awaiting a tap or a run's end, a streaming reply, a turn in flight. */
const unsettled = (it: ChatItem): boolean => it.kind === "working" || (it.kind === "reply" && it.streaming === true)
  || (it.kind === "status" && it.exiting !== undefined) || ("state" in it && UNSETTLED.has(it.state));

/** The mounted transcript, bounded like the save (#976): past THREAD_ITEMS_MAX + THREAD_LIVE_SLACK
 * items, the oldest go down to THREAD_ITEMS_MAX — never an unsettled card, a post in `pending` (not
 * yet drained), a message an agent hasn't picked up yet (`pending` on a user row, #1452) or an item
 * `unacked` holds (Home's turns not yet on the main log; read only when trimming). The same array when under. */
export function boundLive(items: ChatItem[], pending: ReadonlySet<string>, unacked?: () => ReadonlySet<string>): ChatItem[] {
  if (items.length <= THREAD_ITEMS_MAX + THREAD_LIVE_SLACK) return items;
  const held = unacked?.() ?? new Set<string>();
  return trimOldest(items, THREAD_ITEMS_MAX, (it) => unsettled(it) || held.has(it.id)
    || (it.kind === "user" && hasPending(it)) || (it.kind === "post" && pending.has(it.postId)));
}

/** The conversation in a saved transcript: messages the owner sent and finished replies (Bean's or an
 * agent's; an interrupted one is a Stop, not a reply). A save that adds one moves the thread up the
 * sidebar; End/Stop rows, cards and status lines don't. */
export function conversationKeys(items: readonly ChatItem[]): Set<string> {
  return new Set(items.flatMap((it) =>
    it.kind === "user" && !["loopback", "ambient", "summary"].includes(it.source ?? "") ? [`u:${it.id}`]
    : it.kind === "reply" && (it.text || it.display) && it.footer !== "— turn interrupted" ? [`r:${it.id}`]
    : []));
}

const KINDS = new Set(["user", "reply", "working", "proposal", "delegate", "note", "skill", "offer", "plan", "todo", "sprout", "send", "routine", "coordination", "status", "memory", "forgot", "continued", "task-link", "post", "summary", "dm"]);

/** What one save carries of its note cards' images: well under a remote shell's 16 MiB frame, with the transcript. */
const LIVE_IMAGE_MAX = 8 * 1024 * 1024;
/** What the save makes inert or leaves out, as it is: a device that takes the chat over goes on from these. Without
 * step lines (never saved); `images` = a waiting note card's too; `untaken` = messages no agent has taken yet. */
export const liveItems = (items: readonly ChatItem[], images = false, untaken: ReadonlySet<string> = new Set()): ChatItem[] => {
  let room = images ? LIVE_IMAGE_MAX : 0;
  return items.flatMap((it): ChatItem[] => {
    if (it.kind === "user") return untaken.has(it.id) ? normalizeForSave([it]) : [];
    if (it.kind === "reply") return it.streaming ? [{ ...it, tail: [] }] : [];
    if (it.kind === "plan" && it.planId !== undefined) return [it];
    if (!("state" in it) || (it.state !== "pending" && it.state !== "starting" && !(it.kind === "delegate" && it.state === "running"))) return [];
    if (it.kind === "delegate") return [{ ...it, tail: [] }];
    const size = it.kind === "note" ? (it.images ?? []).reduce((n, u) => n + u.length, 0) : 0;
    if (size > room) return [{ ...it, images: undefined } as ChatItem];
    room -= size;
    return [it];
  });
};

/** The confirm cards `ids` name wait for an answer again: a chat that stays after all keeps them. */
export const reopenCards = (items: ChatItem[], ids: readonly string[]): ChatItem[] =>
  items.map((it) => (ids.includes(it.id) && "state" in it && it.state === "expired" ? { ...it, state: "pending" } as ChatItem : it));

/** A saved transcript back into the window: well-formed items only, normalized again, fresh ids (a
 * restored `item-3` would collide with this load's counter), and user turns stripped of `source` —
 * restored turns are context, never citable by memory extraction again. */
/** A reply's text/display without its saved image links (exactly one suffix, so an agent's own links stay):
 * in memory the text is the agent's own — the model's history and handoffs read it. */
function ownReplyText(it: ChatItem): ChatItem {
  if (it.kind !== "reply") return it;
  const paths = validAgentImages(it.agentImages).agentImages;
  if (!paths) return it;
  return { ...it, text: withoutImageLinks(it.text, paths), ...(it.display !== undefined ? { display: withoutImageLinks(it.display, paths) } : {}) };
}

export function restoreItems(saved: unknown, live: readonly unknown[] = []): ChatItem[] {
  if (!Array.isArray(saved)) return [];
  const isItem = (it: unknown): it is ChatItem => {
    const o = it as { kind?: unknown; id?: unknown } | null;
    return typeof o === "object" && o !== null && KINDS.has(o.kind as string) && typeof o.id === "string";
  };
  // `live` = the same items as another device just had them (liveItems).
  const lively = live.filter(isItem);
  const asIs = new Map(lively.map((it) => [it.id, it]));
  const rows = saved.filter(isItem);
  // A message no agent had taken is only there: back where it was sent.
  for (const [i, it] of lively.entries()) {
    if (it.kind !== "user" || rows.some((r) => r.id === it.id)) continue;
    const later = new Set(lively.slice(i + 1).map((x) => x.id));
    const at = rows.findIndex((r) => later.has(r.id));
    rows.splice(at < 0 ? rows.length : at, 0, it);
  }
  const kept = normalizeForSave(rows.map(ownReplyText)).map((it) => (asIs.get(it.id)?.kind === it.kind ? asIs.get(it.id)! : it));
  const ids = new Map(kept.map((it) => [it.id, newId()]));
  return kept.map((it): ChatItem => {
    // normalizeForSave appended the links again; in memory they render from `agentImages`. A cursor
    // follows its items' new ids (#1452); a trimmed anchor becomes "" (a recap on the next send).
    if (it.kind === "reply") {
      const c = it.cursor;
      const seen = c?.seen?.flatMap((id) => ids.get(id) ?? []);
      const cursor = c ? { ...(c.session ? { session: c.session } : {}), ...(c.anchor !== undefined ? { anchor: ids.get(c.anchor) ?? "" } : {}), ...(seen?.length ? { seen } : {}) } : undefined;
      return { ...ownReplyText(it), id: ids.get(it.id)!, ...(cursor ? { cursor } : {}) };
    }
    if (it.kind !== "user") return { ...it, id: ids.get(it.id)! };
    const { source: _s, ...rest } = it;
    // A quote follows its message's new id; one whose message is gone keeps only its snapshot.
    return { ...rest, id: ids.get(it.id)!, ...(it.quote ? { quote: { ...it.quote, id: ids.get(it.quote.id) ?? "" } } : {}) };
  });
}

/** A sprout report (#1715) has no file to drop: it points back to its run. */
export const pdfAskAgain = (name: string): string => `📄 ${name} isn't attached anymore — ${isReportFile(name)
  ? "open that run in its sprout's History and press Discuss again" : "drop it again"} to keep asking about it.`;

/** The document a restored chat last attached (its placeholder), so the chat can ask for it again —
 * unless that ask is already in the transcript (a re-restore of a chat that was saved since). */
export function restoredPdf(items: readonly ChatItem[]): string | undefined {
  const later = new Set<string>();
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "status") later.add(it.text);
    const name = it.kind === "user" ? DOC_PLACEHOLDER_RE.exec(it.text)?.[1] : undefined;
    if (name) return later.has(pdfAskAgain(name)) ? undefined : name;
  }
  return undefined;
}

/** A task chat's context brief (#1329) as its rolling summary: at index 0, so it never hides a turn
 * sent while it was gathered — and dropped when the chat already has a summary (compaction's is newer). */
export const withBootstrapSummary = (items: ChatItem[], brief: string): ChatItem[] =>
  !brief.trim() || items.some((it) => it.kind === "summary") ? items : [{ kind: "summary", id: newId(), text: brief }, ...items];

/** The Discord thread this chat continues in, if it was continued (the chat is then read-only). */
export const continuedTo = (items: readonly ChatItem[]): Extract<ChatItem, { kind: "continued" }> | undefined =>
  items.find((it): it is Extract<ChatItem, { kind: "continued" }> => it.kind === "continued");

/** A thread's title: the first message typed in it, one line, no model call. */
export function threadTitle(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line || "New chat";
}

type SproutItem = Extract<ChatItem, { kind: "sprout" }>;
type TodoItem = Extract<ChatItem, { kind: "todo" }>;
/** A card waiting on a dispatch's end: a running sprout card, or a todo card run or queued (#923). */
const awaitsEnd = (it: ChatItem): it is (SproutItem | TodoItem) & { jobId: string } =>
  Boolean((it.kind === "sprout" && it.state === "running") || (it.kind === "todo" && (it.state === "running" || it.state === "queued")))
  && (it as { jobId?: string }).jobId !== undefined;
/** A sprout run's end, as its card and the chat learn it (main's `SproutOutcome` with a status). */
export type SproutEnd = Pick<SproutEvent, "jobId" | "text" | "open" | "asks"> & { status: string }

/** The card's outcome line for a run's end. `asks` = its work waits on something it asked. */
export function sproutResultLine(status: string, asks = false): string {
  return status === "ok" ? `Finished${asks ? ", waiting on your Desk" : ""}` : status === "needs-attention" ? "Needs attention"
    : status === "interrupted" ? "Interrupted — Bean restarted before it finished, nothing was re-run" : "Failed";
}

/** The result turn a run's end loops back into its chat (#921), collapsed to a labelled row. A failed
 * or needs-attention run asks for a diagnosis and at most one confirm-first fix card instead (#1136). */
export function sproutLoopback(routine: string, end: SproutEnd): { text: string; display: string; source: "loopback" } {
  const ask = end.status === "failed" || end.status === "needs-attention"
    ? sproutFailureAsk(routine) : "Briefly summarize this outcome for the user in your own words.";
  return {
    text: `[sprout result for "${routine}"]: ${end.text}\n\n${ask}`,
    display: `🌱 Sprout "${routine}" — ${sproutResultLine(end.status).split(" — ")[0]!.toLowerCase()}`,
    source: "loopback",
  };
}

/** A run's outcome turn (a delegate's or a sprout's), sent by Bean rather than the user. Read from its
 * code-built label: `restoreItems` drops `source`, typed messages have no `display`, and a skill run's
 * starts with ▶. `searchDesktopChats` skips the same labels. */
export const isOutcomeTurn = (it: ChatItem): boolean =>
  it.kind === "user" && it.display !== undefined && /^(📦 Delegate |🌱 Sprout ")/u.test(it.display);

/** A run's end on its card: the running card with that job settles and its result loops back. Once
 * per job — a settled card (or one this chat doesn't hold) takes nothing, so a repeat is a no-op. */
export function applySproutEnd(items: ChatItem[], end: SproutEnd): { items: ChatItem[]; loopback?: ReturnType<typeof sproutLoopback> } {
  const match = items.find((it) => awaitsEnd(it) && it.jobId === end.jobId) as SproutItem | TodoItem | undefined;
  if (!match) return { items };
  return {
    items: items.map((it) => (it === match ? { ...match, state: "done" as const, result: sproutResultLine(end.status, end.asks), ...(end.open ? { open: end.open } : {}) } : it)),
    loopback: sproutLoopback(match.kind === "sprout" ? match.plan.routine : match.todo.routine, end),
  };
}

/** A restored chat's running sprout cards against main's record of its runs: an ended run settles
 * (and loops back, oldest first), one still running stays, and one main has no record of (pruned,
 * or another core's) can't say how it went. */
export function settleRestoredSprouts(
  items: ChatItem[], outcomes: ReadonlyArray<Partial<SproutEnd> & { jobId: string }> | undefined,
): { items: ChatItem[]; loopbacks: ReturnType<typeof sproutLoopback>[]; changed: boolean } {
  let next = items;
  const loopbacks: ReturnType<typeof sproutLoopback>[] = [];
  let changed = false;
  for (const it of items) {
    if (!awaitsEnd(it)) continue;
    const o = outcomes?.find((x) => x.jobId === it.jobId);
    if (o && o.status === undefined) continue;
    changed = true;
    if (!o) {
      next = next.map((x) => (x.id === it.id ? { ...it, state: "done" as const, result: SPROUT_UNKNOWN } : x));
      continue;
    }
    const r = applySproutEnd(next, { ...o, status: o.status!, text: o.text ?? "" });
    next = r.items;
    if (r.loopback) loopbacks.push(r.loopback);
  }
  return { items: next, loopbacks, changed };
}

/** How long a quiet spell must be for the chat to mark where it resumed (#977). */
export const GAP_MS = 3 * 60 * 60 * 1000;
const atMs = (it: ChatItem): number => (it.kind === "user" || it.kind === "reply" || it.kind === "post") && it.at ? Date.parse(it.at) : NaN;

/** The time dividers (#977): item id → its `at`, for each item GAP_MS or more past the NEWEST
 * earlier timestamped item (not the one just above — a post lands later than its `at`). No earlier
 * time = no divider. Posts in a batch count one by one (ChatPanel draws theirs inside the fold). */
export function timeDividers(items: readonly ChatItem[]): Map<string, string> {
  const out = new Map<string, string>();
  let newest = -Infinity;
  for (const it of items) {
    const t = atMs(it);
    if (Number.isNaN(t)) continue;
    if (newest > -Infinity && t - newest >= GAP_MS) out.set(it.id, (it as { at: string }).at);
    newest = Math.max(newest, t);
  }
  return out;
}

/** Whether a message made at `at`, after `earlier`, gets a divider — so Bean gets the gap marker. */
export const resumesAfterGap = (earlier: readonly ChatItem[], at: string): boolean =>
  timeDividers([...earlier, { kind: "user", id: "\0next", text: "", at }]).has("\0next");

/** A divider's label, in the viewer's local time: absolute, never relative ("Thu, Nov 20 · 9:12 AM"). */
export const dividerLabel = (at: string): string => {
  const d = new Date(at);
  return `${d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })} · ${d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
};

type PostIn = { id: string; sprout: string; body: string; createdAt: string; kind?: "pulse" | "reminder"; seed?: { seedId: string; seedVersion: number } };

/** A Home post as a chat item. Posts drained together share `batch`. */
export function postItem(p: PostIn, batch?: string): Extract<ChatItem, { kind: "post" }> {
  return {
    kind: "post", id: newId(), postId: p.id, sprout: p.sprout, at: p.createdAt, text: cap(p.body),
    ...(batch ? { batch } : {}), ...(p.kind === "pulse" || p.kind === "reminder" ? { postKind: p.kind } : {}),
    ...(p.kind === "pulse" && validSeed(p.seed) ? { seed: { seedId: p.seed.seedId, seedVersion: p.seed.seedVersion } } : {}),
  };
}

/** Posts not already in the transcript (by post id), as items — each run of 2+ consecutive sprout
 * posts is one batch. Bean's own check-ins (`pulse`) and reminders are never batched and split a
 * run, so the fold never reorders the transcript around one. */
export function newPostItems(items: readonly ChatItem[], posts: ReadonlyArray<PostIn>): ChatItem[] {
  const held = new Set(items.flatMap((it) => (it.kind === "post" ? [it.postId] : [])));
  const fresh = posts.filter((p) => !held.has(p.id));
  const out: ChatItem[] = [];
  for (let i = 0; i < fresh.length;) {
    if (fresh[i]!.kind !== undefined) { out.push(postItem(fresh[i]!)); i++; continue; }
    let j = i;
    while (j < fresh.length && fresh[j]!.kind === undefined) j++;
    const batch = j - i > 1 ? `batch-${fresh[i]!.id}` : undefined;
    for (; i < j; i++) out.push(postItem(fresh[i]!, batch));
  }
  return out;
}

/** A pull of the owner's DM exchanges (#1000), as the core hands it to Home (host `MainPull`). */
export interface MainPullView {
  rows: ReadonlyArray<{
    seq: number; via: "discord" | "teams"; row: { role: "user" | "bean" | "agent" | "status"; text: string; agent?: LiveCli; name?: string };
    quote?: { from: "bean" | "user"; text: string }; turnKey?: string; at?: string;
  }>;
  trimmed: boolean;
  cutover?: string;
}

/** Home's items with a pull applied: the cutover line once (by its text), each DM row once (by its log
 * seq) at the end in log order, and the trim notice on top when compaction overtook the cursor. The
 * same array when nothing changes. `gen` (#1577): a bound chat's dedupe generation — rows dedupe by it
 * + seq (a `live:` row by its key too), and carry it. */
export function applyMainPull(items: ChatItem[], pull: MainPullView, gen?: string): ChatItem[] {
  const held = new Set(items.flatMap((it) => (it.kind === "dm" && it.gen === gen ? [it.seq] : [])));
  // A `live:` row the desk already shows (its own reply or end row, #1583) is never added again.
  const keys = new Set(items.flatMap((it) => ((it.kind === "dm" || it.kind === "reply" || it.kind === "status") && it.turnKey ? [it.turnKey] : [])));
  const add: ChatItem[] = [];
  if (pull.cutover && !items.some((it) => it.kind === "status" && it.text === pull.cutover)) {
    add.push({ kind: "status", id: newId(), tone: "info", text: pull.cutover });
  }
  for (const { seq, via, row, quote, turnKey, at } of pull.rows) {
    if (held.has(seq) || (turnKey && keys.has(turnKey))) continue;
    held.add(seq);
    if (turnKey) keys.add(turnKey);
    add.push({
      kind: "dm", id: newId(), seq, via, role: row.role, text: cap(row.text), ...(row.agent ? { agent: row.agent } : {}), ...dmQuote(row.role, quote),
      ...validAt(at), ...(gen ? { gen } : {}), ...(row.role === "user" && row.name ? { name: cap(row.name) } : {}), ...(turnKey ? { turnKey } : {}),
    });
  }
  const notice = pull.trimmed && !items.some(isTrimNotice);
  if (add.length === 0 && !notice) return items;
  return [...(notice ? [{ kind: "status", id: "trim-notice", tone: "info", text: TRIM_NOTICE } satisfies ChatItem] : []), ...items, ...add];
}

export const AWAY_PREFIX = "While you were away · ";
/** A reopened linked chat (#1583): the rows its first pulls brought (`next` past `prev`) under one
 * "While you were away · N" row (`id`), added ahead of them or recounted as later pages land. */
export function awayBatch(prev: ChatItem[], next: ChatItem[], id: string): ChatItem[] {
  const had = new Set(prev.map((it) => it.id));
  const fresh = next.filter((it) => it.kind === "dm" && !had.has(it.id));
  if (fresh.length === 0) return next;
  const row = next.find((it) => it.id === id);
  const n = fresh.length + (row?.kind === "status" ? Number(row.text.slice(AWAY_PREFIX.length)) || 0 : 0);
  const text = `${AWAY_PREFIX}${n}`;
  if (row) return next.map((it) => (it.id === id && it.kind === "status" ? { ...it, text } : it));
  const at = next.indexOf(fresh[0]!);
  return [...next.slice(0, at), { kind: "status", id, tone: "info", text } satisfies ChatItem, ...next.slice(at)];
}

/** An ended link as the desk keeps it (#1580): what the thread leaves — host `BindingEnd`. */
export interface BindingEndView { summary: string; reason: "reset" | "unlinked"; title: string }

/** What an ended link leaves a desk chat (#1580): the thread's context as a `summary` item (the model
 * history is the latest one plus what follows it), then the row saying why it ended. */
export function bindingEndedItems(e: BindingEndView, fallbackTitle: string): ChatItem[] {
  const title = e.title || fallbackTitle;
  return [
    ...(e.summary.trim() ? [{ kind: "summary", id: newId(), text: e.summary } satisfies ChatItem] : []),
    {
      kind: "status", id: newId(), tone: "info",
      text: e.reason === "reset" ? `#${title} was reset with /new in Discord — this chat is no longer linked.` : `Unlinked from #${title}`,
    } satisfies ChatItem,
  ];
}
