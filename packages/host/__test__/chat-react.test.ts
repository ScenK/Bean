import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConversationStore, MAIN_CONVERSATION_ID, OWNER_SUBJECT, dbFile, getMindItem, insertHomePost, lookupBeanMessage, plantMindItem, recordBeanMessage,
} from "@bean/core";
import { buildChatReact, type ChatReactDeps } from "../src/chat-react.js";
import { buildChatThreadHandlers } from "../src/chat.js";
import { createChatSessions } from "../src/chat-sessions.js";
import { buildMemoryHandlers } from "../src/memory.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bean-chat-react-"));
  file = dbFile(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOME = { main: true, offRecord: () => false };
const TASK = { main: false, offRecord: () => false };

function setup(over: Partial<ChatReactDeps> = {}) {
  const log = new ConversationStore(file);
  const remember = vi.fn<NonNullable<ChatReactDeps["remember"]>>(async () => "saved");
  const plantSeed = vi.fn<NonNullable<ChatReactDeps["plantSeed"]>>(async (s) => plantMindItem(file, s));
  const react = buildChatReact({ dbFile: file, personaName: () => "Pip", mainLog: () => log, remember, plantSeed, ...over });
  return { log, remember, plantSeed, react };
}
const lines = (log: ConversationStore): string[] => log.history(MAIN_CONVERSATION_ID).map((t) => t.content);

describe("chatReact (#1286)", () => {
  test("rejects a malformed request before anything runs", async () => {
    const { react, remember } = setup();
    for (const bad of [null, "🧠", { messageId: "", emoji: "🧠", text: "x" }, { messageId: "m", emoji: "🧠" },
      { messageId: "m", emoji: "🧠", text: "x", removed: "yes" }, { messageId: "m".repeat(201), emoji: "🧠", text: "x" }]) {
      await expect(react(HOME, bad)).rejects.toThrow(/malformed/);
    }
    expect(remember).not.toHaveBeenCalled();
  });

  test("👍 on Bean's Home reply: bound from the main log, one framed line, a replay adds none; toggling off does nothing", async () => {
    const { react, log } = setup();
    log.append(MAIN_CONVERSATION_ID, { role: "assistant", content: "Dentist at 3." }, { turnKey: "desktop:t1:reply" });
    const req = { messageId: "desktop:t1:reply", emoji: "👍", text: "Dentist at 3." };
    expect(await react(HOME, req)).toEqual({ verb: "feedback", done: true });
    expect(await react(HOME, req)).toEqual({ verb: "feedback", done: true });
    expect(lookupBeanMessage(file, "desktop", "desktop:t1:reply")).toEqual({ kind: "reply" });
    expect(lines(log)).toEqual(["Dentist at 3.", '[reaction: 👍 from the owner on "Dentist at 3."]']);
    expect(await react(HOME, { ...req, removed: true })).toEqual({ ignored: "removed" });
    expect(lines(log)).toHaveLength(2);
  });

  test("👍 on a message the log doesn't hold as Bean's (a user turn, an unknown id) does nothing", async () => {
    const { react, log } = setup();
    log.append(MAIN_CONVERSATION_ID, { role: "user", content: "hi" }, { turnKey: "desktop:t1" });
    expect(await react(HOME, { messageId: "desktop:t1", emoji: "👍", text: "hi" })).toEqual({ ignored: "no-verb" });
    expect(await react(HOME, { messageId: "desktop:nope:reply", emoji: "❤️", text: "x" })).toEqual({ ignored: "no-verb" });
    expect(lookupBeanMessage(file, "desktop", "desktop:t1")).toBeUndefined();
  });

  test("✅ on a single-Seed Home post crosses that Seed off at the shown version, once", async () => {
    const { react } = setup();
    const out = plantMindItem(file, { topicKey: "dentist", text: "Dentist follow-up" });
    const seed = "added" in out ? out.added : undefined;
    const id = insertHomePost(file, { sprout: "Pip", body: "Dentist?", kind: "pulse", seed: { seedId: seed!.id, seedVersion: seed!.version } });
    const req = { messageId: `post:${id}`, emoji: "✅", text: "Dentist?" };
    expect(await react(HOME, req)).toEqual({ verb: "resolve", done: true });
    expect(getMindItem(file, seed!.id)?.status).toBe("done");
    expect(await react(HOME, req)).toEqual({ ignored: "replay" });
  });

  test("✅ on a multi-Seed or sprout post, or one whose Seed changed since, does nothing", async () => {
    const { react } = setup();
    const out = plantMindItem(file, { topicKey: "dentist", text: "Dentist follow-up" });
    const seed = "added" in out ? out.added : undefined;
    const stale = insertHomePost(file, { sprout: "Pip", body: "a", kind: "pulse", seed: { seedId: seed!.id, seedVersion: seed!.version + 1 } });
    const none = insertHomePost(file, { sprout: "Pip", body: "b", kind: "pulse" });
    const sprout = insertHomePost(file, { sprout: "Digest", body: "c" });
    expect(lookupBeanMessage(file, "desktop", `post:${sprout}`)).toEqual({ kind: "sprout" });
    expect(await react(HOME, { messageId: `post:${stale}`, emoji: "✅", text: "a" })).toEqual({ verb: "resolve", done: false });
    expect(await react(HOME, { messageId: `post:${none}`, emoji: "✅", text: "b" })).toEqual({ ignored: "no-verb" });
    expect(await react(HOME, { messageId: `post:${sprout}`, emoji: "✅", text: "c" })).toEqual({ ignored: "no-verb" });
    expect(getMindItem(file, seed!.id)?.status).toBe("active");
  });

  test("🧠 saves privately to the owner; 🌱 plants a Seed from the text", async () => {
    const { react, remember, plantSeed } = setup();
    expect(await react(TASK, { messageId: "r1", emoji: "🧠", text: "Lunch is Thai on Friday." })).toEqual({ verb: "remember", done: true });
    expect(remember).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "desktop", text: "Lunch is Thai on Friday.", author: { name: "Pip" },
      subject: { id: OWNER_SUBJECT, dedupe: [OWNER_SUBJECT, OWNER_SUBJECT] },
    }));
    expect(remember.mock.calls[0]![0].scopeId).toBeUndefined();
    expect(await react(HOME, { messageId: "post:p1", emoji: "🌱", text: "Renew the passport" })).toEqual({ verb: "plant", done: true });
    expect(plantSeed).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Renew the passport") }));
  });

  test("a task chat has no history on the core: 👍/✅ there do nothing", async () => {
    const { react, log } = setup();
    const id = insertHomePost(file, { sprout: "Pip", body: "x", kind: "pulse" });
    expect(await react(TASK, { messageId: `post:${id}`, emoji: "👍", text: "x" })).toEqual({ ignored: "no-verb" });
    expect(await react(TASK, { messageId: `post:${id}`, emoji: "✅", text: "x" })).toEqual({ ignored: "no-verb" });
    expect(lines(log)).toEqual([]);
  });

  test("incognito: no memory, Seed or history line", async () => {
    const { react, remember, plantSeed, log } = setup();
    log.append(MAIN_CONVERSATION_ID, { role: "assistant", content: "ok" }, { turnKey: "desktop:t1:reply" });
    const off = { main: true, offRecord: () => true };
    for (const emoji of ["🧠", "🌱", "👍", "❤️", "👎"]) {
      expect(await react(off, { messageId: "desktop:t1:reply", emoji, text: "ok" }), emoji).toEqual({ ignored: "forbidden" });
    }
    expect(remember).not.toHaveBeenCalled();
    expect(plantSeed).not.toHaveBeenCalled();
    expect(lines(log)).toEqual(["ok"]);
  });

  test("🧠 hands the chat's live 🕶 to the save, so turning it on mid-extraction wins", async () => {
    const { react, remember } = setup();
    let off = false;
    await react({ main: false, offRecord: () => off }, { messageId: "r1", emoji: "🧠", text: "x" });
    const offRecord = remember.mock.calls[0]![0].offRecord!;
    expect(offRecord()).toBe(false);
    off = true;
    expect(offRecord()).toBe(true);
  });

  test("a Home reply bound as it was logged keeps 👍 working after compaction folds the turn away", async () => {
    const { react } = setup();
    recordBeanMessage(file, "desktop", ["desktop:old:reply"], { kind: "reply" });
    expect(await react(HOME, { messageId: "desktop:old:reply", emoji: "👍", text: "Old reply." })).toEqual({ verb: "feedback", done: true });
  });

  test("before the main-log cutover Home behaves like a task chat", async () => {
    const { react } = setup({ mainLog: () => undefined });
    expect(await react(HOME, { messageId: "desktop:t1:reply", emoji: "👍", text: "x" })).toEqual({ ignored: "no-verb" });
  });
});

