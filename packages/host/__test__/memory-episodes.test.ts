import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  claimSchedulerLease, deleteDesktopChat, deleteMemories, getDesktopChat, loadMemories, ownsSchedulerLease, saveDesktopChat, type ChatItem, type ChatTurn, type Memory,
} from "@bean/core";
import { ChatRoomStore, type ChatRoom } from "../src/chat-rooms.js";
import { createChatSessions } from "../src/chat-sessions.js";
import { createMemoryEpisodes, QUIT_EPISODES_MS } from "../src/memory-episodes.js";
import { buildMemoryHandlers, EPISODE_IDLE_MS } from "../src/memory.js";

const A = "a0000000-0000-4000-8000-000000000001";
const B = "a0000000-0000-4000-8000-000000000002";
const C = "a0000000-0000-4000-8000-000000000003";
const [M1, M2] = ["c0000000-0000-4000-8000-000000000001", "c0000000-0000-4000-8000-000000000002"];

let file: string;
let sql: DatabaseSync; // another process's connection
let rooms: ChatRoomStore;
let episodes: ReturnType<typeof createMemoryEpisodes>;
let memory: ReturnType<typeof buildMemoryHandlers>;
let autoMemory: boolean;
/** The model: what each call was shown as new, and what it does about it. */
let asked: { fresh: string[]; known: string[] }[];
let model: (fresh: string[]) => Promise<string[]>;
const onMemoryBatch = vi.fn();

