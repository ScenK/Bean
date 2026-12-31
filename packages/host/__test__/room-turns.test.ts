import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { claimSchedulerLease, deleteDesktopChat, getDesktopChat, ownsSchedulerLease, retryRow, type ChatItem, type ChatRequest, type ConverseResult, type DeviceKind } from "@bean/core";
import { ChatRoom, ChatRoomStore } from "../src/chat-rooms.js";
import { argsOk, roomMetaGuard, SHELL_FEATURES, type RoomSend, type RoomSendReply, type ShellFeature } from "../src/contract.js";
import { createHost } from "../src/host.js";
import type { Notices } from "../src/notices.js";
import { encodeFrame } from "../src/remote.js";
import { createRoomAdapters, type RoomAdapters } from "../src/room-adapters.js";
import { buildRoomIntents } from "../src/room-intents.js";
import { buildRoomTurnHandlers } from "../src/room-turns.js";
import { jsonBytes, ROOM_PAGE_BYTES, ROOM_QUEUE_BYTES } from "../src/room-wire.js";
import type { TurnOrigin } from "../src/shell-ops.js";

// Bean's turns as the core runs them (#1921).
const [M, M2] = ["c0000000-0000-4000-8000-000000000001", "c0000000-0000-4000-8000-000000000002"];
const A = "a0000000-0000-4000-8000-000000000001";
const ME = 1;
const PNG = { data: "aGk=", mimeType: "image/png" };
const pdf = (name: string) => ({ data: Buffer.from(`%PDF-1.7 ${name}`).toString("base64"), filename: name });

interface Run { k: string; req: ChatRequest; ctl: AbortController; noteSlug: string | null; origin: TurnOrigin | undefined; resolve: (r: ConverseResult) => void; reject: (e: Error) => void }
let file: string;
let rooms: ChatRoomStore;
let adapters: RoomAdapters;
let api: ReturnType<typeof buildRoomTurnHandlers>;
let runs: Run[];
let latch: string | undefined;
let offRecord: boolean;
let owned: boolean;
let phoneShows: ShellFeature[];
const cancelTask = vi.fn();
const turnOver = vi.fn<Notices["turnOver"]>();

beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), "bean-room-turns-")), "bean.db");
  ownsSchedulerLease(file, "me"); // makes the tables
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
  runs = [];
  latch = undefined;
  offRecord = false;
  owned = true;
  phoneShows = ["noteLink"];
  cancelTask.mockClear();
  turnOver.mockClear();
  rooms = new ChatRoomStore({ dbFile: file, leaseHolder: () => (owned ? "me" : "other"), shellOf: (m) => (m === M2 ? "phone" : "local"), deviceOf: (s): DeviceKind => (s === "phone" ? "ios" : "mac"), featuresOf: (s) => new Set(s === "phone" ? phoneShows : SHELL_FEATURES) });
  adapters = createRoomAdapters({
    notices: { turnOver, agentWaits: vi.fn() }, rooms, isIncognito: () => offRecord, setIncognito: (_k, on) => { offRecord = on; }, beanName: () => "Bean",
    threads: { bind: vi.fn(), offRecord: () => false, logOf: () => undefined, holdersOf: () => [], logged: vi.fn() } as never,
    runner: {
      run: (k, req, ctl, noteSlug, origin) => new Promise((resolve, reject) => { runs.push({ k, req, ctl, noteSlug, origin, resolve, reject }); }),
      refuse: () => latch, cancelTask,
    },
  });
  api = buildRoomTurnHandlers(rooms, adapters.turns, { key: (_c, m) => m as string, mountIn: (_c, chatId) => [M, M2].find((m) => adapters.chatOf(m) === chatId) });
});
afterEach(() => { rooms.closeAll(); vi.restoreAllMocks(); });

const uuid = (): string => crypto.randomUUID();
const room = (): ChatRoom => rooms.peek(A)!;
const items = (): readonly ChatItem[] => room().state.items;
const req = (message: string, more: Partial<RoomSend> = {}): RoomSend => ({ chatId: A, mountId: M, clientMsgId: uuid(), message, source: "typed", ...(rooms.open(A) ? {} : { create: {} }), ...more });
const say = (message: string, more: Partial<RoomSend> = {}): RoomSendReply => api.send(ME, req(message, more));
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
const answer = async (r: Partial<ConverseResult> = {}, i = runs.length - 1): Promise<void> => { runs[i]!.resolve({ reply: "ok", ...r }); await flush(); };
const queue = () => room().meta.queue ?? [];
const texts = () => runs.map((r) => r.req.message);
/** A chat with one answered message (and its cards). */
const chat = async (more: Partial<ConverseResult> = {}): Promise<void> => { say("hello"); await answer(more); };

