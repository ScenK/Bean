import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getDesktopChat, HOME_THREAD_ID, saveDesktopChat, searchDesktopChats } from "@bean/core";
import { DISCONNECT_GRACE_MS, HEARTBEAT_TIMEOUT_MS, type AttachmentMessage } from "../src/attachments.js";
import { THREAD_SAVE_MS } from "../src/chat-rooms.js";
import { argsOk, roomDeletedGuard, roomIntentReplyGuard, type RoomIntent } from "../src/contract.js";
import { createHost } from "../src/host.js";
import { REMOTE_OPS } from "../src/remote.js";

// Off-the-record chats and sidebar deletes on the real host (#1889), with this computer's window and a remote shell.
const [A, B] = ["b0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000002"];
const M3 = "a0000000-0000-4000-8000-000000000004";
const [M, M2, R] = ["a0000000-0000-4000-8000-000000000001", "a0000000-0000-4000-8000-000000000002", "a0000000-0000-4000-8000-000000000003"];
const SHELL = "d0000000-0000-4000-8000-000000000001";
const LOCAL = 1;
const PNG = "iVBORw0KGgo=";
const COPY = "Images can't be sent to agents in an off-the-record chat — turn off private mode or ask Bean instead.";

let dir: string;
let db: string;
let host: Awaited<ReturnType<typeof createHost>>;
let quit: (() => void)[];
const push = vi.fn();
const listChanged = vi.fn();
const roomDeleted = vi.fn();

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bean-private-"));
  db = join(dir, "bean.db");
  quit = [];
  for (const f of [push, listChanged, roomDeleted]) f.mockClear();
  host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), chatRooms: { push, listChanged, roomDeleted },
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === LOCAL, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  host.handlers.chat.attach(LOCAL, M);
});
afterEach(() => {
  for (const fn of quit) fn();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const rooms = () => host.handlers.rooms!;
/** A remote shell with one chat (mount). */
const shell = () => {
  const got: AttachmentMessage[] = [];
  const at = host.attachments.attach(SHELL, (m) => got.push(m));
  if (!at.ok) throw new Error(at.message);
  host.handlers.chat.attach(at.clientId, R);
  return { got, client: at.clientId, generation: at.generation };
};
/** No API key here: a turn ends in its error row. */
const say = async (message: string, { chatId = A, incognito }: { chatId?: string; incognito?: true } = {}, client = LOCAL, mountId = M): Promise<void> => {
  const known = host.chatRooms!.open(chatId) !== undefined;
  const r = rooms().send(client, { chatId, mountId, clientMsgId: crypto.randomUUID(), message, source: "typed", ...(incognito || !known ? { create: { ...(incognito ? { incognito } : {}) } } : {}) });
  if ("refused" in r) throw new Error(r.refused);
  while (host.chatRooms!.peek(chatId)?.state.items.some((it) => it.kind === "working")) await new Promise((done) => setImmediate(done));
  await new Promise((done) => setImmediate(done));
};
const view = (chatId = A, client = LOCAL, mountId = M) => rooms().subscribe(client, chatId, { mountId });
const intent = async (i: RoomIntent, client = LOCAL, chatId = A) => {
  const { cursor } = host.chatRooms!.peek(chatId)!;
  const r = await rooms().intent(client, { ...cursor, clientMsgId: crypto.randomUUID(), intent: i });
  expect(roomIntentReplyGuard(r)).toBe(true);
  return r;
};
const on: RoomIntent = { type: "setIncognito", on: true };
const saved = (id = A): void => { saveDesktopChat(db, { id, title: "Old", itemsJson: JSON.stringify([{ kind: "user", id: "u1", text: "zebra", source: "typed" }]) }); };
/** Whether any file of the data dir holds `text`. */
const onDisk = (text: string): boolean => readdirSync(dir, { recursive: true, withFileTypes: true })
  .some((f) => f.isFile() && readFileSync(join(f.parentPath, f.name)).includes(text));

const stageIn = (chatId: string, mountId: string) => rooms().stageImage(LOCAL, { do: "stage", chatId, mountId, incarnation: host.chatRooms!.peek(chatId)!.incarnation, clientMsgId: crypto.randomUUID(), image: { data: PNG, mimeType: "image/png" } });

test("(a) an off-the-record chat reaches no table, list, search or memory, and no agent gets an image", async () => {
  await say("walrus", { incognito: true });
  view();
  const room = host.chatRooms!.peek(A)!;
  expect(room.state.items.map((it) => it.kind)).toEqual(["user", "status"]);
  expect(room.meta).toMatchObject({ incognito: true, notSaved: true, dirty: false });
  expect(await stageIn(A, M)).toEqual({ refused: COPY });
  await intent({ type: "setNote", noteSlug: "walrus-note" });
  room.flush();
  const history = host.handlers.chat.history(LOCAL);
  expect(history.list()).toEqual([]);
  expect(history.search("walrus")).toEqual([]);
  expect(searchDesktopChats(db, "walrus")).toEqual([]);
  expect(listChanged).not.toHaveBeenCalled();
  host.handlers.chat.release(LOCAL, M);
  expect(onDisk("walrus")).toBe(false);
  expect(onDisk(A)).toBe(false);
  await host.rememberOnQuit!();
});

test("(b) another shell can't list, view, write to or delete a private chat; leaving it ends it for good", async () => {
  const remote = shell();
  await say("psst", { incognito: true });
  view();
  expect(() => view(A, remote.client, R)).toThrow(/isn't here any more/);
  await expect(say("me too", {}, remote.client, R)).rejects.toThrow(/isn't here any more/);
  const { cursor } = host.chatRooms!.peek(A)!;
  expect(rooms().loadOlder(remote.client, cursor, "t1", 10)).toEqual({ mode: "snapshotRequired", cursor });
  expect(await rooms().intent(remote.client, { ...cursor, clientMsgId: crypto.randomUUID(), intent: { type: "setNote", noteSlug: "x" } })).toMatchObject({ accepted: false });
  expect(() => host.handlers.chat.history(remote.client).delete(A, { force: true })).toThrow(/off-the-record/);
  expect(remote.got).toEqual([]);
  // Another window of this computer may see it; the chat goes with the last one.
  host.handlers.chat.attach(LOCAL, M2);
  view(A, LOCAL, M2);
  host.handlers.chat.release(LOCAL, M);
  expect(host.chatRooms!.peek(A)).toBeDefined();
  host.handlers.chat.release(LOCAL, M2);
  expect(host.chatRooms!.peek(A)).toBeUndefined();
  host.handlers.chat.attach(LOCAL, M3);
  await expect(say("late", {}, LOCAL, M3)).rejects.toThrow(/isn't here any more/);
  expect(getDesktopChat(db, A)).toBeUndefined();
});

test("a remote shell that drops finds its private chat again inside the grace, and not after it", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const remote = shell();
  await say("psst", { incognito: true }, remote.client, R);
  view(A, remote.client, R);
  const cancelChat = vi.spyOn(host.delegateTasks, "cancelChat");
  const stopChat = vi.spyOn(host.liveTasks, "stopChat");
  vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + DISCONNECT_GRACE_MS - 1);
  expect(shell().client).toBe(remote.client);
  expect(view(A, remote.client, R)).toMatchObject({ mode: "snapshot", totalCount: 2 });
  for (const stop of [cancelChat, stopChat]) expect(stop).not.toHaveBeenCalled();
  vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + DISCONNECT_GRACE_MS);
  expect(host.chatRooms!.peek(A)).toBeUndefined();
  for (const stop of [cancelChat, stopChat]) expect(stop).toHaveBeenCalledWith(A); // its delegates and agents end with it
});

test("a saved chat's delegate and agents run on past a lost shell's grace, and the chat list says so (#1926, #1951)", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  saved();
  const remote = shell();
  view(A, remote.client, R);
  const cancelChat = vi.spyOn(host.delegateTasks, "cancelChat");
  const stopChat = vi.spyOn(host.liveTasks, "stopChat");
  const room = host.chatRooms!.peek(A)!;
  room.apply({ type: "delegate", step: "propose", id: "d1", proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" } });
  room.apply({ type: "delegate", step: "starting", id: "d1", prompt: "fix", choice: { projectPath: "/p" } });
  room.apply({ type: "delegate", step: "attachTaskId", id: "d1", taskId: "t1", instruction: "fix", buffered: [] });
  const working = () => host.handlers.chat.history(LOCAL).list().map((r) => (r as { activity?: { working: boolean } }).activity?.working);
  expect(working()).toEqual([true]);
  vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + DISCONNECT_GRACE_MS);
  expect(host.handlers.chat.holder(R)).toBeUndefined();
  for (const stop of [cancelChat, stopChat]) expect(stop).not.toHaveBeenCalled();
  expect(working()).toEqual([true]);
  host.chatRooms!.peek(A)!.apply({ type: "delegate", step: "event", id: "e", event: { taskId: "t1", type: "done", result: "ok" } });
  expect(working()).toEqual([false]);
});

test("(c, d) going off the record drops a waiting save and the row, tells other viewers, and stays unsaved once off again", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  saved();
  const remote = shell();
  view();
  view(A, remote.client, R);
  const room = host.chatRooms!.peek(A)!;
  room.apply({ type: "live", step: "streamEvent", id: "r1", at: "2026-12-01T10:00:00.000Z", event: { sessionId: "s", agent: "claude", type: "text", text: "half" } });
  expect(room.dirty).toBe(true);
  expect(await intent(on)).toMatchObject({ accepted: true });
  const gone = remote.got.filter((m) => m.type === "roomDeleted");
  expect(gone).toEqual([{ type: "roomDeleted", chatId: A, incarnation: room.incarnation, reason: "private", device: expect.any(String) }]);
  expect(roomDeletedGuard(gone[0])).toBe(true);
  expect(roomDeleted).not.toHaveBeenCalled(); // this window keeps it
  expect(listChanged.mock.calls.at(-1)).toEqual([{ kind: "delete", id: A }]);
  expect(() => view(A, remote.client, R)).toThrow(/isn't here any more/);
  vi.advanceTimersByTime(THREAD_SAVE_MS * 2);
  expect(getDesktopChat(db, A)).toBeUndefined();
  expect(await stageIn(A, M)).toEqual({ refused: COPY });

  expect(await intent({ type: "setIncognito", on: false })).toMatchObject({ accepted: true });
  expect(room.meta).toMatchObject({ incognito: false, notSaved: true });
  expect(host.handlers.chat.isIncognito(M)).toBe(false);
  await say("still here");
  expect(getDesktopChat(db, A)).toBeUndefined();
  expect(room.state.items).toHaveLength(5); // the saved chat's own two (its turn was never answered), the agent's, and this turn's
});

test("a shell that lost a chat to another's private mode can't use its cards by the ids it still knows", async () => {
  saved();
  const remote = shell();
  view();
  view(A, remote.client, R);
  const room = host.chatRooms!.peek(A)!;
  room.apply({ type: "card", step: "propose", cards: [
    { kind: "note", id: "n", note: { title: "Plan", body: "b" }, state: "pending" }, { kind: "skill", id: "k", skill: { name: "tidy", body: "b", updating: false } as never, state: "pending" },
    { kind: "todo", id: "d", todo: { routine: "r", text: "x" } as never, state: "pending" }, { kind: "sprout", id: "s", plan: {} as never, state: "pending" },
  ] });
  expect(await intent(on)).toMatchObject({ accepted: true });
  const h = host.handlers;
  const { client } = remote;
  const run = (op: string, ...args: unknown[]) => Promise.resolve().then(() => REMOTE_OPS[op]!.run({ handlers: h } as never, client, ...args));
  const card = (cardId: string) => ({ chatId: A, cardId });
  for (const tap of [
    () => run("saveNote", { title: "Plan", body: "b" }, undefined, card("n")), () => run("saveSkill", "tidy", "b", card("k")),
    () => run("routinesCheckNow", "r", undefined, card("s")), () => run("routinesRunOnce", "r", { at: "2030-01-01T00:00:00Z" }, card("s")),
    () => h.notes.save({ title: "Plan", body: "b" }, undefined, card("n")), // a caller that isn't known
  ]) await expect(tap()).rejects.toThrow(/isn't here any more/);
  const confirm = (cardId: string) => run("roomCard", { chatId: A, mountId: R, clientMsgId: crypto.randomUUID(), cardId, do: "confirm" });
  for (const cardId of ["s", "d"]) expect(await confirm(cardId)).toEqual({ accepted: false, reason: expect.stringMatching(/isn't here any more/) });
  expect(room.state.items.slice(2).map((it) => (it as { state?: string }).state)).toEqual(["pending", "pending", "pending", "pending"]);
  expect(await h.notes.list()).toEqual([]);
  await h.notes.save({ title: "Plan", body: "b" }, undefined, card("n"), LOCAL);
  expect(room.state.items[2]).toMatchObject({ state: "saved" });
});

test("another window of the same computer that never entered a private chat can't queue its todo", async () => {
  await say("psst", { incognito: true });
  const room = host.chatRooms!.peek(A)!;
  room.apply({ type: "card", step: "propose", cards: [{ kind: "todo", id: "d", todo: { routine: "r", text: "walrus" } as never, state: "pending" }] });
  host.handlers.chat.attach(LOCAL, M2);
  const refused = { accepted: false, reason: "This chat is off the record, so it can't queue tasks. Ask in a new chat." };
  const tap = async (): Promise<void> => {
    for (const mode of ["confirm", "queue"] as const) {
      expect(await rooms().card(LOCAL, { chatId: A, mountId: M2, clientMsgId: crypto.randomUUID(), cardId: "d", do: mode })).toMatchObject(refused);
    }
  };
  await tap();
  view();
  expect(await intent({ type: "setIncognito", on: false })).toMatchObject({ accepted: true });
  await tap(); // still never saved
  expect(room.state.items.at(-1)).toMatchObject({ kind: "todo", state: "pending" });
  expect(onDisk("walrus")).toBe(false);
});

test("another window of the same computer is off the record as soon as it views a private chat", async () => {
  await say("psst", { incognito: true });
  view();
  host.handlers.chat.attach(LOCAL, M2);
  expect(host.handlers.chat.isIncognito(M2)).toBe(false);
  view(A, LOCAL, M2);
  expect(host.handlers.chat.isIncognito(M2)).toBe(true);
  expect(await stageIn(A, M2)).toEqual({ refused: COPY });
  await intent({ type: "setIncognito", on: false });
  host.handlers.chat.attach(LOCAL, M3);
  view(A, LOCAL, M3);
  expect([M2, M3].map((m) => host.handlers.chat.isIncognito(m))).toEqual([false, false]);
  expect(host.handlers.threads.offRecord(M3)).toBe(true);
});

test("a window has one chat: it can't view or write to a second, so its private mode never hits the wrong one", async () => {
  saved();
  saved(B);
  host.handlers.chat.attach(LOCAL, M2);
  view();
  expect(() => view(B)).toThrow(/different one/);
  view(B, LOCAL, M2);
  expect(await intent(on, LOCAL, B)).toMatchObject({ accepted: true });
  expect(getDesktopChat(db, A)).toBeDefined();
  expect(getDesktopChat(db, B)).toBeUndefined();
  expect([M, M2].map((m) => host.handlers.chat.isIncognito(m))).toEqual([false, true]);
  expect(await stageIn(B, M2)).toEqual({ refused: COPY });
  expect(() => view(B)).toThrow(/different one/); // private now, and still not this window's
  const NEW = "b0000000-0000-4000-8000-000000000003";
  for (const chatId of [B, NEW, NEW]) await expect(say("hi", { chatId, incognito: true })).rejects.toThrow(/different one/);
  // Nor one that works in a chat without viewing it.
  host.handlers.chat.attach(LOCAL, M3);
  await say("psst", { chatId: NEW, incognito: true }, LOCAL, M3);
  expect(() => view(A, LOCAL, M3)).toThrow(/different one/);
  expect(view()).toMatchObject({ mode: "snapshot" }); // its own chat again is fine
});

test("a row that can't be deleted: the chat stays off the record and says so; asking again finishes it", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  saved();
  const remote = shell();
  view();
  view(A, remote.client, R);
  const sql = new DatabaseSync(db);
  sql.exec("CREATE TRIGGER no BEFORE DELETE ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const why = expect.stringMatching(/^Couldn't delete the saved copy of this chat: .*disk full/);
  expect(await intent(on)).toMatchObject({ accepted: false, reason: why });
  const room = host.chatRooms!.peek(A)!;
  expect(room.meta).toMatchObject({ incognito: true, notSaved: true, saveError: why });
  expect(remote.got.at(-1)).toMatchObject({ type: "room", reset: true });
  expect(remote.got.some((m) => m.type === "roomDeleted")).toBe(false);
  expect(() => view(A, remote.client, R)).toThrow(/isn't here any more/);
  await say("secret");
  expect(getDesktopChat(db, A)?.itemsJson).not.toContain("secret");
  sql.exec("DROP TRIGGER no");
  sql.close();
  expect(await intent(on)).toMatchObject({ accepted: true });
  expect(room.meta.saveError).toBeUndefined();
  expect(getDesktopChat(db, A)).toBeUndefined();
});

test("(e) Home and a chat linked to Discord can't go off the record", async () => {
  view(HOME_THREAD_ID);
  expect(await intent(on, LOCAL, HOME_THREAD_ID)).toMatchObject({ accepted: false, reason: expect.stringMatching(/Home/) });
  expect(host.chatRooms!.peek(HOME_THREAD_ID)!.meta).toMatchObject({ incognito: false, notSaved: false });
  host.handlers.chat.attach(LOCAL, M2);
  saved();
  const sql = new DatabaseSync(db);
  sql.exec(`INSERT INTO conversation_bindings (desktop_id, surface, conversation_id, owner_id, generation, created_at, cursor) VALUES ('${A}', 'discord', '77', '1', 'g1', '2026-12-01', 0)`);
  view(A, LOCAL, M2);
  expect(await intent(on)).toMatchObject({ accepted: false, reason: expect.stringMatching(/Unlink/) });
  expect(getDesktopChat(db, A)).toBeDefined();
  expect(host.handlers.chat.isIncognito(M2)).toBe(false);
  sql.exec("UPDATE conversation_bindings SET ended = 'unlinked'");
  sql.close();
  expect(await intent(on)).toMatchObject({ accepted: true });
});

test("a sidebar delete: refused while work runs, asks when a window has the chat open, and tells every viewer", async () => {
  saved();
  saved(B);
  const remote = shell();
  view(A, remote.client, R);
  const room = host.chatRooms!.peek(A)!;
  const { args } = REMOTE_OPS.chatThreadDelete!;
  expect([[A], [A, { force: true }], [A, { force: "yes" }]].map((a) => argsOk(args, a))).toEqual([true, true, false]);
  const history = host.handlers.chat.history(LOCAL);
  const op = room.startOp();
  expect(history.delete(A, { force: true })).toEqual({ running: true, reason: expect.any(String) });
  host.chatRooms!.settle(op);
  room.setLive(true);
  expect(history.delete(A, { force: true })).toEqual({ running: true, reason: expect.stringMatching(/agent/) });
  room.setLive(false);
  expect(history.delete(A)).toEqual({ openOn: ["another device"] });
  host.attachments.attach(SHELL, (m) => remote.got.push(m), { device: { kind: "windows" } });
  expect(history.delete(A)).toEqual({ openOn: ["a Windows PC"] });
  expect(getDesktopChat(db, A)).toBeDefined();
  expect(history.delete(A, { force: true })).toEqual({ deleted: true });
  expect(remote.got.at(-2)).toEqual({ type: "roomDeleted", chatId: A, incarnation: room.incarnation, reason: "deleted" });
  expect(getDesktopChat(db, A)).toBeUndefined();
  expect(history.delete(B)).toEqual({ deleted: true });
  await expect(say("late")).rejects.toThrow(/isn't here any more/);
  expect(() => history.delete(HOME_THREAD_ID)).toThrow(/Home/);
});

test("a reloaded window keeps its room's mount, to view again; any other chat, or an off-the-record one, is released (#1890)", async () => {
  await say("walrus");
  view();
  host.handlers.chat.attach(LOCAL, M2);
  host.handlers.chat.reloadClient(LOCAL);
  expect([host.handlers.chat.holder(M), host.handlers.chat.holder(M2)]).toEqual([LOCAL, undefined]);
  expect(view()).toMatchObject({ mode: "snapshot" });
  await say("psst", { chatId: B, incognito: true }, LOCAL, (host.handlers.chat.attach(LOCAL, M3), M3));
  view(B, LOCAL, M3);
  host.handlers.chat.reloadClient(LOCAL);
  expect(host.handlers.chat.holder(M3)).toBeUndefined();
  const M4 = "a0000000-0000-4000-8000-000000000005"; // a released id is never attached again
  host.handlers.chat.attach(LOCAL, M4);
  expect(() => view(B, LOCAL, M4)).toThrow(/isn't here any more/);
});

test("staged images go with the chat: abandoned, its room closed, off the record, or the host quits (#1942)", async () => {
  vi.stubEnv("TMPDIR", dir);
  const stage = async (chatId: string, mountId: string, incarnation?: string): Promise<string> => {
    const r = await rooms().stageImage(LOCAL, { do: "stage", chatId, mountId, clientMsgId: crypto.randomUUID(), image: { data: PNG, mimeType: "image/png" }, ...(incarnation ? { incarnation } : {}) });
    if (!("id" in r)) throw new Error(JSON.stringify(r));
    return join(dir, readdirSync(dir).find((d) => d.startsWith("bean-images-"))!, chatId);
  };
  const window = (): string => { const k = crypto.randomUUID(); host.handlers.chat.attach(LOCAL, k); return k; }; // a released one is never taken back
  const w1 = window();
  const cold = await stage(B, w1);
  host.handlers.chat.reloadClient(LOCAL);
  expect(existsSync(cold)).toBe(true);
  host.handlers.chat.release(LOCAL, w1);
  expect(existsSync(cold)).toBe(false);

  const [w2, w3] = [window(), window()];
  await say("hello", {}, LOCAL, w2);
  const kept = await stage(A, w2, view(A, LOCAL, w2).incarnation);
  view(A, LOCAL, w3);
  host.handlers.chat.release(LOCAL, w2);
  expect(existsSync(kept)).toBe(true); // the chat is still open in the other window
  host.handlers.chat.release(LOCAL, w3);
  expect(host.chatRooms!.peek(A)).toBeUndefined();
  expect(existsSync(kept)).toBe(false);

  const w4 = window();
  await stage(A, w4, view(A, LOCAL, w4).incarnation);
  await intent(on);
  expect(existsSync(kept)).toBe(false);
  const last = await stage(B, window());
  for (const fn of quit.splice(0)) fn();
  expect(existsSync(dirname(last))).toBe(false);
  vi.unstubAllEnvs();
});

test("a shell can't say it looks at another one's off-the-record chat (#1975)", async () => {
  await say("psst", { incognito: true });
  const { generation, client } = shell();
  const looks = { foreground: true, idleS: 0, activeChatId: A };
  host.attachments.heartbeat(generation, {}, looks);
  expect(host.attachments.isViewingChat(A)).toBe(false);
  host.attachments.localAttention(looks);
  expect(host.attachments.isViewingChat(A)).toBe(true);
  host.attachments.localAttention({});
  // The other way round: its own is its to name.
  await say("mine", { chatId: B, incognito: true }, client, R);
  host.attachments.localAttention({ ...looks, activeChatId: B });
  expect(host.attachments.isViewingChat(B)).toBe(false);
  host.attachments.heartbeat(generation, {}, { ...looks, activeChatId: B });
  expect(host.attachments.isViewingChat(B)).toBe(true);
});
