import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  archiveNote, claimSchedulerLease, deleteDesktopChat, getDesktopChat, loadNoteImage, loadNotes, noteImageRefs, ownsSchedulerLease, saveNote, saveNoteImage,
  type ChatItem, type ConverseResult, type DeviceKind,
} from "@bean/core";
import { ChatRoomStore, type ChatRoom } from "../src/chat-rooms.js";
import type { RoomCard, RoomCardReply } from "../src/contract.js";
import { buildNotesHandlers } from "../src/notes.js";
import { createRoomAdapters, type RoomAdapters } from "../src/room-adapters.js";
import { buildRoomCardHandler } from "../src/room-cards.js";

// A confirm card's tap as the core runs it (#1924).
const [M, M2] = ["c0000000-0000-4000-8000-000000000001", "c0000000-0000-4000-8000-000000000002"];
const A = "a0000000-0000-4000-8000-000000000001";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
const uuid = (): string => crypto.randomUUID();
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

let file: string;
let rooms: ChatRoomStore;
let adapters: RoomAdapters;
let latch: string | undefined;
let offRecord: boolean;
let owned: boolean;
let answer: Partial<ConverseResult>;
const runner = { note: vi.fn(), notes: vi.fn(), skill: vi.fn(), send: vi.fn(), routine: vi.fn(), coordination: vi.fn(), terminalSkill: vi.fn(), delegateRefusal: vi.fn(), delegate: vi.fn(), sproutRun: vi.fn(), sproutCheck: vi.fn(), sproutOnce: vi.fn(), todo: vi.fn() };
const storeImage = vi.fn();

beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), "bean-room-cards-")), "bean.db");
  ownsSchedulerLease(file, "me"); // makes the tables
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
  [latch, offRecord, owned, answer] = [undefined, false, true, {}];
  const notes = buildNotesHandlers({ dbFile: file, loadNotes, saveNote, saveNoteImage: storeImage, loadNoteImage } as never);
  storeImage.mockReset().mockImplementation(saveNoteImage);
  runner.note.mockReset().mockImplementation((d, images, stored) => notes.save(d, images, stored));
  runner.notes.mockReset().mockImplementation(() => notes.list({ includeArchived: true }));
  runner.skill.mockReset().mockResolvedValue(undefined);
  runner.send.mockReset().mockResolvedValue({ ok: true, label: "#dev" });
  runner.routine.mockReset().mockResolvedValue({ ok: true, name: "daily" });
  runner.coordination.mockReset().mockResolvedValue({ done: true });
  runner.terminalSkill.mockReset().mockImplementation(async (name) => (name === "tidy" ? { name: "tidy", body: "Tidy it." } : undefined));
  runner.delegateRefusal.mockReset().mockResolvedValue(undefined);
  runner.delegate.mockReset().mockResolvedValue("task-1");
  runner.sproutRun.mockReset().mockResolvedValue({ jobId: "j1" });
  runner.sproutCheck.mockReset().mockResolvedValue({ newItems: 0 });
  runner.sproutOnce.mockReset().mockResolvedValue({ status: "scheduled", name: "nightly", at: "2026-12-26T03:00:00.000Z" });
  runner.todo.mockReset().mockResolvedValue({ jobId: "j2", outcome: "queued", ahead: 1 });
  rooms = new ChatRoomStore({ dbFile: file, leaseHolder: () => (owned ? "me" : "other"), shellOf: (m) => (m === M2 ? "phone" : "local"), deviceOf: (s): DeviceKind => (s === "phone" ? "ios" : "mac") });
  adapters = createRoomAdapters({
    rooms, isIncognito: () => offRecord, setIncognito: (_k, on) => { offRecord = on; }, beanName: () => "Bean", cards: runner,
    threads: { bind: vi.fn(), offRecord: () => false, logOf: () => undefined, holderOf: () => undefined, logged: vi.fn() } as never,
    runner: { run: async () => ({ reply: "ok", ...answer }), refuse: () => latch, cancelTask: vi.fn() },
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { rooms.closeAll(); vi.restoreAllMocks(); });

const sql = (): DatabaseSync => new DatabaseSync(file);
const room = (): ChatRoom => rooms.peek(A)!;
const card = <K extends ChatItem["kind"]>(kind: K) => room().state.items.find((it): it is Extract<ChatItem, { kind: K }> => it.kind === kind)!;
const last = () => (room().state.items.at(-1) as { text?: string }).text;
const saved = (): ChatItem[] => JSON.parse(getDesktopChat(file, A)!.itemsJson) as ChatItem[];
const req = (kind: ChatItem["kind"], more: Partial<RoomCard> = {}): RoomCard => ({ chatId: A, mountId: M, clientMsgId: uuid(), cardId: card(kind).id, do: "confirm", ...more });
const tap = (r: RoomCard, client = 1): RoomCardReply => buildRoomCardHandler(adapters.cards, (_c, m) => m as string)(client, r) as RoomCardReply;
/** A delegate card's: its start is checked first. */
const start = async (r: RoomCard, client = 1): Promise<RoomCardReply> => tap(r, client);
/** A chat whose one answer brought `res`'s cards. */
const chat = async (res: Partial<ConverseResult>, create: object = {}, images?: number): Promise<void> => {
  answer = res;
  adapters.turns.send(1, M, { chatId: A, mountId: M, clientMsgId: uuid(), message: "hi", source: "typed", create, ...(images ? { images: Array.from({ length: images }, () => ({ data: PNG, mimeType: "image/png" })) } : {}) });
  await flush();
};
const NOTE = { proposedNote: { title: "Plan", body: "text" } };
const SKILL = { proposedSkill: { name: "tidy", body: "do", updating: false } };
const SEND = { sendCard: { id: "p1", destination: "dev", body: "hi", pick: "o1", options: [{ id: "o1", label: "#dev", surface: "discord" }, { id: "o2", label: "#ops", surface: "discord" }] } } as unknown as Partial<ConverseResult>;
const ROUTINE = { routineDraft: { id: "d1", name: "daily" } } as unknown as Partial<ConverseResult>;
const SIGNAL = { coordinationCard: { id: "c1", kind: "signal", action: "clear", title: "Clear ci", change: "red → not set", lines: [] } } as Partial<ConverseResult>;
const ALL = { ...NOTE, ...SKILL, ...SEND, ...ROUTINE, ...SIGNAL };

test("each kind is claimed, runs once and settles; the answer is the claim", async () => {
  await chat(ALL);
  for (const [kind, call, args, end] of [
    ["skill", runner.skill, ["tidy", "do"], "saved"], ["send", runner.send, ["p1", "o1", A, expect.any(Function)], "sent"],
    ["routine", runner.routine, ["d1", A, expect.any(Function)], "saved"], ["coordination", runner.coordination, ["c1", "signal", A], "done"],
  ] as const) {
    expect(tap(req(kind))).toEqual({ ...room().cursor, accepted: true });
    await flush();
    expect(call.mock.calls).toEqual([args]);
    expect(card(kind)).toMatchObject({ state: end, actedBy: "mac" });
  }
  tap(req("note"));
  await flush();
  expect(card("note").state).toBe("saved");
  expect(await loadNotes(file)).toMatchObject([{ title: "Plan", body: "text", source: "chat" }]);
  expect(last()).toBe('✓ Saved to Notes — "Plan"');
});

test("the claim, with the edits, is saved before anything runs; of two devices one does it, and the other hears which", async () => {
  await chat(SKILL);
  let atRun: ChatItem | undefined;
  runner.skill.mockImplementation(async () => { atRun = saved().find((it) => it.kind === "skill"); });
  const edits = { kind: "skill" as const, name: "neat", body: "do it well" };
  const [a, b] = [tap(req("skill", { mountId: M2, edits }), 2), tap(req("skill"))];
  expect(a).toMatchObject({ accepted: true });
  expect(b).toEqual({ ...room().cursor, accepted: false, reason: "That card was already used.", actedBy: "ios" });
  await flush();
  expect(runner.skill.mock.calls).toEqual([["neat", "do it well"]]);
  // What a restart would find: it may have run.
  expect(atRun).toMatchObject({ state: "unknown", actedBy: "ios", skill: { name: "neat", body: "do it well" } });
});

test("a claim that can't be saved runs nothing and is taken back", async () => {
  await chat(ALL);
  sql().exec("CREATE TRIGGER full BEFORE UPDATE ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  for (const kind of ["note", "skill", "send", "routine", "coordination"] as const) {
    expect(tap(req(kind))).toMatchObject({ accepted: false, reason: expect.stringContaining("nothing ran") });
    expect(card(kind)).toMatchObject({ state: "pending" });
    expect(card(kind).actedBy).toBeUndefined();
  }
  sql().exec("DROP TRIGGER full");
  owned = false;
  expect(tap(req("note"))).toMatchObject({ accepted: false });
  owned = true;
  const r = req("send");
  deleteDesktopChat(file, A);
  expect(tap(r)).toEqual({ accepted: false, reason: expect.stringContaining("isn't here") });
  await flush();
  for (const f of Object.values(runner)) expect(f).not.toHaveBeenCalled();
});

test("the same request again gets its first answer; other content under its id is refused; a refusal is never kept", async () => {
  await chat(SKILL);
  const r = req("skill", { edits: { kind: "skill", name: "neat", body: "x" } });
  latch = "Bean is updating.";
  expect(tap(r)).toMatchObject({ accepted: false, reason: "Bean is updating." });
  expect(card("skill")).toMatchObject({ state: "pending", skill: { name: "tidy" } }); // nothing was claimed
  latch = undefined;
  const first = tap(r);
  expect(first).toMatchObject({ accepted: true });
  await flush();
  latch = "Bean is updating.";
  expect(tap(r)).toEqual(first);
  expect(tap({ ...r, edits: { kind: "skill", name: "neat", body: "y" } })).toMatchObject({ accepted: false, reason: expect.stringContaining("something else") });
  expect(runner.skill).toHaveBeenCalledTimes(1);
});

test("a skill run, an offer or a plan, and options a card doesn't take, are refused with the card left as it was", async () => {
  await chat({ ...ALL, proposedRun: { skill: "s" }, proposedTodo: { routine: "r", text: "t" } } as never);
  room().apply({ type: "card", step: "propose", cards: [{ kind: "offer", id: "offer", agent: "claude", state: "pending" } as never, { kind: "plan", id: "plan", plan: { goal: "g", steps: [] }, state: "pending" } as never] });
  for (const kind of ["proposal", "offer", "plan"] as const) expect(tap(req(kind))).toMatchObject({ accepted: false, reason: expect.stringContaining("this way") });
  expect(tap(req("skill", { cardId: "none" }))).toMatchObject({ accepted: false });
  for (const more of [{ asNew: true }, { includeImages: true }, { edits: { kind: "send", pick: "o1" } }] as Partial<RoomCard>[]) expect(tap(req("skill", more))).toMatchObject({ accepted: false, reason: expect.stringContaining("this card takes") });
  expect(tap(req("routine", { edits: { kind: "note", title: "a", body: "b" } }))).toMatchObject({ accepted: false });
  expect(tap(req("send", { edits: { kind: "send", pick: "other" } }))).toMatchObject({ accepted: false });
  for (const [kind, act] of [["note", "force"], ["note", "queue"], ["skill", "queue"]] as const) expect(tap(req(kind, { do: act }))).toMatchObject({ accepted: false, reason: expect.stringContaining("this card takes") });
  expect(tap(req("todo", { do: "force" }))).toMatchObject({ accepted: false, reason: expect.stringContaining("past a hold") });
  expect(() => tap({ ...req("note"), do: "undo" } as never)).toThrow(/malformed/);
  expect(room().state.items.flatMap((it) => ("state" in it ? [it.state] : []))).toEqual(Array(9).fill("pending"));
  await flush();
  for (const f of Object.values(runner)) expect(f).not.toHaveBeenCalled();
});

const PLAN = { routine: "nightly", action: "run", actionLine: "Runs its steps once now", resultsTo: "this chat", paused: false, queuesNew: false };
const HELD = { text: "ci = red", on: "ci", canForce: true };
const sprout = (plan: object = {}) => ({ sproutRun: { ...PLAN, ...plan } }) as Partial<ConverseResult>;
const todo = (more: object = {}) => ({ proposedTodo: { routine: "drain", text: "fix it", ...more } }) as Partial<ConverseResult>;

test("a sprout's stored plan says what its tap does; two devices' taps run it once, and the second hears who did", async () => {
  await chat(sprout());
  const second = req("sprout", { mountId: M2 });
  runner.sproutRun.mockImplementationOnce(async () => {
    expect(saved().find((it) => it.kind === "sprout")).toMatchObject({ state: "done", actedBy: "mac" }); // claimed on disk first: a crash here never runs it again
    expect(card("sprout").state).toBe("sending");
    return { jobId: "j1" };
  });
  expect(tap(req("sprout"))).toMatchObject({ accepted: true });
  expect(tap(second, 2)).toMatchObject({ accepted: false, actedBy: "mac" });
  await flush();
  expect(runner.sproutRun.mock.calls).toEqual([[M, A, "nightly", true, false]]);
  expect(card("sprout")).toMatchObject({ state: "running", jobId: "j1", actedBy: "mac" });
});

test("a check and a set time go by the plan too", async () => {
  await chat(sprout({ action: "check", held: HELD }));
  expect(tap(req("sprout", { do: "force" }))).toMatchObject({ accepted: true });
  await flush();
  expect(runner.sproutCheck.mock.calls).toEqual([["nightly", true]]);
  expect(card("sprout")).toMatchObject({ state: "done", result: "nothing new" });
  await chat(sprout({ held: HELD, once: { at: "2026-12-26T03:00:00.000Z", when: "Fri" } }));
  const once = room().state.items.findLast((it) => it.kind === "sprout")!.id;
  expect(tap(req("sprout", { cardId: once, do: "force" }))).toMatchObject({ accepted: false });
  expect(tap(req("sprout", { cardId: once }))).toMatchObject({ accepted: true });
  await flush();
  expect(runner.sproutOnce.mock.calls).toEqual([["nightly", { at: "2026-12-26T03:00:00.000Z" }]]);
  expect(room().state.items.find((it) => it.id === once)).toMatchObject({ state: "scheduled", result: "Scheduled for Fri" });
  expect(runner.sproutRun).not.toHaveBeenCalled();
});

test("a sprout found on hold is offered again as nobody's, and only then runs past it; a start that fails is over", async () => {
  await chat(sprout());
  runner.sproutRun.mockResolvedValueOnce({ reason: "on hold", blocked: HELD }).mockRejectedValueOnce(new Error("boom"));
  expect(tap(req("sprout", { do: "force" }))).toMatchObject({ accepted: false });
  tap(req("sprout"));
  await flush();
  expect(card("sprout")).toMatchObject({ state: "pending", plan: { held: HELD } });
  expect(card("sprout").actedBy).toBeUndefined();
  tap(req("sprout", { do: "force" }));
  await flush();
  expect(runner.sproutRun.mock.calls.map((c) => c[4])).toEqual([false, true]);
  expect(card("sprout")).toMatchObject({ state: "done", result: "boom", failed: true });
});

test("a todo queues, and once queued takes only the run past its hold, under the job it has", async () => {
  await chat(todo());
  tap(req("todo", { do: "queue" }));
  await flush();
  expect(runner.todo.mock.calls).toEqual([[M, A, { routine: "drain", text: "fix it" }, "queue", undefined]]);
  expect(card("todo")).toMatchObject({ state: "queued", jobId: "j2", result: "Queued · 1 ahead — I'll report here when it runs.", actedBy: "mac" });
  for (const act of ["confirm", "queue", "force"] as const) expect(tap(req("todo", { do: act }))).toMatchObject({ accepted: false }); // nothing holds it
  room().state = { ...room().state, items: room().state.items.map((it) => (it.kind === "todo" ? { ...it, todo: { ...it.todo, held: HELD } } : it)) };
  for (const act of ["confirm", "queue"] as const) expect(tap(req("todo", { do: act }))).toMatchObject({ accepted: false, actedBy: "mac" });
  runner.todo.mockResolvedValueOnce({ jobId: "j2", outcome: "running" });
  expect(tap(req("todo", { do: "force", mountId: M2 }), 2)).toMatchObject({ accepted: true });
  expect(tap(req("todo", { do: "force" }))).toMatchObject({ accepted: false, actedBy: "ios" });
  await flush();
  expect(runner.todo.mock.calls.slice(1)).toEqual([[M2, A, { routine: "drain", text: "fix it" }, "run", "j2"]]);
  expect(card("todo")).toMatchObject({ state: "running", jobId: "j2" });
});

test("a queued todo with no job can't be forced, and one the sprout won't take is offered again", async () => {
  await chat(todo({ held: HELD }));
  runner.todo.mockResolvedValueOnce({ reason: "gone" });
  tap(req("todo", { do: "force" }));
  await flush();
  expect(runner.todo.mock.calls[0]!.slice(3)).toEqual(["run", true]);
  expect(card("todo").state).toBe("pending");
  room().state = { ...room().state, items: room().state.items.map((it) => (it.kind === "todo" ? { ...it, state: "queued" as const } : it)) };
  expect(tap(req("todo", { do: "force" }))).toMatchObject({ accepted: false, reason: expect.stringContaining("past a hold") });
});

test("an off-the-record chat hands no sprout a task, also after it went back on; its sprouts run without a brief", async () => {
  await chat({ ...todo(), ...sprout() }, { incognito: true });
  for (const act of ["confirm", "queue"] as const) expect(tap(req("todo", { do: act }))).toMatchObject({ accepted: false, reason: "This chat is off the record, so it can't queue tasks. Ask in a new chat." });
  tap(req("sprout"));
  await flush();
  expect(runner.sproutRun.mock.calls).toEqual([[M, A, "nightly", false, false]]);
  room().incognito = false;
  expect(tap(req("todo"))).toMatchObject({ accepted: false });
  expect(card("todo").state).toBe("pending");
  expect(runner.todo).not.toHaveBeenCalled();
});

test("a claim that can't be saved runs nothing", async () => {
  await chat(sprout());
  sql().exec("CREATE TRIGGER no_save BEFORE UPDATE ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  expect(tap(req("sprout"))).toMatchObject({ accepted: false, reason: expect.stringContaining("nothing ran") });
  await flush();
  expect(runner.sproutRun).not.toHaveBeenCalled();
  expect(card("sprout").state).toBe("pending");
});

test("a tap on the version of a signal card that was replaced confirms nothing", async () => {
  await chat(SIGNAL);
  runner.coordination.mockResolvedValueOnce({ changed: { ...SIGNAL.coordinationCard!, id: "c2", change: "frozen → not set" } });
  const old = req("coordination", { mountId: M2 });
  tap(req("coordination"));
  await flush();
  expect(tap(old, 2)).toMatchObject({ accepted: false, reason: expect.stringContaining("isn't in this chat") });
  await flush();
  expect(runner.coordination).toHaveBeenCalledTimes(1);
  expect(card("coordination")).toMatchObject({ state: "pending", card: { id: "c2" } });
  expect(tap(req("coordination", { mountId: M2 }), 2)).toMatchObject({ accepted: true });
});

test("an off-the-record chat's card is its own device's only", async () => {
  await chat(SKILL, { incognito: true });
  expect(tap(req("skill", { mountId: M2 }), 2)).toEqual({ accepted: false, reason: expect.stringContaining("isn't here") });
  expect(tap(req("skill"))).toMatchObject({ accepted: true }); // never saved, so there is nothing to save first
  await flush();
  expect(card("skill").state).toBe("saved");
});

test("a window in another chat can't confirm this one's card", async () => {
  await chat(SKILL);
  adapters.turns.send(2, M2, { chatId: uuid(), mountId: M2, clientMsgId: uuid(), message: "hi", source: "typed", create: {} });
  expect(tap(req("skill", { mountId: M2 }), 2)).toMatchObject({ accepted: false, reason: expect.stringContaining("different one") });
  await flush();
  expect(card("skill").state).toBe("pending");
});

test("a refusal known to come before any effect offers the card again; an unclear one never does", async () => {
  await chat(ALL);
  runner.send.mockResolvedValueOnce({ ok: false, error: "gone" });
  runner.skill.mockRejectedValueOnce(new Error("invalid skill name: x"));
  runner.routine.mockResolvedValueOnce({ ok: false, error: "bad cron" });
  runner.coordination.mockResolvedValueOnce({ changed: { ...SIGNAL.coordinationCard!, id: "c2" } });
  for (const kind of ["send", "skill", "routine", "coordination"] as const) tap(req(kind));
  await flush();
  for (const kind of ["send", "skill", "routine", "coordination"] as const) expect(card(kind)).toMatchObject({ state: "pending", actedBy: undefined });
  expect(card("coordination")).toMatchObject({ card: { id: "c2" }, notice: expect.any(String) });
  runner.send.mockRejectedValueOnce(new Error("disk full"));
  runner.skill.mockRejectedValueOnce(new Error("disk full"));
  runner.routine.mockResolvedValueOnce({ ok: false, partial: true, error: 'Saved "daily" switched off' });
  runner.coordination.mockResolvedValueOnce({ problem: "It's gone." });
  for (const kind of ["send", "skill", "routine", "coordination"] as const) tap(req(kind));
  await flush();
  expect((["send", "skill", "routine", "coordination"] as const).map((k) => card(k).state)).toEqual(["unknown", "unknown", "unknown", "failed"]);
});

test("a note takes the images only when asked, and a retry after a failure stores none twice", async () => {
  await chat(NOTE, {}, 2);
  storeImage.mockImplementationOnce(saveNoteImage).mockRejectedValueOnce(new Error("disk full"));
  tap(req("note", { includeImages: true, edits: { kind: "note", title: "Trip", body: "mine" } }));
  await flush();
  expect(card("note")).toMatchObject({ state: "pending", note: { title: "Trip", body: "mine" } });
  expect(last()).toBe("Couldn't save the note: disk full");
  expect(await loadNotes(file)).toEqual([]);
  tap(req("note", { includeImages: true }));
  await flush();
  const [note] = await loadNotes(file);
  expect(note!.title).toBe("Trip");
  expect(new Set(noteImageRefs(note!.body)).size).toBe(2);
  expect(sql().prepare("SELECT count(*) AS n FROM note_images").get()).toEqual({ n: 2 });
});

test("an update keeps the version Bean read; a note that is gone unlinks the chat and names the way out", async () => {
  const slug = await saveNote(file, { title: "Trip", body: "a" });
  await chat({ proposedNote: { title: "Trip", body: "b", slug, baseVersion: 1 } }, { noteSlug: slug });
  await saveNote(file, { title: "Trip", body: "other", slug });
  tap(req("note"));
  await flush();
  expect(last()).toContain("changed since Bean read it");
  expect(room().noteSlug).toBe(slug);
  await archiveNote(file, slug);
  tap(req("note"));
  await flush();
  expect(last()).toContain("is archived — restore it in Notes, or use Save as new note.");
  expect(room().noteSlug).toBeNull();
  expect(card("note").state).toBe("pending");
  tap(req("note", { asNew: true }));
  await flush();
  expect((await loadNotes(file)).map((n) => n.body)).toEqual(["b"]);
});

const DELEGATE = { proposedDelegate: { projectPath: "/p", instruction: "fix it", composedPrompt: "fix the bug", cli: "claude", model: "opus" } } as Partial<ConverseResult>;
const EDITS = { kind: "delegate" as const, prompt: "fix both bugs", projectPath: "/q", cli: "codex" as const };

test("a delegate card is checked, claimed with its edits, saved, and only then started; its chat hears the run", async () => {
  await chat(DELEGATE);
  let atRun: ChatItem | undefined;
  runner.delegate.mockImplementation(async () => { atRun = saved().find((it) => it.kind === "delegate"); return "task-1"; });
  const r = req("delegate", { edits: EDITS });
  const first = await start(r);
  expect(first).toMatchObject({ accepted: true });
  await flush();
  expect(runner.delegateRefusal).toHaveBeenCalledWith(expect.objectContaining({ projectPath: "/q", cli: "codex" }));
  expect(runner.delegate.mock.calls).toEqual([[M, { chatId: A, cardId: card("delegate").id, projectPath: "/q", prompt: "fix both bugs", instruction: "fix it", cli: "codex" }]]);
  // What a restart would find: it may have run, so it is never offered again.
  expect(atRun).toMatchObject({ state: "interrupted", completionUnconfirmed: true, actedBy: "mac", proposal: { composedPrompt: "fix both bugs" } });
  expect(card("delegate")).toMatchObject({ taskId: "task-1", actedBy: "mac" });
  expect(await start(r)).toEqual(first);
  adapters.observe(M, "delegate", { taskId: "task-1", type: "started", cli: "codex" } as never);
  expect(card("delegate").state).toBe("running");
  expect(card("delegate")).not.toHaveProperty("completionUnconfirmed");
  expect(runner.delegate).toHaveBeenCalledTimes(1);
});

test("without edits it runs what the card offers; two devices at once start one run, and the other hears who has it", async () => {
  await chat(DELEGATE);
  const [a, b] = await Promise.all([start(req("delegate", { mountId: M2 }), 2), start(req("delegate", { edits: EDITS }))]);
  expect(a).toMatchObject({ accepted: true });
  expect(b).toMatchObject({ chatId: A, accepted: false, reason: "That card was already used.", actedBy: "ios" });
  await flush();
  expect(runner.delegate.mock.calls).toEqual([[M2, expect.objectContaining({ prompt: "fix the bug", projectPath: "/p", cli: "claude", model: "opus" })]]);
});

test("a delegate that can't start leaves its card as it was: turned off, updating by then, unsaved, or options it doesn't take", async () => {
  await chat(DELEGATE);
  runner.delegateRefusal.mockResolvedValueOnce("claude is turned off in Settings — nothing was run.");
  expect(await start(req("delegate"))).toMatchObject({ accepted: false, reason: expect.stringContaining("turned off") });
  runner.delegateRefusal.mockImplementationOnce(async () => { latch = "Bean is updating."; });
  expect(await start(req("delegate"))).toMatchObject({ accepted: false, reason: "Bean is updating." });
  latch = undefined;
  expect(await start(req("delegate", { asNew: true }))).toMatchObject({ accepted: false });
  sql().exec("CREATE TRIGGER full BEFORE UPDATE ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  expect(await start(req("delegate"))).toMatchObject({ accepted: false, reason: expect.stringContaining("nothing ran") });
  expect(card("delegate").state).toBe("pending");
  expect(card("delegate").actedBy).toBeUndefined();
  await flush();
  expect(runner.delegate).not.toHaveBeenCalled();
});

test("a start that fails after the claim says so on the card", async () => {
  await chat(DELEGATE);
  runner.delegate.mockRejectedValueOnce(new Error("no such chat"));
  await start(req("delegate"));
  await flush();
  expect(card("delegate")).toMatchObject({ state: "failed", error: "no such chat" });
});

const slash = (more: Partial<RoomCard> = {}): RoomCard => ({ chatId: A, mountId: M, clientMsgId: uuid(), cardId: "s1", do: "confirm", local: { skillName: "tidy", rest: "the shed" }, create: {}, ...more });

test("a /skill card in a new chat makes the chat with its claim, from the core's own copy of the skill", async () => {
  expect(await start(slash())).toMatchObject({ accepted: true, chatId: A });
  await flush();
  expect(room().state.items.map((it) => it.kind)).toEqual(["reply", "delegate"]);
  expect(getDesktopChat(file, A)!.title).toBe("tidy — the shed");
  const [, sent] = runner.delegate.mock.calls[0]!;
  expect(sent).toMatchObject({ projectPath: "", instruction: "tidy — the shed", skillName: "tidy", prompt: expect.stringContaining("Tidy it.") });
  expect(card("delegate")).toMatchObject({ id: "s1", taskId: "task-1" });
  expect(await start(slash({ mountId: M2 }), 2)).toMatchObject({ accepted: false, actedBy: "mac" }); // and it is the chat's card now
});

test("a refused /skill in a new chat makes no chat, and the answer has no cursor", async () => {
  const none = (reason: string) => ({ accepted: false, reason: expect.stringContaining(reason) });
  runner.delegateRefusal.mockResolvedValueOnce("That project isn't configured in Bean.");
  expect(await start(slash())).toEqual(none("isn't configured"));
  expect(await start(slash({ local: { skillName: "gone", rest: "" } }))).toEqual(none('no skill "gone"'));
  latch = "Bean is updating.";
  expect(await start(slash())).toEqual(none("updating"));
  latch = undefined;
  expect(await start({ ...slash(), create: undefined })).toEqual(none("isn't here"));
  expect(rooms.peek(A)).toBeUndefined();
  sql().exec("CREATE TRIGGER full BEFORE INSERT ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  expect(await start(slash())).toEqual(none("nothing ran"));
  expect(rooms.peek(A)).toBeUndefined();
  expect(getDesktopChat(file, A)).toBeUndefined();
  await flush();
  expect(runner.delegate).not.toHaveBeenCalled();
});

test("a private chat's /skill runs unsaved, and only a delegate card takes one", async () => {
  expect(await start(slash({ create: { incognito: true } }))).toMatchObject({ accepted: true });
  await flush();
  expect(card("delegate").taskId).toBe("task-1");
  expect(getDesktopChat(file, A)).toBeUndefined();
  room().apply({ type: "card", step: "propose", cards: [{ kind: "skill", id: "k", skill: SKILL.proposedSkill, state: "pending" }] });
  expect(await start(slash({ cardId: "k" }))).toMatchObject({ accepted: false, reason: expect.stringContaining("this card takes") });
});
