// Node-free (exported as `@bean/core/chat-transcript`): the desktop chat transcript's item types, routing
// helpers, limits, and its saved form (normalize, restore, trim). Host and shell types extend these, never the
// other way round: no import from `@bean/host` or `@bean/app`, and core's node modules by type only.
import type { ReactionEmoji } from "./chatops/reactions.js";
import type { RoutineDraftCard } from "./chatops/routine-proposals.js";
import type {
  ImageAttachment, ProposedDelegate, ProposedLiveSession, ProposedNote, ProposedRun, ProposedSkill, ProposedTodo, TurnSource,
} from "./converse.js";
import type { CoordinationCard } from "./coordination-cards.js";
import type { SendCard } from "./destinations.js";
import type { DispatchStatus } from "./dispatch-store.js";
import type { CliName } from "./launcher.js";
import type { LiveCli } from "./live-session.js";
import type { Memory } from "./memory/memory.js";
import type { InteractivePlan, PlanState } from "./plan-grant.js";
import type { PlanStepStatus } from "./plan-progress.js";
import { sproutFailureAsk } from "./prompt.js";
import { RUN_ONCE_UNKNOWN, type SproutRunPlan } from "./sprout-trigger.js";
import { documentMarker } from "./text-document.js";
import { withImageLinks, withoutImageLinks } from "./agent-image-links.js";
import { activePlan, offeredPlan } from "./chat-transcript-cards.js";
import { isLiveAgent } from "./chat-transcript-live.js";
import { isReportFile, validAgentImages, validQuote, validReactions } from "./chat-transcript-validators.js";
import type { RunKey } from "./work-view.js";

export * from "./chat-transcript-cards.js";
export * from "./chat-transcript-history.js";
export * from "./chat-transcript-live.js";
export * from "./chat-transcript-reducer.js";
export * from "./chat-transcript-validators.js";

/** Home's thread id (#976): one fixed, UUID-shaped SHA-256 of "bean:home" (a test pins it), so every shell of
 * this core lands in the same continuous thread with no stored state. Exempt from the retention prune. */
export const HOME_THREAD_ID = "4b33a5fb-dfbf-241c-ba3c-4b234da5abbf";
/** A saved transcript's size limit, as JSON. */
export const DESKTOP_CHAT_MAX_BYTES = 2 * 1024 * 1024;
export const THREAD_MAX_BYTES = DESKTOP_CHAT_MAX_BYTES;
export const THREAD_ITEMS_MAX = 500;
/** Per-text cap in a saved transcript. */
export const THREAD_TEXT_MAX = 20_000;
/** A sprout/todo card settled without a known end. */
export const SPROUT_UNKNOWN = "Started — see the Dashboard for how it went";
export const IMAGE_PLACEHOLDER = "[image attached]";
/** Bound on a message's recipients (#1510). */
export const MAX_TARGETS = 5;

/** What to open in the Dashboard: a work, or what a run worked on (#1795). */
export type DashboardTarget = { work: string } | { run: RunKey };

export interface PlanStepState { id: string; status: PlanStepStatus; rounds: number }
/** Where a chat's plan stands, as its card shows it. The host's `plan` push adds the ids and a settled command.
 * `cause` = who moved it last. */
export interface PlanRunState {
  generation: number;
  state: PlanState;
  /** The step running, waiting at its checkpoint, or paused at (0-based); null once ended. */
  stepIndex: number | null;
  /** That step's id; absent once ended. */
  stepId?: string;
  steps: PlanStepState[];
  /** While it waits for the user (a checkpoint, a pause): when it ends by itself (Unix ms). */
  expiresAt?: number;
  /** What's working now: an agent's turn, a command (a paused plan's may still be finishing), Bean's review of a step, or the note finale. */
  active?: { kind: "delegate"; agent: LiveCli } | { kind: "command"; command: string } | { kind: "review" } | { kind: "note" };
  note?: { slug: string; title: string; version: number };
  /** Paused right after a backward gate ran out of rounds: One more is offered (#1456). */
  exhausted?: true;
  /** Ended by sitting idle at this step (0-based) — only then; `stepIndex` is null like any ended plan's. */
  expired?: { stepIndex: number };
  /** This expired plan can be picked up at that step (`continueExpired`, #1643). */
  continuable?: true;
  /** Paused because this step's agent failed: another agent may take it (`reassign`, #1849). */
  reassignable?: true;
  /** Steps whose agent isn't the one first confirmed (`from`). */
  reassigned?: { stepId: string; from: LiveCli; cli: LiveCli }[];
  /** The id of the plan this one goes on from (expired, or a step got another agent): its card moves to `planId`. */
  replaces?: string;
  reason?: string;
  cause: "user" | "system";
}

/** A sprout run a desktop chat started (#921), as its card learns it: `status` absent = still
 * running; `text` = the finish line + the run's brief, fenced as data (dispatchContext) — the
 * result turn the chat loops back. Pushed (`sprout` mount push, with `mountId`) when the run's
 * dispatch is delivered, and listed with a restored thread (`sprouts`) for the cards it holds. */
export interface SproutOutcome extends SproutWork { jobId: string; status?: DispatchStatus; text?: string }
/** `open` = the work the run did, or the run when that is several; `asks` = one waits on something the run asked (#1795).
 * Absent = no run to open, or the core is older. */
