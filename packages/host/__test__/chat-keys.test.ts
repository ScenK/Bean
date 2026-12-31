import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  claimSchedulerLease, createCoordinationCards, deleteDesktopChat, getDesktopChat, ownsSchedulerLease,
  type ChatRequest, type ConverseResult, type OfferedSession, type SendCard,
} from "@bean/core";
import { buildChatThreadHandlers } from "../src/chat.js";
import { ChatRoomStore } from "../src/chat-rooms.js";
import { createChatSessions, type ChatSessions } from "../src/chat-sessions.js";
import type { RoomSend } from "../src/contract.js";
import type { DelegateStartOpts, DelegateStartRequest } from "../src/delegate-tasks.js";
import { createRoomAdapters } from "../src/room-adapters.js";
import { buildRoomIntents } from "../src/room-intents.js";
import { HOST_CLIENT, roomScope } from "../src/shell-ops.js";

// #1920: a chat's grant, follow-ups, waiting cards and sprout threads go by its own id, over real rooms.
const ME = 1;
const A = "a0000000-0000-4000-8000-000000000001";
const [M1, M2] = ["c0000000-0000-4000-8000-000000000001", "c0000000-0000-4000-8000-000000000002"] as const;
const SESSION = "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const FOLLOW = { projectPath: "/p", instruction: "add a test", composedPrompt: "add a test", continue: true as const };
const SEND = { id: "s1", destination: "x", body: "b", options: [] } as unknown as SendCard;

let store: ChatRoomStore;
let sessions: ChatSessions;
let rooms: ReturnType<typeof createRoomAdapters>;
let intents: ReturnType<typeof buildRoomIntents>;
let coordination: ReturnType<typeof createCoordinationCards>;
let reply: ConverseResult;
let offered: OfferedSession | undefined;
let asked: ChatRequest | undefined;
let askedBy: unknown[];
let starts: { req: DelegateStartRequest; opts: DelegateStartOpts }[];
let answered: Promise<ConverseResult>;
let thinking: Promise<void> | undefined; // holds Bean's answer back
const shells = new Map<string, string>(); // a mount on another computer
const sends = { release: vi.fn() };
const drafts = { release: vi.fn() };
const delegateTasks = { start: vi.fn(), cancelMount: vi.fn(), cancelChat: vi.fn(), busy: () => false };
const liveTasks = { stopChat: vi.fn(), stop: vi.fn(), releaseMount: vi.fn(), holds: () => false, forgetMount: vi.fn() };
const plans = { release: vi.fn(), steer: vi.fn() };