test("a first message starts the chat with its note; without `create` an unknown chat is not made", async () => {
  expect(api.send(ME, { chatId: A, mountId: M, clientMsgId: uuid(), message: "hi", source: "typed" })).toEqual({ refused: expect.stringContaining("isn't here") });
  expect(rooms.peek(A)).toBeUndefined();
  const id = uuid();
  expect(say("hi", { clientMsgId: id, create: { noteSlug: "trip" } })).toEqual({ ...room().cursor, state: "running" });
  expect(room().meta).toMatchObject({ noteSlug: "trip", turn: { id, rowId: id }, activity: { working: true } });
  expect(argsOk([roomMetaGuard], [room().meta])).toBe(true);
  expect(getDesktopChat(file, A)).toMatchObject({ noteSlug: "trip" });
  expect(runs[0]).toMatchObject({ k: M, noteSlug: "trip", req: { message: "hi", turnId: id } });
  await answer();
  expect(room().meta.turn).toBeUndefined();
  room().setNote("other");
  say("again");
  expect(runs[1]!.noteSlug).toBe("other");
  expect(runs[1]!.req.history.map((t) => t.content)).toEqual(["hi", "ok"]);
});

test("a first message to Bean and an agent links its note whichever arrives first; a chat already going keeps its own", async () => {
  const live = (id: string) => adapters.liveStart(M, { agent: "claude", ask: "look", projectPath: "/p", chatId: A, userRowId: id }, async () => ({ error: "no" }));
  const bean = (id: string) => say("look", { clientMsgId: id, coRecipients: ["claude"], create: { noteSlug: "trip" } });
  for (const order of [[live, bean], [bean, live]]) {
    const id = uuid();
    for (const go of order) void go(id);
    await flush();
    expect(runs.at(-1)).toMatchObject({ noteSlug: "trip", req: { turnId: id } });
    expect(getDesktopChat(file, A)).toMatchObject({ noteSlug: "trip" });
    expect(items().filter((it) => it.kind === "user")).toHaveLength(1);
    await answer();
    for (const own of ["other", null]) {
      room().setNote(own);
      const next = uuid();
      void live(next);
      expect(bean(next)).toMatchObject({ state: "running" });
      expect(runs.at(-1)!.noteSlug).toBe(own);
      await answer();
    }
    adapters.release(M);
    deleteDesktopChat(file, A);
  }
});

test("messages sent while Bean answers go one by one, in order; the queue is never saved", async () => {
  say("one");
  expect(say("two", { images: [PNG], effort: "high" })).toMatchObject({ state: "queued" });
  expect(say("three", { mountId: M })).toMatchObject({ state: "queued" });
  expect(queue()).toMatchObject([{ text: "two", imageCount: 1 }, { text: "three" }]);
  expect(JSON.stringify(room().meta)).not.toContain(PNG.data);
  expect(argsOk([roomMetaGuard], [room().meta])).toBe(true);
  expect(getDesktopChat(file, A)!.itemsJson).not.toContain("two");
  await answer();
  expect(texts()).toEqual(["one", "two"]);
  expect(runs[1]!.req).toMatchObject({ images: [PNG], effort: "high" });
  await answer();
  await answer();
  expect(texts()).toEqual(["one", "two", "three"]);
  expect(queue()).toEqual([]);
  expect(items().map((it) => it.kind)).toEqual(["user", "reply", "user", "reply", "user", "reply"]);
});