export interface SproutWork { open?: { work: string } | { run: { runId: string } }; asks?: true }
/** A sprout run's end, as its card and the chat learn it: a `SproutOutcome` with a status. */
export interface SproutEnd extends SproutWork { jobId: string; status: string; text: string }

/** Who wrote a reply/working bubble. Items without `agent` are Bean's. */
export type AgentId = "bean" | CliName;

/** The emoji the desktop's reaction bar offers (#1287) — core's names, minus 🤫 (no desktop target). */
export type ReactionName = Exclude<ReactionEmoji, "shush">;

/** The earlier message a user turn replies to: a snapshot (author + capped text), so it still reads
 * after that message is trimmed; `id` points at it while it's still in the chat ("" once it isn't).
 * `from: "seed"` (#1327) = a Home Seed the user picked: `id` is always "", `excerpt` its evidence. */
export interface ChatQuote { id: string; from: AgentId | "user" | "seed"; text: string; excerpt?: string }

/** A live agent's catch-up cursor (#1452), kept on its latest completed reply: every chat message up
 * to `anchor` (an item id; "" = the anchor was trimmed away) that it should know is handed over, plus
 * `seen` = later ones already handed over (completion order: a bubble finishing above them later is
 * still news). Absent `anchor` = from the start. `session` = the CLI session (receipt id) it belongs to:
 * only that session reads it, and a saved one is what `@agent` reopens after a reload. */
export interface AgentCursor { session?: string; anchor?: string; seen?: string[] }

/** The CLI session (receipt id) a message went to and the project that session ran in (#1452). */
export type LiveStamp = { session: string; project: string };
export type PerLive<T> = Partial<Record<LiveCli, T>>;

/** A message the user sent. Addressing (#1450, #1510), persisted: one recipient is `to` (a live agent;
 * absent = Bean) and `live` (its session, set once that session reported its id, so a reload can
 * reopen it); two or more are `targets` and `lives` (per agent) — never both forms on one row. Read
 * them through userTargets / userLiveFor. Transient (never saved): `pending`, `beanQueued`. */
export type UserItem = {
  kind: "user"; id: string; text: string; display?: string; images?: string[]; pdf?: { name: string; size: number }; source?: TurnSource;
  at?: string; marker?: string; quote?: ChatQuote;
  to?: AgentId; live?: LiveStamp; targets?: AgentId[]; lives?: PerLive<LiveStamp>;
  pending?: PerLive<string>; beanQueued?: true;
};

/** Everyone a message was addressed to. */
export const userTargets = (it: UserItem): AgentId[] => it.targets ?? (it.to ? [it.to] : ["bean"]);
/** The session `cli` confirmed for this message, if any. */
export const userLiveFor = (it: UserItem, cli: LiveCli): LiveStamp | undefined =>
  it.targets ? it.lives?.[cli] : it.to === cli ? it.live : undefined;
/** Some agent it was sent to hasn't picked it up yet. */
export const hasPending = (it: UserItem): boolean => Object.keys(it.pending ?? {}).length > 0;
/** `it` without `cli`'s pending entry (the map dropped once empty). */
export function withoutPending(it: UserItem, cli: LiveCli): UserItem {
  if (it.pending?.[cli] === undefined) return it;
  const { [cli]: _, ...left } = it.pending;
  const { pending: _p, ...rest } = it;
  return Object.keys(left).length ? { ...rest, pending: left } : rest;
}

/** What a chat window runs on. */
export type DeviceKind = "mac" | "windows" | "ios" | "ipad";
export const DEVICES: Record<DeviceKind, string> = { mac: "Mac", windows: "Windows", ios: "iPhone", ipad: "iPad" };
/** On a card other devices see too: where it was last acted on. Absent = not known. */
type Acted = { actedBy?: DeviceKind };

