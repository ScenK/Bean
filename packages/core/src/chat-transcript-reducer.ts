// Node-free, part of `@bean/core/chat-transcript`: the transcript's one state machine (#1870). Pure and
// deterministic: every id and time comes in with the action, and IO goes out as effects the shell runs once.
// An action that changes nothing (a duplicate, a stale answer) returns the very same state, without effects.
import {
  addDelegateProposal, adoptContinued, applyDelegateEventToItems, applyMainPull, applySproutEnd, attachDelegateTaskId, awayBatch, bindingEndedItems, boundLive,
  commitDelegateStart, continuedDelegateItems, continuedRows, continuedTo, expirePending, failedTurnRow, markDelegateStarting, newPostItems, pdfAskAgain,
  placeContinued, placeSummary, restoredPdf, retryRow, runAgainCardId, runAgainItems, settleRestoredSprouts, stoppedTurnRow, withBootstrapSummary, withReaction,
} from "./chat-transcript.js";
import type {
  BindingEndView, ChatItem, DelegateUpdate, FailedTurn, MainPullView, NextId, PostIn, QueuedMessage, QueuedSend, ReactionName, SproutEnd, SproutOutcome, UserItem,
} from "./chat-transcript.js";
import type { ProposedDelegate } from "./converse.js";
import type { CoordinationCard } from "./coordination-cards.js";
import type { CliName } from "./launcher.js";
import type { Memory } from "./memory/memory.js";
import type { SproutRunPlan } from "./sprout-trigger.js";

/** `queue` = messages typed while Bean answers, "Not read yet": never in `items`, so no save, model history or
 * handoff holds one before it is sent. */
export interface TranscriptState { items: readonly ChatItem[]; queue: readonly QueuedMessage[] }

type MemoryItem = Extract<ChatItem, { kind: "memory" }>;
type ForgotItem = Extract<ChatItem, { kind: "forgot" }>;
type ReplyItem = Extract<ChatItem, { kind: "reply" }>;
type DelegateItem = Extract<ChatItem, { kind: "delegate" }>;
type SproutItem = Extract<ChatItem, { kind: "sprout" }>;
/** A status row to append, its id included. */
export type StatusRow = Omit<Extract<ChatItem, { kind: "status" }>, "kind">;

/** The confirm cards `card` actions move (`delegate`, `sprout` and plans have steps of their own). */
export type ConfirmCard = Extract<ChatItem, { kind: "proposal" | "note" | "skill" | "send" | "routine" | "coordination" | "todo" | "offer" }>;
type TodoItem = Extract<ChatItem, { kind: "todo" }>;
/** How a claimed card's action ended. "unknown" = the connection dropped after it went out: never offered again. */
export type CardOutcome =
  | { kind: "note" | "skill" | "routine"; state: "saved" | "unknown" }
  | { kind: "send"; state: "sent" | "unknown" }
  | { kind: "coordination"; state: "done" | "failed" | "unknown"; notice?: string }
  | { kind: "todo"; state: "queued" | "running"; jobId: string; result: string; held?: TodoItem["todo"]["held"] };