test("the same message again is answered as before, other words under its id are refused, and a refusal is never kept", async () => {
  const first = req("one", { images: [PNG] });
  latch = "Bean is updating.";
  expect(api.send(ME, first)).toEqual({ refused: "Bean is updating." });
  expect(rooms.peek(A)).toBeUndefined(); // no chat was made
  expect(getDesktopChat(file, A)).toBeUndefined();
  latch = undefined;
  const reply = api.send(ME, first);
  expect(reply).toMatchObject({ state: "running" });
  const { mountId: _m, ...rest } = first;
  expect(api.send(ME, { mountId: M, ...rest })).toEqual(reply); // key order doesn't count
  expect(api.send(ME, { ...first, images: [{ ...PNG, data: "aGo=" }] })).toEqual({ refused: expect.stringContaining("other words") });
  expect(api.send(2, first)).toEqual({ refused: "That message was already sent." }); // another client: the row is there
  const waiting = req("two");
  const queued = api.send(ME, waiting);
  expect(api.send(ME, waiting)).toEqual(queued);
  expect(api.send(2, waiting)).toEqual({ refused: "That message was already sent." });
  expect(queue()).toHaveLength(1);
  await answer();
  await answer();
  expect(texts()).toEqual(["one", "two"]);
  adapters.release(M);
  expect(rooms.peek(A)).toBeUndefined();
  expect(api.send(ME, first)).toEqual({ refused: "That message was already sent." }); // read back from the saved chat
});

test("malformed or oversized messages never start anything", () => {
  expect(() => api.send(ME, { ...req("x"), settledTask: "t" } as never)).toThrow(/malformed/);
  expect(() => api.send(ME, { ...req("x"), source: "loopback" } as never)).toThrow(/malformed/);
  expect(say("x", { images: [{ data: "aGk=", mimeType: "image/gif" }] })).toEqual({ refused: expect.stringContaining("PNG") });
  expect(say("x".repeat(81 * 1024 * 1024))).toEqual({ refused: expect.stringContaining("too much") });
  expect(rooms.peek(A)).toBeUndefined();
});

test("what waits is held to what fits a frame: each message, all of them, and text that grows when encoded", async () => {
  say("one");
  const big = "x".repeat(400 * 1024);
  expect(say(big)).toMatchObject({ state: "queued" });
  expect(say(big)).toMatchObject({ state: "queued" });
  const refused = { refused: expect.stringContaining("too much") };
  expect(say(big)).toEqual(refused);
  expect(say("\u0001".repeat(50 * 1024))).toEqual(refused); // 50 KB as typed, 300 KB as JSON
  expect(queue()).toHaveLength(2);
  expect(encodeFrame(room().subscribe({ mountId: M, tailLimit: 50 }))).toBeDefined();
  expect(say("small")).toMatchObject({ state: "queued" });
  await answer();
  await answer();
  expect(say(big)).toMatchObject({ state: "queued" }); // there is room again
  expect(say("\u0001".repeat(14 * 1024 * 1024))).toEqual(refused); // 84 MB as JSON
});

test("a full queue leaves a tail its rows, also once none of it was sent", async () => {
  await chat();
  say("y".repeat(100 * 1024));
  const most = (): void => { for (let n = 400 * 1024; n >= 1; ) if ("refused" in say("x".repeat(n))) n = Math.floor(n / 2); };
  most();
  const tail = () => {
    const r = room().subscribe({ mountId: M, tailLimit: 50 });
    for (const id of [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]) expect(encodeFrame({ type: "result", id, ok: true, value: r })!.length).toBeLessThanOrEqual(ROOM_PAGE_BYTES);
    return r.mode === "snapshot" ? r : undefined;
  };
  const waiting = queue().length;
  expect(jsonBytes(queue())).toBeGreaterThan(ROOM_QUEUE_BYTES - 1024);
  expect(tail()!.items.filter((r) => r.kind === "user")).toHaveLength(2);
  runs.at(-1)!.reject(new Error("offline"));
  await flush();
  expect(queue().filter((m) => m.unsent)).toHaveLength(waiting);
  expect(jsonBytes(queue())).toBeLessThanOrEqual(ROOM_QUEUE_BYTES);
  const r = tail()!;
  expect(r.items.find((it) => it.kind === "user" && String(it.text).startsWith("y"))).toBeDefined();
  expect(r.items.some((it) => it.text === "This message is too long to show here.")).toBe(false);
});

test("a message that still waits is answered as before however many came after it", () => {
  const [first, second] = [req("one"), req("two")];
  const replies = [api.send(ME, first), api.send(ME, { ...second, create: undefined })];
  for (let i = 0; i < 300; i++) expect(say(`m${i}`)).toMatchObject({ state: "queued" });
  expect([api.send(ME, first), api.send(ME, { ...second, create: undefined })]).toEqual(replies);
});

