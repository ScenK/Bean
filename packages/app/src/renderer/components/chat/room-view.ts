import { reduceTranscript, type TranscriptAction, type TranscriptEffect, type TranscriptState } from "@bean/core/chat-transcript";
import type { RoomCursor, RoomIntent, RoomMeta, RoomPush, WireRow } from "@bean/host";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import type { ChatItem } from "../../shared/chat-types.js";
import { loadAgentImages, type LoadedImage } from "./agent-images.js";

// A chat window's side of a core-owned room (#1890): it shows what the room pushes and changes nothing itself. See .memory/project-chat-rooms.md.

/** What the window holds of its chat's room: every row, as of `cursor`. */
export interface RoomView { cursor: RoomCursor; items: ChatItem[]; meta: RoomMeta }
/** The room's rows, for the transcript dispatcher. */
export type RoomItems = { type: "room"; items: ChatItem[] };

/** The view after `m`; undefined = it holds that already; "again" = it can't follow, subscribe again. */
export function followRoom(view: RoomView, m: RoomPush, item: (row: WireRow) => ChatItem): RoomView | "again" | undefined {
  const same = m.incarnation === view.cursor.incarnation;
  if (!same || "reset" in m) return "again"; // first: a room that closes resets at the rev this window has
  if (m.rev <= view.cursor.rev) return undefined;
  if (m.rev !== view.cursor.rev + 1) return "again";
  const items = [...view.items];
  let { meta } = view;
  for (const op of m.ops) {
    if (op.op === "meta") { meta = op.meta; continue; }
    const id = op.op === "remove" ? op.id : op.row.id;
    const at = items.findIndex((it) => it.id === id);
    if (op.op === "remove") { if (at >= 0) items.splice(at, 1); continue; }
    const row = item(op.row);
    if (op.afterId === undefined && at >= 0) { items[at] = row; continue; }
    if (at >= 0) items.splice(at, 1);
    const after = op.afterId === undefined ? items.length - 1 : op.afterId === null ? -1 : items.findIndex((it) => it.id === op.afterId);
    items.splice(after + 1, 0, row);
  }
  const { chatId, incarnation, rev } = m;
  return { cursor: { chatId, incarnation, rev }, items, meta };
}

/** What a user's action is as a request to the room; undefined = the host's executors do it, or it is this window's own.
 * Undoing a Forgot row asks directly: the fact stays in the core, so the reducer here has nothing to undo. */
export function intentOf(a: TranscriptAction): RoomIntent | undefined {
  switch (a.type) {
    case "card": case "sprout": return a.step === "dismiss" ? { type: "cardDismiss", cardId: a.id } : undefined;
    case "delegate":
      return a.step === "dismiss" ? { type: "cardDismiss", cardId: a.id } : a.step === "retry" ? { type: "delegateRetry", cardId: a.id, newCardId: a.card } : undefined;
    case "plan": return a.step === "cancel" ? { type: "planCancel", cardId: a.id } : undefined;
    case "bean": return a.step === "retry" ? { type: "retryDismiss", rowId: a.id } : undefined;
    case "memory": return a.step === "undo" ? { type: "memoryUndo", rowId: a.id } : undefined;
    case "continued": return a.step === "moved" ? { type: "continuedPointer", surface: "discord", conversationId: a.threadId, title: a.title, partial: a.partial } : undefined;
    default: return undefined;
  }
}

/** The rows as they were before the run's end `a` tells of: the room had it first, and its loopback comes from the change. */
function beforeEnd(items: readonly ChatItem[], a: TranscriptAction): readonly ChatItem[] {
  if (a.type === "sprout" && a.step === "end") {
    return items.map((it) => ((it.kind === "sprout" || it.kind === "todo") && it.jobId === a.end.jobId ? { ...it, state: "running" as const } : it));
  }
  if (a.type !== "delegate") return items;
  if (a.step === "event" && ["done", "failed", "cancelled"].includes(a.event.type)) {
    return items.map((it) => (it.kind === "delegate" && it.taskId === a.event.taskId ? { ...it, state: "running" as const } : it));
  }
  if (a.step === "attachTaskId") return items.map((it) => (it.kind === "delegate" && it.id === a.id ? { ...it, state: "starting" as const, taskId: undefined } : it));
  return a.step === "continued" ? items.filter((it) => !(it.kind === "delegate" && it.taskId === a.taskId)) : items;
}

/** A finished run's outcome turn, still sent from this window (#1872); the host saves, deletes and restores. */
export type Loopback = Extract<TranscriptEffect, { type: "delegateLoopback" | "sproutLoopback" }>;

/** The dispatcher's step. The rows are the room's: an action moves only this window's queue, and what else it would
 * do goes out as an intent or comes back from the host. `took` = it applies to what the chat shows. */
export function stepTranscript(state: TranscriptState, action: TranscriptAction | RoomItems): { state: TranscriptState; effects: Loopback[]; took: boolean; intent?: RoomIntent } {
  if (action.type === "room") return { state: { ...state, items: action.items }, effects: [], took: true };
  const before = { ...state, items: beforeEnd(state.items, action) };
  const r = reduceTranscript(before, action);
  const took = r.state.items !== before.items || r.state.queue !== before.queue;
  const intent = took ? intentOf(action) : undefined;
  return {
    state: { items: state.items, queue: r.state.queue }, took, ...(intent ? { intent } : {}),
    effects: r.effects?.filter((e): e is Loopback => e.type === "delegateLoopback" || e.type === "sproutLoopback") ?? [],
  };
}

export const roomGone = (err: unknown): boolean => /That chat isn't here any more/.test(String(err));

