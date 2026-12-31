import { useRef, useState } from "preact/hooks";
import { newestAt, reduceTranscript, type TranscriptAction } from "@bean/core/chat-transcript";
import type { RoomCursor, RoomDone, RoomIntent, RoomLiveDo, RoomLiveReply, RoomMeta, RoomPlanDo, RoomPlanReply, RoomPush, WireRow } from "@bean/host";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import type { ChatItem } from "../../shared/chat-types.js";
import { loadAgentImages, type LoadedImage } from "./agent-images.js";

// A chat window's side of a core-owned room (#1890): it shows what the room pushes and changes nothing itself. See .memory/project-chat-rooms.md.

/** What the window holds of its chat's room, as of `cursor`: every row, or with `hasMoreBefore` only the newest ones (a link with a
 * `tailLimit`). `newestAtBefore` = the newest time among the rows above; `totalCount` counts those too. */
export interface RoomView { cursor: RoomCursor; items: ChatItem[]; meta: RoomMeta; hasMoreBefore: boolean; newestAtBefore?: string; totalCount: number }

/** The most rows one request brings: the contract's ROOM_PAGE_MAX. */
const PAGE_MAX = 500;
/** The notice over a page that cut a batch isn't a row of the room: it goes once the page before is in. */
const isNotice = (it: ChatItem): boolean => it.id.startsWith("trim:");
const firstRow = (v: RoomView): string | undefined => v.items.find((it) => !isNotice(it))?.id;
/** The room's meta as the chat shows it, and for code between renders the ref. */
export function useRoomMeta() {
  const [roomMeta, setRoomMeta] = useState<RoomMeta | undefined>(undefined);
  const roomMetaRef = useRef<RoomMeta | undefined>(undefined);
  return { roomMeta, roomMetaRef, keepMeta: (m: RoomMeta | undefined): void => { roomMetaRef.current = m; setRoomMeta(m); } };
}

/** The room's rows, for the transcript dispatcher. */
export type RoomItems = { type: "room"; items: ChatItem[] };

/** The view after `m`; undefined = it holds that already; "again" = it can't follow, subscribe again. A put with a place names either a
 * row held here or one above the tail, and a row new to the view is new to the room: the core only ever moves a row up (`rowChanges`). */
export function followRoom(view: RoomView, m: RoomPush, item: (row: WireRow) => ChatItem): RoomView | "again" | undefined {
  const same = m.incarnation === view.cursor.incarnation;
  if (!same || "reset" in m) return "again"; // first: a room that closes resets at the rev this window has
  if (m.rev <= view.cursor.rev) return undefined;
  if (m.rev !== view.cursor.rev + 1) return "again";
  const items = [...view.items];
  let { meta, newestAtBefore, totalCount } = view;
  for (const op of m.ops) {
    if (op.op === "meta") { meta = op.meta; continue; }
    const id = op.op === "remove" ? op.id : op.row.id;
    const at = items.findIndex((it) => it.id === id);
    if (op.op === "remove") {
      if (at < 0) return "again"; // above the tail: whether some are left there, and their newest time, only the core knows
      items.splice(at, 1);
      totalCount--;
      continue;
    }
    const row = item(op.row);
    if (op.afterId === undefined) {
      if (at >= 0) { items[at] = row; continue; }
      if (!view.hasMoreBefore) return "again";
      // A row above changed where it is (a card up there streams): its page brings it, and only its time shows here.
      const time = newestAt([row]);
      if (time !== undefined && (newestAtBefore === undefined || time > newestAtBefore)) newestAtBefore = time;
      continue;
    }
    if (at >= 0) items.splice(at, 1); else totalCount++;
    const after = op.afterId === null ? -1 : items.findIndex((it) => it.id === op.afterId);
    if (after < 0 && (op.afterId !== null || view.hasMoreBefore)) return "again"; // its place is above the tail
    items.splice(after + 1, 0, row);
  }
  if (view.hasMoreBefore && items.every(isNotice)) return "again"; // nothing left to page from
  const { chatId, incarnation, rev } = m;
  return { ...view, cursor: { chatId, incarnation, rev }, items, meta, newestAtBefore, totalCount };
}

/** What a user's action is as a request to the room; undefined = the host's executors do it, or it is this window's own.
 * Undoing a Forgot row asks directly: the fact stays in the core, so the reducer here has nothing to undo. */
