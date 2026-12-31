import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  claimSchedulerLease, createDesktopChat, deleteDesktopChat, getDesktopChat, HOME_THREAD_ID, listDesktopChats, ownsSchedulerLease, renameDesktopChat,
  type ChatItem, type TranscriptAction,
} from "@bean/core";
import { ChatRoomStore, THREAD_SAVE_MS, type ChatRoomDeps } from "../src/chat-rooms.js";
import { argsOk, roomMetaGuard, type RoomListChange, type RoomMeta } from "../src/contract.js";

const A = "a0000000-0000-4000-8000-000000000001";
const B = "a0000000-0000-4000-8000-000000000002";
const C = "a0000000-0000-4000-8000-000000000003";
const T0 = new Date("2026-12-01T10:00:00.000Z");
const LATER = new Date("2026-12-01T11:00:00.000Z");
let file: string;
let store: ChatRoomStore;

const newStore = (holder = "me"): ChatRoomStore => new ChatRoomStore({ dbFile: file, leaseHolder: () => holder });
const sql = (statement: string): void => new DatabaseSync(file).exec(statement);
/** `holder` takes the lease over, however long the last one had left. */
const takeLease = (holder: string): void => {
  ownsSchedulerLease(file, holder); // makes the tables
  sql("DELETE FROM leases");
  claimSchedulerLease(file, holder, holder, Date.now(), 90_000);
};
const seed = (id: string, items: ChatItem[] | string): void => {
  createDesktopChat(file, { id, title: "Chat", itemsJson: typeof items === "string" ? items : JSON.stringify(items) }, T0);
};
const row = (id = A) => getDesktopChat(file, id);
const texts = (id = A): string[] => (JSON.parse(row(id)!.itemsJson) as { text?: string }[]).map((it) => it.text ?? "");
const say = (id: string, text = id): TranscriptAction => ({ type: "live", step: "appendUserTargets", row: { kind: "user", id, text, source: "typed" } });
const stream = (text: string): TranscriptAction =>
  ({ type: "live", step: "streamEvent", id: `bubble-${text}`, at: T0.toISOString(), event: { sessionId: "s1", agent: "claude", type: "text", text } });
const status = (id: string): TranscriptAction => ({ type: "appendSystem", row: { id, text: id, tone: "info" } });
const note = (state: "pending" | "saving"): ChatItem => ({ kind: "note", id: "n1", note: { title: "Plan", body: "- a" }, state });