describe("chat sessions' react (#1286)", () => {
  const CLIENT = 1;
  const A = "a0000000-0000-4000-8000-000000000001";
  test("mount-checked, and the chat's own 🕶 decides — never the request", async () => {
    const incognito = new Set<string>();
    const react = vi.fn(async () => ({ ignored: "forbidden" as const }));
    const sessions = createChatSessions({
      isChatClient: (c) => c === CLIENT,
      chat: (async () => ({ reply: "ok" })) as never,
      memory: { release: vi.fn(), isIncognito: (k: string) => incognito.has(k), setIncognito: (k: string, on: boolean) => { if (on) incognito.add(k); else incognito.delete(k); } } as never,
      threads: buildChatThreadHandlers({
        dbFile: file, saveDesktopChat: () => ({ title: "t", updatedAt: "" }), getDesktopChat: () => undefined, deleteDesktopChat: () => undefined,
        starDesktopChat: () => undefined, renameDesktopChat: () => undefined, groupDesktopChats: () => [],
        renameDesktopChatGroup: () => [], listDesktopChats: () => [],
      }),
      delegateTasks: { start: vi.fn(), cancelMount: vi.fn() } as never,
      liveTasks: { start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), stopMount: vi.fn() } as never,
      push: vi.fn(),
      react,
    });
    const req = { messageId: "m", emoji: "🧠", text: "x", incognito: false };
    expect(() => sessions.react(CLIENT, A, req)).toThrow();
    sessions.attach(CLIENT, A);
    sessions.incognito(CLIENT, A, true);
    await sessions.react(CLIENT, A, req);
    expect(react).toHaveBeenCalledWith({ main: false, offRecord: expect.any(Function) }, req);
    const [chat] = react.mock.calls[0]! as unknown as [{ offRecord: () => boolean }];
    expect(chat.offRecord()).toBe(true);
    sessions.incognito(CLIENT, A, false);
    expect(chat.offRecord()).toBe(false); // read live, not a snapshot
    // 🕶 on, then the chat closes while 🧠 is still extracting: release drops the 🕶 state, the save stays off.
    sessions.incognito(CLIENT, A, true);
    sessions.release(CLIENT, A);
    incognito.clear();
    expect(chat.offRecord()).toBe(true);
  });
});