/** `id` = the new row's id. An action that may add several rows names the first `id`, then `id.1`, `id.2`, … */
export type TranscriptAction =
  // Base. `restore`: a saved chat's items (restoreItems), put before whatever the chat already shows; `id` = the
  // row asking for its document again.
  | { type: "restore"; id: string; items: readonly ChatItem[] }
  | { type: "appendSystem"; row: StatusRow }
  /** `undrained` = Home post ids no save has drained yet; `unacked` = item ids not on the main log yet: both are kept. */
  | { type: "trim"; undrained: ReadonlySet<string>; unacked: ReadonlySet<string> }
  /** Takes a row that no longer applies back out (a failed open being retried, a notice that's over). */
  | { type: "clearTransient"; id: string }
  // Receipts. `saved` adds one; `undo` asks for the IO; the other steps are its answer.
  | { type: "memory"; step: "saved"; id: string; saved: MemoryItem["saved"] }
  | { type: "memory"; step: "undo"; id: string }
  | { type: "memory"; step: "undone"; id: string }
  | { type: "memory"; step: "undoFailed"; id: string; row: StatusRow }
  | { type: "forgot"; step: "saved"; id: string; row: Memory }
  | { type: "forgot"; step: "undo"; id: string }
  | { type: "forgot"; step: "restored"; id: string }
  | { type: "forgot"; step: "undoFailed"; id: string; error: string }
  // Home and linked threads.
  | { type: "homePosts"; id: string; posts: readonly PostIn[] }
  | { type: "mainPull"; id: string; pull: MainPullView }
  /** `gen` = the rows' dedupe generation; `reset` = the log restarted under the cursor; `awayId` = the
   * "While you were away" row's id while a reopened chat catches up. */
  | { type: "boundPull"; id: string; pull: MainPullView; gen: string; reset: boolean; awayId?: string }
  | { type: "bindingEnded"; id: string; end: BindingEndView; fallbackTitle: string }
  // Continue in Discord: `moved` = the chat itself went (read-only from here); `link` = a link's outcome, in place
  // of the row `replace`; `reconnected` = linked back to its thread, `session` = that thread's agent session.
  | { type: "continued"; step: "moved"; id: string; threadId: string; title: string; partial: boolean; note?: StatusRow }
  | { type: "continued"; step: "link"; row: StatusRow; replace?: string }
  | { type: "continued"; step: "reconnected"; session?: StatusRow }
  | { type: "taskLink"; id: string; threadId: string; title: string }
  // Messages waiting for Bean's turn. `dequeue`: `ids` leave (sent, or back in the composer), `unsent` stay as "Not sent".
  | { type: "bean"; step: "enqueueTyped"; message: QueuedMessage }
  | { type: "bean"; step: "dequeue"; ids: readonly string[]; unsent?: readonly string[] }
  | { type: "bean"; step: "clearQueue" }
  /** Their document was unpinned: these messages, and the rows they share, go without it. */
  | { type: "bean"; step: "unpin"; ids: readonly string[] }
  // A Bean turn. `working` starts one: `user` = its new row, or the id of the fan-out row it answers (with the document it attaches).
  | { type: "bean"; step: "working"; id: string; text: string; user: UserItem | { id: string; pdf?: UserItem["pdf"] } }
  /** What Bean is at, on the working bubble. */
  | { type: "bean"; step: "progress"; text: string }
  /** The turn came back: `working` goes, `reply` lands (absent = no words, or it failed), `marker` = the gap line it
   * went out under, `summary` = a new rolling summary (row `id`) of the first `covers` turns, turn i from item `owners[i]`. */
  | { type: "bean"; step: "reply"; id: string; working: string; turn: string; marker?: string; reply?: ReplyItem;
      owners: readonly string[]; summary?: { text: string; covers: number } }
  /** A task chat's gathered context: its status row settles, `brief` becomes the opening summary (row `id`). */
  | { type: "bean"; step: "summary"; id: string; row: StatusRow; brief?: string }
  | { type: "bean"; step: "stop"; id: string; turn: string; edit: boolean; actionsRan?: boolean; unpinned?: string }
  /** The turn failed: `working` goes, the row offering Try again / Edit & resend lands. */
  | { type: "bean"; step: "failRetry"; id: string; working: string; turn: string; failure: FailedTurn; doc?: string }
  /** Try again on row `id`: it goes, and so does its turn (sent again as a new one) unless `keepTurn`. */
  | { type: "bean"; step: "retry"; id: string; keepTurn: boolean }
  /** Bean's leg of the fan-out row `turn` won't run: it stops waiting, and `row` says so. */
  | { type: "bean"; step: "strand"; turn: string; row: StatusRow }
  | { type: "bean"; step: "reaction"; id: string; name: ReactionName; on: boolean }
  // Confirm cards. `propose` adds a turn's cards in order; `claim` holds one to a single tap (a queued todo may be
  // claimed again, to run past its hold); then `settle`, or `retry` offers it again (`card` = its new version).
  | { type: "card"; step: "propose"; cards: readonly ChatItem[] }
  | { type: "card"; step: "claim"; id: string }
  | { type: "card"; step: "settle"; id: string; outcome: CardOutcome }
  | { type: "card"; step: "retry"; id: string; changed?: { card: CoordinationCard; notice: string } }
  | { type: "card"; step: "dismiss"; id: string }
  // Delegate runs. `propose` adds a card (`lead` = the line above it when no Bean turn said one); `starting` = Start
  // was pressed, with what the run commits to; then `attachTaskId` (`buffered` = its events that beat the id here) or `startFailed`.
  | { type: "delegate"; step: "propose"; id: string; proposal: ProposedDelegate; lead?: ReplyItem }
  | { type: "delegate"; step: "starting"; id: string; prompt: string; choice: { projectPath: string; model?: string; effort?: string; cli?: CliName } }
  | { type: "delegate"; step: "attachTaskId"; id: string; taskId: string; instruction: string; buffered: readonly DelegateUpdate[] }
  | { type: "delegate"; step: "startFailed"; id: string; error: string }
  /** A run's push, for the card holding its task. `id` = the row it may add: a continuation's card, or what a refused resume leaves. */
  | { type: "delegate"; step: "event"; id: string; event: DelegateUpdate }
  /** A follow-up the host already resumed goes last: the card its push made, or a new one (`id`). */
  | { type: "delegate"; step: "continued"; id: string; taskId: string; proposal: ProposedDelegate; buffered: readonly DelegateUpdate[] }
  /** One of a settled run's generated images loaded. */
  | { type: "delegate"; step: "image"; taskId: string; image: { path: string; dataUrl: string } }
  /** Run again on card `id`: a new card `card` after `lead`. */
  | { type: "delegate"; step: "retry"; id: string; card: string; lead: ReplyItem }
  | { type: "delegate"; step: "dismiss"; id: string }
  /** Runs a restart cut off, told as replies so a later "retry" has their instruction. */
  | { type: "delegate"; step: "interrupted"; id: string; at: string; notices: ReadonlyArray<{ text: string; display: string }> }
  // Sprout cards. `claim` holds one to a single tap; then `admit` (its run started, as `jobId`), `settle` (over without a
  // run to wait for) or `hold` (held since: offered again). `end` = a run's end, for the sprout or todo card with its job.
  | { type: "sprout"; step: "propose"; id: string; plan: SproutRunPlan }
  | { type: "sprout"; step: "claim"; id: string }
  | { type: "sprout"; step: "admit"; id: string; jobId: string }
  | { type: "sprout"; step: "settle"; id: string; state: "done" | "scheduled"; result: string; failed?: boolean }
  | { type: "sprout"; step: "hold"; id: string; held: NonNullable<SproutRunPlan["held"]> }
  | { type: "sprout"; step: "end"; end: SproutEnd }
  /** The restored items `ids`, against the host's record of their runs (none = it has no record of any). */
  | { type: "sprout"; step: "reconcileRestored"; ids: ReadonlySet<string>; outcomes?: readonly SproutOutcome[] }
  | { type: "sprout"; step: "dismiss"; id: string };

