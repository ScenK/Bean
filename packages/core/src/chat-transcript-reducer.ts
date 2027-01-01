// Node-free, part of `@bean/core/chat-transcript`: the transcript's one state machine (#1870). Pure and
// deterministic: every id and time comes in with the action, and IO goes out as effects the shell runs once.
// An action that changes nothing (a duplicate, a stale answer) returns the very same state, without effects.
import {
  addDelegateProposal, adoptContinued, adoptPlan, applyLiveEvent, applyDelegateEventToItems, applyMainPull, applySproutEnd, attachDelegateTaskId, awayBatch, bindingEndedItems, boundLive,
  commitDelegateStart, commitTurn, consumeLive, continuedDelegateItems, continuedRows, continuedTo, editCard, ensureStreaming, expirePending, failedTurnRow, isLiveAgent, markDelegateStarting, newPostItems, pdfAskAgain, planEnded,
  placeContinued, placeSummary, restoredPdf, retryRow, runAgainCardId, runAgainItems, settleRestoredSprouts, stampLive, stoppedTurnRow, userLiveFor, userTargets,
  withBootstrapSummary, withoutPending, withReaction, withReassigned, withTargets,
} from "./chat-transcript.js";
import type {
  BindingEndView, CardEdit, ChatItem, DelegateUpdate, DeviceKind, FailedTurn, LiveStamp, LiveUpdate, MainPullView, NextId, PlanItem, PlanUpdate, PostIn, QueuedMessage, QueuedSend, ReactionName, SproutEnd, SproutOutcome, UserItem,
} from "./chat-transcript.js";
import type { ProposedDelegate } from "./converse.js";
import type { CoordinationCard } from "./coordination-cards.js";
import type { CliName } from "./launcher.js";
import type { LiveCli } from "./live-session.js";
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
  | { kind: "offer"; state: "started" }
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
  // claimed again, to run past its hold); then `settle`, or `retry` offers it again (`card` = its new version, on a row `id` of its own, so a tap on the old one can't confirm it).
  | { type: "card"; step: "propose"; cards: readonly ChatItem[] }
  /** `actedBy` = the device of the tap. `edits` go onto the card with it, so what runs is what the card shows. */
  | { type: "card"; step: "claim"; id: string; actedBy?: DeviceKind; edits?: CardEdit }
  | { type: "card"; step: "settle"; id: string; outcome: CardOutcome }
  | { type: "card"; step: "retry"; id: string; error?: string; changed?: { id: string; card: CoordinationCard; notice: string } }
  | { type: "card"; step: "dismiss"; id: string; actedBy?: DeviceKind }
  /** What the user changed on a waiting card (a delegate's too). */
  | { type: "card"; step: "edit"; id: string; edits: CardEdit }
  // Delegate runs. `propose` adds a card (`lead` = the line above it when no Bean turn said one); `starting` = Start
  // was pressed, with what the run commits to; then `attachTaskId` (`buffered` = its events that beat the id here) or `startFailed`.
  | { type: "delegate"; step: "propose"; id: string; proposal: ProposedDelegate; lead?: ReplyItem }
  | { type: "delegate"; step: "starting"; id: string; prompt: string; choice: { projectPath: string; model?: string; effort?: string; cli?: CliName }; actedBy?: DeviceKind }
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
  | { type: "delegate"; step: "dismiss"; id: string; actedBy?: DeviceKind }
  /** Runs a restart cut off, told as replies so a later "retry" has their instruction. */
  | { type: "delegate"; step: "interrupted"; id: string; at: string; notices: ReadonlyArray<{ text: string; display: string }> }
  // Sprout cards. `claim` holds one to a single tap; then `admit` (its run started, as `jobId`), `settle` (over without a
  // run to wait for) or `hold` (held since: offered again). `end` = a run's end, for the sprout or todo card with its job.
  | { type: "sprout"; step: "propose"; id: string; plan: SproutRunPlan }
  | { type: "sprout"; step: "claim"; id: string; actedBy?: DeviceKind }
  | { type: "sprout"; step: "admit"; id: string; jobId: string }
  | { type: "sprout"; step: "settle"; id: string; state: "done" | "scheduled"; result: string; failed?: boolean }
  | { type: "sprout"; step: "hold"; id: string; held: NonNullable<SproutRunPlan["held"]> }
  | { type: "sprout"; step: "end"; end: SproutEnd }
  /** The restored items `ids`, against the host's record of their runs (none = it has no record of any). */
  | { type: "sprout"; step: "reconcileRestored"; ids: ReadonlySet<string>; outcomes?: readonly SproutOutcome[] }
  | { type: "sprout"; step: "dismiss"; id: string; actedBy?: DeviceKind }
  // Live agent sessions. `session` = Bean's id for one; `key` = the shell's for it, known before that id is.
  /** A message to one or several agents, with who hasn't read it yet. */
  | { type: "live"; step: "appendUserTargets"; row: UserItem }
  /** Row `row` waits for `agent`'s session `key` ("Not read yet"); `stamp` = that session, once its CLI confirmed it. */
  | { type: "live"; step: "pending"; row: string; agent: LiveCli; key: string; stamp?: LiveStamp }
  /** Nobody waits any more: `agent`'s mark goes from the rows sent to session `key`, or from row `row`. */
  | { type: "live"; step: "released"; agent: LiveCli; key?: string; row?: string }
  /** Messages no agent accepted leave the transcript (their drafts go back to the composer). */
  | { type: "live"; step: "handBack"; ids: readonly string[] }
  /** `agent` confirmed its CLI session: the messages `rows` sent to it record it. */
  | { type: "live"; step: "stamp"; rows: readonly string[]; agent: LiveCli; stamp: LiveStamp }
  /** What a fresh session was handed, said right under the message `after` that opened it. */
  | { type: "live"; step: "handedOver"; row: StatusRow; after: string }
  // A bubble `id` opens (unless the session has one open): `delivered` = for message `row`, while that still waits;
  // `relay` = for another agent's reply passed on ("Let them talk"), which has no row of its own.
  | { type: "live"; step: "delivered"; id: string; at: string; session: string; agent: LiveCli; row: string }
  | { type: "live"; step: "relay"; id: string; at: string; session: string; agent: LiveCli }
  | { type: "live"; step: "consumed"; id: string; at: string; session: string; key: string; agent: LiveCli; count: number }
  /** A push while a turn runs. `id` = the bubble it may open. */
  | { type: "live"; step: "streamEvent"; id: string; at: string; event: Exclude<LiveUpdate, { type: "turn" | "ended" | "consumed" }> }
  /** A turn's end: its reply lands. Then, only for a completed one, `cursor`: `agent` has now been handed `ids`. */
  | { type: "live"; step: "turnCommit"; id: string; at: string; event: Extract<LiveUpdate, { type: "turn" }> }
  | { type: "live"; step: "cursor"; session: string; agent: LiveCli; ids: readonly string[]; cli?: string }
  /** One of a reply's generated images loaded. */
  | { type: "live"; step: "image"; id: string; image: { path: string; dataUrl: string } }
  /** The session is over: its open bubble closes, and its row may offer Continue live. */
  | { type: "live"; step: "ended"; event: Extract<LiveUpdate, { type: "ended" }> }
  // One agent's delivery of the fan-out row `row` settled. `bean` = Bean is one of its recipients; `note` = what it says.
  | { type: "live"; step: "legAccepted"; row: string; agent: LiveCli; bean: boolean; stamp?: LiveStamp }
  | { type: "live"; step: "legUnknown"; row: string; agent: LiveCli; note: StatusRow }
  /** `all` = nobody got it: the row goes, and so does every Retry for it. */
  | { type: "live"; step: "legRefused"; row: string; agent: LiveCli; bean: boolean; all: boolean; note: StatusRow }
  /** Retry on status row `id`: tapped once. */
  | { type: "live"; step: "legRetry"; id: string }
  // Interactive plans. A plan is proposed as a card (`card` `propose`). `starting` = Start was pressed; then `started`
  // (it runs as `planId`) or `error` (offered again, with why).
  | { type: "plan"; step: "starting"; id: string; actedBy?: DeviceKind }
  | { type: "plan"; step: "started"; id: string; planId: string }
  | { type: "plan"; step: "error"; id: string; error: string }
  /** A plan's push, for card `id`; `rows` = what it adds to the chat (planRows). */
  | { type: "plan"; step: "stateEvent"; id: string; event: PlanUpdate; rows: readonly ChatItem[] }
  /** The core holds no plan `planId` any more: its card is over. */
  | { type: "plan"; step: "gone"; id: string; planId: string; error: string }
  | { type: "plan"; step: "cancel"; id: string }
  /** Saved as the sprout `name`. */
  | { type: "plan"; step: "graduate"; id: string; name: string };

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
  proposal: "confirmed", offer: "starting", note: "saving", skill: "saving", send: "sending", routine: "sending", coordination: "sending", todo: "sending",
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
    case "live":
      return liveStep(state, action);
    case "plan":
      return planStep(state, action);
    default: {
      const unknown: never = action;
      throw new Error(`Unknown transcript action: ${JSON.stringify(unknown)}`);
    }
  }
}

