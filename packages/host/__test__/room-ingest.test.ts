import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  adoptBinding, claimSchedulerLease, ConversationCatalog, ConversationStore, countPendingHomePosts, deleteDesktopChat, getBinding, getDesktopChat, groupDesktopChats,
  HOME_THREAD_ID, homeMainCursor, insertHomePost, listDesktopChats, mainCutover, MAIN_CONVERSATION_ID, MAIN_CUTOVER_KEY, markHomeSeen, ownsSchedulerLease, renameDesktopChat,
  renameDesktopChatGroup, saveDesktopChat, speakerLine, starDesktopChat, unseenHomePosts, type ChatItem, type SproutOutcome,
} from "@bean/core";
import { buildChatThreadHandlers } from "../src/chat.js";
import { ChatRoomStore } from "../src/chat-rooms.js";
import type { RoomPush } from "../src/contract.js";
import { createRoomIngest, type RoomIngest } from "../src/room-ingest.js";

const DESK = "d0000000-0000-4000-8000-000000000001";
const CONV = "discord:thread:1";
const M1 = "c0000000-0000-4000-8000-000000000001";
const M2 = "c0000000-0000-4000-8000-000000000002";

let file: string;
let store: ConversationStore;
let rooms: ChatRoomStore;
let ingest: RoomIngest;
let owner: { ownerId: string; ownerName: string };
let outcomes: SproutOutcome[] = [];
const pushed: { mountId: string; m: RoomPush }[] = [];

const sql = (q: string): void => { const db = new DatabaseSync(file); db.exec(q); db.close(); };
const items = (id: string): ChatItem[] => JSON.parse(getDesktopChat(file, id)?.itemsJson ?? "[]") as ChatItem[];
const texts = (id: string): string[] => items(id).map((it) => ("text" in it ? it.text : it.kind));
const owns = (text: string): string => speakerLine("Scen", text);
const cutover = (): void => sql(`INSERT INTO memory_meta (key, value) VALUES ('${MAIN_CUTOVER_KEY}', '2026-12-01T00:00:00.000Z')`);
const post = (body: string, kind: "sprout" | "pulse" | "reminder" = "sprout"): string => insertHomePost(file, { sprout: "nightly", body, kind });
const makeRooms = (): void => {
  rooms = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", push: (mountId, m) => { pushed.push({ mountId, m }); return true; }, opened: (r) => ingest.opened(r), saved: (r) => ingest.changed(r) });
  const threads = buildChatThreadHandlers({
    blocksDelete: () => undefined,
    dbFile: file, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats, renameDesktopChatGroup, listDesktopChats,
    discordOwner: () => owner, mainLog: () => (mainCutover(file) ? store : undefined),
  });
  ingest = createRoomIngest({ rooms, dbFile: file, threads, beanName: () => "Bean", outcomes: () => outcomes });
};

beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), "bean-ingest-")), "bean.db");
  ownsSchedulerLease(file, "me"); // makes the tables
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
  store = new ConversationStore(file);
  owner = { ownerId: "u1", ownerName: "Scen" };
  pushed.length = 0;
  outcomes = [];
  makeRooms();
});
afterEach(() => { rooms.closeAll(); vi.restoreAllMocks(); });