export type ChatItem =
  // `display` collapses a long auto-sent skill prompt to a short label in the transcript;
  // `text` (what the model gets) still drives the history.
  // `images` are data URLs for attached-image thumbnails; presence also drives the
  // "[image attached]" history placeholder (the bytes go only to the current turn's API call).
  // `source` = provenance for memory extraction: only "typed" turns are the user's own words.
  // `pdf` = the document (PDF or text file) this turn attached (name + size only — the bytes live in ChatSession's pin).
  // `pending` (#746) = per live agent, the LiveState.key of the session it was sent to, until that agent
  // picks it up ("Not read yet"); an entry goes once picked up, the map once empty. `beanQueued` = a
  // composer message waiting for Bean's turn (#1435). Both transient: never saved.
  // `at` (ISO, user and reply items, #977) = when it was made — drives the chat's time dividers; older
  // items have none. `marker` = the core's gap line this turn went to Bean under, kept so its history
  // turn reads the same once it is history. `quote` = the earlier message this turn replies to.
  // Who it was addressed to (#1450, #1510): see UserItem.
  | UserItem
  // Same `display`/`text` split as above, in the other direction: an interrupted-run notice
  // needs its full instruction in `text` so a later "retry" has context (it drives history the
  // same as any other reply), but shows a short `display` instead of dumping that wall of text.
  // A live agent's turn (`agent` + `session`) streams in: `tail` = its latest tool steps (capped),
  // `stepCount` = total tool steps seen in this bubble, `streaming` until the turn's result lands
  // in `text`, then `footer` ("— turn done (12.3s, $0.04)").
  // `target` (#1287) = Bean's reply's main-log turn key (`desktop:<turn id>:reply`), what a reaction
  // names it by; `reactions` = the owner's kept picks (👍❤️👎 toggles, 🌱✅ that took).
  // `cursor` (#1452) = on a live agent's reply: what that agent had been handed once this turn completed.
  // `agentImages` (#1407) = paths of images a live agent generated this turn, set when the turn lands;
  // `images` fills in as each loads (agent-images.ts). Saved as paths plus link lines in the saved text; unloaded ones show as file links.
  | { kind: "reply"; id: string; text: string; display?: string; images?: Array<{ path: string; dataUrl: string }>; agent?: AgentId; at?: string;
      agentImages?: string[]; session?: string; tail?: string[]; stepCount?: number; footer?: string; streaming?: boolean; target?: string; reactions?: ReactionName[];
      cursor?: AgentCursor;
      /** A live agent's final (#1583): its bound-log key (`live:<session>:<n>`) — a linked chat's host logs it, so
       * the desk never sends it and a pulled copy is deduped. */
      turnKey?: string }
  | { kind: "working"; id: string; text: string; agent?: AgentId }
  | Acted & { kind: "proposal"; id: string; run: ProposedRun; state: "pending" | "confirmed" | "cancelled" | "expired" }
  | Acted & { kind: "delegate"; id: string; proposal: ProposedDelegate;
      state: "pending" | "starting" | "running" | "done" | "failed" | "cancelled" | "dismissed" | "expired" | "interrupted";
      taskId?: string; tail: string[]; result?: string; error?: string;
      // A failed/cancelled run's recovered final reply (#1506) — `result` stays done-only. `completionUnconfirmed`:
      // claude replied but never exited (#1505), or Bean restarted as it was starting (#1925), so the work may be done — no Run again.
      final?: string; completionUnconfirmed?: true;
      // As a reply's (#1408): paths of images the agent generated (done/failed), `images` as each loads.
      agentImages?: string[]; images?: Array<{ path: string; dataUrl: string }>;
      // Started with no card: a follow-up the host resumed on the chat's task grant (epic #1111).
      continued?: true;
      // The effort the run started with (Start saves it; Run again prefills it) — renderer-only.
      effort?: string;
      // The started CLI session's Copy chip (terminal states only) — never chat/loopback text.
      // sessionId + agent: set when the card may offer Continue live (DelegateReceipt).
      receipt?: { label: string; command: string; sessionId?: string; agent?: LiveCli } }
  // Card states `expired` (and a delegate's `interrupted`) only come from a restored thread
  // (restoreItems): read-only, never actionable again. A delegate's Run again / Start again (#1376)
  // leaves the settled card as it is and adds a new pending card.
  // A propose_note draft awaiting confirmation — notes are never saved silently.
  // `images` = the latest chat turn's attached images (data URLs), offered for the saved note.
  // "saving" = the tap in flight; "unknown" = the connection dropped after it went out (#1540): it
  // may have saved, so it is never offered again (send/routine cards alike).
  | Acted & { kind: "note"; id: string; note: ProposedNote; state: "pending" | "saving" | "saved" | "unknown" | "dismissed" | "expired"; images?: string[] }
  // A propose_skill draft awaiting confirmation — skills are never written silently.
  | Acted & { kind: "skill"; id: string; skill: ProposedSkill; state: "pending" | "saving" | "saved" | "unknown" | "dismissed" | "expired" }
  // Bean's offer to hand the chat over to a live agent (propose_live_session) — Start runs the
  // same handoff as /claude; Not now leaves Bean in charge. "starting" = the tap in flight; `error` = why the last one didn't start.
  | Acted & { kind: "offer"; id: string; offer: ProposedLiveSession; state: "pending" | "starting" | "started" | "dismissed" | "expired"; error?: string }
  // A propose_todo draft awaiting confirmation — todos are never queued silently. Run now / Queue
  // (#923) keep the dispatch's `jobId` (through saves): "running" = only this task is running,
  // "queued" = waiting in line; either settles ("done", `result`) when its result comes back.
  // "sending" = a tap in flight.
  | Acted & { kind: "todo"; id: string; todo: ProposedTodo; state: "pending" | "sending" | "queued" | "running" | "done" | "dismissed" | "expired"; jobId?: string; result?: string; open?: DashboardTarget }
  // "Run the X sprout": the run-vs-check action is frozen in `plan` (main decided it); a tap
  // triggers exactly that. "sending" = a tap in flight. `result` = the outcome line once the tap settles. `jobId` = an admitted
  // run's dispatch (#921): kept through saves, so a restored card still learns how it ended.
  // `open` = what a settled run or task did, in the Dashboard (#1795).
  // `failed`: a check that errored or never answered (its history record says failed, not checked).
  | Acted & { kind: "sprout"; id: string; plan: SproutRunPlan; state: "pending" | "sending" | "scheduled" | "running" | "done" | "dismissed" | "expired"; result?: string; jobId?: string; failed?: boolean; open?: DashboardTarget }
  // A propose_send card: main holds the body and rows (`card.id`); Send hands back the picked option.
  | Acted & { kind: "send"; id: string; card: SendCard; state: "pending" | "sending" | "sent" | "unknown" | "dismissed" | "expired" }
  // A propose_routine card (#982): main holds the draft (`card.id`); Save / Open in editor hand back the id.
  | Acted & { kind: "routine"; id: string; card: RoutineDraftCard; state: "pending" | "sending" | "saved" | "unknown" | "dismissed" | "expired" }
  // A signal or group-pause card (#1673): main holds the change (`card.id`). `notice` = why the last tap
  // changed nothing.
  | Acted & { kind: "coordination"; id: string; card: CoordinationCard; state: "pending" | "sending" | "done" | "failed" | "unknown" | "dismissed" | "expired"; notice?: string }
  // `details` expand under the row (e.g. the messages handed over to an agent). `receipt`: an ended
  // live session's CLI session, offered as Continue live; `exiting` = Bean's id for that session
  // while its child is still stopping (the button waits for its `ended` event).
  // `retry` (#1422): a failed Bean turn's error row — `turn` = the failed user item; `edit` = offer
  // Edit & resend (an action already ran, or the outcome is unknown), else Try again. Never saved.
  // A propose_plan card (#1456): Start hands the plan to the host, which runs it (plan-tasks.ts). `planId` =
  // the grant it got — dropped on restore: a reloaded chat never controls a plan again. `run` = its latest
  // state push; `error` = a refused Start or control; `sprout` = the name it was saved as (Save as Sprout).
  | Acted & { kind: "plan"; id: string; plan: InteractivePlan; state: "pending" | "starting" | "started" | "cancelled" | "expired"; planId?: string;
      /** The id it ran under, kept when `planId` goes: only to find its saved progress (#1793). */
      ranAs?: string;
      /** On a card that goes on from an interrupted plan: what to know before Start. */
      note?: string;
      run?: PlanRunState; error?: string; sprout?: string }
  // `open` = its details start expanded (a failed plan check's output tail).
  | { kind: "status"; id: string; text: string; tone: "info" | "done" | "error"; details?: string[]; open?: true;
      receipt?: { sessionId: string; agent: LiveCli; label: string }; exiting?: string; retry?: { turn: string; edit?: true; doc?: string };
      /** A live session's end row (#1583): its bound-log key (`live:<session>:end`), so a pulled copy is deduped. */
      turnKey?: string;
      /** A fan-out leg that didn't land (#1512): Retry resends that row to that agent. Session-scoped, never saved. */
      deliveryRetry?: { rowId: string; agent: LiveCli | "bean" };
      /** Continue in Discord's link outcome (#1579): `open` = linked (Open in Discord, saved); `retry` = a thread
       * opened but isn't linked, `check` = unconfirmed — session-scoped, never saved. */
      link?: { action: "open"; conversationId: string } | { action: "retry" | "check" } }
  // An automatic memory receipt: "Remembered: … · Undo". Legacy (#1214): a current core saves
  // silently (Persona's "Just remembered · Undo"); only an older core's `memoryUpdated` push still adds
  // one, and saved threads restore theirs as `kept` (no Undo). Undo deletes exactly `saved`'s ids.
  | { kind: "memory"; id: string; saved: Array<{ id: string; text: string; category?: string }>; state: "saved" | "undoing" | "undone" | "kept" }
  // A forget_memory receipt, one per deleted fact: "🧠 Forgot — … · Undo". Undo re-appends `row`
  // verbatim (same id, every field); a failed append (e.g. that id exists again) is `error` with
  // Undo still offered. `row` never reaches history (normalizeItem): a restored receipt is `kept`
  // (no Undo) unless it was `restored`.
  | { kind: "forgot"; id: string; text: string; row?: Memory; state: "saved" | "undoing" | "restored" | "error" | "kept"; error?: string }
  // Continue in Discord (#697): this chat moved to a Discord thread. A chat holding one is read-only
  // and offers Open thread (the thread's synced view) instead of a composer.
  | { kind: "continued"; id: string; surface: "discord"; conversationId: string; title: string }
  // Home's pointer to a task chat spun off it with Open as task (#1329), appended once that chat's first
  // save landed. Inert: never model history, memory or the main log, and Home stays writable.
  | { kind: "task-link"; id: string; threadId: string; title: string }
  // A sprout's Home post (#960), appended once per `postId` when Home is shown. Untrusted
  // sprout output: rendered as inert markdown, in history only as a fenced, non-typed user turn.
  // `batch` = drained together (2+ fold into one "While you were away · N" block); `at` = its ISO time.
  // `postKind: "pulse"` (#1159) = Bean's own check-in: a plain Bean bubble, an assistant turn in history,
  // never batched. `"reminder"` (#1344) = a fired owner reminder, the same. Absent = a sprout's post.
  // `seed` (#1287) = a check-in's one Seed, at the version it showed: it offers ✅. `reactions` as on a reply.
  | { kind: "post"; id: string; postId: string; sprout: string; at: string; text: string; batch?: string; postKind?: "sprout" | "pulse" | "reminder";
      seed?: { seedId: string; seedVersion: number }; reactions?: ReactionName[] }
  // One of the owner's DM exchanges in the main conversation (#1000), pulled from the core's log by
  // `seq` (its identity there — a re-pull dedupes by it). Display only: inert, never model history or
  // close-time memory (the log already holds it), labelled with the surface that wrote it.
  // A `bean` row takes reactions (#1309) as `main:<seq>`; `reactions` as on a reply.
  // A bound chat's Discord thread rows (#1577) are `dm` items too: `gen` = the binding generation (+ a
  // reset token) they were pulled under — dedupe is by `gen` + `seq`; `name` = a speaker other than the
  // owner; `turnKey` = a `live:` row's log key. They take no reactions (`main:<seq>` is Home's log).
  | { kind: "dm"; id: string; seq: number; via: "discord" | "teams"; role: "user" | "bean" | "agent" | "status"; text: string; agent?: LiveCli;
      /** The message this owner line replied to on its platform (#1307); `id` is always "" (nothing to jump to). */
      quote?: ChatQuote; reactions?: ReactionName[]; gen?: string; name?: string; turnKey?: string; at?: string }
  // A rolling summary (#975), never rendered: it stands for every item before it in Bean's model
  // history (the core made it, see core compactHistory). Only the latest one counts — history is it
  // plus the items after it, by position (ids are remapped on restore).
  | { kind: "summary"; id: string; text: string };

