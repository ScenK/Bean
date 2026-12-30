import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createChatSessions } from "../src/chat-sessions.js";
import { noRooms } from "./no-rooms.js";

// #1539: the chat's waiting cards, image staging and history sidebar — one guard path for a local
// window and a remote shell.
const A = "a0000000-0000-4000-8000-000000000001";
const B = "b0000000-0000-4000-8000-000000000002";
const CHAT = 1, OTHER = 2;
const PNG = "aGk=";

// Every dep (and every method on one) the test doesn't give is a no-op.
const stub = (): object => new Proxy(() => undefined, { get: (_t, k) => (k === "then" ? undefined : vi.fn()) });
function setup() {
  const sends = { release: vi.fn() };
  const routineDrafts = { release: vi.fn() };
  const coordination = { release: vi.fn() };
  const threads = new Proxy({ list: vi.fn(async () => []), holdersOf: () => [] }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : vi.fn()) });
  const given: Record<string, unknown> = { rooms: noRooms(), isChatClient: (c: number) => c === CHAT, sends, routineDrafts, coordination, threads };
  const sessions = createChatSessions(new Proxy(given, { get: (t, k) => (k in t ? t[k as string] : stub()) }) as never);
  sessions.attach(CHAT, A);
  sessions.attach(CHAT, B);
  return { sessions, sends, routineDrafts, coordination, threads };
}
const until = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
};

describe("chat cards, staging and history (#1539)", () => {
  it("a chat's release drops its waiting cards", () => {
    const { sessions, sends, routineDrafts, coordination } = setup();
    sessions.release(CHAT, A);
    for (const cards of [sends, routineDrafts, coordination]) expect(cards.release).toHaveBeenCalledExactlyOnceWith(`mount:${A}`);
  });

  it("the history sidebar is the chat window's only", async () => {
    const { sessions, threads } = setup();
    expect(() => sessions.history(OTHER)).toThrow(/chat window/);
    await sessions.history(CHAT).list();
    expect(threads.list).toHaveBeenCalled();
  });

  it("stages each chat's images in its own subdir, removed on release, a late write dropped, all of it at quit", async () => {
    const { sessions } = setup();
    await expect(sessions.stageImage(OTHER, A, PNG, "image/png")).rejects.toThrow(/chat window/);
    await expect(sessions.stageImage(CHAT, A, PNG, "image/png", true)).rejects.toThrow(/off-the-record/); // before its first message
    const a = (await sessions.stageImage(CHAT, A, PNG, "image/png"))!;
    expect(basename(dirname(a))).toBe(A);
    const root = dirname(dirname(a));
    // Released while the image was being written: the file doesn't outlive the chat.
    const late = sessions.stageImage(CHAT, B, PNG, "image/png");
    sessions.release(CHAT, B);
    await expect(late).rejects.toThrow(/unknown chat session/);
    expect(existsSync(`${root}/${B}`)).toBe(false);
    expect(existsSync(a)).toBe(true);
    sessions.release(CHAT, A);
    await until(() => !existsSync(a));
    expect(existsSync(a)).toBe(false);
    expect(existsSync(root)).toBe(true);
    sessions.dropAllStaged();
    expect(existsSync(root)).toBe(false);
  });
});
