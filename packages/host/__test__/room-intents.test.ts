import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { claimSchedulerLease, createDesktopChat, getDesktopChat, HOME_THREAD_ID, ownsSchedulerLease, type ChatItem } from "@bean/core";
import { ChatRoomStore, type ChatRoom } from "../src/chat-rooms.js";
import type { RoomIntent, RoomIntentReply, RoomIntentRequest } from "../src/contract.js";
import { buildRoomIntents, INTENT_CACHE } from "../src/room-intents.js";

const A = "a0000000-0000-4000-8000-000000000001";
const M = "c0000000-0000-4000-8000-000000000001";
const ME = 1;
const OTHER = 2;

let file: string;
let rooms: ChatRoomStore;
let send: ReturnType<typeof buildRoomIntents>;
let n = 0;
const deps = {
  incognito: vi.fn((): string | undefined => undefined), revokeGrant: vi.fn(), cancelChange: vi.fn(), react: vi.fn(async (): Promise<unknown> => ({ ignored: "no-verb" })),
  deleteMemories: vi.fn(async (): Promise<unknown> => 1), restoreMemory: vi.fn(async (): Promise<unknown> => undefined),
};

beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), "bean-room-intents-")), "bean.db");
  ownsSchedulerLease(file, "me"); // makes the tables
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
  rooms = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", push: () => true, deviceOf: () => "ipad" });
  let id = 0;
  send = buildRoomIntents({
    rooms, holder: (m) => (m === M ? ME : OTHER), mainLogOn: () => true, newId: () => `n${++id}`, now: () => new Date("2026-12-01T10:00:00.000Z"), ...(deps as object),
  } as Parameters<typeof buildRoomIntents>[0]);
});
afterEach(() => { rooms.closeAll(); vi.clearAllMocks(); });