/** The speaker of a reply/working bubble, or undefined for every other item. */
export function itemAgent(it: ChatItem): AgentId | undefined {
  return it.kind === "reply" || it.kind === "working" ? it.agent ?? "bean" : undefined;
}

/** A message typed while Bean answers (#1435), waiting for its turn. `unsent` = handed back after a failure but it
 * didn't fit beside the draft: shown "Not sent", never drained. `coRecipients` = Bean's leg of a mixed `@bean`
 * fan-out (#1513): `id` is then the shared row already in the transcript. `pdf` = the document it was sent with,
 * by name and size only: its bytes and local path stay in the shell. */
export interface QueuedMessage {
  id: string; text: string; images?: ImageAttachment[]; quote?: ChatQuote; unsent?: true; coRecipients?: LiveCli[];
  pdf?: { name: string; size: number };
}

/** Mints an item id: the shell passes its own counter, a test a fixed sequence. */
export type NextId = () => string;

// The saved form. Every save and every restore passes through normalizeForSave: nothing transient (task ids,
// live session ids, streaming flags, image bytes) reaches bean.db, and nothing restored can act — pending cards
// come back "expired", running work "interrupted", memory and forget receipts without Undo. See
// .memory/project-desktop-chat-history.md.

const DOC_PLACEHOLDER_RE = /(?:^|\n)\[(?:PDF|File) attached: (.+)\]$/; // documentMarker, on its own last line
const TITLE_MAX = 60;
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
const ITEM_ID_MAX = 200;
const isItemId = (x: unknown): x is string => typeof x === "string" && x.length <= ITEM_ID_MAX;
/** A live agent's reply's catch-up cursor (#1452): ids only, bounded; anything malformed is dropped. */
const validCursor = (agent: unknown, c: unknown): { cursor?: AgentCursor } => {
  const o = c as { session?: unknown; anchor?: unknown; seen?: unknown } | null | undefined;
  if (!isLiveAgent(agent) || typeof o !== "object" || o === null) return {};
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

const isAgentId = (a: unknown): a is AgentId => a === "bean" || isLiveAgent(a);
// A confirmed session stamp (#1452): `project` "" = Scratch.
const validStamp = (l: unknown): LiveStamp | undefined => {
  const o = l as { session?: unknown; project?: unknown } | null | undefined;
  return typeof o === "object" && o !== null && typeof o.session === "string" && o.session.length > 0 && o.session.length <= ITEM_ID_MAX
    && typeof o.project === "string" && o.project.length <= 4096 ? { session: o.session, project: o.project } : undefined;
};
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
  } else targets = isLiveAgent(it.to) ? [it.to] : ["bean"];
  const lives: PerLive<LiveStamp> = {};
  if (it.lives !== undefined) {
    const o = it.lives as unknown;
    if (typeof o !== "object" || o === null || Array.isArray(o)) return undefined;
    for (const [cli, l] of Object.entries(o)) {
      const stamp = validStamp(l);
      if (!isLiveAgent(cli) || !targets.includes(cli) || !stamp) return undefined;
      lives[cli] = stamp;
    }
  }
  const only = targets.length === 1 ? targets[0]! : undefined;
  if (only === undefined) return { targets, ...(Object.keys(lives).length ? { lives } : {}) };
  if (!isLiveAgent(only)) return {}; // Bean: no `to` ("bean" is dropped, as ever), no session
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
        // Nobody knows whether it was spawned: it may have run, so it is never offered again (#1925).
        ...(it.state === "starting" ? { completionUnconfirmed: true as const } : {}),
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
      return it.state === "pending" ? { ...it, state: "expired" } : it;
    case "offer": {
      const { error: _e, ...rest } = it;
      return it.state === "pending" || it.state === "starting" ? { ...rest, state: "expired" } : it;
    }
    case "plan": {
      // The host's grant died with the old mount: read-only now, and a plan that hadn't ended reads interrupted.
      if (!Array.isArray(it.plan?.steps) || (it.run !== undefined && !Array.isArray(it.run?.steps))) return undefined; // malformed: dropped, never half-drawn
      const { planId, error: _e, ...saved } = it;
      const rest = planId === undefined ? saved : { ...saved, ranAs: planId };
      if (it.state === "pending" || it.state === "starting") return { ...rest, state: "expired" };
      if (!it.run || ["done", "stopped", "failed"].includes(it.run.state)) return rest;
      const { active: _a, expiresAt: _x, ...run } = it.run;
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
      // (settleRestoredSprouts). A tap never answered can't say.
      return it.state === "pending" ? { ...it, state: "expired" }
        : it.state === "sending" ? { ...it, state: "done", result: it.plan.once ? RUN_ONCE_UNKNOWN : SPROUT_UNKNOWN }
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

export const RETRY_GONE = "Send it again — the previous attempt is no longer available.";
/** A refused leg's line without its Retry: the room keeps the message, with its images, only in memory (#1946). */
const withoutRetry = (items: readonly ChatItem[], it: ChatItem): ChatItem => {
  if (it.kind !== "status" || !it.deliveryRetry) return it;
  const row = items.find((x) => x.id === it.deliveryRetry!.rowId);
  const images = row?.kind === "user" && (row.images?.length || /\[Image #\d+\]/.test(row.text));
  return { ...it, text: `${it.text}${/[.!?]$/.test(it.text) ? "" : "."} ${images ? "The images are gone — send it again." : RETRY_GONE}` };
};

/** The transcript as it is saved: transient state dropped, actions made inert, each text capped, at
 * most THREAD_ITEMS_MAX items (oldest dropped) and under THREAD_MAX_BYTES as JSON. Only the latest
 * rolling summary is kept, and never trimmed away: cut past, it stays first after the notice,
 * standing for what was dropped (#975). Never mutates. */
export function normalizeForSave(items: readonly ChatItem[]): ChatItem[] {
  const all = items.flatMap((it) => normalizeItem(withoutRetry(items, it)) ?? []);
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

/** Something here is still in motion, waits for a tap, or can still be picked up: letting the chat go would lose it. */
export const holdsWork = (items: readonly ChatItem[]): boolean =>
  items.some(unsettled) || activePlan(items) !== undefined || offeredPlan(items) !== undefined;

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

/** The newest message or finished reply, for a sidebar's unread dot. */
export const newestConversationalId = (items: readonly ChatItem[]): string | undefined =>
  items.findLast((it) => !(it.kind === "reply" && it.streaming) && conversationKeys([it]).size > 0)?.id;

const KINDS = new Set(["user", "reply", "working", "proposal", "delegate", "note", "skill", "offer", "plan", "todo", "sprout", "send", "routine", "coordination", "status", "memory", "forgot", "continued", "task-link", "post", "summary", "dm"]);

/** A reply's text/display without its saved image links (exactly one suffix, so an agent's own links stay):
 * in memory the text is the agent's own — the model's history and handoffs read it. */
function ownReplyText(it: ChatItem): ChatItem {
  if (it.kind !== "reply") return it;
  const paths = validAgentImages(it.agentImages).agentImages;
  if (!paths) return it;
  return { ...it, text: withoutImageLinks(it.text, paths), ...(it.display !== undefined ? { display: withoutImageLinks(it.display, paths) } : {}) };
}

/** A normalized item back in its in-memory form, its references following `idOf` (undefined = that item is gone). */
function withKeptRefs(it: ChatItem, idOf: (id: string) => string | undefined): ChatItem {
  // normalizeForSave appended the links again; in memory they render from `agentImages`. A cursor
  // follows its items' ids (#1452); a trimmed anchor becomes "" (a recap on the next send).
  if (it.kind === "reply") {
    const c = it.cursor;
    const seen = c?.seen?.flatMap((id) => idOf(id) ?? []);
    const cursor = c ? { ...(c.session ? { session: c.session } : {}), ...(c.anchor !== undefined ? { anchor: idOf(c.anchor) ?? "" } : {}), ...(seen?.length ? { seen } : {}) } : undefined;
    return { ...ownReplyText(it), ...(cursor ? { cursor } : {}) };
  }
  // A quote follows its message's id; one whose message is gone keeps only its snapshot.
  return it.kind === "user" && it.quote ? { ...it, quote: { ...it.quote, id: idOf(it.quote.id) ?? "" } } : it;
}

/** A saved transcript back into the window: well-formed items only, normalized again, fresh ids (a
 * restored `item-3` would collide with this load's counter), and user turns stripped of `source` —
 * restored turns are context, never citable by memory extraction again. */
export function restoreItems(saved: unknown, nextId: NextId): ChatItem[] {
  if (!Array.isArray(saved)) return [];
  const wellFormed = saved.filter((it): it is ChatItem => {
    const o = it as { kind?: unknown; id?: unknown } | null;
    return typeof o === "object" && o !== null && KINDS.has(o.kind as string) && typeof o.id === "string";
  });
  const kept = normalizeForSave(wellFormed.map(ownReplyText));
  const ids = new Map(kept.map((it) => [it.id, nextId()]));
  return kept.map((it): ChatItem => {
    const row = { ...withKeptRefs(it, (id) => ids.get(id)), id: ids.get(it.id)! };
    if (row.kind !== "user") return row;
    const { source: _s, ...rest } = row;
    return rest;
  });
}

export type HydratedTranscript = { ok: true; items: ChatItem[] } | { ok: false; reason: "corrupt" };

/** A saved chat whose last Bean turn has nothing that says how it went: Bean stopped in the middle of it (#1925). Only for the
 * process that owns the chats: to any other the turn may still run. Said right after its message,
 * or the skill card that was to send one. Rows that come by themselves (an agent's reply, a post, a pulled message) don't answer it. */
export function withUnfinishedTurn(items: ChatItem[]): ChatItem[] {
  const at = items.findLastIndex((it) => (it.kind === "user" && userTargets(it).includes("bean")) || (it.kind === "proposal" && it.state === "confirmed"));
  const aside = (it: ChatItem): boolean => it.kind === "user" || (it.kind === "reply" && isLiveAgent(it.agent)) || it.kind === "post" || it.kind === "dm" || it.kind === "summary" || it.kind === "task-link";
  if (at < 0 || !items.slice(at + 1).every(aside)) return items;
  return items.toSpliced(at + 1, 0, { kind: "status", id: `${items[at]!.id}:unfinished`, text: "Bean didn't finish this", tone: "error" });
}

/** A saved transcript as a core-owned room opens it (#1884). Recovers each kind like restoreItems, but keeps valid ids
 * (only a malformed or repeated one gets `nextFallbackId`) and a user turn's `source`, so scroll anchors, quotes and
 * uncovered memory episodes survive a restart. `corrupt` = not JSON, not an array, an entry that isn't an object with a
 * `kind`, or a known kind too broken to read: the caller must leave the row alone, never save over it. */
export function hydrateTranscript(rawJson: string, nextFallbackId: NextId): HydratedTranscript {
  const corrupt: HydratedTranscript = { ok: false, reason: "corrupt" };
  try {
    const saved: unknown = JSON.parse(rawJson);
    if (!Array.isArray(saved)) return corrupt;
    const entry = (it: unknown): it is { kind: string; id?: unknown } => typeof it === "object" && it !== null && typeof (it as { kind?: unknown }).kind === "string";
    if (!saved.every(entry)) return corrupt;
    const valid = (id: unknown): id is string => isItemId(id) && id !== "";
    const taken = new Set(saved.flatMap((it) => (valid(it.id) ? [it.id] : [])));
    const fallback = (): string => {
      let id = nextFallbackId();
      while (taken.has(id)) id = nextFallbackId();
      taken.add(id);
      return id;
    };
    const used = new Set<string>();
    const withIds = saved.filter((it) => KINDS.has(it.kind)).map((it) => {
      const id = valid(it.id) && !used.has(it.id) ? it.id : fallback();
      used.add(id);
      return { ...it, id } as ChatItem;
    });
    const kept = normalizeForSave(withIds.map(ownReplyText));
    const ids = new Set(kept.map((it) => it.id));
    return { ok: true, items: kept.map((it) => withKeptRefs(it, (id) => (ids.has(id) ? id : undefined))) };
  } catch {
    return corrupt;
  }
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
export const withBootstrapSummary = (items: ChatItem[], brief: string, nextId: NextId): ChatItem[] =>
  !brief.trim() || items.some((it) => it.kind === "summary") ? items : [{ kind: "summary", id: nextId(), text: brief }, ...items];

/** A reply's new summary (covering the request's first `covers` turns) as a hidden item right after
 * the last item it covers; unchanged when there is none or that item is gone. */
export function placeSummary(items: ChatItem[], owners: readonly string[], summary: { text: string; covers: number } | undefined, nextId: NextId): ChatItem[] {
  const owner = summary && Number.isInteger(summary.covers) && summary.covers > 0 ? owners[summary.covers - 1] : undefined;
  const at = owner === undefined ? -1 : items.findIndex((it) => it.id === owner);
  if (at < 0 || !summary?.text) return items;
  return [...items.slice(0, at + 1), { kind: "summary", id: nextId(), text: summary.text }, ...items.slice(at + 1)];
}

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
 * or another core's) can't say how it went. `ends[i]` = the end `loopbacks[i]` tells; `ids` = only these items were restored. */
export function settleRestoredSprouts(
  items: ChatItem[], outcomes: ReadonlyArray<Partial<SproutEnd> & { jobId: string }> | undefined, ids?: ReadonlySet<string>,
): { items: ChatItem[]; loopbacks: ReturnType<typeof sproutLoopback>[]; ends: SproutEnd[]; changed: boolean } {
  let next = items;
  const loopbacks: ReturnType<typeof sproutLoopback>[] = [];
  const ends: SproutEnd[] = [];
  let changed = false;
  for (const it of items) {
    if (!awaitsEnd(it) || ids?.has(it.id) === false) continue;
    const o = outcomes?.find((x) => x.jobId === it.jobId);
    if (o && o.status === undefined) continue;
    changed = true;
    if (!o) {
      next = next.map((x) => (x.id === it.id ? { ...it, state: "done" as const, result: SPROUT_UNKNOWN } : x));
      continue;
    }
    const end = { ...o, status: o.status!, text: o.text ?? "" };
    const r = applySproutEnd(next, end);
    next = r.items;
    if (r.loopback) { loopbacks.push(r.loopback); ends.push(end); }
  }
  return { items: next, loopbacks, ends, changed };
}

/** How long a quiet spell must be for the chat to mark where it resumed (#977). */
export const GAP_MS = 3 * 60 * 60 * 1000;
const atMs = (it: ChatItem): number => (it.kind === "user" || it.kind === "reply" || it.kind === "post") && it.at ? Date.parse(it.at) : NaN;

/** The time dividers (#977): item id → its `at`, for each item GAP_MS or more past the NEWEST
 * earlier timestamped item (not the one just above — a post lands later than its `at`). No earlier
 * time = no divider. Posts in a batch count one by one (ChatPanel draws theirs inside the fold).
 * `before` = the newest time among the earlier items that aren't in `items` (a tail's `newestAtBefore`). */
export function timeDividers(items: readonly ChatItem[], before?: string): Map<string, string> {
  const out = new Map<string, string>();
  let newest = before === undefined ? -Infinity : Date.parse(before);
  for (const it of items) {
    const t = atMs(it);
    if (Number.isNaN(t)) continue;
    if (newest > -Infinity && t - newest >= GAP_MS) out.set(it.id, (it as { at: string }).at);
    newest = Math.max(newest, t);
  }
  return out;
}

/** The newest time in `items` (ISO), as timeDividers reads it. */
export function newestAt(items: readonly ChatItem[]): string | undefined {
  const times = items.map(atMs).filter((t) => !Number.isNaN(t));
  return times.length ? new Date(Math.max(...times)).toISOString() : undefined;
}

/** Whether a message made at `at`, after `earlier`, gets a divider — so Bean gets the gap marker. */
export const resumesAfterGap = (earlier: readonly ChatItem[], at: string): boolean =>
  timeDividers([...earlier, { kind: "user", id: "\0next", text: "", at }]).has("\0next");

export type PostIn = { id: string; sprout: string; body: string; createdAt: string; kind?: "pulse" | "reminder"; seed?: { seedId: string; seedVersion: number } };

/** A Home post as a chat item. Posts drained together share `batch`. */
export function postItem(p: PostIn, batch: string | undefined, nextId: NextId): Extract<ChatItem, { kind: "post" }> {
  return {
    kind: "post", id: nextId(), postId: p.id, sprout: p.sprout, at: p.createdAt, text: cap(p.body),
    ...(batch ? { batch } : {}), ...(p.kind === "pulse" || p.kind === "reminder" ? { postKind: p.kind } : {}),
    ...(p.kind === "pulse" && validSeed(p.seed) ? { seed: { seedId: p.seed.seedId, seedVersion: p.seed.seedVersion } } : {}),
  };
}

/** Posts not already in the transcript (by post id), as items — each run of 2+ consecutive sprout
 * posts is one batch. Bean's own check-ins (`pulse`) and reminders are never batched and split a
 * run, so the fold never reorders the transcript around one. */
export function newPostItems(items: readonly ChatItem[], posts: ReadonlyArray<PostIn>, nextId: NextId): ChatItem[] {
  const held = new Set(items.flatMap((it) => (it.kind === "post" ? [it.postId] : [])));
  const fresh = posts.filter((p) => !held.has(p.id));
  const out: ChatItem[] = [];
  for (let i = 0; i < fresh.length;) {
    if (fresh[i]!.kind !== undefined) { out.push(postItem(fresh[i]!, undefined, nextId)); i++; continue; }
    let j = i;
    while (j < fresh.length && fresh[j]!.kind === undefined) j++;
    const batch = j - i > 1 ? `batch-${fresh[i]!.id}` : undefined;
    for (; i < j; i++) out.push(postItem(fresh[i]!, batch, nextId));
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
export function applyMainPull(items: ChatItem[], pull: MainPullView, gen: string | undefined, nextId: NextId): ChatItem[] {
  const held = new Set(items.flatMap((it) => (it.kind === "dm" && it.gen === gen ? [it.seq] : [])));
  // A `live:` row the desk already shows (its own reply or end row, #1583) is never added again.
  const keys = new Set(items.flatMap((it) => ((it.kind === "dm" || it.kind === "reply" || it.kind === "status") && it.turnKey ? [it.turnKey] : [])));
  const add: ChatItem[] = [];
  if (pull.cutover && !items.some((it) => it.kind === "status" && it.text === pull.cutover)) {
    add.push({ kind: "status", id: nextId(), tone: "info", text: pull.cutover });
  }
  for (const { seq, via, row, quote, turnKey, at } of pull.rows) {
    if (held.has(seq) || (turnKey && keys.has(turnKey))) continue;
    held.add(seq);
    if (turnKey) keys.add(turnKey);
    add.push({
      kind: "dm", id: nextId(), seq, via, role: row.role, text: cap(row.text), ...(row.agent ? { agent: row.agent } : {}), ...dmQuote(row.role, quote),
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
export function bindingEndedItems(e: BindingEndView, fallbackTitle: string, nextId: NextId): ChatItem[] {
  const title = e.title || fallbackTitle;
  return [
    ...(e.summary.trim() ? [{ kind: "summary", id: nextId(), text: e.summary } satisfies ChatItem] : []),
    {
      kind: "status", id: nextId(), tone: "info",
      text: e.reason === "reset" ? `#${title} was reset with /new in Discord — this chat is no longer linked.` : `Unlinked from #${title}`,
    } satisfies ChatItem,
  ];
}