/** What the shell does after a transition, once; `id` = the item (or the action's id) it is for. */
export type TranscriptEffect =
  /** Save the chat now, not at the next debounce. */
  | { type: "save"; id: string }
  /** Delete these facts, then answer with `memory` `undone` / `undoFailed`. */
  | { type: "deleteMemories"; id: string; saved: MemoryItem["saved"] }
  /** Put this fact back, then answer with `forgot` `restored` / `undoFailed`. */
  | { type: "restoreMemory"; id: string; row: Memory }
  /** A run ended: `send` tells Bean how, as a turn of its own. Once per task or job. */
  | { type: "delegateLoopback"; id: string; taskId: string; outcome: "done" | "failed" | "cancelled"; instruction: string; send: QueuedSend }
  | { type: "sproutLoopback"; id: string; jobId: string; outcome: string; send: QueuedSend };

export interface TranscriptResult { state: TranscriptState; effects?: readonly TranscriptEffect[] }

const idsFrom = (id: string): NextId => {
  let n = 0;
  return () => (n++ === 0 ? id : `${id}.${n - 1}`);
};

const CLAIMED: { [K in ConfirmCard["kind"]]: Extract<ConfirmCard, { kind: K }>["state"] } = {
  proposal: "confirmed", offer: "started", note: "saving", skill: "saving", send: "sending", routine: "sending", coordination: "sending", todo: "sending",
};
const isConfirmCard = (it: ChatItem): it is ConfirmCard => Object.hasOwn(CLAIMED, it.kind);
/** A claimed card's state; a todo already queued keeps its job, so it stays a card that awaits its end. */
const claimed = (it: ConfirmCard): string => (it.kind === "todo" && it.jobId ? "running" : CLAIMED[it.kind]);