export function intentOf(a: TranscriptAction): RoomIntent | undefined {
  switch (a.type) {
    case "card": case "sprout": return a.step === "dismiss" ? { type: "cardDismiss", cardId: a.id } : undefined;
    case "delegate":
      return a.step === "dismiss" ? { type: "cardDismiss", cardId: a.id } : a.step === "retry" ? { type: "delegateRetry", cardId: a.id, newCardId: a.card } : undefined;
    case "plan": return a.step === "cancel" ? { type: "planCancel", cardId: a.id } : undefined;
    case "memory": return a.step === "undo" ? { type: "memoryUndo", rowId: a.id } : undefined;
    case "continued": return a.step === "moved" ? { type: "continuedPointer", surface: "discord", conversationId: a.threadId, title: a.title, partial: a.partial } : undefined;
    default: return undefined;
  }
}

/** The dispatcher's step. The rows are the room's: what an action would do goes out as an intent or comes back from the host.
 * `took` = it applies to what the chat shows. */
export function stepTranscript(items: ChatItem[], action: TranscriptAction | RoomItems): { items: ChatItem[]; took: boolean; intent?: RoomIntent } {
  if (action.type === "room") return { items: action.items, took: true };
  const took = reduceTranscript({ items, queue: [] }, action).state.items !== items;
  const intent = took ? intentOf(action) : undefined;
  return { items, took, ...(intent ? { intent } : {}) };
}

const NOT_OPEN = "This chat isn't open yet. Try again in a moment.";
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
  /** Loads the page before the first row held, when there is one. */
  older: (limit?: number) => Promise<void>;
  /** Pages back until row `id` is held. False = the room has no such row; undefined = can't tell now. */
  reach: (id: string) => Promise<boolean | undefined>;
  /** Returns why it wasn't done, or undefined. */
  intent: (intent: RoomIntent) => Promise<string | undefined>;
  /** A control on the chat's agent sessions. `id` = its request id. Returns why it wasn't done, or undefined. */
  live: (what: RoomLiveDo, id?: string) => Promise<Extract<RoomLiveReply, { refused: string }> | undefined>;
  /** "Let them talk" on or off (`RoomMeta.relay`). Returns why it wasn't done, or undefined. */
  relay: (enabled: boolean) => Promise<string | undefined>;
  /** A control on the chat's plan. Returns why it wasn't done, or undefined. */
  plan: (what: RoomPlanDo) => Promise<Extract<RoomPlanReply, { refused: string }> | undefined>;
  /** Pictures this window has for a row: the wire only counts them. */
  picture: (rowId: string, images: readonly (string | LoadedImage)[]) => void;
  leave: () => void;
}