/** Off, a test runs a run's outcome turn itself. */
let coreTells: boolean;
beforeEach(() => {
  coreTells = false;
  vi.clearAllMocks();
  shells.clear();
  thinking = undefined;
  const dir = mkdtempSync(join(tmpdir(), "bean-chat-keys-"));
  const file = join(dir, "bean.db");
  ownsSchedulerLease(file, "me"); // makes the tables
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
  starts = [];
  reply = { reply: "ok" };
  offered = undefined;
  delegateTasks.start.mockImplementation(async (req: DelegateStartRequest, opts: DelegateStartOpts = {}) => { starts.push({ req, opts }); return `task-${starts.length}`; });
  coordination = createCoordinationCards({ dbFile: file, stateFile: join(dir, ".state.json"), routines: async () => [] });
  vi.spyOn(coordination, "release");
  store = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", push: () => true, shellOf: (m) => shells.get(m) ?? "local", effects: (r, e) => { if (coreTells) rooms.effects(r, e); }, closed: (id, gone) => sessions.chatClosed(id, gone) });
  const threads = buildChatThreadHandlers({
    dbFile: file, getDesktopChat, blocksDelete: store.blocksDelete.bind(store),
    deleteDesktopChat: (f, id) => { deleteDesktopChat(f, id); store.deleted(id); },
    starDesktopChat: () => undefined, renameDesktopChat: () => undefined, groupDesktopChats: () => [], renameDesktopChatGroup: () => [], listDesktopChats: () => [],
  });
  const off = new Set<string>();
  const memory = { open: vi.fn(), release: (k: string) => off.delete(k), isIncognito: (k: string) => off.has(k), setIncognito: (k: string, on: boolean) => { if (on) off.add(k); else off.delete(k); } };
  rooms = createRoomAdapters({
    rooms: store, threads, isIncognito: memory.isIncognito, setIncognito: (k, on) => sessions.setPrivate(k, on), forget: (id) => sessions.dropAllowed(id), beanName: () => "Bean",
    runner: { run: (...a) => (answered = sessions.runTurn(...a)), refuse: () => undefined, cancelTask: vi.fn() },
    cards: { delegateRefusal: async () => undefined, delegate: (k, req) => sessions.runDelegate(k, req) } as never,
  });
  sessions = createChatSessions({
    rooms, threads, sends, delegateTasks, coordination, routineDrafts: drafts, liveTasks: liveTasks as never, plans: plans as never, memory: memory as never,
    isChatClient: (c) => c === ME, push: vi.fn(), onRelease: (k) => store.releaseMount(k),
    chat: (async (sent: ChatRequest, c: number, k: string, _s: AbortSignal, active?: OfferedSession) => { offered = active; asked = sent; askedBy = [c, k]; const r = structuredClone(reply); await thinking; return r; }) as never,
    linkedNote: async (slug) => ({ slug, title: "Trip", version: 2, body: "pack" }),
    sproutRun: async () => ({ status: "started" as const, done: new Promise<never>(() => {}), jobId: "job-1" }),
  });
  intents = buildRoomIntents({
    rooms: store, holder: sessions.holder, incognito: sessions.incognito, revokeGrant: sessions.revokeChatGrant, mainLogOn: () => false,
    cancelChange: (id, kind, chatId) => { coordination.cancel(id, kind, chatId); }, react: vi.fn() as never, deleteMemories: vi.fn(), restoreMemory: vi.fn(),
  });
  sessions.attach(ME, M1);
  sessions.attach(ME, M2);
});
afterEach(() => store.closeAll());