export function reduceTranscript(state: TranscriptState, action: TranscriptAction): TranscriptResult {
  const items = state.items as ChatItem[]; // the helpers below take a plain array but never write to it
  const same: TranscriptResult = { state };
  const has = (id: string): boolean => items.some((it) => it.id === id);
  const to = (next: readonly ChatItem[], ...effects: TranscriptEffect[]): TranscriptResult =>
    (next === items ? same : { state: { ...state, items: next }, ...(effects.length ? { effects } : {}) });
  const append = (row: ChatItem, ...effects: TranscriptEffect[]): TranscriptResult => (has(row.id) ? same : to([...items, row], ...effects));
  const put = (row: ChatItem): ChatItem[] => items.map((it) => (it.id === row.id ? row : it));

  switch (action.type) {
    case "restore": {
      const doc = restoredPdf(action.items);
      const rows: ChatItem[] = [...action.items, ...(doc ? [{ kind: "status" as const, id: action.id, tone: "info" as const, text: pdfAskAgain(doc) }] : [])];
      return rows.length === 0 || rows.some((it) => has(it.id)) ? same : to([...rows, ...items]);
    }
    case "appendSystem":
      return append({ kind: "status", ...action.row });
    case "trim":
      return to(boundLive(items, action.undrained, () => action.unacked));
    case "clearTransient":
      return has(action.id) ? to(items.filter((it) => it.id !== action.id)) : same;

    case "memory": {
      if (action.step === "saved") return append({ kind: "memory", id: action.id, saved: action.saved, state: "saved" });
      const it = items.find((x): x is MemoryItem => x.kind === "memory" && x.id === action.id);
      if (it?.state !== (action.step === "undo" ? "saved" : "undoing")) return same;
      if (action.step === "undo") return to(put({ ...it, state: "undoing" }), { type: "deleteMemories", id: it.id, saved: it.saved });
      if (action.step === "undone") return to(put({ ...it, state: "undone" }));
      return to([...put({ ...it, state: "saved" }), { kind: "status", ...action.row }]);
    }
    case "forgot": {
      if (action.step === "saved") return append({ kind: "forgot", id: action.id, text: action.row.text, row: action.row, state: "saved" });
      const it = items.find((x): x is ForgotItem => x.kind === "forgot" && x.id === action.id);
      if (action.step === "undo") {
        if (!it?.row || (it.state !== "saved" && it.state !== "error")) return same;
        return to(put({ ...it, state: "undoing", error: undefined }), { type: "restoreMemory", id: it.id, row: it.row });
      }
      if (it?.state !== "undoing") return same;
      return to(put(action.step === "restored" ? { ...it, state: "restored" } : { ...it, state: "error", error: action.error }));
    }

    case "homePosts": {
      const fresh = newPostItems(items, action.posts, idsFrom(action.id));
      return fresh.length ? to([...items, ...fresh], { type: "save", id: action.id }) : same;
    }
    case "mainPull":
      return to(applyMainPull(items, action.pull, undefined, idsFrom(action.id)), { type: "save", id: action.id });
    case "boundPull": {
      const pulled = applyMainPull(items, action.reset ? { ...action.pull, trimmed: true } : action.pull, action.gen, idsFrom(action.id));
      return to(action.awayId ? awayBatch(items, pulled, action.awayId) : pulled, { type: "save", id: action.id });
    }
    case "bindingEnded":
      return has(action.id) ? same
        : to([...items, ...bindingEndedItems(action.end, action.fallbackTitle, idsFrom(action.id))], { type: "save", id: action.id });

    case "continued": {
      if (action.step === "moved") {
        if (continuedTo(items)) return same;
        const note: ChatItem[] = action.note ? [{ kind: "status", ...action.note }] : [];
        return to([...expirePending(items), ...note, ...continuedRows(action.threadId, action.title, action.partial, idsFrom(action.id))], { type: "save", id: action.id });
      }
      if (action.step === "link") {
        if (has(action.row.id)) return same;
        return to([...items.filter((it) => it.id !== action.replace), { kind: "status", ...action.row }], { type: "save", id: action.row.id });
      }
      const pointer = continuedTo(items);
      if (!pointer) return same;
      const session = action.session?.receipt?.sessionId;
      const held = items.some((it) => (it.kind === "status" || it.kind === "delegate") && it.receipt?.sessionId === session);
      return to([
        ...items.filter((it) => it.kind !== "continued"), ...(action.session && !held ? [{ kind: "status" as const, ...action.session }] : []),
      ], { type: "save", id: pointer.id });
    }
    case "taskLink":
      return append({ kind: "task-link", id: action.id, threadId: action.threadId, title: action.title }, { type: "save", id: action.id });
    case "bean":
      return beanStep(state, action);
    case "card":
      return cardStep(state, action);
    case "delegate":
      return delegateStep(state, action);
    case "sprout":
      return sproutStep(state, action);
    default: {
      const unknown: never = action;
      throw new Error(`Unknown transcript action: ${JSON.stringify(unknown)}`);
    }
  }
}

