import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { claimSchedulerLease, createDesktopChat, HOME_THREAD_ID, type ChatItem, type TranscriptAction } from "@bean/core";
import { buildRoomHandlers, ChatRoomStore, ROOM_PUSH_MS, ROOM_RING, THREAD_SAVE_MS, type ChatRoom } from "../src/chat-rooms.js";
import {
  roomListChangeGuard, roomPageGuard, roomPushGuard, roomSubscribedGuard,
  type RoomChange, type RoomCursor, type RoomListChange, type RoomMeta, type RoomPush, type WireRow,
} from "../src/contract.js";
import { encodeFrame, MAX_FRAME_BYTES } from "../src/remote.js";
import { clientItems, framedBytes, pageBefore, ROOM_PAGE_BYTES, ROOM_TOO_BIG, rowBudget, rowChanges, wireRow } from "../src/room-wire.js";

const A = "a0000000-0000-4000-8000-000000000001";
const B = "a0000000-0000-4000-8000-000000000002";
const AT = "2026-12-01T10:00:00.000Z";
let file: string;
let store: ChatRoomStore;
let lists: RoomListChange[];
/** Where a mount's pushes go; false = unreachable. */
let onPush: (mountId: string, m: RoomPush) => boolean;

const seed = (id: string, items: ChatItem[]): void => { createDesktopChat(file, { id, title: "Chat", itemsJson: JSON.stringify(items) }, new Date(AT)); };
const user = (id: string, extra: object = {}): ChatItem => ({ kind: "user", id, text: id, source: "typed", ...extra }) as ChatItem;
const post = (id: string, batch?: string, text = id): ChatItem => ({ kind: "post", id, postId: id, sprout: "s", at: AT, text, ...(batch ? { batch } : {}) });
const say = (id: string, text = id): TranscriptAction => ({ type: "live", step: "appendUserTargets", row: { kind: "user", id, text, source: "typed" } });
const stream = (id: string, text: string): TranscriptAction =>
  ({ type: "live", step: "streamEvent", id, at: AT, event: { sessionId: "s1", agent: "claude", type: "text", text } });
const working = (turn: string, id: string): TranscriptAction => ({ type: "bean", step: "working", id, text: "Thinking", user: { kind: "user", id: turn, text: turn } });
const answer = (id: string, reply: string): TranscriptAction =>
  ({ type: "bean", step: "reply", id: `${reply}.x`, working: id, turn: "", owners: [], reply: { kind: "reply", id: reply, text: "answer" } });
const note = (id: string): ChatItem => ({ kind: "note", id, note: { title: id, body: "" }, state: "pending" });
const canonical = (room: ChatRoom): WireRow[] => clientItems(room.state.items).map(wireRow);

