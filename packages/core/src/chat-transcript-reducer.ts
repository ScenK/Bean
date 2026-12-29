// Node-free, part of `@bean/core/chat-transcript`: the transcript's one state machine (#1870). Pure and
// deterministic: every id and time comes in with the action, and IO goes out as effects the shell runs once.
// An action that changes nothing (a duplicate, a stale answer) returns the very same state, without effects.
import {
  applyMainPull, awayBatch, bindingEndedItems, boundLive, continuedRows, continuedTo, expirePending, newPostItems, pdfAskAgain, restoredPdf,
} from "./chat-transcript.js";
import type { BindingEndView, ChatItem, MainPullView, NextId, PostIn, QueuedMessage } from "./chat-transcript.js";
import type { Memory } from "./memory/memory.js";

/** `queue` stays empty until #1880 moves the queued messages here. */
export interface TranscriptState { items: readonly ChatItem[]; queue: readonly QueuedMessage[] }

type MemoryItem = Extract<ChatItem, { kind: "memory" }>;
type ForgotItem = Extract<ChatItem, { kind: "forgot" }>;
/** A status row to append, its id included. */
export type StatusRow = Omit<Extract<ChatItem, { kind: "status" }>, "kind">;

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
  | { type: "taskLink"; id: string; threadId: string; title: string };

/** What the shell does after a transition, once; `id` = the item (or the action's id) it is for. */
export type TranscriptEffect =
  /** Save the chat now, not at the next debounce. */
  | { type: "save"; id: string }
  /** Delete these facts, then answer with `memory` `undone` / `undoFailed`. */
  | { type: "deleteMemories"; id: string; saved: MemoryItem["saved"] }
  /** Put this fact back, then answer with `forgot` `restored` / `undoFailed`. */
  | { type: "restoreMemory"; id: string; row: Memory };

export interface TranscriptResult { state: TranscriptState; effects?: readonly TranscriptEffect[] }

const idsFrom = (id: string): NextId => {
  let n = 0;
  return () => (n++ === 0 ? id : `${id}.${n - 1}`);
};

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
    default: {
      const unknown: never = action;
      throw new Error(`Unknown transcript action: ${JSON.stringify(unknown)}`);
    }
  }
}