function beanStep(state: TranscriptState, action: Extract<TranscriptAction, { type: "bean" }>): TranscriptResult {
  const items = state.items as ChatItem[];
  const same: TranscriptResult = { state };
  const to = (next: readonly ChatItem[], queue = state.queue): TranscriptResult => ({ state: { items: next, queue } });
  const has = (id: string): boolean => items.some((it) => it.id === id);
  const without = (id: string): ChatItem[] => items.filter((it) => it.id !== id);

  switch (action.step) {
    case "enqueueTyped":
      return state.queue.some((m) => m.id === action.message.id) ? same : to(items, [...state.queue, action.message]);
    case "dequeue": {
      const marks = (m: QueuedMessage): boolean => !m.unsent && action.unsent?.includes(m.id) === true;
      if (!state.queue.some((m) => action.ids.includes(m.id) || marks(m))) return same;
      return to(items, state.queue.flatMap((m) => (action.ids.includes(m.id) ? [] : [marks(m) ? { ...m, unsent: true as const } : m])));
    }
    case "clearQueue":
      return state.queue.length ? to(items, []) : same;
    case "unpin": {
      const pinned = (x: ChatItem | QueuedMessage): boolean => action.ids.includes(x.id) && "pdf" in x && x.pdf !== undefined;
      const rows = items.some(pinned);
      const queued = state.queue.some(pinned);
      if (!rows && !queued) return same;
      return to(rows ? items.map((it) => (pinned(it) ? { ...it, pdf: undefined } as ChatItem : it)) : items,
        queued ? state.queue.map((m) => (pinned(m) ? { ...m, pdf: undefined } : m)) : state.queue);
    }
    case "working": {
      if (has(action.id)) return same;
      const { user } = action;
      const rows: ChatItem[] = "kind" in user ? [...items, user]
        : items.map((it) => (it.id === user.id && it.kind === "user" ? { ...it, beanQueued: undefined, ...(user.pdf ? { pdf: user.pdf } : {}) } : it));
      return to([...rows, { kind: "working", id: action.id, text: action.text }]);
    }
    case "progress":
      return items.some((it) => it.kind === "working" && it.text !== action.text)
        ? to(items.map((it) => (it.kind === "working" ? { ...it, text: action.text } : it))) : same;
    case "reply": {
      const { reply, marker } = action;
      // A reply always lands, even should its bubble be gone; the same answer again changes nothing.
      if (reply ? has(reply.id) : !has(action.working)) return same;
      const rows = without(action.working).map((it) => (marker && it.id === action.turn && it.kind === "user" ? { ...it, marker } : it));
      return to([...placeSummary(rows, action.owners, action.summary, () => action.id), ...(reply ? [reply] : [])]);
    }
    case "summary": {
      const { row, brief } = action;
      const old = items.find((it): it is Extract<ChatItem, { kind: "status" }> => it.id === row.id && it.kind === "status");
      if (!old || old.text === row.text) return same;
      const rows = items.map((it) => (it === old ? { ...old, ...row } : it));
      return to(brief ? withBootstrapSummary(rows, brief, () => action.id) : rows);
    }
    case "stop":
      return has(action.id) ? same : to([...items, stoppedTurnRow(action.id, action.turn, action.edit, action.actionsRan, action.unpinned)]);
    case "failRetry":
      return has(action.id) ? same : to([...without(action.working), failedTurnRow(action.id, action.turn, action.failure, action.doc)]);
    case "retry": {
      const hit = retryRow(items);
      return hit?.row.id !== action.id ? same : to(items.filter((it) => it.id !== action.id && (action.keepTurn || it.id !== hit.turn.id)));
    }
    case "strand":
      return has(action.row.id) ? same
        : to([...items.map((it) => (it.id === action.turn && it.kind === "user" ? { ...it, beanQueued: undefined } : it)), { kind: "status", ...action.row }]);
    case "reaction": {
      const it = items.find((x) => x.id === action.id);
      if (!it || (it.kind !== "reply" && it.kind !== "post" && it.kind !== "dm")) return same;
      if ((it.reactions?.includes(action.name) ?? false) === action.on) return same;
      return to(items.map((x) => (x === it ? withReaction(it, action.name, action.on) : x)));
    }
    default: {
      const unknown: never = action;
      throw new Error(`Unknown bean step: ${JSON.stringify(unknown)}`);
    }
  }
}