test("Stop keeps Try again for a shared message that waited, though the stopped turn's own row comes after", async () => {
  const [x, y] = [uuid(), uuid()];
  say("one", { clientMsgId: x });
  say("shared", { clientMsgId: y, coRecipients: ["claude"] });
  liveRow(y, "shared");
  api.stop(ME, { chatId: A, turnId: x });
  await answer({ reply: "", stopped: true, actionsRan: false });
  expect(items().at(-1)).toMatchObject({ text: "Stopped by you." });
  const row = items().find((it) => it.kind === "status" && it.retry?.turn === y)!;
  expect(retryRow(items())?.row.id).toBe(row.id);
  expect(say("shared", { retryRowId: row.id })).toMatchObject({ state: "running" });
  await answer();
  expect(items().at(-1)).toMatchObject({ id: `${y}:reply` });
});

test("a document rides from the message on: replacing keeps it for those waiting, unpinning takes it from them", async () => {
  const pin = (name: string | null) => api.document(ME, { chatId: A, mountId: M, pin: name === null ? null : pdf(name) }) as { ok: true; document?: { id: string } };
  expect(api.document(ME, { chatId: A, mountId: M, pin: { data: "aGk=", filename: "x.pdf" } })).toEqual({ refused: "file is not a PDF" });
  const a = pin("a.pdf").document!; // before the chat's first message
  expect(rooms.peek(A)).toBeUndefined();
  expect(getDesktopChat(file, A)).toBeUndefined();
  expect(say("read", { documentId: uuid() })).toEqual({ refused: "That document is no longer attached. Drop it again." });
  say("read", { documentId: a.id });
  expect(room().meta.document).toEqual({ ...a, name: "a.pdf" });
  expect(items()[0]).toMatchObject({ pdf: { name: "a.pdf" } });
  expect(runs[0]!.req.documents).toEqual([pdf("a.pdf")]);
  say("still a");
  const b = pin("b.pdf").document!;
  expect(say("which", { documentId: a.id })).toEqual({ refused: "a.pdf is no longer attached. Drop it again." });
  say("now b", { documentId: b.id });
  expect(queue().map((m) => m.pdf?.name)).toEqual([undefined, "b.pdf"]); // a.pdf's chip was shown already
  pin(null);
  expect(room().meta.document).toBeUndefined();
  expect(queue().map((m) => m.pdf)).toEqual([undefined, undefined]);
  await answer();
  expect(runs[1]!.req.documents).toEqual([pdf("a.pdf")]);
  await answer();
  expect(runs[2]!.req.documents).toBeUndefined();
});

test("a document that failed is unpinned, never the one that replaced it", async () => {
  api.document(ME, { chatId: A, mountId: M, pin: pdf("a.pdf") });
  say("read");
  api.document(ME, { chatId: A, mountId: M, pin: pdf("b.pdf") });
  await answer({ reply: "no", error: "400" });
  expect(room().meta.document).toMatchObject({ name: "b.pdf" });
  say("read b");
  const { id } = room().meta.turn!;
  api.stop(ME, { chatId: A, turnId: id });
  await answer({ reply: "", stopped: true });
  expect(room().meta.document).toBeUndefined(); // it may be what hung
});

test("the link's generation is taken when the message is sent, and again when it is resent", async () => {
  await chat();
  const bind = (generation: string) => room().setBinding({ surface: "discord", conversationId: "c", title: "t", generation, cursor: 0, delivery: {} } as never);
  bind("g1");
  say("one");
  say("two");
  bind("g2");
  await answer();
  expect(runs.slice(1).map((r) => r.req.bindingGeneration)).toEqual(["g1", "g1"]);
  say("three");
  await answer({ reply: "x", error: "500" });
  expect(api.queue(ME, { chatId: A, id: queue()[0]!.id, do: "resend" })).toEqual({ ok: true });
  expect(runs.at(-1)!.req).toMatchObject({ message: "three", bindingGeneration: "g2" });
});