/** A client as the wire types describe one. */
class Client {
  cursor: RoomCursor | undefined;
  rows: WireRow[] = [];
  meta: RoomMeta | undefined;
  hasMoreBefore = false;
  stale = false;
  lost = false;
  modes: string[] = [];
  constructor(readonly mountId: string, readonly tailLimit?: number) {}
  private apply(ops: RoomChange[]): void {
    for (const op of ops) {
      if (op.op === "meta") { this.meta = op.meta; continue; }
      const id = op.op === "put" ? op.row.id : op.id;
      const at = this.rows.findIndex((r) => r.id === id);
      if (op.op === "remove" && at < 0) { expect(this.hasMoreBefore).toBe(true); this.stale = this.lost = true; return; }
      if (op.op === "put" && op.afterId === undefined) { if (at >= 0) this.rows[at] = op.row; continue; }
      if (at >= 0) this.rows.splice(at, 1);
      if (op.op === "remove") continue;
      const after = op.afterId === null ? -1 : this.rows.findIndex((r) => r.id === op.afterId);
      if (after < 0 && (op.afterId !== null || this.hasMoreBefore)) {
        expect(this.hasMoreBefore).toBe(true); // only a place above the tail may be unknown
        this.stale = this.lost = true;
        return;
      }
      this.rows.splice(after + 1, 0, op.row);
    }
    if (this.rows.length === 0 && this.hasMoreBefore) this.stale = this.lost = true; // nothing left to page from
  }
  take(m: RoomPush): void {
    expect(roomPushGuard(m)).toBe(true);
    if (this.stale || !this.cursor) return;
    if ("reset" in m || m.incarnation !== this.cursor.incarnation || m.rev !== this.cursor.rev + 1) { this.stale = true; return; }
    this.apply(m.ops);
    this.cursor = { ...this.cursor, rev: m.rev };
  }
  sync(chatId = A): void {
    const c = this.lost ? undefined : this.cursor;
    this.stale = this.lost = false;
    const r = structuredClone(store.subscribe(chatId, {
      mountId: this.mountId, ...(c ? { sinceIncarnation: c.incarnation, sinceRev: c.rev } : {}), ...(this.tailLimit ? { tailLimit: this.tailLimit } : {}),
    }));
    expect(roomSubscribedGuard(r)).toBe(true);
    this.modes.push(r.mode);
    if (r.mode === "snapshot") {
      this.rows = r.items;
      this.meta = r.meta;
      this.hasMoreBefore = r.hasMoreBefore;
    } else {
      for (const d of r.deltas) {
        if (d.rev <= this.cursor!.rev) continue; // a push overtook the request
        expect(d.rev).toBe(this.cursor!.rev + 1);
        this.apply(d.ops);
        this.cursor = { ...this.cursor!, rev: d.rev };
      }
    }
    this.cursor = { chatId: r.chatId, incarnation: r.incarnation, rev: r.rev };
    if (this.lost) this.sync(chatId);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-01T11:00:00.000Z"));
  file = join(mkdtempSync(join(tmpdir(), "bean-room-sync-")), "bean.db");
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
  lists = [];
  onPush = () => true;
  store = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", push: (id, m) => onPush(id, structuredClone(m)), listChanged: (e) => lists.push(e) });
});
afterEach(() => {
  store.closeAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("whatever is dropped and whenever a client subscribes again, it ends with exactly the room's rows and meta", () => {
  // No sidebar here: it would read the database on each of the many activity changes.
  store = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", push: (id, m) => onPush(id, structuredClone(m)) });
  for (let seedNo = 1; seedNo <= 25; seedNo++) {
    let s = seedNo;
    const rand = (n: number): number => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; };
    const chat = `a0000000-0000-4000-8000-0000000001${String(seedNo).padStart(2, "0")}`;
    seed(chat, Array.from({ length: 12 }, (_, i) => user(`old${i}`)));
    const room = store.open(chat)!;
    const clients = [new Client("full"), new Client("tail", 5), new Client("last", 1)];
    const up = new Map([["full", true], ["tail", true], ["last", true]]);
    const delivered = new Map([["full", true], ["tail", true], ["last", true]]); // false = sent, but lost on the way
    onPush = (id, m) => {
      if (!up.get(id)) return false;
      if (delivered.get(id)) clients.find((c) => c.mountId === id)!.take(m);
      return true;
    };
    for (const c of clients) c.sync(chat);
    let n = 0;
    const ids = (kind: string): string[] => room.state.items.filter((it) => it.kind === kind).map((it) => it.id);
    const acts: (() => void)[] = [
      () => { room.apply(say(`u${n++}`)); },
      () => { room.apply(stream(`b${n++}`, "word ")); },
      () => { for (let i = rand(300); i > 0; i--) room.apply(stream(`b${n++}`, "burst ")); },
      () => { room.apply(working(`u${n++}`, `w${n}`)); },
      () => { const id = ids("working").at(-1); if (id) room.apply(answer(id, `r${n++}`)); },
      () => { room.apply({ type: "card", step: "propose", cards: [note(`n${n++}`)] }); },
      () => { const id = ids("note").at(-1); if (id) room.apply({ type: "card", step: "dismiss", id }); },
      () => { room.apply({ type: "appendSystem", row: { id: `s${n++}`, text: "status", tone: "info" } }); },
      () => { const id = ids("status")[0]; if (id) room.apply({ type: "clearTransient", id }); },
      () => { room.apply({ type: "homePosts", id: `p${n}`, posts: [1, 2, 3].map(() => ({ id: `post${n++}`, sprout: "s", body: "b", createdAt: AT })) }); },
      () => { room.apply({ type: "bean", step: "enqueueTyped", message: { id: `q${n++}`, text: "wait" } }); },
      () => { room.apply({ type: "bean", step: "clearQueue" }); },
      () => { // a card moves to the end
        const card = { proposal: { projectPath: "/p", instruction: "i", composedPrompt: "i" }, taskId: `t${n}` };
        room.apply({ type: "delegate", step: "event", id: `d${n++}`, event: { type: "started", taskId: card.taskId, projectPath: "/p", instruction: "i", continued: card.proposal } });
        room.apply(say(`u${n++}`));
        room.apply({ type: "delegate", step: "continued", id: `d${n++}`, ...card, buffered: [] });
      },
      () => { // a rolling summary, which no client hears of
        const items = room.state.items.toSpliced(rand(room.state.items.length + 1), 0, { kind: "summary", id: `sum${n++}`, text: "so far" });
        (room as { state: ChatRoom["state"] }).state = { ...room.state, items };
      },
      () => { vi.advanceTimersByTime(rand(2) ? ROOM_PUSH_MS : THREAD_SAVE_MS); },
      () => { for (let i = rand(400); i > 0; i--) { room.setLive(true); room.setLive(false); } }, // past the ring at times
      () => { const c = clients[rand(3)]!; up.set(c.mountId, rand(2) === 0); },
      () => { const c = clients[rand(3)]!; delivered.set(c.mountId, false); },
      () => { const c = clients[rand(3)]!; up.set(c.mountId, true); delivered.set(c.mountId, true); c.sync(chat); },
    ];
    for (let step = 0; step < 60; step++) acts[rand(acts.length)]!();
    vi.advanceTimersByTime(THREAD_SAVE_MS);
    for (const c of clients) {
      up.set(c.mountId, true);
      delivered.set(c.mountId, true);
    }
    room.apply(say("last"));
    for (const c of clients) {
      if (c.stale || c.cursor!.rev !== room.rev) c.sync(chat);
      const all = canonical(room);
      expect(c.cursor).toEqual(room.cursor);
      expect(c.meta).toEqual(room.meta);
      while (c.hasMoreBefore) { // the tail pages back to the start
        const page = store.peek(chat)!.loadOlder(c.cursor!, c.rows[0]!.id, 7);
        expect(roomPageGuard(page)).toBe(true);
        if (page.mode !== "page") throw new Error("expected a page");
        c.rows = [...structuredClone(page.items), ...c.rows];
        c.hasMoreBefore = page.hasMoreBefore;
      }
      expect(c.rows).toEqual(all);
    }
    for (const c of clients) store.releaseMount(c.mountId); // a mount views one chat
  }
}, 30_000); // 25 random runs: about 1 s on a Mac, 4 to 12 s on a CI runner

test("a client 256 revs behind catches up by deltas; one more and it gets a snapshot, or a reset while it stays subscribed", () => {
  seed(A, []);
  const room = store.open(A)!;
  const back = new Client("back");
  back.sync();
  let up = false;
  const got: RoomPush[] = [];
  onPush = (_id, m) => { if (up) { got.push(m); back.take(m); } return up; };
  const step = (n: number): void => { for (let i = 0; i < n; i++) room.setLive(!room.activity.live); };
  step(ROOM_RING);
  back.sync();
  expect(back.modes).toEqual(["snapshot", "delta"]);
  step(ROOM_RING + 1);
  back.sync();
  expect(back.modes).toEqual(["snapshot", "delta", "snapshot"]);
  step(ROOM_RING - 1);
  up = true;
  step(1); // reachable again within the ring: every rev it missed, in order
  expect(got).toHaveLength(ROOM_RING);
  expect(back).toMatchObject({ stale: false, cursor: room.cursor });
  up = false;
  step(ROOM_RING);
  up = true;
  got.length = 0;
  step(1);
  expect(got).toEqual([{ type: "room", ...room.cursor, reset: true }]);
  back.sync();
  expect(back.meta).toEqual(room.meta);
});

test("streamed output goes out together, as one rev with the row's whole text; subscribing mid-burst misses none of it", () => {
  seed(A, []);
  const room = store.open(A)!;
  const got: RoomPush[] = [];
  onPush = (id, m) => { if (id === "one") got.push(m); return true; };
  store.subscribe(A, { mountId: "one" });
  for (let i = 0; i < 50; i++) room.apply(stream(`b${i}`, `w${i} `));
  expect(got).toEqual([]);
  const other = store.subscribe(A, { mountId: "two" });
  expect(other).toMatchObject({ rev: 1, mode: "snapshot", items: canonical(room) });
  expect(got).toMatchObject([{ rev: 1, ops: [{ op: "put", afterId: null, row: { kind: "reply", display: expect.stringMatching(/w0[^]*w49/) } }, { op: "meta", meta: { dirty: true } }] }]);
  vi.advanceTimersByTime(THREAD_SAVE_MS);
  expect(got.at(-1)).toMatchObject({ rev: 2, ops: [{ op: "meta", meta: { dirty: false, savedRev: 1 } }] });
});

test("a change too big for a frame resets the client instead of vanishing", () => {
  seed(A, []);
  const room = store.open(A)!;
  const got: RoomPush[] = [];
  onPush = (_id, m) => { got.push(m); return true; };
  store.subscribe(A, { mountId: "m" });
  room.apply(stream("big", "x".repeat(MAX_FRAME_BYTES)));
  vi.advanceTimersByTime(ROOM_PUSH_MS);
  expect(got).toEqual([{ type: "room", chatId: A, incarnation: room.incarnation, rev: 1, reset: true }]);
  room.apply({ type: "clearTransient", id: "big" });
  expect(got.at(-1)).toMatchObject({ rev: 2, ops: [{ op: "remove" }, { op: "meta" }] });
});

test("a rolling summary stays in the room: no snapshot, change, page, count or place shows one", () => {
  const items: ChatItem[] = [user("a"), { kind: "summary", id: "sum", text: "hidden" }, ...Array.from({ length: 200 }, (_, i) => user(`u${i}`))];
  seed(A, items);
  const r = store.subscribe(A, { mountId: "m" });
  expect(r).toMatchObject({ mode: "snapshot", hasMoreBefore: false, totalCount: 202 }); // with the line that nobody answered the last one
  if (r.mode !== "snapshot") return;
  expect(r.items.map((it) => it.id)).toEqual([...items.filter((it) => it.kind !== "summary").map((it) => it.id), "u199:unfinished"]);
  expect(r).not.toHaveProperty("newestAtBefore");
  const room = store.peek(A)!;
  expect(room.state.items.some((it) => it.kind === "summary")).toBe(true); // the model still reads it
  expect(room.loadOlder(room.cursor, "u0", 5)).toMatchObject({ mode: "page", items: [{ id: "a" }], hasMoreBefore: false });
  const a = user("a");
  const sum: ChatItem = { kind: "summary", id: "sum", text: "x" };
  expect(rowChanges(clientItems([a]), clientItems([a, sum, user("b")]))).toEqual([{ op: "put", row: wireRow(user("b") as never), afterId: "a" }]);
  expect(rowChanges(clientItems([a, sum]), clientItems([a]))).toEqual([]);
  // One before every row leaves nothing to page to.
  expect(pageBefore(clientItems([sum, user("a")]), 1, 5)).toMatchObject({ items: [{ id: "a" }], hasMoreBefore: false });
});

test("a page keeps to its count and bytes, says what came before it, and never splits a batch that fits", () => {
  const items = clientItems([
    user("a", { at: "2026-12-01T09:00:00+01:00" }), user("b", { at: "2026-12-01T08:30:00.000Z" }), { kind: "summary", id: "sum", text: "x" } as ChatItem,
    ...["p1", "p2", "p3", "p4"].map((id) => post(id, "batch")), user("c"),
  ]);
  expect(items).toHaveLength(7);
  const ids = (end: number, limit: number): string[] => pageBefore(items, end, limit).items.map((r) => r.id);
  expect(ids(7, 3)).toEqual(["c"]); // the batch would go past 3
  expect(ids(6, 3)).toEqual(["p1", "p2", "p3", "p4"]); // but comes whole on its own
  expect(pageBefore(items, 6, 3)).toMatchObject({ hasMoreBefore: true, newestAtBefore: "2026-12-01T08:30:00.000Z" });
  expect(ids(7, 5)).toEqual(["p1", "p2", "p3", "p4", "c"]);
  expect(pageBefore(items, 1, 5)).toMatchObject({ items: [{ id: "a" }], hasMoreBefore: false });
  expect(pageBefore(items, 0, 5)).toEqual({ items: [], hasMoreBefore: false });

  const big = Array.from({ length: 5 }, (_, i) => user(`u${i}`, { text: "x".repeat(ROOM_PAGE_BYTES * 0.4) }));
  expect(pageBefore(big, 5, 5).items.map((r) => r.id)).toEqual(["u3", "u4"]);
  // A row over the bytes on its own says so in its place, and still pages on.
  const huge = [user("a"), user("huge", { text: "x".repeat(ROOM_PAGE_BYTES * 2) })];
  const stand = { id: "huge", kind: "status", tone: "error", text: expect.stringMatching(/too long/) };
  expect(pageBefore(huge, 2, 1)).toMatchObject({ items: [stand], hasMoreBefore: true });
  expect(pageBefore(huge, 2, 5)).toEqual({ items: [wireRow(huge[0] as never), stand], hasMoreBefore: false }); // it counts as what is sent
  expect(pageBefore(huge, 1, 5).items).toMatchObject([{ id: "a" }]);
});

test("a batch over the bytes is cut under a notice, and its rest is the next page", () => {
  const batch = Array.from({ length: 6 }, (_, i) => post(`p${i}`, "b", "é".repeat(ROOM_PAGE_BYTES / 8)));
  const page = pageBefore([user("a"), ...batch], 7, 2);
  expect(page.hasMoreBefore).toBe(true);
  expect(page.items.map((r) => r.id)).toEqual(["trim:p3", "p3", "p4", "p5"]);
  expect(Buffer.byteLength(JSON.stringify(page.items))).toBeLessThanOrEqual(ROOM_PAGE_BYTES);
  store.create(A, { title: "x" });
  const room = store.peek(A)!;
  room.apply({ type: "restore", id: "r", items: [user("a"), ...batch] });
  const older = room.loadOlder(room.cursor, page.items[0]!.id, 10);
  expect(older).toMatchObject({ mode: "page", hasMoreBefore: false });
  expect(older.mode === "page" && older.items.map((r) => r.id)).toEqual(["a", "p0", "p1", "p2"]);
});

test("older rows need a view that still follows: this opening, a kept rev, a row that's still here", () => {
  seed(A, [user("a"), user("b"), user("c")]);
  const room = store.open(A)!;
  const start = room.cursor;
  const required = { mode: "snapshotRequired", cursor: start };
  expect(room.loadOlder(start, "c", 1)).toMatchObject({ mode: "page", items: [{ id: "b" }], hasMoreBefore: true });
  expect(room.loadOlder({ ...start, incarnation: B }, "c", 1)).toEqual(required);
  expect(room.loadOlder({ ...start, rev: 7 }, "c", 1)).toEqual(required);
  room.apply({ type: "clearTransient", id: "c" });
  expect(room.loadOlder(room.cursor, "c", 1)).toEqual({ mode: "snapshotRequired", cursor: room.cursor });
  for (let i = 0; i <= ROOM_RING; i++) room.setLive(i % 2 === 0);
  expect(room.loadOlder(start, "b", 1)).toEqual({ mode: "snapshotRequired", cursor: room.cursor });
});

test("a tail of one row follows a Bean turn to its reply, and starts over when its only row goes", () => {
  seed(A, [user("a")]);
  const room = store.open(A)!;
  room.apply(working("u", "w"));
  const last = new Client("last", 1);
  onPush = (_id, m) => { last.take(m); return true; };
  last.sync();
  expect(last.rows.map((r) => r.id)).toEqual(["w"]);
  room.apply(answer("w", "r"));
  expect(last).toMatchObject({ stale: false, rows: [{ id: "r", text: "answer" }] });
  room.apply({ type: "clearTransient", id: "r" });
  expect(last.stale).toBe(true);
  last.sync();
  expect(last).toMatchObject({ rows: [{ id: "u" }], hasMoreBefore: true, modes: ["snapshot", "snapshot"] });
});

test("a cut batch leaves room for its notice", () => {
  // Two posts that fill the page exactly but for the notice.
  const room = ROOM_PAGE_BYTES - Buffer.byteLength(JSON.stringify([post("p1", "b", ""), post("p2", "b", "")].map(wireRow)));
  const half = Math.floor(room / 2) - 510; // each row repeats 500 characters as fallbackText
  const page = pageBefore([post("p0", "b"), post("p1", "b", "x".repeat(half)), post("p2", "b", "x".repeat(half))], 3, 1);
  expect(page.items.map((r) => r.id)).toEqual(["trim:p2", "p2"]);
  expect(Buffer.byteLength(JSON.stringify(page.items))).toBeLessThanOrEqual(ROOM_PAGE_BYTES);
});

/** An answer's frame as remote.ts sends it, with either longest call id. */
const framed = (value: unknown): number =>
  Math.max(...[Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER].map((id) => encodeFrame({ type: "result", id, ok: true, value })!.length));

test("a 2 MB chat goes out in frames of at most 1 MiB, and paging back gets every row once", () => {
  const texts = ["x".repeat(20_000), "é🏔️".repeat(2000), "\u0001\"\\\n".repeat(1500), "cut \ud83d".repeat(2000)];
  const items = Array.from({ length: 140 }, (_, i) => (i % 20 < 3
    ? post(`r${i}`, `b${Math.floor(i / 20)}`, "p".repeat(i < 20 ? 400_000 : 9000)) // the first batch has to be split
    : user(`r${i}`, { at: AT, text: i === 70 ? "x".repeat(ROOM_PAGE_BYTES) : texts[i % 4] })));
  expect(JSON.stringify(items).length).toBeGreaterThan(2_000_000);
  store.create(A, { title: "x" }).apply({ type: "restore", id: "r", items });
  const room = store.peek(A)!;
  const all = canonical(room).map((r) => r.id);
  const first = store.subscribe(A, { mountId: "m", tailLimit: 80 });
  if (first.mode !== "snapshot") throw new Error("no snapshot");
  expect(framed(first)).toBeLessThanOrEqual(ROOM_PAGE_BYTES);
  expect(framed(first)).toBeGreaterThan(ROOM_PAGE_BYTES * 0.8);
  let rows = first.items;
  let more = first.hasMoreBefore;
  const notices: string[] = [];
  for (let pages = 0; more; pages++) {
    expect(pages).toBeLessThan(20);
    const page = room.loadOlder(room.cursor, rows[0]!.id, 80);
    if (page.mode !== "page") throw new Error("no page");
    expect(framed(page)).toBeLessThanOrEqual(ROOM_PAGE_BYTES);
    expect(page.items.length).toBeGreaterThan(0);
    notices.push(...page.items.filter((r) => r.id.startsWith("trim:")).map((r) => r.id));
    rows = [...page.items, ...rows.filter((r) => !r.id.startsWith("trim:"))];
    more = page.hasMoreBefore;
  }
  expect(notices).toEqual(["trim:r1"]);
  expect(rows.map((r) => r.id)).toEqual(all);
  expect(rows.filter((r) => r.text === "This message is too long to show here.").map((r) => r.id)).toEqual(["r70"]);
});

test("rows fill a frame to the byte and no further", () => {
  const rest = { mode: "page", cursor: { chatId: A, incarnation: B, rev: 1 } };
  const page = (n: number) => ({ ...rest, ...pageBefore([user("a", { at: AT }), user("b", { text: "x".repeat(n) })] as never, 2, 1, rowBudget(rest)) });
  const spare = ROOM_PAGE_BYTES - framedBytes(page(1000));
  const most = 1000 + spare - 10; // the envelope is counted with the longest date there is, `false`, and a comma
  expect(page(most).items[0]).toMatchObject({ kind: "user" });
  expect(framed(page(most))).toBeLessThanOrEqual(ROOM_PAGE_BYTES);
  expect(page(most + 11).items[0]).toMatchObject({ id: "b", kind: "status" });
});

test("a tail's catch-up is changes only while their whole frame fits a page; the full view's stays as it was", () => {
  seed(A, [user("a")]);
  const room = store.open(A)!;
  const start = { sinceIncarnation: room.incarnation, sinceRev: room.rev };
  room.apply(say("b", ""));
  const empty = store.subscribe(A, { mountId: "m", ...start, tailLimit: 80 });
  expect(empty.mode).toBe("delta");
  const before = { sinceIncarnation: room.incarnation, sinceRev: room.rev };
  room.apply(say("c", "x".repeat(1000)));
  const small = store.subscribe(A, { mountId: "m", ...before, tailLimit: 80 });
  // The next change is as big as that one but for its text, its ids' and revs' digits.
  const n = 1000 + ROOM_PAGE_BYTES - framedBytes(small);
  const at = (text: string) => {
    const since = { sinceIncarnation: room.incarnation, sinceRev: room.rev };
    room.apply(say(`d${text.length}`, text));
    return { tail: store.subscribe(A, { mountId: "m", ...since, tailLimit: 80 }), full: store.subscribe(A, { mountId: "f", ...since }) };
  };
  const fits = at("x".repeat(n - 100));
  expect(fits.tail.mode).toBe("delta");
  expect(framed(fits.tail)).toBeLessThanOrEqual(ROOM_PAGE_BYTES);
  const over = at("x".repeat(n + 1)); // its row alone would still fit
  expect(framed(over.full)).toBeGreaterThan(ROOM_PAGE_BYTES);
  expect([over.tail.mode, over.full.mode]).toEqual(["snapshot", "delta"]);
  expect(framed(over.tail)).toBeLessThanOrEqual(ROOM_PAGE_BYTES);
  const whole = store.subscribe(A, { mountId: "f" });
  expect(whole).toMatchObject({ mode: "snapshot", items: canonical(room), hasMoreBefore: false });
  expect(framed(whole)).toBeGreaterThan(ROOM_PAGE_BYTES);
});

test("a chat whose details alone are over a page is refused to a tail, not cut, and still opens whole", () => {
  for (const [id, items] of [[A, [user("a")]], [B, []]] as const) {
    createDesktopChat(file, { id, title: "Chat", itemsJson: JSON.stringify(items), noteSlug: "n".repeat(ROOM_PAGE_BYTES) }, new Date(AT));
    expect(() => store.subscribe(id, { mountId: `t${id}`, tailLimit: 80 })).toThrow(ROOM_TOO_BIG);
    expect(store.peek(id)!.viewerIds()).toEqual([]);
    expect(store.subscribe(id, { mountId: `f${id}` })).toMatchObject({ mode: "snapshot", meta: { noteSlug: expect.stringMatching(/^n+$/) } });
  }
});

test("moves, inserts and removals come out as few changes that rebuild the order", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => user(id)) as [ChatItem, ChatItem, ChatItem, ChatItem];
  expect(rowChanges([a, b], [a, b, c])).toEqual([{ op: "put", row: wireRow(c), afterId: "b" }]);
  expect(rowChanges([a, b, c], [a, c])).toEqual([{ op: "remove", id: "b" }]);
  const b2 = { ...b, text: "new" } as ChatItem;
  expect(rowChanges([a, b, c], [a, b2, c])).toEqual([{ op: "put", row: wireRow(b2) }]);
  expect(rowChanges([a, b, c], [a, d, c])).toEqual([{ op: "put", row: wireRow(d), afterId: "b" }, { op: "remove", id: "b" }]);
  expect(rowChanges([a, b], [d, a, b])).toEqual([{ op: "put", row: wireRow(d), afterId: null }]);
});

