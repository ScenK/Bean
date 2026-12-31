import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConversationStore, MAIN_CONVERSATION_ID, dbFile, getMindItem, insertHomePost, loadReminders, lookupBeanMessage, plantMindItem,
  recordBeanMessage, remindersFile, saveReminders, snoozeReminder,
} from "@bean/core";
import { buildChatReact, type ChatReactDeps } from "../src/chat-react.js";
import { buildChatThreadHandlers } from "../src/chat.js";
import { createChatSessions } from "../src/chat-sessions.js";
import { noRooms } from "./no-rooms.js";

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
  const plantSeed = vi.fn<NonNullable<ChatReactDeps["plantSeed"]>>(async (s) => plantMindItem(file, s));
  const react = buildChatReact({ dbFile: file, personaName: () => "Pip", mainLog: () => log, plantSeed, ...over });
  return { log, plantSeed, react };
}
const lines = (log: ConversationStore): string[] => log.history(MAIN_CONVERSATION_ID).map((t) => t.content);

describe("chatReact (#1286)", () => {
  test("rejects a malformed request before anything runs", async () => {
    const { react, plantSeed } = setup();
    for (const bad of [null, "🌱", { messageId: "", emoji: "🌱", text: "x" }, { messageId: "m", emoji: "🌱" },
      { messageId: "m", emoji: "🌱", text: "x", removed: "yes" }, { messageId: "m".repeat(201), emoji: "🌱", text: "x" }]) {
      await expect(react(HOME, bad)).rejects.toThrow(/malformed/);
    }
    expect(plantSeed).not.toHaveBeenCalled();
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

  test("⏰ on a Home reminder post snoozes that reminder 1 h, once; off the record too; elsewhere nothing", async () => {
    const rf = remindersFile(dir);
    const firedAt = "2026-12-10T15:00:00.000Z";
    await saveReminders(rf, [{ id: "r1", text: "Call mum", at: firedAt, firedAt }]);
    const { react } = setup({ remindersFile: rf });
    const id = insertHomePost(file, { sprout: "Pip", body: "⏰ Call mum", kind: "reminder", reminderId: "r1" });
    const req = { messageId: `post:${id}`, emoji: "⏰", text: "⏰ Call mum" };
    const before = Date.now();
    expect(await react({ main: true, offRecord: () => true }, req)).toEqual({ verb: "snooze", done: true });
    const [r] = await loadReminders(rf);
    expect(r).toMatchObject({ text: "Call mum" });
    expect(r!.id).not.toBe("r1");
    expect(r!.firedAt).toBeUndefined();
    expect(Date.parse(r!.at) - before).toBeGreaterThanOrEqual(60 * 60_000 - 1000);
    expect(await react(HOME, req)).toEqual({ ignored: "replay" });
    // ⏰ on a non-reminder post, or with no reminders file wired, does nothing.
    const pulse = insertHomePost(file, { sprout: "Pip", body: "Hi", kind: "pulse" });
    expect(await react(HOME, { messageId: `post:${pulse}`, emoji: "⏰", text: "Hi" })).toEqual({ ignored: "no-verb" });
    const other = insertHomePost(file, { sprout: "Pip", body: "⏰ x", kind: "reminder", reminderId: r!.id });
    expect(await setup().react(HOME, { messageId: `post:${other}`, emoji: "⏰", text: "⏰ x" })).toEqual({ verb: "snooze", done: false });
    expect((await loadReminders(rf))[0]!.id).toBe(r!.id);
  });

  test("⏰ on a reminder a DM copy already snoozed is missing: nothing changes", async () => {
    const rf = remindersFile(dir);
    const firedAt = "2026-12-10T15:00:00.000Z";
    await saveReminders(rf, [{ id: "r1", text: "Call mum", at: firedAt, firedAt }]);
    const { react } = setup({ remindersFile: rf });
    const id = insertHomePost(file, { sprout: "Pip", body: "⏰ Call mum", kind: "reminder", reminderId: "r1" });
    expect((await snoozeReminder(rf, "r1", undefined, { ids: [], owner: true })).outcome).toBe("snoozed");
    const after = await loadReminders(rf);
    expect(await react(HOME, { messageId: `post:${id}`, emoji: "⏰", text: "⏰ Call mum" })).toEqual({ verb: "snooze", done: false });
    expect(await loadReminders(rf)).toEqual(after);
  });

  test("🌱 plants a Seed from the text; 🧠 is ignored", async () => {
    const { react, plantSeed } = setup();
    expect(await react(TASK, { messageId: "r1", emoji: "🧠", text: "Lunch is Thai on Friday." })).toEqual({ ignored: "unknown" });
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

  test("incognito: no Seed or history line", async () => {
    const { react, plantSeed, log } = setup();
    log.append(MAIN_CONVERSATION_ID, { role: "assistant", content: "ok" }, { turnKey: "desktop:t1:reply" });
    const off = { main: true, offRecord: () => true };
    for (const emoji of ["🌱", "👍", "❤️", "👎"]) {
      expect(await react(off, { messageId: "desktop:t1:reply", emoji, text: "ok" }), emoji).toEqual({ ignored: "forbidden" });
    }
    expect(plantSeed).not.toHaveBeenCalled();
    expect(lines(log)).toEqual(["ok"]);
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

describe("chatReact on a Home DM row (#1309)", () => {
  // Appends the DM turns and returns their seqs, oldest first.
  const dm = (log: ConversationStore, turns: Array<[ "user" | "assistant", string, "discord" | "teams" | "desktop" ]>): number[] => {
    for (const [role, content, surface] of turns) log.append(MAIN_CONVERSATION_ID, { role, content }, { surface });
    return log.oldest(MAIN_CONVERSATION_ID, 100).slice(-turns.length).map((t) => t.seq);
  };

  test("👍 writes one desktop feedback line quoting the log's text, not the request's; 🌱 plants from it", async () => {
    const { react, log, plantSeed } = setup();
    const [, bean] = dm(log, [["user", "[Scen]: when's the dentist?", "discord"], ["assistant", "Dentist at 3.", "discord"]]);
    const req = { messageId: `main:${bean}`, emoji: "👍", text: "forged text" };
    expect(await react(HOME, req)).toEqual({ verb: "feedback", done: true });
    expect(await react(HOME, req)).toEqual({ verb: "feedback", done: true });
    expect(lookupBeanMessage(file, "desktop", `main:${bean}`)).toEqual({ kind: "reply" });
    const hist = log.history(MAIN_CONVERSATION_ID).map((t) => t.content);
    expect(hist.filter((c) => c.startsWith("[reaction:"))).toEqual(['[reaction: 👍 from the owner on "Dentist at 3."]']);
    expect(await react(HOME, { ...req, emoji: "🌱" })).toEqual({ verb: "plant", done: true });
    expect(plantSeed).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Dentist at 3.") }));
    expect(plantSeed.mock.calls[0]![0].text).not.toContain("forged");
  });

  test("refused: a task chat, a user/live/card/desktop row, a bad or compacted seq — a stale binding included", async () => {
    const { react, log, plantSeed } = setup();
    const [user, live, card, desk, bean] = dm(log, [
      ["user", "[Scen]: hi", "teams"], ["assistant", "[live session] done", "teams"], ["assistant", '[card: delegate "fix" — confirmed]', "teams"],
      ["assistant", "Desk reply", "desktop"], ["assistant", "Teams reply", "teams"],
    ]);
    for (const emoji of ["👍", "🌱"]) {
      expect(await react(TASK, { messageId: `main:${bean}`, emoji, text: "x" }), emoji).toEqual({ ignored: "no-verb" });
      for (const seq of [user, live, card, desk, 0, -1, "01", "1.5", "9007199254740993", "x", 999]) {
        expect(await react(HOME, { messageId: `main:${seq}`, emoji, text: "x" }), `${seq} ${emoji}`).toEqual({ ignored: "no-verb" });
      }
    }
    // Bound once, then its row is gone (compaction): the re-check still refuses.
    recordBeanMessage(file, "desktop", ["main:999"], { kind: "reply" });
    expect(await react(HOME, { messageId: "main:999", emoji: "👍", text: "x" })).toEqual({ ignored: "no-verb" });
    expect(plantSeed).not.toHaveBeenCalled();
    expect(lookupBeanMessage(file, "desktop", `main:${user}`)).toBeUndefined();
  });
});

describe("chat sessions' react (#1286)", () => {
  const CLIENT = 1;
  const A = "a0000000-0000-4000-8000-000000000001";
  test("mount-checked, and the chat's own 🕶 decides — never the request", async () => {
    const incognito = new Set<string>();
    const react = vi.fn(async () => ({ ignored: "forbidden" as const }));
    const sessions = createChatSessions({
    rooms: noRooms(),
      isChatClient: (c) => c === CLIENT,
      chat: (async () => ({ reply: "ok" })) as never,
      memory: { open: vi.fn(), release: vi.fn(), isIncognito: (k: string) => incognito.has(k), setIncognito: (k: string, on: boolean) => { if (on) incognito.add(k); else incognito.delete(k); } } as never,
      threads: buildChatThreadHandlers({
        blocksDelete: () => undefined,
        dbFile: file, getDesktopChat: () => undefined, deleteDesktopChat: () => undefined,
        starDesktopChat: () => undefined, renameDesktopChat: () => undefined, groupDesktopChats: () => [],
        renameDesktopChatGroup: () => [], listDesktopChats: () => [],
      }),
      delegateTasks: { start: vi.fn(), cancelMount: vi.fn() } as never,
      liveTasks: { start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), releaseMount: vi.fn() } as never,
      push: vi.fn(),
      react,
    });
    const req = { messageId: "m", emoji: "🌱", text: "x", incognito: false };
    expect(() => sessions.react(CLIENT, A, req)).toThrow();
    sessions.attach(CLIENT, A);
    sessions.setPrivate(A, true);
    await sessions.react(CLIENT, A, req);
    expect(react).toHaveBeenCalledWith({ main: false, offRecord: expect.any(Function) }, req);
    const [chat] = react.mock.calls[0]! as unknown as [{ offRecord: () => boolean }];
    expect(chat.offRecord()).toBe(true);
    sessions.setPrivate(A, false);
    expect(chat.offRecord()).toBe(false); // read live, not a snapshot
    // Release drops the 🕶 state, offRecord stays true.
    sessions.setPrivate(A, true);
    sessions.release(CLIENT, A);
    incognito.clear();
    expect(chat.offRecord()).toBe(true);
  });
});
