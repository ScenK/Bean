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
let turn = 0;
let thinking: Promise<void> | undefined; // holds Bean's answer back
const shells = new Map<string, string>(); // a mount on another computer
const sends = { send: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, label: "x" })), release: vi.fn() };
const drafts = { save: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, name: "x" })), release: vi.fn() };
const delegateTasks = { start: vi.fn(), cancelMount: vi.fn(), cancelChat: vi.fn(), busy: () => false };
const liveTasks = { stopMount: vi.fn(), holds: () => false, forgetMount: vi.fn() };
const plans = { release: vi.fn(), steer: vi.fn() };

/** Off, a test sends a run's outcome turn itself, as an older window does. */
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
    runner: { run: (...a) => sessions.runTurn(...a), refuse: () => undefined, cancelTask: vi.fn() },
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

const say = (mount: string, more: Partial<ConverseResult> = {}, req: Partial<ChatRequest> = {}): Promise<ConverseResult> => {
  reply = { reply: "ok", ...more };
  return sessions.chat(ME, mount, { history: [], message: "hi", source: "typed", turnId: `t${++turn}`, chatId: A, ...req });
};
const view = (mount: string) => store.subscribe(A, { mountId: mount });
/** A chat in M1 whose confirmed delegate card reported its session. */
const confirmed = async (more: Partial<ConverseResult> = {}, req: Partial<ChatRequest> = {}): Promise<DelegateStartOpts> => {
  await say(M1, more, req);
  view(M1);
  await sessions.delegateStart(ME, M1, { projectPath: "/p", prompt: "fix", instruction: "fix", cli: "claude", chatId: A });
  const { opts } = starts.at(-1)!;
  opts.onSession?.({ sessionId: SESSION, cli: "claude", browser: false, projectPath: "/p" });
  return opts;
};
const settle = (opts: DelegateStartOpts, taskId = "task-1"): void => {
  opts.onEnd?.({ taskId, type: "failed", message: "one sub-task" });
  store.peek(A)!.apply({ type: "delegate", step: "event", id: "e", event: { taskId, type: "failed", message: "one sub-task" } });
};
const loopback = (mount: string) => say(mount, { proposedDelegate: FOLLOW }, { source: "loopback", settledTask: "task-1" });

it("a window leaving stops its own work and nothing else: another one goes on with the chat's grant, settled run and cards", async () => {
  settle(await confirmed({ sendCard: SEND }));
  expect(starts[0]!.req).toMatchObject({ chatId: A, mountId: M1 });
  sessions.release(ME, M1);
  for (const stop of [delegateTasks.cancelMount, liveTasks.stopMount, plans.release]) expect(stop).toHaveBeenCalledExactlyOnceWith(M1);
  expect(delegateTasks.cancelChat).not.toHaveBeenCalled(); // its delegates run on (#1926)
  expect(sends.release).not.toHaveBeenCalledWith(A); // the waiting card keeps the room open
  view(M2);
  const followed = await loopback(M2);
  expect(followed.continuedDelegate).toMatchObject({ proposal: { followUp: 1 } });
  expect(starts.at(-1)).toMatchObject({ req: { chatId: A, mountId: M2 }, opts: { resume: SESSION } });
  await say(M2);
  expect(offered).toMatchObject({ lastInstruction: "add a test" });
  await sessions.sendToDestination(ME, M2, "s1", "0");
  expect(sends.send).toHaveBeenCalledWith("s1", "0", A, expect.any(Function));
  await sessions.routineDraftSave(ME, M2, "d1");
  expect(drafts.save).toHaveBeenCalledWith("d1", A, expect.any(Function));
});