function cardStep(state: TranscriptState, action: Extract<TranscriptAction, { type: "card" }>): TranscriptResult {
  const items = state.items as ChatItem[];
  const same: TranscriptResult = { state };
  const to = (next: readonly ChatItem[]): TranscriptResult => ({ state: { ...state, items: next } });

  if (action.step === "propose") {
    const fresh = action.cards.filter((c) => !items.some((it) => it.id === c.id));
    if (!fresh.length) return same;
    // A revised plan replaces the last one: only the newest card can start.
    const rows = !fresh.some((c) => c.kind === "plan") ? items
      : items.map((it) => (it.kind === "plan" && it.state === "pending" ? { ...it, state: "expired" as const } : it));
    // A note offers the images from the chat's latest turn that had any (chatops does the same).
    const images = items.findLast((it): it is UserItem => it.kind === "user" && (it.images?.length ?? 0) > 0)?.images;
    return to([...rows, ...fresh.map((c) => (c.kind === "note" && images ? { ...c, images } : c))]);
  }

  const it = items.find((x): x is ConfirmCard => x.id === action.id && isConfirmCard(x));
  if (!it) return same;
  const put = (patch: object): TranscriptResult => to(items.map((x) => (x === it ? { ...it, ...patch } as ChatItem : x)));
  const waiting = it.state === "pending" || (it.kind === "todo" && it.state === "queued");
  switch (action.step) {
    case "claim":
      return waiting ? put({ state: claimed(it) }) : same;
    case "dismiss":
      return it.state === "pending" ? put({ state: it.kind === "proposal" ? "cancelled" : "dismissed" }) : same;
    case "settle": {
      const { outcome } = action;
      if (it.kind !== outcome.kind || it.state !== claimed(it)) return same;
      if (outcome.kind === "coordination") return put({ state: outcome.state, notice: outcome.notice });
      if (outcome.kind !== "todo" || it.kind !== "todo") return put({ state: outcome.state });
      const { state: now, jobId, result, held } = outcome;
      if (it.state === now && it.jobId === jobId && it.result === result) return same;
      return put({ state: now, jobId, result, ...(held ? { todo: { ...it.todo, held } } : {}) });
    }
    case "retry":
      if (it.kind === "proposal" || it.kind === "offer" || it.state !== claimed(it)) return same;
      return put({ state: it.kind === "todo" && it.jobId ? "queued" : "pending", ...(it.kind === "coordination" ? action.changed : {}) });
    default: {
      const unknown: never = action;
      throw new Error(`Unknown card step: ${JSON.stringify(unknown)}`);
    }
  }
}