test("after a failed turn the rest stays unsent: it holds the room, isn't work, and Try again's row can be dismissed", async () => {
  say("one");
  say("two");
  say("three");
  await answer({ reply: "⚠️", error: "500" });
  expect(texts()).toEqual(["one"]);
  expect(queue()).toMatchObject([{ text: "two", unsent: true }, { text: "three", unsent: true }]);
  expect([room().busy, room().hasInFlightTurn(), room().held]).toEqual([false, false, true]);
  expect(room().activity.working).toBe(false);
  const intents = buildRoomIntents({ rooms, holder: () => ME, incognito: vi.fn(), revokeGrant: vi.fn(), cancelChange: vi.fn(), react: vi.fn() as never, mainLogOn: () => false, deleteMemories: vi.fn(), restoreMemory: vi.fn() });
  room().subscribe({ mountId: M });
  const failed = items().find((it) => it.kind === "status")!;
  expect(await intents(ME, { ...room().cursor, clientMsgId: uuid(), intent: { type: "retryDismiss", rowId: failed.id } })).toMatchObject({ accepted: true });
  // A new message doesn't wait for them, and they don't follow it.
  expect(say("four")).toMatchObject({ state: "running" });
  await answer();
  expect(texts()).toEqual(["one", "four"]);
  const [two, three] = queue().map((m) => m.id);
  expect(api.queue(ME, { chatId: A, id: two!, do: "cancel" })).toEqual({ ok: true });
  expect(api.queue(ME, { chatId: A, id: three!, do: "resend" })).toEqual({ ok: true });
  expect(texts()).toEqual(["one", "four", "three"]);
  expect(api.queue(ME, { chatId: A, id: three!, do: "cancel" })).toEqual({ refused: "Already started" });
  expect(api.queue(ME, { chatId: A, id: two!, do: "resend" })).toEqual({ refused: expect.any(String) });
});

test("roomStop aborts at once, and nothing goes on after it even when the answer wins", async () => {
  const id = uuid();
  say("one", { clientMsgId: id });
  say("two");
  expect(api.stop(ME, { chatId: A, turnId: uuid() })).toEqual({ refused: expect.any(String) });
  expect(api.stop(ME, { chatId: A, turnId: id })).toEqual({ ok: true });
  expect(runs[0]!.ctl.signal.aborted).toBe(true);
  expect(room().meta.turn).toEqual({ id, rowId: id, stopping: true });
  say("typed while it stops");
  await answer({ reply: "done anyway" });
  expect(items().at(-1)).toMatchObject({ kind: "reply", text: "done anyway" });
  expect(texts()).toEqual(["one"]);
  expect(queue().map((m) => m.unsent)).toEqual([true, true]);
  expect(api.stop(ME, { chatId: A, turnId: id })).toEqual({ refused: expect.any(String) });
});

test("roomStop on a run reaches only this chat's own", async () => {
  await chat();
  expect(api.stop(ME, { chatId: A, taskId: "t9" })).toEqual({ refused: expect.any(String) });
  room().apply({ type: "delegate", step: "continued", id: "d1", taskId: "t1", proposal: { projectPath: "/p", instruction: "x", composedPrompt: "x" } as never, buffered: [] });
  expect(api.stop(ME, { chatId: A, taskId: "t1" })).toEqual({ ok: true });
  expect(cancelTask).toHaveBeenCalledExactlyOnceWith("t1");
});

test("a lost answer offers Edit & resend, and the queue stops", async () => {
  say("one");
  say("two");
  runs[0]!.reject(new Error("boom"));
  await flush();
  expect(items().at(-1)).toMatchObject({ kind: "status", text: "Bean couldn't answer: boom", retry: { edit: true } });
  expect(queue()).toMatchObject([{ unsent: true }]);
});

const skillCard = { proposedRun: { skillName: "tidy", target: "chat", composedPrompt: "p" } as never };
const cardOf = () => items().find((it) => it.kind === "proposal")! as Extract<ChatItem, { kind: "proposal" }>;

test("a skill card runs once: the other device learns who took it, and a busy Bean refuses it", async () => {
  await chat(skillCard);
  const tap = (more: Partial<RoomSend>) => say("p", { source: "skill", cardId: cardOf().id, display: "▶ tidy", ...more });
  say("busy");
  expect(tap({})).toEqual({ refused: "Bean is still answering." });
  expect(cardOf().state).toBe("pending");
  await answer();
  expect(tap({ mountId: M2 })).toMatchObject({ state: "running" });
  expect(cardOf()).toMatchObject({ state: "confirmed", actedBy: "ios" });
  expect(tap({})).toEqual({ refused: "That card was already used.", actedBy: "ios" });
  expect(texts()).toEqual(["hello", "busy", "p"]);
});

test("a claim that can't be saved leaves the card as it was and runs nothing", async () => {
  await chat(skillCard);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { id } = cardOf();
  vi.spyOn(room(), "commit").mockImplementationOnce(function (this: ChatRoom, actions) { return ChatRoom.prototype.commit.call(this, actions, () => { throw new Error("disk full"); }); });
  expect(say("p", { source: "skill", cardId: id })).toEqual({ refused: expect.stringContaining("couldn't be saved") });
  expect(cardOf()).toMatchObject({ state: "pending" });
  expect(cardOf().actedBy).toBeUndefined();
  expect(runs).toHaveLength(1);
  expect(say("p", { source: "skill", cardId: id })).toMatchObject({ state: "running" });
});