/** A core on this data dir. Making another without closing this one = this one crashed. */
const boot = (): void => {
  memory = buildMemoryHandlers({
    loadMemories: async () => [], loadProjects: async () => [], converse: vi.fn(), getModel: () => "m", autoMemory: () => autoMemory, onMemoryBatch, dbFile: file, deleteMemories,
    extractMemories: async (turns: ChatTurn[], existing: Memory[]) => {
      const fresh = turns.filter((t) => t.source === "typed").map((t) => t.content);
      if (fresh.length === 0) return { candidates: [], rejected: 0, failed: false };
      sql.exec("BEGIN IMMEDIATE; ROLLBACK"); // throws while the core holds a transaction open
      asked.push({ fresh, known: existing.map((m) => m.text) });
      const texts = await model(fresh).catch(() => undefined);
      return { candidates: (texts ?? []).map((text) => ({ text, projectPath: undefined })), rejected: 0, failed: texts === undefined };
    },
  } as unknown as Parameters<typeof buildMemoryHandlers>[0]);
  episodes = createMemoryEpisodes({ dbFile: file, remember: memory.rememberEpisode });
  const mine = episodes;
  rooms = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", push: () => true, talked: (id, typed) => mine.talked(id, typed) });
};
beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-01T10:00:00.000Z"), toFake: ["setTimeout", "clearTimeout", "Date"] });
  file = join(mkdtempSync(join(tmpdir(), "bean-episodes-")), "bean.db");
  ownsSchedulerLease(file, "me"); // makes the tables
  sql = new DatabaseSync(file);
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
  autoMemory = true;
  asked = [];
  model = async (fresh) => fresh.map((t) => `saved: ${t}`);
  onMemoryBatch.mockClear();
  boot();
});
afterEach(() => { sql.close(); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

const cursor = (id = A): unknown => (sql.prepare("SELECT remembered_through AS c FROM desktop_chats WHERE id = ?").get(id) as { c: unknown } | undefined)?.c;
const saved = async (): Promise<string[]> => (await loadMemories(file)).map((m) => m.text);
const user = (id: string, more: Partial<Extract<ChatItem, { kind: "user" }>> = {}): ChatItem => ({ kind: "user", id, text: id, source: "typed", ...more });
const legacy = (id = A): void => {
  saveDesktopChat(file, { id, title: "old", itemsJson: JSON.stringify([user("old1"), { kind: "reply", id: "old2", text: "old answer" }]) });
};
const say = (room: ChatRoom, id: string): void => {
  room.apply({ type: "bean", step: "working", id: `w-${id}`, text: "…", user: user(id) as Extract<ChatItem, { kind: "user" }> });
  room.apply({ type: "bean", step: "reply", id: `n-${id}`, working: `w-${id}`, turn: id, owners: [], reply: { kind: "reply", id: `${id}:reply`, text: "ok" } });
};
const chat = (id = A): ChatRoom => rooms.open(id) ?? rooms.create(id, { title: "new" });
const quiet = (ms = EPISODE_IDLE_MS): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

test("chats from before the upgrade are never reviewed; the first new message sets their cursor, and a crash loses nothing", async () => {
  legacy(A);
  legacy(B);
  await episodes.recover();
  say(chat(), "new1");
  expect(cursor()).toBe("old2");
  expect(cursor(B)).toBeNull();
  boot(); // before the 10 minutes were up
  await episodes.recover();
  expect(asked).toEqual([{ fresh: ["new1"], known: [] }]);
  expect(await saved()).toEqual(["saved: new1"]);
  expect(cursor()).toBe("new1:reply");
  await episodes.recover();
  expect(asked).toHaveLength(1);
});

test("an old chat with nothing in it, and a new chat, start from the beginning", async () => {
  saveDesktopChat(file, { id: A, title: "old", itemsJson: "[]" });
  say(chat(A), "a1");
  say(chat(B), "b1");
  expect([cursor(A), cursor(B)]).toEqual(["", ""]);
  boot();
  await episodes.recover();
  expect((await saved()).sort()).toEqual(["saved: a1", "saved: b1"]);
});

test("a chat closed and opened again keeps being remembered, and Undo takes back the last batch", async () => {
  say(chat(), "one");
  expect(rooms.evict(A)).toBe(true); // closed: its episode still comes
  await quiet();
  say(chat(), "two");
  await quiet();
  rooms.evict(A);
  say(chat(), "three");
  await quiet();
  expect(asked.map((a) => a.fresh)).toEqual([["one"], ["two"], ["three"]]);
  expect(onMemoryBatch).toHaveBeenCalledTimes(3);
  expect(await memory.undoBatch()).toBe(1);
  expect(await saved()).toEqual(["saved: one", "saved: two"]);
});

test("a crash before the commit, a failed call and a lost race each write nothing twice; an empty episode is over", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  model = () => new Promise(() => {}); // never answers
  say(chat(), "one");
  await quiet();
  expect(cursor()).toBe("");
  boot();
  model = async () => { throw new Error("down"); };
  await episodes.recover();
  expect(cursor()).toBe("");
  // Another core reviews the same episode while this one's model answers.
  model = async (fresh) => {
    sql.prepare("UPDATE desktop_chats SET remembered_through = 'one:reply' WHERE id = ?").run(A);
    return fresh;
  };
  await episodes.recover();
  expect(await saved()).toEqual([]);
  expect(memory.batch()).toBeUndefined();
  model = async () => [];
  say(chat(), "two");
  await quiet();
  expect(cursor()).toBe("two:reply");
  await episodes.recover();
  expect(asked.map((a) => a.fresh)).toEqual([["one"], ["one"], ["one"], ["two"]]);
});

test("words typed while an episode is reviewed put it off to the next quiet spell", async () => {
  let answer!: (texts: string[]) => void;
  model = () => new Promise((r) => { answer = r; });
  say(chat(), "I live in Seattle");
  await quiet();
  say(chat(), "forget that");
  chat().apply({ type: "forgot", step: "saved", id: "f", row: { id: "m", text: "lives in Seattle", createdAt: "" } });
  answer(["lives in Seattle"]);
  await quiet(0);
  expect(await saved()).toEqual([]);
  model = async () => [];
  await quiet();
  expect(asked.at(-1)).toEqual({ fresh: ["I live in Seattle"], known: ["lives in Seattle"] });
});

test("a trimmed cursor starts from what is left", async () => {
  say(chat(), "one");
  sql.prepare("UPDATE desktop_chats SET remembered_through = 'gone' WHERE id = ?").run(A);
  boot();
  await episodes.recover();
  expect(await saved()).toEqual(["saved: one"]);
  expect(cursor()).toBe("one:reply");
});

test("quiet means no one said anything on any device; words typed to an agent count", async () => {
  const room = chat();
  say(room, "one");
  room.subscribe({ mountId: M1 });
  room.subscribe({ mountId: M2 });
  await quiet(EPISODE_IDLE_MS - 1);
  say(room, "two"); // from the other device
  await quiet(EPISODE_IDLE_MS - 1);
  expect(asked).toEqual([]);
  await quiet(1);
  expect(asked.map((a) => a.fresh)).toEqual([["one", "two"]]);
  room.apply({ type: "live", step: "appendUserTargets", row: user("use pnpm", { source: "live", to: "claude" }) as Extract<ChatItem, { kind: "user" }> });
  await quiet();
  expect(asked.at(-1)?.fresh).toEqual(["use pnpm"]);
});

test("a quit reviews what waits, and a hung model holds it only so long", async () => {
  say(chat(), "one");
  rooms.closeAll();
  await episodes.quit();
  expect(await saved()).toEqual(["saved: one"]);

  boot();
  say(chat(), "two");
  model = () => new Promise(() => {});
  rooms.closeAll();
  const over = vi.fn();
  void episodes.quit().then(over);
  await quiet(QUIT_EPISODES_MS - 1);
  expect(over).not.toHaveBeenCalled();
  await quiet(1);
  expect(over).toHaveBeenCalled();
  expect(cursor()).toBe("one:reply"); // the next boot has it
});

test("off the record, deleted or switched off: nothing is written, then or later", async () => {
  say(rooms.create(A, { title: "psst", owner: "local" }), "secret");
  await quiet();
  expect(getDesktopChat(file, A)).toBeUndefined();
  model = async (fresh) => { deleteDesktopChat(file, B, true); return fresh; }; // goes off the record mid-review
  say(chat(B), "one");
  await quiet();
  expect(await saved()).toEqual([]);
  rooms.deleted(B);
  autoMemory = false;
  say(chat(C), "two");
  await quiet();
  autoMemory = true;
  boot();
  await episodes.recover();
  expect(asked.map((a) => a.fresh)).toEqual([["one"]]);
  expect(await saved()).toEqual([]);
});

test("a chat that goes off the record is never reviewed, even while its saved row can't be deleted (#1889)", async () => {
  let answer!: (texts: string[]) => void;
  model = () => new Promise((r) => { answer = r; });
  say(chat(A), "one");
  await quiet(); // the review of "one" is with the model
  say(chat(B), "two");
  for (const id of [A, B]) episodes.forget(id);
  answer(["one"]);
  await quiet();
  episodes.talked(A, true);
  await quiet();
  expect(asked.map((a) => a.fresh)).toEqual([["one"]]);
  expect(await saved()).toEqual([]);
});

test("a room's chat is remembered from its room only, not from its window too", async () => {
  let inRoom = true;
  const legacyMemory = { open: vi.fn(), release: vi.fn(), isIncognito: () => false, noteTurn: vi.fn(() => false), rememberOnClose: vi.fn(async () => []) };
  const sessions = createChatSessions({
    isChatClient: () => true, chat: async () => ({ reply: "ok" }), memory: legacyMemory, push: vi.fn(),
    threads: { release: vi.fn() }, delegateTasks: { cancelMount: vi.fn() }, liveTasks: { stopMount: vi.fn() },
    rooms: { inRoom: () => inRoom, release: vi.fn(), chat: (_k: string, req: unknown, run: (r: unknown) => unknown) => run(req) },
  } as unknown as Parameters<typeof createChatSessions>[0]);
  sessions.attach(1, M1);
  const turn = async (): Promise<void> => {
    await sessions.chat(1, M1, { history: [], message: "hi", source: "typed", turnId: "t1" });
    sessions.rememberOnClose(1, [{ role: "user", content: "hi", source: "typed" }], { mountId: M1 });
  };
  await turn();
  expect(legacyMemory.noteTurn).not.toHaveBeenCalled();
  expect(legacyMemory.rememberOnClose).not.toHaveBeenCalled();
  inRoom = false; // a request that named no chat
  await turn();
  expect(legacyMemory.noteTurn).toHaveBeenCalledOnce();
  expect(legacyMemory.rememberOnClose).toHaveBeenCalledOnce();
});
