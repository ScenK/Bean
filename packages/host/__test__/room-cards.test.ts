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
const runner = { note: vi.fn(), notes: vi.fn(), skill: vi.fn(), send: vi.fn(), routine: vi.fn(), coordination: vi.fn() };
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
const tap = (r: RoomCard, client = 1): RoomCardReply => buildRoomCardHandler(adapters.cards, (_c, m) => m as string)(client, r);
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

test("a skill run, an offer, a plan or a todo, and options a card doesn't take, are refused with the card left as it was", async () => {
  await chat({ ...ALL, proposedRun: { skill: "s" }, proposedTodo: { routine: "r", text: "t" } } as never);
  room().apply({ type: "card", step: "propose", cards: [{ kind: "offer", id: "offer", agent: "claude", state: "pending" } as never, { kind: "plan", id: "plan", plan: { goal: "g", steps: [] }, state: "pending" } as never] });
  for (const kind of ["proposal", "todo", "offer", "plan"] as const) expect(tap(req(kind))).toMatchObject({ accepted: false, reason: expect.stringContaining("this way") });
  expect(tap(req("skill", { cardId: "none" }))).toMatchObject({ accepted: false });
  for (const more of [{ asNew: true }, { includeImages: true }, { edits: { kind: "send", pick: "o1" } }] as Partial<RoomCard>[]) expect(tap(req("skill", more))).toMatchObject({ accepted: false, reason: expect.stringContaining("this card takes") });
  expect(tap(req("routine", { edits: { kind: "note", title: "a", body: "b" } }))).toMatchObject({ accepted: false });
  expect(tap(req("send", { edits: { kind: "send", pick: "other" } }))).toMatchObject({ accepted: false });
  expect(() => tap({ ...req("note"), do: "force" } as never)).toThrow(/malformed/);
  expect(room().state.items.flatMap((it) => ("state" in it ? [it.state] : []))).toEqual(Array(9).fill("pending"));
  await flush();
  for (const f of Object.values(runner)) expect(f).not.toHaveBeenCalled();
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