beforeEach(() => {
  vi.useFakeTimers({ now: LATER });
  file = join(mkdtempSync(join(tmpdir(), "bean-rooms-")), "bean.db");
  takeLease("me");
  store = newStore();
});
afterEach(() => {
  store.closeAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("a new chat's row is created by its first save; a room is opened once until it's let go", () => {
  const room = store.create(A, { title: "Hello" });
  expect(row()).toBeUndefined();
  expect(room.rev).toBe(0);
  expect(room.apply(say("u1"))).toEqual({ ok: true, changed: true, effects: [] });
  expect(room.rev).toBe(1);
  expect(row()).toMatchObject({ title: "Hello", updatedAt: LATER.toISOString() });
  expect(store.open(A)).toBe(room);
  expect(() => store.create(A, { title: "x" })).toThrow(/already exists/);
  expect(store.open(B)).toBeUndefined();
  expect(store.evict(A)).toBe(true);
  const again = store.open(A)!;
  expect(again.incarnation).not.toBe(room.incarnation);
  expect(again.rev).toBe(0);
  expect(again.state.items).toMatchObject([{ id: "u1", source: "typed" }, { id: "u1:unfinished" }]);
  expect(room.apply(say("u2"))).toEqual({ ok: false, refused: "closed" });
});

test("Home opens without a row, and its first save makes one", () => {
  const home = store.open(HOME_THREAD_ID)!;
  expect(row(HOME_THREAD_ID)).toBeUndefined();
  home.apply(say("u1"));
  expect(texts(HOME_THREAD_ID)).toEqual(["u1"]);
});

test("(a) a late save after the chat was deleted never brings it back, and closes the room", () => {
  seed(A, []);
  const room = store.open(A)!;
  room.apply(stream("half"));
  deleteDesktopChat(file, A);
  vi.advanceTimersByTime(THREAD_SAVE_MS);
  expect(row()).toBeUndefined();
  expect(room.closed).toBe(true);
  expect(store.activeIds().size).toBe(0);
  expect(room.apply(say("u1"))).toEqual({ ok: false, refused: "closed" });
  expect(row()).toBeUndefined();
});

test("(b) a corrupt row stays byte-identical through open, a refused change and quit", () => {
  const raw = '[{"kind":"user","id":"a","text":"cut';
  seed(A, raw);
  const room = store.open(A)!;
  expect(room).toMatchObject({ unreadable: true, dirty: false, title: "Chat" });
  expect(room.apply(say("u1"))).toEqual({ ok: false, refused: "unreadable" });
  store.closeAll();
  expect(row()).toMatchObject({ itemsJson: raw, updatedAt: T0.toISOString() });
});

test("(c) a failed write keeps the room dirty and open, says why, and lands on a retry", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  seed(A, []);
  const room = store.open(A)!;
  sql("CREATE TRIGGER full BEFORE UPDATE ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  room.apply(say("u1"));
  expect(room).toMatchObject({ dirty: true, saveError: "disk full" });
  expect(store.evict(A)).toBe(false);
  expect(store.open(A)).toBe(room);
  expect(texts()).toEqual([]);
  sql("DROP TRIGGER full");
  expect(room.flush()).toBe(true);
  expect(room).toMatchObject({ dirty: false, saveError: undefined });
  expect(row()!.updatedAt).toBe(LATER.toISOString()); // the retry still counts as conversation
  expect(texts()).toEqual(["u1"]);
  expect(store.evict(A)).toBe(true);
});

test("(d) opening a chat never writes, even when its cards were recovered", () => {
  seed(A, [note("pending")]);
  const before = row();
  const room = store.open(A)!;
  expect(room.state.items).toMatchObject([{ state: "expired" }]);
  expect(room.apply({ type: "clearTransient", id: "gone" })).toEqual({ ok: true, changed: false, effects: [] });
  vi.advanceTimersByTime(THREAD_SAVE_MS * 2);
  expect(room).toMatchObject({ dirty: false, rev: 0 });
  store.closeAll();
  expect(row()).toEqual(before);
});

test("(e) a card settling is saved at once without moving the chat; a message moves it", () => {
  seed(A, []);
  const room = store.open(A)!;
  room.apply({ type: "card", step: "propose", cards: [note("pending")] });
  room.apply({ type: "card", step: "claim", id: "n1" });
  room.apply({ type: "card", step: "settle", id: "n1", outcome: { kind: "note", state: "saved" } });
  expect(JSON.parse(row()!.itemsJson)).toMatchObject([{ state: "saved" }]);
  expect(row()!.updatedAt).toBe(T0.toISOString());
  room.apply(say("u1"));
  expect(row()!.updatedAt).toBe(LATER.toISOString());
});

test("(f) once another process has the lease nothing is written: read-only, the unsaved text still readable", () => {
  seed(A, []);
  const room = store.open(A)!;
  room.apply(stream("half"));
  takeLease("other");
  vi.advanceTimersByTime(THREAD_SAVE_MS);
  expect(room).toMatchObject({ readOnly: true, dirty: true, closed: false });
  expect(room.state.items).toMatchObject([{ kind: "reply", display: "half" }]);
  expect(texts()).toEqual([]);
  expect(room.apply(say("u1"))).toEqual({ ok: false, refused: "readOnly" });
  expect(store.evict(A)).toBe(false);
  expect(store.open(A)).toBe(room);
});

test("a lapsed lease nobody took still writes (a Mac waking up); leaseLost makes every room read-only", () => {
  seed(A, []);
  seed(B, []);
  const [a, b] = [store.open(A)!, store.open(B)!];
  vi.setSystemTime(LATER.getTime() + 3_600_000);
  a.apply(say("u1"));
  expect(texts()).toEqual(["u1"]);
  store.leaseLost();
  expect([a.readOnly, b.readOnly]).toEqual([true, true]);
});

test("after leaseLost no room is writable again, though the lease row still names this process", () => {
  seed(A, []);
  store.open(A);
  const secret = store.create(C, { title: "Secret", owner: "local" });
  store.leaseLost();
  store.leaseWon();
  expect(ownsSchedulerLease(file, "me")).toBe(true);
  for (const room of [store.open(A)!, store.create(B, { title: "New" }), secret]) {
    expect(room.readOnly).toBe(true);
    expect(room.apply(say("u1"))).toEqual({ ok: false, refused: "readOnly" });
  }
  expect(store.evict(A)).toBe(true);
  expect(store.open(A)!.readOnly).toBe(true); // a fresh opening too
  expect(texts()).toEqual([]);
  expect(row(B)).toBeUndefined();
});

test("a room opened on standby is read-only, and read again once this process owns the data dir", () => {
  seed(A, []);
  const standby = newStore("standby");
  const room = standby.open(A)!;
  expect(room.readOnly).toBe(true);
  store.open(A)!.apply(say("u1"));
  takeLease("standby");
  const fresh = standby.open(A)!;
  expect(fresh.readOnly).toBe(false);
  expect(fresh.state.items).toMatchObject([{ id: "u1" }, { id: "u1:unfinished", text: "Bean didn't finish this" }]);
});

test("only the process that owns the chats says a turn wasn't finished: to another it may still run", () => {
  seed(A, [{ kind: "user", id: "u1", text: "hi" }]);
  expect(newStore("standby").open(A)!.state.items).toHaveLength(1);
  expect(store.open(A)!.state.items).toHaveLength(2);
});

test("winning the lease unlocks the chats that are open: a saved one is read again, an off-the-record one keeps its messages", () => {
  seed(A, []);
  const push = vi.fn(() => true);
  const standby = new ChatRoomStore({ dbFile: file, leaseHolder: () => "standby", push });
  const view = { mountId: "m1" };
  expect(standby.subscribe(A, view)).toMatchObject({ mode: "snapshot", meta: { readOnly: true } });
  const secret = standby.create(B, { title: "Secret", owner: "local" });
  secret.state = { items: [{ kind: "user", id: "p1", text: "psst" }], queue: [] };
  secret.subscribe({ mountId: "m2" });
  store.open(A)!.apply(say("u1")); // the holder, before it crashed
  push.mockClear();
  takeLease("standby");
  standby.leaseWon();
  expect(push).toHaveBeenCalledWith("m1", expect.objectContaining({ chatId: A, reset: true }));
  expect(standby.subscribe(A, view)).toMatchObject({ mode: "snapshot", meta: { readOnly: false }, items: [{ id: "u1" }, { id: "u1:unfinished" }] });
  expect(standby.open(A)!.apply(say("u2"))).toMatchObject({ ok: true });
  expect(texts()).toEqual(["u1", "Bean didn't finish this", "u2"]);
  expect(push).toHaveBeenCalledWith("m2", expect.objectContaining({ ops: [{ op: "meta", meta: expect.objectContaining({ readOnly: false }) }] }));
  expect(standby.peek(B)).toBe(secret);
  expect(secret.apply(say("p2"))).toMatchObject({ ok: true });
  expect(secret.state.items.map((it) => it.id)).toEqual(["p1", "p2"]);
  expect(row(B)).toBeUndefined();
});

test("(g) an open room's chat is never pruned", () => {
  const old = new Date("2026-01-01T00:00:00.000Z");
  for (const id of [A, B]) createDesktopChat(file, { id, title: id, itemsJson: "[]" }, old);
  store.open(A);
  expect(listDesktopChats(file, LATER, store.activeIds()).map((t) => t.id)).toEqual([A]);
  store.evict(A);
  expect(listDesktopChats(file, LATER, store.activeIds())).toEqual([]);
});

test("(h) an answer counts once, and only for the opening that asked", () => {
  seed(A, []);
  const room = store.open(A)!;
  const op = room.startOp();
  expect(store.evict(A)).toBe(false); // its answer is still due
  expect(store.settle(op, status("answer"))).toMatchObject({ ok: true, changed: true });
  expect(store.settle(op, status("again"))).toEqual({ ok: false, refused: "stale" });
  room.apply({ type: "bean", step: "enqueueTyped", message: { id: "q1", text: "wait" } });
  expect(store.evict(A)).toBe(false); // a message still waits its turn
  const late = room.startOp();
  room.close();
  const reopened = store.open(A)!;
  expect(store.settle(late, status("late"))).toEqual({ ok: false, refused: "stale" });
  expect(store.settle({ ...reopened.startOp(), incarnation: late.incarnation }, status("forged"))).toEqual({ ok: false, refused: "stale" });
  expect(reopened.state.items.map((it) => it.id)).toEqual(["answer"]);
});

test("(i) a client's item id already here is taken once, however it comes back", () => {
  seed(A, []);
  const room = store.open(A)!;
  room.apply(say("u1"));
  const { rev } = room;
  const again: TranscriptAction[] = [
    say("u1"),
    { type: "bean", step: "working", id: "w1", text: "Thinking", user: { kind: "user", id: "u1", text: "u1" } },
    { type: "bean", step: "enqueueTyped", message: { id: "u1", text: "u1" } },
  ];
  for (const action of again) expect(room.apply(action)).toEqual({ ok: true, changed: false, effects: [] });
  expect(room.rev).toBe(rev);
  expect(room.state).toMatchObject({ items: [{ id: "u1" }], queue: [] });
});

test("streamed output is saved together, a second late; a rename since the last save is kept", () => {
  seed(A, []);
  const room = store.open(A)!;
  room.apply(stream("one"));
  vi.advanceTimersByTime(THREAD_SAVE_MS - 1);
  room.apply(stream("two"));
  expect(texts()).toEqual([]);
  renameDesktopChat(file, A, "Renamed");
  vi.advanceTimersByTime(1);
  expect(row()!.itemsJson).toMatch(/one[^]*two/);
  expect(row()!.updatedAt).toBe(T0.toISOString()); // an unfinished reply isn't conversation yet
  expect(room).toMatchObject({ title: "Renamed", dirty: false });
});

test("the room says which agents, project and bot session its chat has, in one rev per change (#1943)", () => {
  type Lives = NonNullable<RoomMeta["live"]>;
  let lives: Lives = [];
  let held: "claude" | undefined;
  let ran: string | undefined;
  const sent: RoomListChange[] = [];
  const deps: Partial<ChatRoomDeps> = {
    liveOf: (id, generation) => (id === A ? lives.map((l) => ({ ...l, ...(generation ? { steersDiscord: true as const } : {}) })) : []),
    projectOf: () => ran, projectView: (path) => ({ path, name: path ? "App" : "Scratch" }), botHeldOf: (c) => (c === "th-1" ? held : undefined), listChanged: (e) => sent.push(e),
  };
  store = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", ...deps });
  const room = store.create(A, { title: "Hello" });
  room.apply(say("u1"));
  expect(room.meta).not.toHaveProperty("live");
  expect(room.meta).not.toHaveProperty("project");
  const { rev } = room;
  const one: Lives[number] = { agent: "claude", sessionId: "s1", project: "/p", projectName: "App", state: "starting", turns: 0, model: "opus", effort: "high" };
  lives = [one];
  store.livesChanged(A);
  store.livesChanged(A); // nothing new: nothing sent
  expect(room.rev).toBe(rev + 1);
  expect(room.meta).toMatchObject({ live: [one], project: { path: "/p", name: "App", pinned: true }, activity: { working: true, live: true } });
  expect(argsOk([roomMetaGuard], [room.meta])).toBe(true);
  expect(argsOk([roomMetaGuard], [{ ...room.meta, live: [{ ...one, sessionId: undefined }] }])).toBe(false);
  expect(sent.at(-1)).toMatchObject({ kind: "upsert", row: { id: A, activity: { working: true, live: true } } });
  lives = [{ ...one, state: "open", turns: 1 }];
  store.livesChanged(A);
  expect(room.activity).toEqual({ working: false, live: true, awaiting: false });
  expect(store.evict(A)).toBe(false); // a session is open in it
  expect(store.blocksDelete(A, true)).toMatchObject({ running: true });
  lives = [];
  ran = "/p";
  store.livesChanged(A);
  expect(room.meta.project).toEqual({ path: "/p", name: "App", pinned: false });

  // A linked thread whose session the bot runs, then lets go, then is reopened here.
  const link = { surface: "discord" as const, conversationId: "th-1", title: "T", generation: "g1", cursor: 0, delivery: { state: "ok" as const } };
  held = "claude";
  room.setBinding(link as never);
  expect(room.meta.botHeld).toEqual({ agent: "claude" });
  held = undefined;
  room.publish();
  expect(room.meta.botHeld).toEqual({ agent: "claude", ended: true });
  lives = [{ ...one, state: "open" }];
  store.livesChanged(A);
  expect(room.meta).not.toHaveProperty("botHeld");
  expect(room.meta.live).toMatchObject([{ sessionId: "s1", steersDiscord: true }]);
});

test("a chat whose room is closed still lists the session Discord opened in it", () => {
  const sent: RoomListChange[] = [];
  seed(A, []);
  store = new ChatRoomStore({
    dbFile: file, leaseHolder: () => "me", listChanged: (e) => sent.push(e), liveOf: () => [{ agent: "codex", sessionId: "s1", project: "", state: "busy", turns: 0 }],
  });
  store.livesChanged(A);
  expect(sent).toMatchObject([{ kind: "upsert", row: { id: A, activity: { working: true, live: true, awaiting: false } } }]);
  expect(store.peek(A)).toBeUndefined();
});