test("a row carries only its kind's listed fields: no picture bytes, no deleted fact's record", () => {
  const data = "data:image/png;base64,AAAA";
  const rows = [
    user("u", { images: [data, data], secret: 1 }),
    { kind: "reply", id: "r", text: "t", images: [{ path: "/a.png", dataUrl: data }], agentImages: ["/a.png"] },
    { ...note("n"), images: [data] },
    { kind: "forgot", id: "f", text: "fact", state: "saved", row: { id: "m", text: "fact", createdAt: AT } },
  ].map((it) => wireRow(it as ChatItem));
  expect(JSON.stringify(rows)).not.toMatch(/base64|createdAt|secret/);
  expect(rows).toMatchObject([{ imageCount: 2 }, { agentImages: ["/a.png"] }, { imageCount: 1, fallbackText: "[card: note — pending]" }, { fallbackText: "Forgot — fact" }]);
});

test("a card says where it was acted on (#1920)", () => {
  const wire = (kind: string) => wireRow({ kind, id: "c", state: "pending", actedBy: "ipad", note: {}, skill: {}, todo: {}, plan: { steps: [] }, card: {}, run: {}, proposal: {}, offer: {}, tail: [] } as never);
  for (const kind of ["proposal", "delegate", "note", "skill", "send", "routine", "todo", "sprout", "coordination", "offer", "plan"]) expect(wire(kind), kind).toMatchObject({ actedBy: "ipad" });
});