describe("Home", () => {
  test("posts, check-ins and owner DMs go into the saved Home with nobody viewing it, once", () => {
    cutover();
    const ids = [post("digest"), post("how did it go?", "pulse")];
    store.append(MAIN_CONVERSATION_ID, { role: "user", content: owns("from my phone") }, { surface: "discord" });
    store.append(MAIN_CONVERSATION_ID, { role: "assistant", content: "got it" }, { surface: "discord" });
    ingest.home();
    expect(texts(HOME_THREAD_ID)).toEqual(["digest", "how did it go?", expect.stringContaining("Bean remembers them"), "from my phone", "got it"]);
    expect(countPendingHomePosts(file)).toBe(0);
    expect(unseenHomePosts(file)).toEqual(ids);
    // The posts are on the model's log too, and Home isn't kept open for it.
    expect(store.history(MAIN_CONVERSATION_ID).map((t) => t.content).join("\n")).toContain("digest");
    expect(rooms.peek(HOME_THREAD_ID)).toBeUndefined();
    const before = getDesktopChat(file, HOME_THREAD_ID);
    ingest.home(); // the log moved past the cursor by the posts' own turns: nothing to show
    ingest.home();
    makeRooms(); // a restarted core
    ingest.home();
    expect(getDesktopChat(file, HOME_THREAD_ID)).toEqual(before);
    store.append(MAIN_CONVERSATION_ID, { role: "user", content: owns("one more") }, { surface: "teams" });
    ingest.home();
    expect(texts(HOME_THREAD_ID).slice(-2)).toEqual(["got it", "one more"]);
  });

  test("before the cutover only the posts go in", () => {
    store.append(MAIN_CONVERSATION_ID, { role: "user", content: owns("dark") }, { surface: "discord" });
    post("digest");
    ingest.home();
    expect(texts(HOME_THREAD_ID)).toEqual(["digest"]);
    expect(homeMainCursor(file)).toBe(0);
  });

  test("a transaction that rolls back loses and doubles nothing, in the database or the open room", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    cutover();
    rooms.subscribe(HOME_THREAD_ID, { mountId: M1 });
    post("first");
    store.append(MAIN_CONVERSATION_ID, { role: "user", content: owns("from my phone") }, { surface: "discord" });
    const room = rooms.peek(HOME_THREAD_ID)!;
    // Fails at the last write, after the chat row, the drain and the log.
    sql("CREATE TRIGGER boom BEFORE INSERT ON memory_meta WHEN NEW.key = 'mainConversationHomeCursor' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    ingest.home();
    ingest.home();
    expect(getDesktopChat(file, HOME_THREAD_ID)).toBeUndefined();
    expect([countPendingHomePosts(file), unseenHomePosts(file), store.history(MAIN_CONVERSATION_ID)]).toMatchObject([1, [], [{ content: owns("from my phone") }]]);
    expect([room.state.items, room.dirty, room.rev]).toEqual([[], false, 0]);
    expect(pushed).toEqual([]);
    sql("DROP TRIGGER boom");
    ingest.home();
    expect(texts(HOME_THREAD_ID)).toEqual(["first", expect.stringContaining("Bean remembers them"), "from my phone"]);
    expect(room.state.items).toHaveLength(3);
    expect([countPendingHomePosts(file), room.meta.saveError]).toEqual([0, undefined]);
  });

  test("another process's data dir: the posts stay for it", () => {
    sql("UPDATE leases SET holder = 'other'");
    post("digest");
    ingest.home();
    expect([countPendingHomePosts(file), getDesktopChat(file, HOME_THREAD_ID)]).toEqual([1, undefined]);
  });

  test("more than a saved Home can hold: what doesn't fit waits until the rest is seen, and none is lost", () => {
    const ids = Array.from({ length: 50 }, (_, i) => post(`${i} ${"字".repeat(19_990)}`));
    const inHome = (): string[] => items(HOME_THREAD_ID).flatMap((it) => (it.kind === "post" ? [it.postId] : []));
    const read: string[] = [];
    for (let round = 0; read.length < 50 && round < 5; round++) {
      ingest.home();
      ingest.home(); // the next poll changes nothing while they are unread
      const unseen = unseenHomePosts(file);
      expect(unseen.length).toBeGreaterThan(0);
      expect(inHome()).toEqual(expect.arrayContaining(unseen));
      expect(read.length + unseen.length + countPendingHomePosts(file)).toBe(50);
      read.push(...unseen);
      markHomeSeen(file, unseen.at(-1)!);
    }
    expect(read).toEqual(ids);
  });

  test("a post that newer messages pushed out of Home leaves the badge", () => {
    cutover();
    post("old");
    ingest.home();
    for (let i = 0; i < 510; i++) {
      store.append(MAIN_CONVERSATION_ID, { role: "user", content: owns(`m${i}`) }, { surface: "discord" });
      if (i % 150 === 149) ingest.home();
    }
    ingest.home();
    expect(texts(HOME_THREAD_ID)).not.toContain("old");
    expect(unseenHomePosts(file)).toEqual([]);
  });

  test("seen up to a post clears it and the older ones; an id not on the list changes nothing", () => {
    const [a, b, c] = [post("a"), post("b"), post("c")];
    ingest.home();
    markHomeSeen(file, b);
    expect(unseenHomePosts(file)).toEqual([c]);
    markHomeSeen(file, a); // an older device, late
    markHomeSeen(file, "nope");
    expect(unseenHomePosts(file)).toEqual([c]);
    markHomeSeen(file, c);
    expect(unseenHomePosts(file)).toEqual([]);
  });
});

