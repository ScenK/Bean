// Node-free (exported as `@bean/core/chat-transcript`): the desktop chat transcript's item types, its routing
// helpers and its limits. Host and shell types extend these, never the other way round: no import from
// `@bean/host` or `@bean/app`, and core's node modules by type only.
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
import type { SproutRunPlan } from "./sprout-trigger.js";
import type { RunKey } from "./work-view.js";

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
  steps: PlanStepState[];
  /** What's working now: an agent's turn, a command, Bean's review of a step, or the note finale. */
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
  | { kind: "proposal"; id: string; run: ProposedRun; state: "pending" | "confirmed" | "cancelled" | "expired" }
  | { kind: "delegate"; id: string; proposal: ProposedDelegate;
      state: "pending" | "starting" | "running" | "done" | "failed" | "cancelled" | "dismissed" | "expired" | "interrupted";
      taskId?: string; tail: string[]; result?: string; error?: string;
      // A failed/cancelled run's recovered final reply (#1506) — `result` stays done-only. `completionUnconfirmed`:
      // claude replied but never exited (#1505), so the work may be done — no Run again.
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
  // (chat-thread.ts): read-only, never actionable again. A delegate's Run again / Start again (#1376)
  // leaves the settled card as it is and adds a new pending card.
  // A propose_note draft awaiting confirmation — notes are never saved silently.
  // `images` = the latest chat turn's attached images (data URLs), offered for the saved note.
  // "saving" = the tap in flight; "unknown" = the connection dropped after it went out (#1540): it
  // may have saved, so it is never offered again (send/routine cards alike).
  | { kind: "note"; id: string; note: ProposedNote; state: "pending" | "saving" | "saved" | "unknown" | "dismissed" | "expired"; images?: string[] }
  // A propose_skill draft awaiting confirmation — skills are never written silently.
  | { kind: "skill"; id: string; skill: ProposedSkill; state: "pending" | "saving" | "saved" | "unknown" | "dismissed" | "expired" }
  // Bean's offer to hand the chat over to a live agent (propose_live_session) — Start runs the
  // same handoff as /claude; Not now leaves Bean in charge.
  | { kind: "offer"; id: string; offer: ProposedLiveSession; state: "pending" | "started" | "dismissed" | "expired" }
  // A propose_todo draft awaiting confirmation — todos are never queued silently. Run now / Queue
  // (#923) keep the dispatch's `jobId` (through saves): "running" = only this task is running,
  // "queued" = waiting in line; either settles ("done", `result`) when its result is pushed here.
  // "sending" = a tap in flight.
  | { kind: "todo"; id: string; todo: ProposedTodo; state: "pending" | "sending" | "queued" | "running" | "done" | "dismissed" | "expired"; jobId?: string; result?: string; open?: DashboardTarget }
  // "Run the X sprout": the run-vs-check action is frozen in `plan` (main decided it); a tap
  // triggers exactly that. `result` = the outcome line once the tap settles. `jobId` = an admitted
  // run's dispatch (#921): kept through saves, so a restored card still learns how it ended.
  // `open` = what a settled run or task did, in the Dashboard (#1795).
  // `failed`: a check that errored or never answered (its history record says failed, not checked).
  | { kind: "sprout"; id: string; plan: SproutRunPlan; state: "pending" | "sending" | "scheduled" | "running" | "done" | "dismissed" | "expired"; result?: string; jobId?: string; failed?: boolean; open?: DashboardTarget }
  // A propose_send card: main holds the body and rows (`card.id`); Send hands back the picked option.
  | { kind: "send"; id: string; card: SendCard; state: "pending" | "sending" | "sent" | "unknown" | "dismissed" | "expired" }
  // A propose_routine card (#982): main holds the draft (`card.id`); Save / Open in editor hand back the id.
  | { kind: "routine"; id: string; card: RoutineDraftCard; state: "pending" | "sending" | "saved" | "unknown" | "dismissed" | "expired" }
  // A signal or group-pause card (#1673): main holds the change (`card.id`). `notice` = why the last tap
  // changed nothing.
  | { kind: "coordination"; id: string; card: CoordinationCard; state: "pending" | "sending" | "done" | "failed" | "unknown" | "dismissed" | "expired"; notice?: string }
  // `details` expand under the row (e.g. the messages handed over to an agent). `receipt`: an ended
  // live session's CLI session, offered as Continue live; `exiting` = Bean's id for that session
  // while its child is still stopping (the button waits for its `ended` event).
  // `retry` (#1422): a failed Bean turn's error row — `turn` = the failed user item; `edit` = offer
  // Edit & resend (an action already ran, or the outcome is unknown), else Try again. Never saved.
  // A propose_plan card (#1456): Start hands the plan to the host, which runs it (plan-tasks.ts). `planId` =
  // the grant it got — dropped on restore: a reloaded chat never controls a plan again. `run` = its latest
  // state push; `error` = a refused Start or control; `sprout` = the name it was saved as (Save as Sprout).
  | { kind: "plan"; id: string; plan: InteractivePlan; state: "pending" | "starting" | "started" | "cancelled" | "expired"; planId?: string;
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
      deliveryRetry?: { rowId: string; agent: LiveCli };
      /** Continue in Discord's link outcome (#1579): `open` = linked (Open in Discord, saved); `retry` = a thread
       * opened but isn't linked, `check` = unconfirmed — session-scoped, never saved. */
      link?: { action: "open"; conversationId: string } | { action: "retry" | "check" } }
  // An automatic memory receipt: "Remembered: … · Undo". Legacy (#1214): a current core saves
  // silently (Persona's "Just remembered · Undo"); only an older core's `memoryUpdated` push still adds
  // one, and saved threads restore theirs as `kept` (no Undo). Undo deletes exactly `saved`'s ids.
  | { kind: "memory"; id: string; saved: Array<{ id: string; text: string; category?: string }>; state: "saved" | "undoing" | "undone" | "kept" }
  // A forget_memory receipt, one per deleted fact: "🧠 Forgot — … · Undo". Undo re-appends `row`
  // verbatim (same id, every field); a failed append (e.g. that id exists again) is `error` with
  // Undo still offered. `row` never reaches history (chat-thread.ts): a restored receipt is `kept`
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