/** A row a live agent's leg made first (#1886), once Bean is asked on it too: words Bean answers are typed ones. */
function askedBean(it: UserItem): UserItem {
  const to = userTargets(it);
  return { ...(to.includes("bean") ? it : withTargets(it, ["bean", ...to])), ...(it.source === "live" ? { source: "typed" as const } : {}) };
}

function beanStep(state: TranscriptState, action: Extract<TranscriptAction, { type: "bean" }>): TranscriptResult {
  const items = state.items as ChatItem[];
  const same: TranscriptResult = { state };
  const to = (next: readonly ChatItem[], queue = state.queue): TranscriptResult => ({ state: { items: next, queue } });
  const has = (id: string): boolean => items.some((it) => it.id === id);
  const without = (id: string): ChatItem[] => items.filter((it) => it.id !== id);
  /** Messages `ids` don't wait for Bean any more. */
  const read = (ids: readonly string[]): ChatItem[] => (items.some((it) => it.kind === "user" && it.beanQueued && ids.includes(it.id))
    ? items.map((it) => (it.kind === "user" && it.beanQueued && ids.includes(it.id) ? { ...it, beanQueued: undefined } : it)) : items);

  switch (action.step) {
    case "enqueueTyped": {
      const { message } = action;
      if (state.queue.some((m) => m.id === message.id)) return same;
      // An agent's leg made the row first: Bean is asked on it too, and hasn't read it yet.
      const row = message.coRecipients?.length ? items.find((it) => it.id === message.id && it.kind === "user") : undefined;
      return to(row ? items.map((it) => (it === row ? { ...askedBean(row as UserItem), beanQueued: true as const } : it)) : items, [...state.queue, message]);
    }
    case "dequeue": {
      const marks = (m: QueuedMessage): boolean => !m.unsent && action.unsent?.includes(m.id) === true;
      if (!state.queue.some((m) => action.ids.includes(m.id) || marks(m))) return same;
      return to(read(action.ids), state.queue.flatMap((m) => (action.ids.includes(m.id) ? [] : [marks(m) ? { ...m, unsent: true as const } : m])));
    }
    case "clearQueue":
      return state.queue.length ? to(read(state.queue.map((m) => m.id)), []) : same;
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
        : items.map((it) => {
          if (it.id !== user.id || it.kind !== "user") return it;
          return { ...askedBean(it), beanQueued: undefined, ...(user.pdf ? { pdf: user.pdf } : {}) };
        });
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
        : to([...items.map((it) => {
          if (it.id !== action.turn || it.kind !== "user") return it;
          return { ...askedBean(it), beanQueued: undefined }; // Try again must find it, and never take the agents' row away
        }), { kind: "status", ...action.row }]);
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

  if (action.step === "edit") {
    const next = items.map((x) => (x.id === action.id ? editCard(x, action.edits) : x));
    return next.some((x, i) => x !== items[i]) ? to(next) : same;
  }

  const it = items.find((x): x is ConfirmCard => x.id === action.id && isConfirmCard(x));
  if (!it) return same;
  const put = (patch: object): TranscriptResult => to(items.map((x) => (x === it ? { ...it, ...patch } as ChatItem : x)));
  const waiting = it.state === "pending" || (it.kind === "todo" && it.state === "queued");
  switch (action.step) {
    case "claim":
      return waiting ? put({ ...(action.edits ? editCard(it, action.edits) : {}), state: claimed(it), ...(it.kind === "offer" && it.error !== undefined ? { error: undefined } : {}), ...(action.actedBy ? { actedBy: action.actedBy } : {}) }) : same;
    case "dismiss":
      return it.state === "pending" ? put({ state: it.kind === "proposal" ? "cancelled" : "dismissed", ...(action.actedBy ? { actedBy: action.actedBy } : {}) }) : same;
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
      if (it.kind === "proposal" || it.state !== claimed(it)) return same;
      return put({ state: it.kind === "todo" && it.jobId ? "queued" : "pending", actedBy: undefined, ...(it.kind === "coordination" ? action.changed : it.kind === "offer" && action.error !== undefined ? { error: action.error } : {}) });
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
      return to(markDelegateStarting(commitDelegateStart(items, action.id, action.prompt, action.choice), action.id)
        .map((it) => (action.actedBy && it.id === action.id ? { ...it, actedBy: action.actedBy } as ChatItem : it)));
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
      return it?.state === "pending" ? put(it, { state: "dismissed", ...(action.actedBy ? { actedBy: action.actedBy } : {}) }) : same;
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
  const claimed = it.state === "sending";
  switch (action.step) {
    case "claim":
      return it.state === "pending" ? put({ state: "sending", ...(action.actedBy ? { actedBy: action.actedBy } : {}) }) : same;
    case "admit":
      return claimed ? put({ state: "running", jobId: action.jobId }, { type: "save", id: it.id }) : same;
    case "settle":
      return claimed ? put({ state: action.state, result: action.result, ...(action.failed ? { failed: true } : {}) }) : same;
    case "hold":
      return claimed ? put({ state: "pending", actedBy: undefined, plan: { ...it.plan, held: action.held } }) : same;
    case "dismiss":
      return it.state === "pending" ? put({ state: "dismissed", ...(action.actedBy ? { actedBy: action.actedBy } : {}) }) : same;
    default: {
      const unknown: never = action;
      throw new Error(`Unknown sprout step: ${JSON.stringify(unknown)}`);
    }
  }
}

function liveStep(state: TranscriptState, action: Extract<TranscriptAction, { type: "live" }>): TranscriptResult {
  const items = state.items as ChatItem[];
  const same: TranscriptResult = { state };
  const to = (next: readonly ChatItem[]): TranscriptResult => (next === items ? same : { state: { ...state, items: next } });
  const has = (id: string): boolean => items.some((it) => it.id === id);
  /** Every user row through `fn`; it hands back the same row where nothing changes. */
  const users = (fn: (it: UserItem) => UserItem): ChatItem[] => {
    const next = items.map((it) => (it.kind === "user" ? fn(it) : it));
    return next.some((it, i) => it !== items[i]) ? next : items;
  };
  const note = (row: StatusRow): ChatItem => ({ kind: "status", ...row });

  switch (action.step) {
    case "appendUserTargets":
      return has(action.row.id) ? same : to([...items, action.row]);
    case "pending":
      return to(users((it) => {
        if (it.id !== action.row || it.pending?.[action.agent] === action.key) return it;
        const waiting: UserItem = { ...it, pending: { ...it.pending, [action.agent]: action.key } };
        return action.stamp ? stampLive(waiting, action.agent, action.stamp) : waiting;
      }));
    case "released":
      return to(users((it) => ((action.row ?? it.id) === it.id && (action.key ?? it.pending?.[action.agent]) === it.pending?.[action.agent]
        ? withoutPending(it, action.agent) : it)));
    case "handBack":
      return action.ids.some(has) ? to(items.filter((it) => !action.ids.includes(it.id))) : same;
    case "stamp": {
      const { agent, stamp } = action;
      return to(users((it) => {
        const now = userLiveFor(it, agent);
        return !action.rows.includes(it.id) || (now?.session === stamp.session && now.project === stamp.project) ? it : stampLive(it, agent, stamp);
      }));
    }
    case "handedOver": {
      if (has(action.row.id)) return same;
      const at = items.findIndex((it) => it.id === action.after);
      return to(at < 0 ? [...items, note(action.row)] : items.toSpliced(at + 1, 0, note(action.row)));
    }
    case "delivered":
      if (!items.some((it) => it.id === action.row && it.kind === "user" && it.pending?.[action.agent] !== undefined)) return same;
      return to(ensureStreaming(items, action.session, action.agent, action.id, action.at));
    case "relay":
      return has(action.id) ? same : to(ensureStreaming(items, action.session, action.agent, action.id, action.at));
    case "consumed":
      return to(consumeLive(items, action.session, action.key, action.agent, action.count, action.id, action.at));
    case "streamEvent":
    case "turnCommit":
      return has(action.id) ? same : to(applyLiveEvent(items, action.event, () => action.id, action.at));
    case "cursor":
      return to(commitTurn(items, action.session, action.agent, action.ids, action.cli));
    case "image": {
      const { image } = action;
      const it = items.find((x): x is ReplyItem => x.kind === "reply" && x.id === action.id);
      if (!it?.agentImages?.includes(image.path) || it.images?.some((x) => x.path === image.path)) return same;
      return to(items.map((x) => (x === it ? { ...it, images: [...(it.images ?? []), image] } : x)));
    }
    case "ended":
      return to(applyLiveEvent(items, action.event, () => "", "")); // adds no row
    case "legAccepted": {
      // A Retry's agent rejoins the row's recipients once it has it.
      const { agent, stamp } = action;
      return to(users((it) => (it.id !== action.row || userTargets(it).includes(agent) ? it
        : withTargets(it, [...userTargets(it).filter((a) => action.bean || isLiveAgent(a)), agent], { agent, ...(stamp ? { stamp } : {}) }))));
    }
    case "legUnknown":
      return has(action.note.id) ? same : to([...users((it) => (it.id === action.row ? withoutPending(it, action.agent) : it)), note(action.note)]);
    case "legRefused": {
      if (has(action.note.id)) return same;
      if (action.all) {
        return to([...items.flatMap((it): ChatItem[] => (it.id === action.row ? []
          : it.kind === "status" && it.deliveryRetry?.rowId === action.row ? [{ ...it, deliveryRetry: undefined }] : [it])), note(action.note)]);
      }
      // Siblings keep it: this agent leaves its recipients.
      return to([...users((it) => {
        if (it.id !== action.row) return it;
        const left = withoutPending(it, action.agent);
        const targets = userTargets(left).filter((a) => a !== action.agent && (action.bean || isLiveAgent(a)));
        return targets.length && targets.length < userTargets(left).length ? withTargets(left, targets) : left;
      }), note(action.note)]);
    }
    case "legRetry": {
      const row = items.find((it) => it.id === action.id);
      return row?.kind === "status" && row.deliveryRetry ? to(items.map((it) => (it === row ? { ...row, deliveryRetry: undefined } : it))) : same;
    }
    default: {
      const unknown: never = action;
      throw new Error(`Unknown live step: ${JSON.stringify(unknown)}`);
    }
  }
}

function planStep(state: TranscriptState, action: Extract<TranscriptAction, { type: "plan" }>): TranscriptResult {
  const items = state.items as ChatItem[];
  const same: TranscriptResult = { state };
  const to = (next: readonly ChatItem[]): TranscriptResult => ({ state: { ...state, items: next } });
  const it = items.find((x): x is PlanItem => x.kind === "plan" && x.id === action.id);
  if (!it) return same;
  const put = (card: PlanItem, rows: readonly ChatItem[] = items): ChatItem[] => rows.map((x) => (x.id === it.id ? card : x));

  switch (action.step) {
    case "starting": {
      if (it.state !== "pending") return same;
      const { error: _e, ...rest } = it;
      return to(put({ ...rest, state: "starting", ...(action.actedBy ? { actedBy: action.actedBy } : {}) }));
    }
    case "started": // its first push may have beaten the answer
      return it.planId === undefined ? to(adoptPlan(items, it.id, action.planId)) : same;
    case "error":
      return it.state === "starting" && it.planId === undefined ? to(put({ ...it, state: "pending", error: action.error, actedBy: undefined })) : same;
    case "stateEvent": {
      const { planId, command: _c, ...run } = action.event;
      const known = it.planId === planId;
      // Another plan's push, unless it says it goes on from this card's; or one this card already moved past.
      if (!known && it.planId !== undefined && run.replaces !== it.planId) return same;
      if (known && it.run && (run.generation < it.run.generation || JSON.stringify(run) === JSON.stringify(it.run))) return same;
      const rows = known ? items : adoptPlan(items, it.id, planId);
      const card = rows.find((x): x is PlanItem => x.kind === "plan" && x.id === it.id)!;
      return to([...put({ ...withReassigned(card, action.event), run }, rows), ...action.rows]);
    }
    case "gone": {
      if (it.planId !== action.planId) return same;
      const { planId, ...rest } = it;
      const card: PlanItem = { ...rest, ranAs: planId };
      // An ended plan keeps its outcome (only its controls go); one still on reads interrupted.
      return to(put(planEnded(card) ? card : {
        ...card, error: action.error, ...(card.run ? { run: { ...card.run, state: "interrupted" as const, active: undefined } } : { state: "expired" as const }),
      }));
    }
    case "cancel":
      return it.state === "pending" ? to(put({ ...it, state: "cancelled" })) : same;
    case "graduate":
      return it.sprout === action.name ? same : to(put({ ...it, sprout: action.name }));
    default: {
      const unknown: never = action;
      throw new Error(`Unknown plan step: ${JSON.stringify(unknown)}`);
    }
  }
}
