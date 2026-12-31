import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ConversationStore, deleteDesktopChat, getDesktopChat, groupDesktopChats, HOME_THREAD_ID, listDesktopChats, MAIN_CONVERSATION_ID,
  renameDesktopChat, renameDesktopChatGroup, saveDesktopChat, starDesktopChat, withImageLinks, type ChatTurn, type ConverseDeps, type TaskAnchor,
} from "@bean/core";
import { buildChatThreadHandlers, HOME_TARGET } from "../src/chat.js";
import { createChatSessions } from "../src/chat-sessions.js";
import { REMOTE_OPS } from "../src/remote.js";
import { buildGatherContext, MAX_GATHERS } from "../src/task-context.js";
import { noRooms } from "./no-rooms.js";

const CLIENT = 1;
const HOME = "11111111-1111-4111-8111-111111111111";
const TASK = "22222222-2222-4222-8222-222222222222";
const anchor: TaskAnchor = { from: "bean", text: "Plan the trip" };

function setup(cutover: boolean) {
  const dbFile = join(mkdtempSync(join(tmpdir(), "bean-gather-")), "bean.db");
  const store = new ConversationStore(dbFile);
  const threads = buildChatThreadHandlers({
    blocksDelete: () => undefined,
    dbFile, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
    renameDesktopChatGroup, listDesktopChats, mainLog: () => (cutover ? store : undefined),
  });
  let release: (() => void) | undefined;
  const gatherContext = vi.fn(async (_turns: readonly ChatTurn[], _a: TaskAnchor) => {
    await new Promise<void>((ok) => { release = ok; });
    return { brief: "b" };
  });
  const sessions = createChatSessions({
    rooms: noRooms(),
    isChatClient: (c) => c === CLIENT,
    chat: (async () => ({ reply: "ok" })) as never,
    memory: { open: vi.fn(), release: vi.fn(), isIncognito: () => false, setIncognito: vi.fn() } as never,
    threads,
    delegateTasks: { start: vi.fn(), cancelMount: vi.fn() } as never,
    liveTasks: { start: vi.fn(), send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), resume: vi.fn(), releaseMount: vi.fn() } as never,
    push: vi.fn(),
    gatherContext,
  });
  return { dbFile, store, sessions, gatherContext, release: () => release?.() };
}

describe("chat.gatherContext (#1328)", () => {
  it("refuses another client, an unattached mount, any chat but the one holding Home, and a malformed anchor", async () => {
    const { sessions, gatherContext } = setup(true);
    await expect(sessions.gatherContext(CLIENT, HOME, anchor)).rejects.toThrow(/unknown chat session/);
    await expect(sessions.gatherContext(2, HOME, anchor)).rejects.toThrow(/chat window/);
    sessions.attach(CLIENT, TASK);
    await expect(sessions.gatherContext(CLIENT, TASK, anchor)).rejects.toThrow(/Only Home/);
    sessions.threadGet(CLIENT, TASK, HOME_TARGET); // TASK now holds Home…
    sessions.attach(CLIENT, HOME);
    await expect(sessions.gatherContext(CLIENT, HOME, anchor)).rejects.toThrow(/Only Home/); // …so this unpinned chat is refused
    for (const bad of [null, "x", { from: "a" }, { from: 1, text: "t" }, { from: "a", text: "t", excerpt: 5 }]) {
      await expect(sessions.gatherContext(CLIENT, TASK, bad)).rejects.toThrow(/malformed/);
    }
    expect(gatherContext).not.toHaveBeenCalled();
  });

  it("snapshots Home's main-log tail before awaiting the model", async () => {
    const { store, sessions, gatherContext, release } = setup(true);
    store.append(MAIN_CONVERSATION_ID, { role: "user", content: "before" });
    sessions.attach(CLIENT, HOME);
    sessions.threadGet(CLIENT, HOME, HOME_TARGET);
    const run = sessions.gatherContext(CLIENT, HOME, { ...anchor, excerpt: "trip" });
    await vi.waitFor(() => expect(gatherContext).toHaveBeenCalled());
    store.append(MAIN_CONVERSATION_ID, { role: "assistant", content: "after" });
    release();
    expect(await run).toEqual({ brief: "b" });
    expect(gatherContext).toHaveBeenCalledWith([{ role: "user", content: "before" }], { ...anchor, excerpt: "trip" });
  });

  it("before the cutover, reads the saved Home thread's bubbles", async () => {
    const { dbFile, sessions, gatherContext, release } = setup(false);
    // A live agent's saved image links (#1407) never reach the model.
    const items = [{ kind: "user", text: "hi" }, { kind: "post", text: "pulse" }, { kind: "reply", text: "hello" }, { kind: "reply" },
      { kind: "reply", agent: "codex", text: withImageLinks("drew it", ["/g/a.png"]), agentImages: ["/g/a.png"] }];
    saveDesktopChat(dbFile, { id: HOME_THREAD_ID, title: "Home", itemsJson: JSON.stringify(items) });
    sessions.attach(CLIENT, HOME);
    sessions.threadGet(CLIENT, HOME, HOME_TARGET);
    const run = sessions.gatherContext(CLIENT, HOME, anchor);
    await vi.waitFor(() => expect(gatherContext).toHaveBeenCalled());
    release();
    await run;
    expect(gatherContext.mock.calls[0]![0]).toEqual([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "assistant", content: "drew it" }]);
  });
});

describe("buildGatherContext", () => {
  it("runs on the configured model and refuses past the in-flight cap", async () => {
    const pending: Array<(s: string) => void> = [];
    const converse: ConverseDeps["chat"] = (a) => {
      expect(a.model).toBe("gpt-x");
      return new Promise((ok) => pending.push((content) => ok({ content, toolCalls: [] })));
    };
    const gather = buildGatherContext({ converse, getModel: () => "gpt-x" });
    const runs = Array.from({ length: MAX_GATHERS }, () => gather([], anchor));
    await expect(gather([], anchor)).rejects.toThrow(/Too many/);
    for (const ok of pending) ok('{"brief":"b"}');
    expect(await Promise.all(runs)).toEqual(runs.map(() => ({ brief: "b" })));
    await expect(gather([], { from: "x", text: " " })).rejects.toThrow(/Nothing/);
    const again = gather([], anchor);
    pending.at(-1)!("ok");
    expect(await again).toEqual({ brief: "ok" });
  });

  it("is a remote op guarded to an anchor and a mount id", () => {
    const op = REMOTE_OPS.chatGatherContext!;
    const ok = (...args: unknown[]): boolean => op.args.length === args.length && op.args.every((g, i) => g(args[i]));
    expect(ok(anchor, HOME)).toBe(true);
    expect(ok({ ...anchor, excerpt: "e" }, HOME)).toBe(true);
    expect(ok({ ...anchor, excerpt: 1 }, HOME)).toBe(false);
    expect(ok({ from: "a" }, HOME)).toBe(false);
    expect(ok(anchor, 5)).toBe(false);
    expect(ok(anchor)).toBe(false);
  });
});