describe("a linked chat", () => {
  const link = () => {
    new ConversationCatalog(file, "discord").upsert({ conversationId: CONV, place: { kind: "thread", title: "Fix CI", scopeId: "discord:1" }, ownerId: "u1" });
    new ConversationCatalog(file, "discord").setLiveSession(CONV, "claude", "0e7c1c1e-1111-4222-8333-444455556666");
    return adoptBinding(file, "discord", CONV, "u1", DESK)!;
  };
  const say = (content: string): void => void store.append(CONV, { role: "user", content: owns(content) }, { surface: "discord" });
  const rowsPushed = (mountId: string): number =>
    pushed.filter((p) => p.mountId === mountId && JSON.stringify(p.m).includes('"kind":"dm"')).length;

  test("its thread's messages are added once, with two windows on it, and the cursor goes with them", () => {
    const b = link();
    for (const mountId of [M1, M2]) rooms.subscribe(DESK, { mountId });
    say("red again");
    ingest.saved(CONV);
    ingest.saved(CONV);
    ingest.relink();
    expect(items(DESK)).toMatchObject([{ kind: "dm", text: "red again", gen: b.generation }]);
    expect(items(DESK)).toHaveLength(1);
    expect([rowsPushed(M1), rowsPushed(M2)]).toEqual([1, 1]);
    expect(getBinding(file, DESK)!.cursor).toBeGreaterThan(0);
    expect(rooms.peek(DESK)!.meta.binding).toMatchObject({ conversationId: CONV, generation: b.generation });
  });

  test("a chat opened later catches up under one row, page after page", () => {
    link();
    for (let i = 0; i < 250; i++) say(`m${i}`);
    ingest.saved(CONV); // not open: nothing yet
    expect(items(DESK)).toEqual([]);
    const { state } = rooms.open(DESK)!;
    expect(state.items).toHaveLength(251);
    expect(state.items[0]).toMatchObject({ kind: "status", text: "While you were away · 250" });
    makeRooms();
    expect(rooms.open(DESK)!.state.items).toHaveLength(251);
  });

  test("a /new puts the thread's context in and removes the link together, once", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    link();
    for (const mountId of [M1, M2]) rooms.subscribe(DESK, { mountId });
    say("red again");
    ingest.saved(CONV);
    store.clear(CONV);
    sql("CREATE TRIGGER boom BEFORE DELETE ON conversation_bindings BEGIN SELECT RAISE(ABORT, 'boom'); END");
    ingest.relink();
    expect([items(DESK).length, rooms.peek(DESK)!.state.items.length, getBinding(file, DESK)?.ended]).toEqual([1, 1, "reset"]);
    sql("DROP TRIGGER boom");
    ingest.relink();
    ingest.relink();
    expect(items(DESK).map((it) => it.kind)).toEqual(["dm", "summary", "status"]);
    expect(texts(DESK)[1]).toContain("red again");
    expect(getBinding(file, DESK)).toBeUndefined();
    expect(rooms.peek(DESK)!.meta.binding).toBeUndefined();
    say("a fresh start"); // the thread goes on without this chat
    ingest.saved(CONV);
    expect(items(DESK)).toHaveLength(3);
  });

  test("a link that changed since the read takes nothing; another owner's thread is never read", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    link();
    const room = rooms.open(DESK)!;
    say("red again");
    const commit = room.commit.bind(room);
    vi.spyOn(room, "commit").mockImplementationOnce((actions, also) => {
      sql("UPDATE conversation_bindings SET generation = 'newer'");
      return commit(actions, also);
    });
    ingest.saved(CONV);
    expect([room.state.items, items(DESK)]).toEqual([[], []]);
    ingest.saved(CONV); // under the new one
    expect(items(DESK)).toMatchObject([{ text: "red again", gen: "newer" }]);
    owner = { ownerId: "u2", ownerName: "Mia" };
    say("not for them");
    ingest.saved(CONV);
    expect(items(DESK)).toHaveLength(1);
    expect(room.meta.binding).toMatchObject({ delivery: { state: "owner-changed" } });
  });
});

// #1891: with no shell saving chats, what a chat gains outside a Bean turn reaches its log from here.
describe("a chat's own log", () => {
  const settled = (): Promise<void> => new Promise((r) => setImmediate(r));
  const logged = (): string[] => store.history(MAIN_CONVERSATION_ID).map((t) => t.content);
  const note: ChatItem = { kind: "note", id: "n1", state: "pending", note: { title: "Plan", body: "b" } } as never;

  test("a card's outcome goes on it once, however often the chat is saved", async () => {
    cutover();
    const room = rooms.open(HOME_THREAD_ID)!;
    room.apply({ type: "card", step: "propose", cards: [note] });
    room.apply({ type: "card", step: "claim", id: "n1" });
    room.apply({ type: "card", step: "settle", id: "n1", outcome: { kind: "note", state: "saved" } });
    await settled();
    const once = logged();
    expect(once.filter((t) => t.includes("saved"))).toHaveLength(1);
    room.apply({ type: "appendSystem", row: { kind: "status", id: "s1", text: "hm" } });
    await settled();
    makeRooms(); // a restarted core tells it all again: the keys keep it once
    rooms.open(HOME_THREAD_ID)!.apply({ type: "appendSystem", row: { kind: "status", id: "s2", text: "hm" } });
    await settled();
    expect(logged()).toEqual(once);
  });

  test("a chat from before rooms: what it holds already is never logged again", async () => {
    cutover();
    saveDesktopChat(file, { id: HOME_THREAD_ID, title: "Home", itemsJson: JSON.stringify([note]) });
    rooms.open(HOME_THREAD_ID)!.apply({ type: "appendSystem", row: { kind: "status", id: "s1", text: "hm" } });
    await settled();
    expect(logged()).toEqual([]);
  });

  test("a run that ended while its chat was closed is told as the chat opens", () => {
    const card = { kind: "sprout", id: "c1", plan: { routine: "digest" }, state: "running", jobId: "j1" };
    saveDesktopChat(file, { id: DESK, title: "x", itemsJson: JSON.stringify([card]) });
    outcomes = [{ jobId: "j1", status: "ok", text: "digest finished" }];
    expect(rooms.open(DESK)!.state.items[0]).toMatchObject({ kind: "sprout", state: "done" });
  });
});