test("letting go of a view closes only a room nothing holds", () => {
  seed(A, []);
  const room = store.open(A)!;
  store.subscribe(A, { mountId: "one" });
  store.subscribe(A, { mountId: "two" });
  store.unsubscribe({ chatId: A, incarnation: B }, "one"); // another opening's view
  store.unsubscribe(room.cursor, "one");
  expect(room.closed).toBe(false);
  room.apply({ type: "card", step: "propose", cards: [note("n")] });
  store.releaseMount("two");
  expect(store.peek(A)).toBe(room); // its card still waits
  room.apply({ type: "card", step: "dismiss", id: "n" });
  store.subscribe(A, { mountId: "one" });
  store.unsubscribe(room.cursor, "one");
  expect(room.closed).toBe(true);
});

test("a room that ends tells its viewers to subscribe again", () => {
  seed(A, []);
  const room = store.open(A)!;
  const got: RoomPush[] = [];
  onPush = (_id, m) => { got.push(m); return true; };
  store.subscribe(A, { mountId: "m" });
  new DatabaseSync(file).exec("DELETE FROM desktop_chats");
  room.apply(say("u"));
  expect(got).toMatchObject([{ reset: true, incarnation: room.incarnation }]);
  expect(lists).toEqual([{ kind: "delete", id: A }]);
  expect(() => store.subscribe(A, { mountId: "m" })).toThrow(/isn't here/);
});

test("sidebar rows: viewing says nothing; a message, activity, a rename and a delete do", () => {
  seed(A, [user("a")]);
  seed(B, []);
  const room = store.open(A)!;
  store.subscribe(A, { mountId: "m" });
  store.subscribe(A, { mountId: "n", tailLimit: 5 });
  store.unsubscribe(room.cursor, "n");
  store.subscribe(HOME_THREAD_ID, { mountId: "n" });
  store.releaseMount("n");
  expect(lists).toEqual([]);
  const idle = { working: false, live: false, awaiting: false };
  room.apply(say("u"));
  expect(lists).toMatchObject([{ kind: "upsert", row: { id: A, title: "Chat", updatedAt: "2026-12-01T11:00:00.000Z", activity: idle, newestConversationalId: "u" } }]);
  room.apply(stream("b", "half"));
  vi.advanceTimersByTime(ROOM_PUSH_MS);
  room.apply(stream("b", " more"));
  vi.advanceTimersByTime(THREAD_SAVE_MS);
  expect(lists).toHaveLength(2); // working, once; the reply isn't finished
  expect(lists[1]).toMatchObject({ row: { activity: { working: true }, newestConversationalId: "u" } });
  room.apply({ type: "card", step: "propose", cards: [note("card")] });
  room.setLive(true);
  expect(lists.at(-1)).toMatchObject({ row: { activity: { working: true, live: true, awaiting: true } } });
  store.renamed(A, "New name");
  expect(room.meta.title).toBe("New name");
  lists.length = 0;
  store.renamed(B, "x");
  expect(lists).toMatchObject([{ kind: "upsert", row: { id: B, activity: idle } }]);
  store.deleted(A);
  store.relisted();
  expect(lists.slice(1)).toEqual([{ kind: "delete", id: A }, { kind: "refresh" }]);
  expect(room.closed).toBe(true);
  expect(lists.every(roomListChangeGuard)).toBe(true);
});

test("an op's end shows once, with what it brought", () => {
  seed(A, []);
  const room = store.open(A)!;
  const op = room.startOp();
  expect(room.activity.working).toBe(true);
  store.settle(op);
  expect(room.meta.activity.working).toBe(false);
  expect(room.rev).toBe(2);
});

test("a client reads rooms only through its own chats, with well-formed requests", () => {
  seed(A, [user("a"), user("b")]);
  const mounts: Record<string, number> = { mine: 1, theirs: 2 };
  const h = buildRoomHandlers(store, {
    key: (client, id) => { if (mounts[id as string] !== client) throw new Error("unknown chat session"); return id as string; },
    holder: (id) => mounts[id],
  });
  expect(() => h.subscribe(1, A, { mountId: "theirs" })).toThrow(/unknown chat/);
  expect(() => h.subscribe(1, A, { mountId: "mine", sinceRev: 1 })).toThrow(/malformed/);
  expect(() => h.subscribe(1, A, { mountId: "mine", tailLimit: 501 })).toThrow(/malformed/);
  const { mode: _m, ...r } = h.subscribe(1, A, { mountId: "mine" });
  const cursor = { chatId: r.chatId, incarnation: r.incarnation, rev: r.rev };
  expect(h.loadOlder(1, cursor, "b", 5)).toMatchObject({ mode: "page" });
  expect(h.loadOlder(2, cursor, "b", 5)).toEqual({ mode: "snapshotRequired", cursor });
  expect(() => h.loadOlder(1, cursor, "b", 0)).toThrow(/malformed/);
  const key = { chatId: A, incarnation: r.incarnation };
  expect(() => h.unsubscribe(2, key, "mine")).toThrow(/unknown chat/);
  expect(h.unsubscribe(1, key, "mine")).toEqual({ ok: true });
  expect(store.peek(A)).toBeUndefined();
});
