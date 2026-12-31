import { fallbackTextOf, newestAt, type ChatItem, type QueuedMessage } from "@bean/core";
import type { RoomChange, RoomQueued, RoomRows, WireRow } from "./contract.js";

// A chat room's transcript as clients get it (#1885): rows, the changes between two states, and pages. Pure.

/** The most a page (or a tail subscriber's catch-up) holds as JSON, well under a frame: a phone fetches it. */
export const ROOM_PAGE_BYTES = 1024 * 1024;

/** What of a transcript clients know of: all but the rolling summaries, which are the model history's alone (#1953). Every row,
 * change, page and count is made from this, so a place never names a row a client can't have. */
export type ClientItem = Exclude<ChatItem, { kind: "summary" }>;
export const clientItems = (items: readonly ChatItem[]): ClientItem[] => items.filter((it) => it.kind !== "summary");

type Kind = ClientItem["kind"];
type FieldOf<K extends Kind> = Exclude<keyof Extract<ClientItem, { kind: K }>, "kind" | "id">;
/** What of each kind goes out; anything else stays here. Left out on purpose: `images` (raw bytes: a user row and a note
 * card say how many, `imageCount`; an agent's load from `agentImages`) and a forgotten fact's `row` (the whole deleted
 * record). Task, session and plan ids are only names: the host checks every call that uses one. */
const WIRE_FIELDS: { readonly [K in Kind]: readonly FieldOf<K>[] } = {
  user: ["text", "display", "pdf", "source", "at", "marker", "quote", "to", "live", "targets", "lives", "pending", "beanQueued"],
  reply: ["text", "display", "agent", "at", "agentImages", "session", "tail", "stepCount", "footer", "streaming", "target", "reactions", "cursor", "turnKey"],
  working: ["text", "agent"],
  proposal: ["run", "state", "actedBy"],
  delegate: ["proposal", "state", "taskId", "tail", "result", "error", "final", "completionUnconfirmed", "agentImages", "continued", "effort", "receipt", "actedBy"],
  note: ["note", "state", "actedBy"],
  skill: ["skill", "state", "actedBy"],
  offer: ["offer", "state", "error", "actedBy"],
  todo: ["todo", "state", "jobId", "result", "open", "actedBy"],
  sprout: ["plan", "state", "result", "jobId", "failed", "open", "actedBy"],
  send: ["card", "state", "actedBy"],
  routine: ["card", "state", "actedBy"],
  coordination: ["card", "state", "notice", "actedBy"],
  plan: ["plan", "state", "planId", "ranAs", "note", "run", "error", "sprout", "actedBy"],
  status: ["text", "tone", "details", "open", "receipt", "exiting", "retry", "turnKey", "deliveryRetry", "link"],
  memory: ["saved", "state"],
  forgot: ["text", "state", "error"],
  continued: ["surface", "conversationId", "title"],
  "task-link": ["threadId", "title"],
  post: ["postId", "sprout", "at", "text", "batch", "postKind", "seed", "reactions"],
  dm: ["seq", "via", "role", "text", "agent", "quote", "reactions", "gen", "name", "turnKey", "at"],
};

export function wireRow(it: ClientItem): WireRow {
  const row: WireRow = { id: it.id, kind: it.kind };
  for (const field of WIRE_FIELDS[it.kind] as readonly string[]) {
    const v = (it as unknown as Record<string, unknown>)[field];
    if (v !== undefined) row[field] = v;
  }
  if ((it.kind === "user" || it.kind === "note") && it.images?.length) row.imageCount = it.images.length;
  const fallbackText = fallbackTextOf(it);
  return fallbackText === undefined ? row : { ...row, fallbackText };
}

/** The changes from `prev` to `next`, in order. Items are immutable: the same object is the same row. Removals go last, so a
 * row that takes another's place (a reply its working line's) is put after it: a client holding only the tail knows that one. */
export function rowChanges(prev: readonly ClientItem[], next: readonly ClientItem[]): RoomChange[] {
  const before = new Map(prev.map((it) => [it.id, it]));
  const kept = new Set(next.map((it) => it.id));
  const ops: RoomChange[] = [];
  const order = prev.map((it) => it.id); // what a client's rows look like by now
  let at = 0;
  for (const it of next) {
    while (at < order.length && !kept.has(order[at]!)) at++;
    if (order[at] !== it.id) {
      if (before.has(it.id)) order.splice(order.indexOf(it.id, at), 1);
      ops.push({ op: "put", row: wireRow(it), afterId: order[at - 1] ?? null });
      order.splice(at, 0, it.id);
    } else if (before.get(it.id) !== it) ops.push({ op: "put", row: wireRow(it) });
    at++;
  }
  for (const it of prev) if (!kept.has(it.id)) ops.push({ op: "remove", id: it.id });
  return ops;
}

/** The waiting messages as clients see them. They ride whole in every `meta`, so together they stay under ROOM_PAGE_BYTES. */
export const wireQueue = (queue: readonly QueuedMessage[]): RoomQueued[] =>
  queue.map(({ images, ...m }) => ({ ...m, ...(images?.length ? { imageCount: images.length } : {}) }));

export const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");

const TRIM_ID = "trim:";
const trimRow = (before: string): WireRow =>
  ({ id: `${TRIM_ID}${before}`, kind: "status", tone: "info", text: "Earlier posts of this update didn't fit here — load older messages to see them." });
/** Stands in for a row that alone is over a page's bytes: it says so, and keeps its id to page on from. */
const tooBigRow = (it: ClientItem): WireRow => ({ id: it.id, kind: "status", tone: "error", text: "This message is too long to show here." });
/** The row a page's first row stands for, for a client asking what is before it. */
export const pageAnchor = (id: string): string => (id.startsWith(TRIM_ID) ? id.slice(TRIM_ID.length) : id);

/** The rows just before index `end`, at most `limit` and ROOM_PAGE_BYTES. Posts drained together (`batch`) stay together, even
 * past `limit`; only a batch over the bytes is cut, its oldest left for the next page under a notice row (dropped by the
 * client once that page is in). */
export function pageBefore(items: readonly ClientItem[], end: number, limit: number): RoomRows {
  let start = end;
  let count = 0;
  let bytes = 0;
  let rows: WireRow[] = [];
  while (start > 0) {
    let from = start - 1;
    const batch = batchOf(items[from]);
    while (batch !== undefined && batchOf(items[from - 1]) === batch) from--;
    let unit = items.slice(from, start);
    let wire = unit.map(wireRow);
    let size = jsonBytes(wire);
    const whole = unit.length;
    if ((count > 0 && count + whole > limit) || (start < end && bytes + size > ROOM_PAGE_BYTES)) break;
    const notice = (): WireRow[] => (unit.length < whole ? [trimRow(unit[0]!.id)] : []);
    while (size + jsonBytes(notice()) > ROOM_PAGE_BYTES) {
      if (unit.length === 1) {
        wire = [tooBigRow(unit[0]!)];
        break;
      }
      size -= jsonBytes(wire[0]) + 1;
      unit = unit.slice(1);
      wire = wire.slice(1);
    }
    rows = [...notice(), ...wire, ...rows];
    start -= unit.length;
    count += whole;
    bytes += size;
    if (unit.length < whole) break;
  }
  const at = newestAt(items.slice(0, start));
  return { items: rows, hasMoreBefore: start > 0, ...(at !== undefined ? { newestAtBefore: at } : {}) };
}

const batchOf = (it: ChatItem | undefined): string | undefined => (it?.kind === "post" ? it.batch : undefined);