function delegateStep(state: TranscriptState, action: Extract<TranscriptAction, { type: "delegate" }>): TranscriptResult {
  const items = state.items as ChatItem[];
  const same: TranscriptResult = { state };
  const has = (id: string): boolean => items.some((it) => it.id === id);
  const to = (next: readonly ChatItem[], effects: TranscriptEffect[] = []): TranscriptResult =>
    ({ state: { ...state, items: next }, ...(effects.length ? { effects } : {}) });
  const card = (id: string): DelegateItem | undefined => items.find((it): it is DelegateItem => it.kind === "delegate" && it.id === id);
  const taskIn = (rows: readonly ChatItem[], taskId: string): DelegateItem | undefined =>
    rows.find((it): it is DelegateItem => it.kind === "delegate" && it.taskId === taskId);
  const put = (it: DelegateItem, patch: Partial<DelegateItem>): TranscriptResult => to(items.map((x) => (x === it ? { ...it, ...patch } : x)));
  /** The run's outcome turn, from its card as it settled. */
  const loopback = (rows: readonly ChatItem[], taskId: string, send: QueuedSend): TranscriptEffect[] => {
    const it = taskIn(rows, taskId);
    if (it?.state !== "done" && it?.state !== "failed" && it?.state !== "cancelled") return [];
    return [{ type: "delegateLoopback", id: it.id, taskId, outcome: it.state, instruction: it.proposal.instruction, send }];
  };

  switch (action.step) {
    case "propose":
      return has(action.id) ? same : to(addDelegateProposal(action.lead ? [...items, action.lead] : items, action.proposal, action.id));
    case "starting":
      if (card(action.id)?.state !== "pending") return same;
      return to(markDelegateStarting(commitDelegateStart(items, action.id, action.prompt, action.choice), action.id));
    case "attachTaskId": {
      const it = card(action.id);
      if (!it || it.taskId !== undefined) return same;
      const nextId = idsFrom(action.id);
      nextId(); // the card's own
      const r = attachDelegateTaskId(items, action.id, action.taskId, action.instruction, [...action.buffered], nextId);
      return to(r.items, r.loopbacks.flatMap((send) => loopback(r.items, action.taskId, send)));
    }
    case "startFailed": {
      const it = card(action.id);
      return it?.state === "starting" ? put(it, { state: "failed", error: action.error }) : same;
    }
    case "event": {
      const { event } = action;
      const adopted = adoptContinued(items, event, action.id, idsFrom(action.id));
      if (adopted) return to(adopted);
      if (event.type === "started") return same;
      const r = applyDelegateEventToItems(items, event, idsFrom(action.id));
      if (r.items === items) return same;
      return to(r.items, event.type === "output" ? [] : [
        { type: "save", id: taskIn(items, event.taskId)!.id }, ...(r.loopback ? loopback(r.items, event.taskId, r.loopback) : []),
      ]);
    }
    case "continued": {
      if (taskIn(items, action.taskId)) return items.at(-1) === taskIn(items, action.taskId) ? same : to(placeContinued(items, action.taskId, []));
      const r = continuedDelegateItems(action, action.id, [...action.buffered], idsFrom(`${action.id}.1`));
      return to([...items, ...r.items], r.loopbacks.flatMap((send) => loopback(r.items, action.taskId, send)));
    }
    case "image": {
      const it = taskIn(items, action.taskId);
      const { image } = action;
      if (!it?.agentImages?.includes(image.path) || it.images?.some((x) => x.path === image.path)) return same;
      return put(it, { images: [...(it.images ?? []), image] });
    }
    case "retry":
      return has(action.card) || runAgainCardId(items, false) !== action.id ? same : to(runAgainItems(items, action.id, action.card, action.lead));
    case "dismiss": {
      const it = card(action.id);
      return it?.state === "pending" ? put(it, { state: "dismissed" }) : same;
    }
    case "interrupted": {
      if (has(action.id) || !action.notices.length) return same;
      const nextId = idsFrom(action.id);
      return to([...items, ...action.notices.map((n) => ({ kind: "reply" as const, id: nextId(), text: n.text, display: n.display, at: action.at }))]);
    }
    default: {
      const unknown: never = action;
      throw new Error(`Unknown delegate step: ${JSON.stringify(unknown)}`);
    }
  }
}