it("a window whose own id is another chat's reaches nothing that chat holds, and takes nothing with it", async () => {
  settle(await confirmed({ sendCard: SEND }, { incognito: true }));
  sessions.attach(ME, A); // the client picks a mount's id
  const roomless = await say(A, { proposedDelegate: FOLLOW }, { chatId: undefined });
  expect(offered).toBeUndefined();
  expect(roomless.continuedDelegate).toBeUndefined();
  await sessions.sendToDestination(ME, A, "s1", "0");
  expect(sends.send).not.toHaveBeenCalledWith("s1", "0", A, expect.anything());
  sessions.revokeGrant(ME, A);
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
  const answering = say(M2, { proposedDelegate: FOLLOW }, { chatId: undefined });
  expect(offered).toBeDefined();
  expect(sessions.incognito(ME, M3, true)).toBeUndefined();
  await sessions.delegateStart(ME, M3, { projectPath: "/p", prompt: "fix", instruction: "fix", cli: "claude", chatId: A });
  starts.at(-1)!.opts.onSession?.({ sessionId: SESSION, cli: "claude", browser: false, projectPath: "/p" });
  const runs = starts.length;
  answer();
  expect((await answering).continuedDelegate).toBeUndefined();

  const roomless = await say(M2, { proposedDelegate: FOLLOW }, { chatId: undefined });
  expect(offered).toBeUndefined();
  expect(roomless.continuedDelegate).toBeUndefined();
  expect(starts).toHaveLength(runs);
  expect(sessions.threadsOf(M2)).toEqual([]);
  await sessions.sendToDestination(ME, M2, "s1", "0");
  expect(sends.send).not.toHaveBeenCalledWith("s1", "0", A, expect.anything());
  sends.release.mockClear();
  sessions.revokeGrant(ME, M2);
  sessions.release(ME, M2);
  expect(sends.release).not.toHaveBeenCalledWith(A);
  await say(M3, {}, { incognito: true });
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

  await sessions.delegateStart(ME, M2, { projectPath: "/p", prompt: "fix", instruction: "fix", cli: "claude", chatId: A });
  const { opts } = starts.at(-1)!;
  opts.onSession?.({ sessionId: SESSION, cli: "claude", browser: false, projectPath: "/p" });
  settle(opts, "task-2");
  await say(M2);
  expect(offered).toBeDefined();
  sends.release.mockClear();
  expect(sessions.incognito(ME, M2, true)).toBeUndefined();
  expect(sends.release).toHaveBeenCalledWith(A);
  await say(M2, {}, { incognito: true });
  expect(offered).toBeUndefined();
});

it("a deleted chat's waiting cards go, though a window still works in it", async () => {
  await say(M1, { sendCard: SEND });
  view(M1);
  expect(sessions.history(ME).delete(A, { force: true })).toEqual({ deleted: true });
  expect(sessions.holder(M1)).toBe(ME);
  expect(sends.release).toHaveBeenCalledWith(A);
  expect(delegateTasks.cancelChat).toHaveBeenCalledWith(A);
});

it("a reload keeps a saved chat's window, its grant and its cards, and stops nothing", async () => {
  settle(await confirmed());
  sessions.reloadClient(ME);
  expect(store.peek(A)).toBeUndefined(); // an idle room closes; its window is still in the chat
  expect(sessions.holder(M1)).toBe(ME);
  for (const stop of [delegateTasks.cancelMount, liveTasks.stopMount, plans.release, sends.release]) expect(stop).not.toHaveBeenCalledWith(M1);
  expect(sends.release).not.toHaveBeenCalledWith(A);
  view(M1);
  await say(M1);
  expect(offered).toBeDefined();
});

it("an off-the-record chat ends with its last window, with all it held", async () => {
  const opts = await confirmed({ sendCard: SEND }, { incognito: true });
  await sessions.sproutRun(ME, M1, "digest", A);
  view(M2);
  sessions.release(ME, M1);
  expect(store.peek(A)).toBeDefined();
  expect(sessions.threadsOf(M2)).toEqual([A]); // the sprout run belongs to the chat
  expect(sends.release).not.toHaveBeenCalledWith(A);
  expect(delegateTasks.cancelChat).not.toHaveBeenCalled();
  sessions.release(ME, M2);
  expect(store.peek(A)).toBeUndefined();
  expect(delegateTasks.cancelChat).toHaveBeenCalledWith(A);
  for (const stop of [delegateTasks.cancelMount, liveTasks.stopMount, plans.release]) expect(stop).toHaveBeenCalledWith(M2);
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

it("a turn the core runs gets the chat's linked note from the core, and a client's own turns none (#1921)", async () => {
  reply = { reply: "ok" };
  const id = crypto.randomUUID();
  sessions.key(ME, M1);
  store.create(A, { title: "Trip", noteSlug: "trip" });
  expect(rooms.turns.send(ME, M1, { chatId: A, mountId: M1, clientMsgId: id, message: "hi", source: "typed" })).toMatchObject({ state: "running" });
  await vi.waitFor(() => expect(store.peek(A)!.state.items.at(-1)).toMatchObject({ id: `${id}:reply` }));
  expect(asked).toMatchObject({ turnId: id, message: "hi", linkedNote: { slug: "trip", title: "Trip", version: 2, body: "pack" } });
  expect(sessions.mountIn(ME, A)).toBe(M1);
  expect(() => sessions.mountIn(99 as never, A)).toThrow(/chat window/);
  await say(M1);
  expect(asked!.linkedNote).toBeUndefined();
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
