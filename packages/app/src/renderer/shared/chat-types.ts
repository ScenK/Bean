import type { PlanStateEvent } from "@bean/host";
import type { DashboardTarget } from "../../channels.js";
import { isTextDocument, MAX_TEXT_DOCUMENT_BYTES } from "@bean/core/text-document";
import type { CliName, InteractivePlan, ReactionEmoji, ImageAttachment, LiveCli, Memory, ProposedDelegate, ProposedLiveSession, ProposedNote, ProposedRun, ProposedSkill, ProposedTodo, RoutineDraftCard, CoordinationCard, SendCard, SproutRunPlan, TurnSource } from "@bean/core";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// Renderer copies of core's SUPPORTED_IMAGE_MIMES / MAX_IMAGES_PER_MESSAGE (converse.ts) —
// the renderer can't import core values (node-free bundle rule), only types. Keep in step.
const SUPPORTED_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp"];
export const MAX_IMAGES_PER_MESSAGE = 4;
/** Returns a user-facing error message for an unattachable file, or null when it's fine.
 * `attachedCount` = images already pending on this message (aggregate cap). */
export function imageFileGuard(type: string, size: number, attachedCount = 0): string | null {
  if (!SUPPORTED_IMAGE_MIMES.includes(type)) return "Only PNG, JPEG, or WebP images can be attached.";
  if (size > MAX_IMAGE_BYTES) return "Images must be 10 MB or smaller.";
  if (attachedCount >= MAX_IMAGES_PER_MESSAGE) return `At most ${MAX_IMAGES_PER_MESSAGE} images per message.`;
  return null;
}

// Renderer copy of core's MAX_PDF_BYTES / MAX_PDFS_PER_CHAT (converse.ts) — keep in step.
export const PDF_MIME = "application/pdf";
export const MAX_PDF_BYTES = 10 * 1024 * 1024;
/** A document (PDF or text file) pinned to a chat (`path` = its file on disk, "" when it has none): re-sent with every Bean turn until removed, replaced, unpinned or closed. */
export interface PinnedPdf { data: string; filename: string; size: number; path: string }
/** Agent mode: a document the agent can't read because it has no file on disk (a paste, a browser drag). */
export const DOC_NO_PATH = "That document has no file path the agent can open — attach it for Bean instead.";
/** A file that attaches as a document: a PDF by its reported type, a text file by its extension. */
export const isDocument = (type: string, name: string): boolean => type === PDF_MIME || isTextDocument(name);
/** A path's last segment, POSIX or Windows. */
export const baseName = (path: string): string => path.split(/[/\\]/).pop() ?? "";
/** A folder in the drop or paste: it reports a blank type, so one named `notes.md` would pass for a text file. */
export const hasFolder = (dt: DataTransfer | null): boolean =>
  [...(dt?.items ?? [])].some((i) => i.webkitGetAsEntry?.()?.isDirectory === true);
/** Error message for documents that can't be attached, or null. `count` = documents in this one drop/paste. */
export function docFileGuard(name: string, size: number, count = 1): string | null {
  if (count > 1) return "Only one document can be attached per chat.";
  if (isTextDocument(name)) return size === 0 ? "That file is empty." : size > MAX_TEXT_DOCUMENT_BYTES ? "Text files must be 1 MB or smaller." : null;
  if (size > MAX_PDF_BYTES) return "PDFs must be 10 MB or smaller.";
  return null;
}
/** "820 KB" / "3.4 MB" for a file chip. */
export const formatSize = (bytes: number): string =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** Read a picked image (or document — any file reads the same) into an attachment + full data URL for its composer thumbnail. */
export function readImageFile(file: File): Promise<{ attachment: ImageAttachment; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const dataUrl = String(reader.result);
      const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      resolve({ attachment: { data: base64, mimeType: file.type }, dataUrl });
    };
    reader.readAsDataURL(file);
  });
}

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
      run?: Omit<PlanStateEvent, "mountId" | "planId" | "command">; error?: string; sprout?: string }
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

/** Whether this item opens a run of same-agent bubbles — only a run's first bubble shows the
 * avatar. Any other item (user turn, status, card) ends the run. */
export function startsAgentRun(items: ChatItem[], i: number): boolean {
  const agent = itemAgent(items[i]!);
  const prev = items[i - 1];
  return agent !== undefined && (prev === undefined || itemAgent(prev) !== agent);
}

// Unique across renderer loads, not just within one: Home's main log (#997) keys turns by item id for
// good, so a reopened chat's `item-8` must never match an earlier load's.
const LOAD = crypto.randomUUID().slice(0, 8);
let counter = 0;
export function newId(): string {
  counter += 1;
  return `item-${LOAD}-${counter}`;
}

export function insertDroppedPath(value: string, path: string, start: number, end: number): { value: string; cursor: number } {
  const before = value.slice(0, start);
  const after = value.slice(end);
  const left = before && !/\s$/.test(before) ? `${before} ` : before;
  const right = after.replace(/^\s+/, "");
  const inserted = `${path} `;
  return { value: `${left}${inserted}${right}`, cursor: left.length + inserted.length };
}