const user: ChatItem = { kind: "user", id: "u1", text: "hi", source: "typed" };
const REPLY = { kind: "reply", id: "r1", text: "hello", target: "desktop:u1:reply" } as const;
/** A viewed room holding `items` as they are: opening one from its row would make them inert. */
const open = (items: ChatItem[] = [], id = A): ChatRoom => {
  if (id !== HOME_THREAD_ID) createDesktopChat(file, { id, title: "Chat", itemsJson: "[]" });
  const room = rooms.open(id)!;
  room.subscribe({ mountId: M });
  room.state = { items, queue: [] };
  room.dirty = true;
  room.flush();
  return room;
};
const uuid = (i = ++n): string => `e0000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const ask = (room: ChatRoom, intent: RoomIntent, more: Partial<RoomIntentRequest> = {}, client = ME): Promise<RoomIntentReply> =>
  send(client, { ...room.cursor, clientMsgId: uuid(), intent, ...more });
const yes = async (room: ChatRoom, intent: RoomIntent): Promise<void> => {
  const r = await ask(room, intent);
  expect(r).toEqual({ ...room.cursor, accepted: true });
};
const no = async (room: ChatRoom, intent: RoomIntent, reason = /./): Promise<void> => {
  expect(await ask(room, intent)).toEqual({ ...room.cursor, accepted: false, reason: expect.stringMatching(reason) });
};
const get = (room: ChatRoom, id: string) => room.state.items.find((it) => it.id === id) as (ChatItem & Record<string, unknown>) | undefined;

test("malformed, stale, someone else's or ahead of the room: nothing happens", async () => {
  const room = open([user]);
  const intent: RoomIntent = { type: "setNote", noteSlug: "plan" };
  for (const bad of [undefined, { ...room.cursor, intent }, { ...room.cursor, clientMsgId: uuid(), intent: { type: "apply", action: {} } }, { ...room.cursor, clientMsgId: uuid(), intent, extra: 1 }]) {
    await expect(send(ME, bad as never)).rejects.toThrow(/malformed/);
  }
  expect(await ask(room, intent, { incarnation: uuid() })).toEqual({ ...room.cursor, accepted: false, reason: expect.any(String) });
  expect(await ask(room, intent, { rev: room.rev + 1 })).toMatchObject({ accepted: false });
  expect(await ask(room, intent, { rev: 0 }, OTHER)).toEqual({ ...room.cursor, rev: 0, accepted: false, reason: expect.any(String) }); // no newer rev told
  expect(await ask(room, intent, { chatId: uuid() })).toMatchObject({ accepted: false });
  expect(room.noteSlug).toBeNull();
});

test("a request repeated under its id is answered once; the id can't be used for another; the oldest are forgotten", async () => {
  const room = open([user, { kind: "memory", id: "m1", saved: [{ id: "f1", text: "likes tea" }], state: "saved" }]);
  let settle!: () => void;
  deps.deleteMemories.mockImplementationOnce(() => new Promise((r) => { settle = () => r(1); }));
  const clientMsgId = uuid();
  const undo: RoomIntent = { type: "memoryUndo", rowId: "m1" };
  const both = [ask(room, undo, { clientMsgId }), ask(room, undo, { clientMsgId })];
  expect(await ask(room, { type: "memoryUndo", rowId: "m2" }, { clientMsgId })).toMatchObject({ accepted: false, reason: expect.stringMatching(/already used/) });
  settle();
  expect(await Promise.all(both)).toMatchObject([{ accepted: true }, { accepted: true }]);
  expect(await ask(room, undo, { clientMsgId, rev: 0 })).toEqual({ ...room.cursor, accepted: true });
  expect(deps.deleteMemories).toHaveBeenCalledTimes(1);
  for (let i = 0; i < INTENT_CACHE; i++) await ask(room, { type: "setNote", noteSlug: `s${i}` });
  expect(await ask(room, undo, { clientMsgId })).toMatchObject({ accepted: false }); // forgotten: undone already
});

test("setNote is saved; setIncognito passes on the answer", async () => {
  const room = open([user]);
  await yes(room, { type: "setNote", noteSlug: "plan" });
  expect(room.meta.noteSlug).toBe("plan");
  expect(getDesktopChat(file, A)?.noteSlug).toBe("plan");
  await no(room, { type: "setNote", noteSlug: "plan" });
  await yes(room, { type: "setNote", noteSlug: null });
  expect(getDesktopChat(file, A)?.noteSlug).toBeNull();
  await yes(room, { type: "setIncognito", on: true });
  expect(deps.incognito).toHaveBeenCalledWith(ME, M, true);
  deps.incognito.mockReturnValueOnce("Unlink it first.");
  await no(room, { type: "setIncognito", on: true }, /Unlink/);
});

test("retrySave saves what a failed save left, or says why it still can't", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const room = open([user]);
  const sql = new DatabaseSync(file);
  sql.exec("CREATE TRIGGER no BEFORE UPDATE ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  room.state = { items: [user, REPLY], queue: [] };
  room.dirty = true;
  expect(room.flush()).toBe(false);
  await no(room, { type: "retrySave" }, /disk full/);
  sql.exec("DROP TRIGGER no");
  sql.close();
  await yes(room, { type: "retrySave" });
  expect(room.meta).toMatchObject({ dirty: false });
  expect(room.meta.saveError).toBeUndefined();
  expect(getDesktopChat(file, A)?.itemsJson).toContain("hello");
});

test("react: feedback shows at once and goes back if it fails; an action's mark waits until it took", async () => {
  const room = open([user, REPLY]);
  const react = (reaction: "heart" | "seedling" | "alarm", removed?: boolean): RoomIntent => ({ type: "react", target: "r1", reaction, ...(removed ? { removed } : {}) });
  await yes(room, react("heart"));
  expect(get(room, "r1")?.reactions).toEqual(["heart"]);
  expect(deps.react.mock.calls[0]).toEqual([{ main: false, offRecord: expect.any(Function) }, { messageId: "desktop:u1:reply", text: "hello", emoji: "heart" }]);
  await no(room, react("heart"));
  deps.react.mockRejectedValueOnce(new Error("offline"));
  await no(room, react("heart", true), /offline/);
  expect(get(room, "r1")?.reactions).toEqual(["heart"]);
  await yes(room, react("heart", true));
  expect(get(room, "r1")?.reactions).toBeUndefined();
  await no(room, react("seedling"));
  expect(get(room, "r1")?.reactions).toBeUndefined();
  deps.react.mockResolvedValueOnce({ verb: "plant", done: true });
  await yes(room, react("seedling"));
  expect(get(room, "r1")?.reactions).toEqual(["seedling"]);
  await no(room, react("seedling", true));
  await no(room, react("alarm"));
  await no(room, { type: "react", target: "u1", reaction: "heart" });
  room.incognito = true;
  room.apply({ type: "bean", step: "reaction", id: "r1", name: "seedling", on: false });
  await no(room, react("seedling")); // off the record plants nothing
});

test("cardDismiss: each kind, and what a card allowed or kept goes with it", async () => {
  const room = open([
    user, { kind: "note", id: "n", note: { title: "t", body: "b" }, state: "pending" }, { kind: "proposal", id: "p", run: {} as never, state: "pending" },
    { kind: "delegate", id: "d", proposal: { projectPath: "/p", instruction: "i", composedPrompt: "c" }, state: "pending" } as ChatItem,
    { kind: "sprout", id: "s", plan: {} as never, state: "pending" }, { kind: "coordination", id: "c", card: { id: "kept", kind: "signal" } as never, state: "pending" },
    { kind: "plan", id: "pl", plan: {} as never, state: "pending" } as ChatItem,
  ]);
  const drop = (cardId: string): RoomIntent => ({ type: "cardDismiss", cardId });
  for (const id of ["n", "p", "d", "s", "c"]) await yes(room, drop(id));
  expect(["n", "p", "d", "s", "c"].map((id) => get(room, id)?.state)).toEqual(["dismissed", "cancelled", "dismissed", "dismissed", "dismissed"]);
  expect(["n", "p", "d", "s", "c"].map((id) => get(room, id)?.actedBy)).toEqual(Array(5).fill("ipad")); // every other device says who
  expect(deps.revokeGrant).toHaveBeenCalledExactlyOnceWith(A);
  expect(deps.cancelChange).toHaveBeenCalledExactlyOnceWith("kept", "signal", A);
  for (const id of ["n", "pl", "u1", "nope"]) await no(room, drop(id));
  await yes(room, { type: "planCancel", cardId: "pl" });
  expect(get(room, "pl")?.state).toBe("cancelled");
  await no(room, { type: "planCancel", cardId: "pl" });
});

test("cardEdit: only a waiting card of that kind, and only a destination it offers", async () => {
  const room = open([
    user, { kind: "note", id: "n", note: { title: "t", body: "b", slug: "old" }, state: "pending" } as ChatItem, { kind: "skill", id: "k", skill: { name: "a", body: "b", updating: false }, state: "pending" } as ChatItem,
    { kind: "send", id: "s", card: { id: "x", destination: "team", body: "hi", options: [{ id: "o1" }] }, state: "pending" } as never,
    { kind: "delegate", id: "d", proposal: { projectPath: "/p", instruction: "i", composedPrompt: "c", model: "old" }, state: "pending" } as ChatItem,
  ]);
  const edit = (cardId: string, edits: Extract<RoomIntent, { type: "cardEdit" }>["edits"]): RoomIntent => ({ type: "cardEdit", cardId, edits });
  await yes(room, edit("n", { kind: "note", title: "T", body: "B" }));
  expect(get(room, "n")?.note).toEqual({ title: "T", body: "B", slug: "old" });
  await yes(room, edit("k", { kind: "skill", name: "N", body: "B" }));
  expect(get(room, "k")?.skill).toMatchObject({ name: "N", body: "B" });
  await yes(room, edit("s", { kind: "send", pick: "o1" }));
  expect(get(room, "s")?.card).toMatchObject({ pick: "o1" });
  await yes(room, edit("d", { kind: "delegate", prompt: "do it", projectPath: "/q", cli: "codex" }));
  expect(get(room, "d")?.proposal).toEqual({ projectPath: "/q", instruction: "i", composedPrompt: "do it", cli: "codex" });
  await no(room, edit("s", { kind: "send", pick: "o2" }));
  await no(room, edit("n", { kind: "skill", name: "N", body: "B" }));
  await yes(room, { type: "cardDismiss", cardId: "n" });
  await no(room, edit("n", { kind: "note", title: "late", body: "" }));
});

test("retryDismiss takes the failed turn away, or only its row when agents answer it too; never mid-turn or on Edit & resend", async () => {
  const failed = (edit?: true): ChatItem => ({ kind: "status", id: "f", text: "failed", tone: "error", retry: { turn: "u1", ...(edit ? { edit } : {}) } });
  const retry: RoomIntent = { type: "retryDismiss", rowId: "f" };
  const room = open([user, failed()]);
  const put = (...items: ChatItem[]): void => { room.state = { items, queue: [] }; };
  await yes(room, retry);
  expect(room.state.items).toEqual([]);
  put({ ...user, targets: ["bean", "claude"] } as ChatItem, failed());
  await yes(room, retry);
  expect(room.state.items.map((it) => it.id)).toEqual(["u1"]);
  put(user, failed(), { kind: "working", id: "w", text: "…" });
  await no(room, retry, /Wait/);
  await no(room, { type: "retryDismiss", rowId: "u1" });
  put(user, failed(true));
  await no(room, retry);
});

test("delegateRetry adds a fresh card under the client's id; never mid-turn", async () => {
  const old = { kind: "delegate", id: "d", proposal: { projectPath: "/p", instruction: "i", composedPrompt: "c" }, state: "failed" } as ChatItem;
  const room = open([user, old]);
  const again: RoomIntent = { type: "delegateRetry", cardId: "d", newCardId: "d2" };
  room.state = { ...room.state, queue: [{ id: "q", text: "next" } as never] };
  await no(room, again, /Wait/);
  room.state = { ...room.state, queue: [] };
  await yes(room, again);
  expect(room.state.items.map((it) => it.kind)).toEqual(["user", "delegate", "reply", "delegate"]);
  expect(get(room, "d2")).toMatchObject({ state: "pending", proposal: { projectPath: "/p" } });
  await no(room, again);
});

test("memoryUndo and forgotUndo run once and say how it went", async () => {
  const row = { id: "f2", text: "likes tea" } as never;
  const room = open([user, { kind: "memory", id: "m", saved: [{ id: "f1", text: "x" }], state: "saved" }, { kind: "forgot", id: "g", text: "likes tea", row, state: "saved" }]);
  deps.deleteMemories.mockRejectedValueOnce(new Error("locked"));
  await no(room, { type: "memoryUndo", rowId: "m" }, /locked/);
  expect(get(room, "m")?.state).toBe("saved");
  expect(room.state.items.at(-1)).toMatchObject({ kind: "status", text: "Couldn't undo: locked" });
  await yes(room, { type: "memoryUndo", rowId: "m" });
  expect(deps.deleteMemories).toHaveBeenLastCalledWith(["f1"]);
  expect(get(room, "m")?.state).toBe("undone");
  await no(room, { type: "memoryUndo", rowId: "m" });
  deps.restoreMemory.mockRejectedValueOnce(new Error("UNIQUE constraint failed"));
  await no(room, { type: "forgotUndo", rowId: "g" }, /already exists/);
  expect(get(room, "g")).toMatchObject({ state: "error" });
  await yes(room, { type: "forgotUndo", rowId: "g" });
  expect(deps.restoreMemory).toHaveBeenLastCalledWith(row);
  expect(get(room, "g")?.state).toBe("restored");
  expect(room.activity.working).toBe(false);
});

test("continuedPointer marks where the chat went; never Home's or a private chat's", async () => {
  const pointer: RoomIntent = { type: "continuedPointer", surface: "discord", conversationId: "77", title: "Plan", partial: false };
  const room = open([user]);
  await yes(room, pointer);
  expect(room.state.items.at(-1)).toMatchObject({ kind: "continued", conversationId: "77" });
  await no(room, pointer);
  await no(open([user], HOME_THREAD_ID), pointer);
  room.owner = "local";
  await no(room, pointer);
});