describe("🧠 when the chat closes mid-extraction (#1286)", () => {
  const CLIENT = 1;
  const A = "a0000000-0000-4000-8000-000000000002";
  test("🕶 on, then release while the save awaits the model: the insert-time check reads off the record", async () => {
    const incognito = new Set<string>();
    let finish!: () => void;
    const extracted = new Promise<void>((r) => { finish = r; });
    const saved: string[] = [];
    // Stands in for AmbientCapture.remember: the model call, then the off-record re-check before the insert.
    const remember: NonNullable<ChatReactDeps["remember"]> = async (m) => {
      await extracted;
      if (m.offRecord?.()) return "off";
      saved.push(m.text);
      return "saved";
    };
    const sessions = createChatSessions({
      isChatClient: (c) => c === CLIENT,
      chat: (async () => ({ reply: "ok" })) as never,
      // Like the real memory handlers: release drops the chat's 🕶 state.
      memory: { release: (k: string) => { incognito.delete(k); }, isIncognito: (k: string) => incognito.has(k),
        setIncognito: (k: string, on: boolean) => { if (on) incognito.add(k); else incognito.delete(k); } } as never,
      threads: buildChatThreadHandlers({
        dbFile: file, saveDesktopChat: () => ({ title: "t", updatedAt: "" }), getDesktopChat: () => undefined, deleteDesktopChat: () => undefined,
        starDesktopChat: () => undefined, renameDesktopChat: () => undefined, groupDesktopChats: () => [],
        renameDesktopChatGroup: () => [], listDesktopChats: () => [],
      }),
      delegateTasks: { start: vi.fn(), cancelMount: vi.fn() } as never,
      liveTasks: { start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), stopMount: vi.fn() } as never,
      push: vi.fn(),
      react: buildChatReact({ dbFile: file, personaName: () => "Pip", mainLog: () => undefined, remember }),
    });
    sessions.attach(CLIENT, A);
    const pending = sessions.react(CLIENT, A, { messageId: "r1", emoji: "🧠", text: "secret" });
    sessions.incognito(CLIENT, A, true);
    sessions.release(CLIENT, A);
    expect(incognito.size).toBe(0); // the 🕶 state is gone with the chat
    finish();
    expect(await pending).toEqual({ verb: "remember", done: false });
    expect(saved).toEqual([]);
  });
});