/** `tailLimit` = hold only about that many of the newest rows, and page back for the rest; without it, the whole room. */
export function createRoomLink(mountId: string, on: { view: (v: RoomView, was: RoomView | undefined) => void; lost: (err: unknown) => void }, tailLimit?: number): RoomLink {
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
    // The plan's bar needs its card, wherever that scrolled to.
    const plan = next.meta.plan?.cardId;
    if (plan !== undefined && next.hasMoreBefore && !next.items.some((it) => it.id === plan)) reach(plan).catch(() => {}); // the next change asks again
  };
  const picture = (rowId: string, images: readonly (string | LoadedImage)[]): void => {
    pictures.set(rowId, images);
    if (view?.items.some((it) => it.id === rowId)) show({ ...view, items: view.items.map((it) => (it.id === rowId ? { ...it, images } as unknown as ChatItem : it)) });
  };
  /** Pictures an agent or Bean made come as paths: the ones that land while the chat is open load, as they always did. */
  const load = (m: RoomPush): void => {
    for (const op of "ops" in m ? m.ops : []) {
      if (op.op !== "put" || !Array.isArray(op.row.agentImages) || loading.has(op.row.id)) continue;
      const { id } = op.row;
      loading.add(id);
      void loadAgentImages(op.row.agentImages as string[], mountId, (img) => {
        const had = pictures.get(id) ?? [];
        if (!had.some((x) => typeof x !== "string" && x.path === img.path)) picture(id, [...had, img]);
      });
    }
  };
  const ask = async (chatId: string): Promise<RoomView> => {
    for (;;) {
      early = [];
      // Asked afresh, a tail keeps what was paged in, as far as one answer goes.
      const held = view?.cursor.chatId === chatId ? view.items.length : 0;
      const tail = tailLimit === undefined ? {} : { tailLimit: Math.min(PAGE_MAX, Math.max(tailLimit, held)) };
      const { mode, meta, items, hasMoreBefore, newestAtBefore, totalCount, ...answer } = await window.bean.roomSubscribe(chatId, { mountId, ...tail }) as Extract<Awaited<ReturnType<typeof window.bean.roomSubscribe>>, { mode: "snapshot" }>;
      if (mode !== "snapshot") throw new Error("the core sent no transcript");
      let next: RoomView = { cursor: { chatId, incarnation: answer.incarnation, rev: answer.rev }, meta, items: items.map(item), hasMoreBefore, newestAtBefore, totalCount };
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
  const page = async (limit: number): Promise<void> => {
    for (let tries = 0; tries < 3; tries++) {
      await asking?.answer;
      const from = view;
      const before = from && firstRow(from);
      if (left || !from?.hasMoreBefore || before === undefined) return;
      const r = await window.bean.roomLoadOlder(from.cursor, before, limit);
      const now = view;
      if (left || now?.cursor.chatId !== from.cursor.chatId) return;
      // The view was replaced or paged meanwhile: this answer is another one's.
      if (now.cursor.incarnation !== from.cursor.incarnation || firstRow(now) !== before) continue;
      if (r.mode === "snapshotRequired" || r.cursor.incarnation !== now.cursor.incarnation || r.cursor.rev > now.cursor.rev) { await join(now.cursor.chatId, true); continue; }
      if (r.cursor.rev < now.cursor.rev) continue; // what changed since may be in it
      paging = undefined; // whoever hears of it may ask for the next one
      show({ ...now, items: [...r.items.map(item), ...now.items.filter((it) => !isNotice(it))], hasMoreBefore: r.hasMoreBefore, newestAtBefore: r.newestAtBefore });
      return;
    }
  };
  let paging: Promise<void> | undefined;
  const older = (limit = tailLimit ?? PAGE_MAX): Promise<void> => {
    if (paging) return paging;
    const mine = page(limit).finally(() => { if (paging === mine) paging = undefined; });
    return paging = mine;
  };
  const reach = async (id: string): Promise<boolean | undefined> => {
    for (;;) {
      const at = view;
      if (!at || left) return undefined;
      if (at.items.some((it) => it.id === id)) return true;
      if (!at.hasMoreBefore) return false;
      await older();
      if (view && view.hasMoreBefore && firstRow(view) === firstRow(at)) return undefined; // got nowhere
    }
  };
  return {
    view: () => view,
    join,
    older,
    reach,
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
      if (!view) return NOT_OPEN;
      try {
        const r = await window.bean.roomIntent({ ...view.cursor, clientMsgId: crypto.randomUUID(), intent });
        return r.accepted ? undefined : r.reason ?? "That didn't work.";
      } catch (err) { return stripIpcPrefix(err); }
    },
    live: async (what, id = crypto.randomUUID()) => {
      if (!view) return { refused: NOT_OPEN };
      const { chatId, incarnation } = view.cursor;
      try {
        const r = await window.bean.roomLive({ chatId, incarnation, mountId, clientMsgId: id, ...what });
        return "refused" in r ? r : undefined;
      } catch (err) { return { refused: stripIpcPrefix(err) }; }
    },
    relay: async (enabled) => {
      if (!view) return NOT_OPEN;
      const { chatId, incarnation } = view.cursor;
      try {
        const r: RoomDone = await window.bean.roomRelay({ chatId, incarnation, mountId, clientMsgId: crypto.randomUUID(), enabled });
        return "refused" in r ? r.refused : undefined;
      } catch (err) { return stripIpcPrefix(err); }
    },
    plan: async (what) => {
      if (!view) return { refused: NOT_OPEN };
      const { chatId, incarnation } = view.cursor;
      try {
        const r = await window.bean.roomPlan({ chatId, incarnation, mountId, clientMsgId: crypto.randomUUID(), ...what });
        return "refused" in r ? r : undefined;
      } catch (err) { return { refused: stripIpcPrefix(err) }; }
    },
    picture,
    leave: () => { left = true; },
  };
}
