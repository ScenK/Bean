import { describe, expect, it, vi } from "vitest";
import { createChatSessions } from "../src/chat-sessions.js";
import { noRooms } from "./no-rooms.js";

// #1539: the chat's waiting cards and history sidebar — one guard path for a local
// window and a remote shell.
const A = "a0000000-0000-4000-8000-000000000001";
const CHAT = 1, OTHER = 2;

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
  return { sessions, sends, routineDrafts, coordination, threads };
}

describe("chat cards and history (#1539)", () => {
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
});