describe("🧠 across the close handoff (#1286)", () => {
  const CLIENT = 1;
  const A = "a0000000-0000-4000-8000-000000000003";
  test("🕶 on, then the close catch-up (before chatRelease) while the save awaits the model: nothing saved", async () => {
    let finish!: () => void;
    const extracted = new Promise<void>((r) => { finish = r; });
    const saved: string[] = [];
    const remember: NonNullable<ChatReactDeps["remember"]> = async (m) => {
      await extracted;
      if (m.offRecord?.()) return "off";
      saved.push(m.text);
      return "saved";
    };
    // The real memory handlers: their close catch-up drops the chat's 🕶 state while its mount is still attached.
    const memory = buildMemoryHandlers({ autoMemory: () => false, dbFile: file } as unknown as Parameters<typeof buildMemoryHandlers>[0]);
    const sessions = createChatSessions({
      isChatClient: (c) => c === CLIENT,
      chat: (async () => ({ reply: "ok" })) as never,
      memory,
      threads: buildChatThreadHandlers({
        dbFile: file, saveDesktopChat: () => ({ title: "t", updatedAt: "" }), getDesktopChat: () => undefined, deleteDesktopChat: () => undefined,
        starDesktopChat: () => undefined, renameDesktopChat: () => undefined, groupDesktopChats: () => [],
        renameDesktopChatGroup: () => [], listDesktopChats: () => [],
      }),
      delegateTasks: { start: vi.fn(), cancelMount: vi.fn() } as never,
      liveTasks: { start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), stopMount: vi.fn() } as never,
      push: vi.fn(),
      react: buildChatReact({ dbFile: file, personaName: () => "Pip", mainLog: () => undefined, remember }),
    });
    sessions.attach(CLIENT, A);
    const pending = sessions.react(CLIENT, A, { messageId: "r1", emoji: "🧠", text: "secret" });
    sessions.incognito(CLIENT, A, true);
    sessions.rememberOnClose(CLIENT, [], { incognito: true, rejected: [], mountId: A });
    expect(sessions.holder(A)).toBe(CLIENT); // not released yet
    finish();
    expect(await pending).toEqual({ verb: "remember", done: false });
    expect(saved).toEqual([]);
  });
});