const liveRow = (id: string, text: string): void => void room().apply({ type: "live", step: "appendUserTargets", row: { kind: "user", id, text, source: "live", to: "claude" } });

test("a message to Bean and an agent is one row, whichever arrives first", async () => {
  await chat();
  const [x, y] = [uuid(), uuid()];
  liveRow(x, "both");
  expect(say("not the same", { clientMsgId: x, coRecipients: ["claude"] })).toEqual({ refused: "That message was already sent." });
  expect(say("both", { clientMsgId: x })).toEqual({ refused: "That message was already sent." });
  expect(say("both", { clientMsgId: x, coRecipients: ["codex"] })).toEqual({ refused: "That message was already sent." });
  expect(say("both", { clientMsgId: x, coRecipients: ["claude"] })).toMatchObject({ state: "running" });
  // Bean first, and it waits: the agent's row comes before Bean's turn.
  expect(say("later", { clientMsgId: y, coRecipients: ["claude"] })).toMatchObject({ state: "queued" });
  liveRow(y, "later");
  await answer();
  await answer();
  expect(items().filter((it) => it.kind === "user").map((it) => [it.id, (it as { targets?: string[] }).targets])).toEqual([[expect.any(String), undefined], [x, ["bean", "claude"]], [y, ["bean", "claude"]]]);
  expect(items().filter((it) => it.kind === "reply").map((it) => it.id).slice(1)).toEqual([`${x}:reply`, `${y}:reply`]);
  expect(runs[2]!.req.coRecipients).toEqual(["claude"]);
});

test("Bean's part of a shared row is never left unsent: the row says so, and Try again works once", async () => {
  await chat();
  const [y, z] = [uuid(), uuid()];
  say("fails");
  say("shared", { clientMsgId: y, coRecipients: ["claude"] });
  liveRow(y, "shared");
  await answer({ reply: "x", error: "500" });
  expect(queue()).toEqual([]);
  const row = items().at(-1)! as Extract<ChatItem, { kind: "status" }>;
  expect(row).toMatchObject({ text: expect.stringContaining("Bean didn't answer this"), retry: { turn: y } });
  const before = items().filter((it) => it.kind === "user").length;
  expect(say("other words", { retryRowId: row.id })).toEqual({ refused: expect.any(String) });
  expect(say("shared", { clientMsgId: z, retryRowId: row.id })).toMatchObject({ state: "running" });
  expect(room().meta.turn).toEqual({ id: z, rowId: y });
  expect(say("shared", { retryRowId: row.id })).toEqual({ refused: "Bean is still answering." });
  await answer();
  expect(say("shared", { retryRowId: row.id })).toEqual({ refused: expect.stringContaining("tried again") });
  expect(items().filter((it) => it.kind === "user")).toHaveLength(before);
  expect(items().at(-1)).toMatchObject({ id: `${y}:reply` });
  expect(items().some((it) => it.id === row.id)).toBe(false);
});

test("a shared message whose agent never made the row keeps its words in the chat", async () => {
  say("fails");
  const y = uuid();
  say("shared", { clientMsgId: y, coRecipients: ["claude"] });
  await answer({ reply: "x", error: "500" });
  expect(items().find((it) => it.id === y)).toMatchObject({ kind: "user", text: "shared" });
});

test("Try again on Bean's own failed turn sends it as a new one", async () => {
  say("one");
  await answer({ reply: "x", error: "500" });
  const [old, failed] = items();
  const id = uuid();
  expect(say("one", { clientMsgId: id, retryRowId: failed!.id })).toMatchObject({ state: "running" });
  expect(items().map((it) => it.id)).not.toContain(old!.id);
  expect(items()[0]).toMatchObject({ kind: "user", id, text: "one" });
});