// A reloaded page takes back the mount its chat worked in: the host keeps it, and lets no other one in.
const MOUNTS_KEY = "bean.chat.roomMounts";
const mounts = (): Record<string, string> => {
  try { return JSON.parse(sessionStorage.getItem(MOUNTS_KEY) ?? "{}") as Record<string, string>; } catch { return {}; }
};
export const mountOfRoom = (chatId: string): string | undefined => mounts()[chatId];
export const keepRoomMount = (chatId: string, mountId: string): void => sessionStorage.setItem(MOUNTS_KEY, JSON.stringify({ ...mounts(), [chatId]: mountId }));
export const forgetRoomMount = (mountId: string): void => {
  sessionStorage.setItem(MOUNTS_KEY, JSON.stringify(Object.fromEntries(Object.entries(mounts()).filter(([, m]) => m !== mountId))));
};

export interface RoomLink {
  view: () => RoomView | undefined;
  /** Views `chatId`; `again` = afresh, whatever it holds. */
  join: (chatId: string, again?: boolean) => Promise<RoomView>;
  /** Views afresh, after a reconnect, the chat it holds or last asked for: a first message can reach the core without its answer. */
  rejoin: () => Promise<RoomView> | undefined;
  push: (m: RoomPush) => void;
  /** Returns why it wasn't done, or undefined. */
  intent: (intent: RoomIntent) => Promise<string | undefined>;
  /** Pictures this window has for a row: the wire only counts them. */
  picture: (rowId: string, images: readonly (string | LoadedImage)[]) => void;
  leave: () => void;
}

export function createRoomLink(mountId: string, on: { view: (v: RoomView, was: RoomView | undefined) => void; lost: (err: unknown) => void }): RoomLink {
  let view: RoomView | undefined;
  let wanted: string | undefined;
  let asking: { chatId: string; answer: Promise<RoomView> } | undefined;
  let early: RoomPush[] | undefined; // while an answer is on its way
  let left = false;
  const pictures = new Map<string, readonly (string | LoadedImage)[]>();
  const loading = new Set<string>();

  const item = (row: WireRow): ChatItem => {
    // A note offers the pictures of the chat's latest message that had any, as core's `propose` does.
    const own = pictures.get(row.id) ?? (row.kind === "note" && row.imageCount ? (view?.items.findLast((it) => it.kind === "user" && it.images?.length) as { images?: string[] } | undefined)?.images : undefined);
    return (own ? { ...row, images: own } : row) as unknown as ChatItem;
  };
  const show = (next: RoomView): void => {
    const was = view;
    view = next;
    if (!left) on.view(next, was);
  };
  const picture = (rowId: string, images: readonly (string | LoadedImage)[]): void => {
    pictures.set(rowId, images);
    if (view?.items.some((it) => it.id === rowId)) show({ ...view, items: view.items.map((it) => (it.id === rowId ? { ...it, images } as unknown as ChatItem : it)) });
  };
  /** An agent's pictures come as paths: the ones that land while the chat is open load, as they always did. */
  const load = (m: RoomPush): void => {
    for (const op of "ops" in m ? m.ops : []) {
      if (op.op !== "put" || !Array.isArray(op.row.agentImages) || loading.has(op.row.id)) continue;
      const { id } = op.row;
      loading.add(id);
      void loadAgentImages(op.row.agentImages as string[], mountId, (img) => {
        const had = pictures.get(id) ?? [];
        if (!had.some((x) => typeof x !== "string" && x.path === img.path)) picture(id, [...had, img]); // Bean's own came with the answer
      });
    }
  };
  const ask = async (chatId: string): Promise<RoomView> => {
    for (;;) {
      early = [];
      const { mode, meta, items, ...answer } = await window.bean.roomSubscribe(chatId, { mountId }) as Extract<Awaited<ReturnType<typeof window.bean.roomSubscribe>>, { mode: "snapshot" }>;
      if (mode !== "snapshot") throw new Error("the core sent no transcript");
      let next: RoomView = { cursor: { chatId, incarnation: answer.incarnation, rev: answer.rev }, meta, items: items.map(item) };
      let again = false;
      for (const m of early) { // pushed before the answer
        const r = followRoom(next, m, item);
        if (r === "again") { again = true; break; }
        if (r) next = r;
      }
      if (again) continue;
      early = undefined;
      show(next);
      return next;
    }
  };
  const join = (chatId: string, again = false): Promise<RoomView> => {
    if (asking?.chatId === chatId) return asking.answer;
    if (view?.cursor.chatId === chatId && !again) return Promise.resolve(view);
    wanted = chatId;
    const mine = { chatId, answer: ask(chatId).finally(() => { if (asking === mine) asking = undefined; }) };
    asking = mine;
    return mine.answer;
  };
  return {
    view: () => view,
    join,
    rejoin: () => {
      const chatId = view?.cursor.chatId ?? wanted;
      return chatId === undefined ? undefined : join(chatId, true);
    },
    push: (m) => {
      if (asking?.chatId === m.chatId && early) { early.push(m); return; }
      if (left || view?.cursor.chatId !== m.chatId) return;
      const r = followRoom(view, m, item);
      if (r === "again") join(m.chatId, true).catch((err: unknown) => {
        if (roomGone(err)) view = undefined;
        if (!left) on.lost(err);
      });
      else if (r) { show(r); load(m); }
    },
    intent: async (intent) => {
      if (!view) return "This chat isn't open yet. Try again in a moment.";
      try {
        const r = await window.bean.roomIntent({ ...view.cursor, clientMsgId: crypto.randomUUID(), intent });
        return r.accepted ? undefined : r.reason ?? "That didn't work.";
      } catch (err) { return stripIpcPrefix(err); }
    },
    picture,
    leave: () => { left = true; },
  };
}