function sproutStep(state: TranscriptState, action: Extract<TranscriptAction, { type: "sprout" }>): TranscriptResult {
  const items = state.items as ChatItem[];
  const same: TranscriptResult = { state };
  const to = (next: readonly ChatItem[], ...effects: TranscriptEffect[]): TranscriptResult =>
    ({ state: { ...state, items: next }, ...(effects.length ? { effects } : {}) });
  const loopback = ({ jobId, status }: SproutEnd, send: QueuedSend): TranscriptEffect =>
    ({ type: "sproutLoopback", id: items.find((it) => "jobId" in it && it.jobId === jobId)!.id, jobId, outcome: status, send });

  if (action.step === "propose") {
    return items.some((it) => it.id === action.id) ? same : to([...items, { kind: "sprout", id: action.id, plan: action.plan, state: "pending" }]);
  }
  if (action.step === "end") {
    const r = applySproutEnd(items, action.end);
    if (!r.loopback) return same;
    const effect = loopback(action.end, r.loopback);
    return to(r.items, { type: "save", id: effect.id }, effect);
  }
  if (action.step === "reconcileRestored") {
    const r = settleRestoredSprouts(items, action.outcomes, action.ids);
    if (!r.changed) return same;
    const first = items.find((it, i) => it !== r.items[i])!;
    return to(r.items, { type: "save", id: first.id }, ...r.ends.map((end, i) => loopback(end, r.loopbacks[i]!)));
  }

  const it = items.find((x): x is SproutItem => x.kind === "sprout" && x.id === action.id);
  if (!it) return same;
  const put = (patch: Partial<SproutItem>, ...effects: TranscriptEffect[]): TranscriptResult => to(items.map((x) => (x === it ? { ...it, ...patch } : x)), ...effects);
  /** Tapped, and no answer yet. */
  const claimed = (it.state === "sending" || it.state === "running") && it.jobId === undefined;
  switch (action.step) {
    case "claim":
      return it.state === "pending" ? put({ state: it.plan.once ? "sending" : "running" }) : same;
    case "admit":
      return claimed ? put({ jobId: action.jobId }, { type: "save", id: it.id }) : same;
    case "settle":
      return claimed ? put({ state: action.state, result: action.result, ...(action.failed ? { failed: true } : {}) }) : same;
    case "hold":
      return claimed ? put({ state: "pending", plan: { ...it.plan, held: action.held } }) : same;
    case "dismiss":
      return it.state === "pending" ? put({ state: "dismissed" }) : same;
    default: {
      const unknown: never = action;
      throw new Error(`Unknown sprout step: ${JSON.stringify(unknown)}`);
    }
  }
}