test("switching 🕶 leaves what waits unsent; a private chat's card is claimed without a save", async () => {
  await chat(skillCard);
  say("one");
  say("two");
  room().subscribe({ mountId: M });
  expect(adapters.setIncognito(M, true, () => false)).toBeUndefined();
  expect(queue()).toMatchObject([{ text: "two", unsent: true }]);
  await answer();
  expect(texts()).toEqual(["hello", "one"]);
  expect(say("p", { source: "skill", cardId: cardOf().id })).toMatchObject({ state: "running" });
  expect(cardOf()).toMatchObject({ state: "confirmed", actedBy: "mac" });
  expect(getDesktopChat(file, A)).toBeUndefined();
  expect(say("x", { mountId: M2 })).toEqual({ refused: expect.stringContaining("isn't here") });
});

test("quitting leaves one line counting every message that wasn't sent, never its words", async () => {
  say("one");
  say("secret two");
  await answer({ reply: "x", error: "500" });
  say("three");
  say("secret four");
  expect(queue().map((m) => m.unsent)).toEqual([true, undefined]);
  rooms.closeAll();
  const saved = getDesktopChat(file, A)!.itemsJson;
  expect(saved).toContain("2 messages weren't sent before Bean stopped.");
  expect(saved).not.toContain("secret");
});

test("a message keeps the device and features it was sent with: queued behind another viewer, its shell gone, or sent again from elsewhere", async () => {
  await chat();
  const phone = { device: "ios", features: new Set(["noteLink"]) };
  const mac = { device: "mac", features: new Set(SHELL_FEATURES) };
  say("one");
  say("two", { mountId: M2 });
  say("three", { mountId: M2 });
  phoneShows = []; // disconnected
  adapters.release(M2);
  rooms.releaseMount(M2);
  await answer();
  expect(runs.at(-1)).toMatchObject({ k: M, req: { message: "two" }, origin: phone });
  adapters.release(M); // nobody views it now
  rooms.releaseMount(M);
  await answer();
  expect(runs.at(-1)).toMatchObject({ req: { message: "three" }, origin: phone });
  expect(runs.at(-1)!.k).not.toBe(M);
  expect(runs[1]!.origin).toEqual(mac);
  await answer();

  phoneShows = ["noteLink"];
  say("long");
  const id = uuid();
  say("later", { mountId: M2, clientMsgId: id });
  await answer({ error: "down" });
  expect(api.queue(ME, { chatId: A, id, do: "resend" })).toEqual({ ok: true }); // the Mac sends the phone's words
  expect(runs.at(-1)).toMatchObject({ req: { message: "later" }, origin: phone });
});

test("a run's outcome has no sender", async () => {
  await chat();
  adapters.turns.owe(A, { id: "outcome:r1", send: { text: "[done]", source: "loopback" } as never });
  await flush();
  expect(runs.at(-1)!.req.source).toBe("loopback");
  expect(runs.at(-1)!.origin).toBeUndefined();
});

test("the notices hear of a turn once, when its reply and cards are in the chat; a lost one and a run's outcome too (#1979)", async () => {
  turnOver.mockImplementation((chatId, t) => { for (const it of t.added) expect(rooms.peek(chatId)!.state.items).toContain(it); });
  await chat({ proposedDelegate: { cli: "claude", prompt: "do it", projectPath: "/p" } as never });
  expect(turnOver).toHaveBeenCalledOnce();
  expect(turnOver.mock.calls[0]).toEqual([A, expect.objectContaining({ rowId: items()[0]!.id, res: expect.objectContaining({ reply: "ok" }) })]);
  expect(turnOver.mock.calls[0]![1].added.map((it) => it.kind)).toEqual(["reply", "delegate"]);
  expect(turnOver.mock.calls[0]![1].outcomeOf).toBeUndefined();
  say("again");
  vi.spyOn(console, "error").mockImplementation(() => {});
  runs.at(-1)!.reject(new Error("down"));
  await flush();
  expect(turnOver.mock.lastCall![1]).toMatchObject({ added: [] });
  expect(turnOver.mock.lastCall![1].res).toBeUndefined();
  adapters.turns.owe(A, { id: "outcome:r1", send: { text: "[done]", source: "loopback" } as never });
  await flush();
  await answer();
  expect(turnOver.mock.lastCall![1]).toMatchObject({ outcomeOf: "r1" });
  rooms.closeAll(); // opened again, it only shows what was
  rooms.open(A);
  await flush();
  expect(turnOver).toHaveBeenCalledTimes(3);
});