/** A message to Bean, and his answer. */
const say = async (mount: string, more: Partial<ConverseResult> = {}, create: RoomSend["create"] = {}): Promise<ConverseResult> => {
  reply = { reply: "ok", ...more };
  const r = rooms.turns.send(ME, mount, { chatId: A, mountId: mount, clientMsgId: crypto.randomUUID(), message: "hi", source: "typed", ...(store.open(A) ? {} : { create }) });
  if ("refused" in r) throw new Error(r.refused);
  const res = await answered;
  await new Promise((done) => setImmediate(done));
  return res;
};
/** A turn of the window's, whatever chat it is in. */
const turn = (mount: string, req: Partial<ChatRequest> = {}): Promise<ConverseResult> => {
  reply = { reply: "ok", proposedDelegate: FOLLOW };
  return sessions.runTurn(mount, { history: [], message: "hi", source: "typed", ...req }, new AbortController(), null);
};
/** A delegate card confirmed in a window of the chat, whose run reported its session. */
const delegated = async (mount: string): Promise<DelegateStartOpts> => {
  const cardId = crypto.randomUUID();
  store.open(A)!.apply({ type: "delegate", step: "propose", id: cardId, proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" } });
  expect(await rooms.cards.confirm(ME, () => mount, { chatId: A, mountId: mount, clientMsgId: crypto.randomUUID(), cardId, do: "confirm" })).toMatchObject({ accepted: true });
  await new Promise((done) => setImmediate(done));
  const { opts } = starts.at(-1)!;
  opts.onSession?.({ sessionId: SESSION, cli: "claude", browser: false, projectPath: "/p" });
  return opts;
};
const view = (mount: string) => store.subscribe(A, { mountId: mount });
/** A chat in M1 whose confirmed delegate card reported its session. */
const confirmed = async (more: Partial<ConverseResult> = {}, create: RoomSend["create"] = {}): Promise<DelegateStartOpts> => {
  await say(M1, more, create);
  view(M1);
  return delegated(M1);
};
const settle = (opts: DelegateStartOpts, taskId = "task-1"): void => {
  opts.onEnd?.({ taskId, type: "failed", message: "one sub-task" });
  store.peek(A)!.apply({ type: "delegate", step: "event", id: "e", event: { taskId, type: "failed", message: "one sub-task" } });
};
const loopback = (mount: string) => turn(mount, { source: "loopback", settledTask: "task-1" });

it("a window leaving a saved chat stops none of its work: another one goes on with the chat's grant, settled run and cards", async () => {
  settle(await confirmed({ sendCard: SEND }));
  expect(starts[0]!.req).toMatchObject({ chatId: A, mountId: M1 });
  sessions.release(ME, M1);
  for (const stop of [delegateTasks.cancelMount, liveTasks.releaseMount]) expect(stop).toHaveBeenCalledExactlyOnceWith(M1);
  expect(plans.release).not.toHaveBeenCalledWith(A); // its plan and agents run on (#1951)
  expect(liveTasks.stopChat).not.toHaveBeenCalled();
  expect(delegateTasks.cancelChat).not.toHaveBeenCalled(); // so do its delegates (#1926)
  expect(sends.release).not.toHaveBeenCalledWith(A); // the waiting card keeps the room open
  view(M2);
  const followed = await loopback(M2);
  expect(followed.continuedDelegate).toMatchObject({ proposal: { followUp: 1 } });
  expect(starts.at(-1)).toMatchObject({ req: { chatId: A, mountId: M2 }, opts: { resume: SESSION } });
  await say(M2);
  expect(offered).toMatchObject({ lastInstruction: "add a test" });
});

it("a window whose own id is another chat's reaches nothing that chat holds, and takes nothing with it", async () => {
  settle(await confirmed({ sendCard: SEND }, { incognito: true }));
  sessions.attach(ME, A); // the client picks a mount's id
  const roomless = await turn(A);
  expect(offered).toBeUndefined();
  expect(roomless.continuedDelegate).toBeUndefined();
  sessions.liveStop(ME, A, "", true);
  sessions.release(ME, A);
  expect(sends.release).not.toHaveBeenCalledWith(A);
  await say(M1);
  expect(offered).toBeDefined();
});

it("a window on another shell reaches nothing of a chat that went off the record, though it had it pinned", async () => {
  shells.set(M2, "other");
  await confirmed({ sendCard: SEND });
  sessions.release(ME, M1); // the card keeps the room
  const M3 = "c0000000-0000-4000-8000-000000000003";
  sessions.attach(ME, M3);
  expect(sessions.threadGet(ME, M2, A)).not.toHaveProperty("missing"); // pins it, views nothing
  view(M3);

  // Bean still answers M2 as the chat goes private and gets a new grant.
  let answer = (): void => {};
  thinking = new Promise((r) => { answer = r; });
  const answering = turn(M2);
  expect(offered).toBeDefined();
  expect(sessions.incognito(ME, M3, true)).toBeUndefined();
  await delegated(M3);
  const runs = starts.length;
  answer();
  expect((await answering).continuedDelegate).toBeUndefined();

  const roomless = await turn(M2);
  expect(offered).toBeUndefined();
  expect(roomless.continuedDelegate).toBeUndefined();
  expect(starts).toHaveLength(runs);
  expect(sessions.threadsOf(M2)).toEqual([]);
  sends.release.mockClear();
  sessions.liveStop(ME, M2, "", true);
  sessions.release(ME, M2);
  expect(sends.release).not.toHaveBeenCalledWith(A);
  await say(M3);
  expect(offered).toBeDefined();
});

it("a user turn in any window ends the chat's chain of follow-ups", async () => {
  settle(await confirmed({ sendCard: SEND }));
  sessions.release(ME, M1);
  await say(M2);
  expect((await loopback(M2)).continuedDelegate).toBeUndefined();
});

it("a window that leaves while Bean answers starts no follow-up", async () => {
  await confirmed({ sendCard: SEND });
  const answering = say(M1, { proposedDelegate: FOLLOW });
  sessions.release(ME, M1);
  expect((await answering).continuedDelegate).toBeUndefined();
  expect(starts).toHaveLength(1);
});

it("what a chat holds goes when its room does: retired, deleted, or off the record", async () => {
  settle(await confirmed());
  sessions.release(ME, M1); // nothing holds the room
  expect(store.peek(A)).toBeUndefined();
  for (const s of [sends, drafts, coordination]) expect(s.release).toHaveBeenCalledWith(A);
  await say(M2);
  expect(offered).toBeUndefined();

  settle(await delegated(M2), "task-2");
  await say(M2);
  expect(offered).toBeDefined();
  sends.release.mockClear();
  expect(sessions.incognito(ME, M2, true)).toBeUndefined();
  expect(sends.release).toHaveBeenCalledWith(A);
  await say(M2);
  expect(offered).toBeUndefined();
});

it("a deleted chat's waiting cards go, though a window still works in it", async () => {
  await say(M1, { sendCard: SEND });
  view(M1);
  expect(sessions.history(ME).delete(A, { force: true })).toEqual({ deleted: true });
  expect(sessions.holder(M1)).toBe(ME);
  expect(sends.release).toHaveBeenCalledWith(A);
  for (const stop of [delegateTasks.cancelChat, liveTasks.stopChat]) expect(stop).toHaveBeenCalledWith(A);
});

it("a reload keeps a saved chat's window, its grant and its cards, and stops nothing", async () => {
  settle(await confirmed());
  sessions.reloadClient(ME);
  expect(store.peek(A)).toBeUndefined(); // an idle room closes; its window is still in the chat
  expect(sessions.holder(M1)).toBe(ME);
  for (const stop of [delegateTasks.cancelMount, liveTasks.releaseMount]) expect(stop).not.toHaveBeenCalledWith(M1);
  expect(plans.release).not.toHaveBeenCalledWith(A);
  expect(sends.release).not.toHaveBeenCalledWith(A);
  view(M1);
  await say(M1);
  expect(offered).toBeDefined();
});

it("an off-the-record chat ends with its last window, with all it held", async () => {
  const opts = await confirmed({ sendCard: SEND }, { incognito: true });
  await sessions.runSprout(M1, A, "digest", false, false);
  view(M2);
  sessions.release(ME, M1);
  expect(store.peek(A)).toBeDefined();
  expect(sessions.threadsOf(M2)).toEqual([A]); // the sprout run belongs to the chat
  expect(sends.release).not.toHaveBeenCalledWith(A);
  expect(delegateTasks.cancelChat).not.toHaveBeenCalled();
  sessions.release(ME, M2);
  expect(store.peek(A)).toBeUndefined();
  for (const stop of [delegateTasks.cancelChat, liveTasks.stopChat]) expect(stop).toHaveBeenCalledWith(A);
  for (const stop of [delegateTasks.cancelMount, liveTasks.releaseMount]) expect(stop).toHaveBeenCalledWith(M2);
  expect(plans.release).toHaveBeenCalledWith(A);
  for (const s of [sends, drafts, coordination]) expect(s.release).toHaveBeenCalledWith(A);
  opts.onSession?.({ sessionId: SESSION, cli: "claude", browser: false, projectPath: "/p" }); // late: it grants nothing
  expect(opts.onEnd?.({ taskId: "task-1", type: "done", result: "x" })).toBe(false);
});

it("dismissing a card cancels the chat's change and revokes its grant, whichever window built it", async () => {
  const p = await coordination.propose({ kind: "signal", action: "set", key: "deploy.freeze", value: "on", ttlMinutes: null }, A);
  if (!("card" in p)) throw new Error(p.problem);
  settle(await confirmed({ coordinationCard: p.card, sendCard: SEND }));
  sessions.release(ME, M1);
  view(M2);
  const room = store.peek(A)!;
  const drop = (kind: string) => intents(ME, { ...room.cursor, clientMsgId: crypto.randomUUID(), intent: { type: "cardDismiss", cardId: room.state.items.findLast((it) => it.kind === kind)!.id } });
  expect(await drop("coordination")).toMatchObject({ accepted: true });
  expect(await coordination.confirm(p.card.id, "signal", A)).toHaveProperty("problem");
  room.apply({ type: "delegate", step: "propose", id: "again", proposal: { projectPath: "/p", instruction: "i", composedPrompt: "i" } });
  await say(M2);
  expect(offered).toBeDefined();
  expect(await drop("delegate")).toMatchObject({ accepted: true });
  await say(M2);
  expect(offered).toBeUndefined();
});

it("a turn the core runs gets the chat's linked note from the core (#1921)", async () => {
  reply = { reply: "ok" };
  const id = crypto.randomUUID();
  sessions.key(ME, M1);
  store.create(A, { title: "Trip", noteSlug: "trip" });
  expect(rooms.turns.send(ME, M1, { chatId: A, mountId: M1, clientMsgId: id, message: "hi", source: "typed" })).toMatchObject({ state: "running" });
  await vi.waitFor(() => expect(store.peek(A)!.state.items.at(-1)).toMatchObject({ id: `${id}:reply` }));
  expect(asked).toMatchObject({ turnId: id, message: "hi", linkedNote: { slug: "trip", title: "Trip", version: 2, body: "pack" } });
  expect(sessions.mountIn(ME, A)).toBe(M1);
  expect(() => sessions.mountIn(99 as never, A)).toThrow(/chat window/);
});

it("with no window, a run's outcome turn still has the chat's grant, and may follow the run up (#1922)", async () => {
  coreTells = true;
  const opts = await confirmed();
  rooms.observe(M1, "delegate", { taskId: "task-1", type: "started", projectPath: "/p", instruction: "fix" });
  sessions.release(ME, M1);
  opts.onEnd?.({ taskId: "task-1", type: "failed", message: "one sub-task" });
  reply = { reply: "again", proposedDelegate: FOLLOW };
  rooms.observe(M1, "delegate", { taskId: "task-1", type: "failed", message: "one sub-task" });
  await vi.waitFor(() => expect(starts).toHaveLength(2));
  expect(askedBy).toEqual([HOST_CLIENT, roomScope(A)]);
  expect(asked).toMatchObject({ source: "loopback", settledTask: "task-1" });
  expect(starts[1]).toMatchObject({ req: { chatId: A, offRecord: false }, opts: { resume: SESSION } });
});

it("a saved chat's turn outlives its window, with what waits behind it: both answers are in the chat when it opens again (#1923)", async () => {
  let finish = (): void => {};
  thinking = new Promise((r) => { finish = r; });
  reply = { reply: "ok" };
  const [one, two] = [crypto.randomUUID(), crypto.randomUUID()];
  store.create(A, { title: "Trip" });
  const send = (id: string, message: string) => rooms.turns.send(ME, M1, { chatId: A, mountId: M1, clientMsgId: id, message, source: "typed" });
  expect([send(one, "one"), send(two, "two")]).toMatchObject([{ state: "running" }, { state: "queued" }]);
  sessions.release(ME, M1);
  view(M2); // opened again while Bean answers
  sessions.release(ME, M2);
  finish();
  await vi.waitFor(() => expect(askedBy).toEqual([HOST_CLIENT, roomScope(A)]));
  await vi.waitFor(() => expect(store.peek(A)).toBeUndefined()); // done, and nobody views it
  const kept = store.open(A)!.state.items;
  expect(kept.map((it) => it.id)).toEqual([one, `${one}:reply`, two, `${two}:reply`]);
});