test("the real host runs one, and only for the chat window", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-turn-host-"));
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === ME, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  const h = host.handlers.rooms!;
  host.handlers.chat.attach(ME, M);
  const first: RoomSend = { chatId: A, mountId: M, clientMsgId: uuid(), message: "hi", source: "typed", create: {} };
  for (const call of [() => h.send(9, first), () => h.stop(9, { chatId: A, turnId: "t" }), () => h.queue(9, { chatId: A, id: "t", do: "cancel" }), () => h.document(9, { chatId: A, mountId: M, pin: null })]) expect(call).toThrow(/chat window/);
  expect(h.stop(ME, { chatId: A, turnId: "t" })).toEqual({ refused: expect.stringContaining("isn't here") });
  expect(h.send(ME, first)).toMatchObject({ state: "running" });
  await vi.waitFor(() => expect(host.chatRooms!.peek(A)!.state.items.map((it) => it.kind)).toEqual(["user", "status"])); // no API key here
  for (const fn of quit) fn();
});

test("a mixed message waits on the row its agent has too, whichever leg came first, and a refusing agent never takes the row (#1923)", async () => {
  await chat();
  const live = (id: string, error?: string) => adapters.liveStart(M, { agent: "claude", ask: "look", projectPath: "/p", chatId: A, userRowId: id }, async () => ({ error: error ?? "no" }));
  const bean = (id: string) => say("look", { clientMsgId: id, coRecipients: ["claude"] });
  for (const order of [[live, bean], [bean, live]]) {
    say("busy");
    const id = uuid();
    const legs = order.map((go) => go(id));
    expect(items().find((it) => it.id === id)).toMatchObject({ targets: ["bean", "claude"], source: "typed", beanQueued: true });
    await Promise.all(legs);
    expect(items().filter((it) => it.id === id)).toMatchObject([{ beanQueued: true }]);
    await answer();
    expect(runs.at(-1)!.req).toMatchObject({ turnId: id, message: "look" });
    expect((items().find((it) => it.id === id) as { beanQueued?: true }).beanQueued).toBeUndefined();
    await answer();
    expect(items().filter((it) => it.id === `${id}:reply`)).toHaveLength(1);
  }
});

test("the window closes, or its shell stays away, mid-reply: the turn and what waits go on, once each, and reach the saved chat (#1923)", async () => {
  await chat();
  rooms.subscribe(A, { mountId: M });
  say("long one");
  say("and then");
  adapters.release(M);
  rooms.releaseMount(M);
  expect(runs[1]!.ctl.signal.aborted).toBe(false);
  await answer({ reply: "long answer" });
  expect(texts()).toEqual(["hello", "long one", "and then"]);
  await answer({ reply: "second answer" });
  const saved = JSON.parse(getDesktopChat(file, A)!.itemsJson) as ChatItem[];
  expect(saved.flatMap((it) => (it.kind === "user" || it.kind === "reply" ? [it.text] : []))).toEqual(["hello", "ok", "long one", "long answer", "and then", "second answer"]);
  await flush();
  expect(rooms.peek(A)).toBeUndefined(); // nobody uses it any more
});

test("a page's reload keeps the attached document; the window's end lets the room go", async () => {
  await chat();
  rooms.subscribe(A, { mountId: M });
  api.document(ME, { chatId: A, mountId: M, pin: pdf("a.pdf") });
  expect(adapters.leaveView(M)).toBe(true);
  expect(room().meta.document).toMatchObject({ name: "a.pdf" });
  rooms.subscribe(A, { mountId: M }); // the new page
  expect(room().meta.document).toMatchObject({ name: "a.pdf" });
  expect(adapters.leaveView(M)).toBe(true);
  adapters.release(M); // closed before it viewed the chat again
  rooms.releaseMount(M);
  expect(rooms.peek(A)).toBeUndefined();
});

test("a message another device sends again is no longer this Mac's own (#1977)", async () => {
  await chat();
  const failWith = async (mine: string) => {
    say("long");
    const id = uuid();
    say(mine, { clientMsgId: id });
    await answer({ error: "down" });
    return id;
  };
  const first = await failWith("turn it up");
  expect(api.queue(ME, { chatId: A, id: first, do: "resend" })).toEqual({ ok: true }); // from here
  expect(runs.at(-1)!.origin?.remote).toBeUndefined();
  await answer();
  const second = await failWith("turn it down");
  rooms.subscribe(A, { mountId: M2 });
  expect(adapters.turns.queue(M2, room(), { chatId: A, id: second, do: "resend" })).toEqual({ ok: true });
  expect(runs.at(-1)).toMatchObject({ req: { message: "turn it down" }, origin: { device: "mac", remote: true } });
});
