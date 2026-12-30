import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createChatSessions } from "../src/chat-sessions.js";
import { noRooms } from "./no-rooms.js";

// #1539: the chat's mount-owned cards, image staging and history sidebar — one guard path for a local
// window and a remote shell.
const A = "a0000000-0000-4000-8000-000000000001";
const B = "b0000000-0000-4000-8000-000000000002";
const CHAT = 1, OTHER = 2;
const PNG = "aGk=";

// Every dep (and every method on one) the test doesn't give is a no-op.
const stub = (): object => new Proxy(() => undefined, { get: (_t, k) => (k === "then" ? undefined : vi.fn()) });
function setup() {
  const sends = { send: vi.fn(async () => ({ ok: true as const, label: "x" })), release: vi.fn() };
  const routineDrafts = { save: vi.fn(async () => ({ ok: true as const, name: "x" })), release: vi.fn() };
  const coordination = { confirm: vi.fn(async () => ({ done: true as const })), cancel: vi.fn(() => true), release: vi.fn() };
  const threads = new Proxy({ list: vi.fn(async () => []) }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : vi.fn()) });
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
  it("a card confirms only in an attached chat of the chat window, owned by that chat; a release drops its cards", async () => {
    const { sessions, sends, routineDrafts } = setup();
    expect(() => sessions.sendToDestination(OTHER, A, "p1", "0")).toThrow(/chat window/);
    expect(() => sessions.routineDraftSave(CHAT, "c0000000-0000-4000-8000-000000000003", "d1")).toThrow(/unknown chat session/);
    await sessions.sendToDestination(CHAT, A, "p1", "0");
    await sessions.routineDraftSave(CHAT, A, "d1");
    expect(sends.send).toHaveBeenCalledWith("p1", "0", `mount:${A}`, expect.any(Function));
    expect(routineDrafts.save).toHaveBeenCalledWith("d1", `mount:${A}`, expect.any(Function));
    const live = (sends.send.mock.calls[0] as unknown[])[3] as () => boolean;
    expect(live()).toBe(true);
    sessions.release(CHAT, A);
    expect(live()).toBe(false);
    expect(sends.release).toHaveBeenCalledWith(`mount:${A}`);
    expect(routineDrafts.release).toHaveBeenCalledWith(`mount:${A}`);
  });

  it("a signal or group card is answered only by its own chat; `{ cancel }` drops it, a release drops them all (#1673)", async () => {
    const { sessions, coordination } = setup();
    await expect(sessions.coordinationAnswer(OTHER, A, "signal", "c1")).rejects.toThrow(/chat window/);
    await expect(sessions.coordinationAnswer(CHAT, A, "signal", { cancel: 3 })).rejects.toThrow(/malformed/);
    expect(await sessions.coordinationAnswer(CHAT, A, "signal", "c1")).toEqual({ done: true });
    expect(coordination.confirm).toHaveBeenCalledWith("c1", "signal", `mount:${A}`);
    await sessions.coordinationAnswer(CHAT, B, "group", { cancel: "c2" });
    expect(coordination.cancel).toHaveBeenCalledWith("c2", "group", `mount:${B}`);
    expect(coordination.confirm).toHaveBeenCalledTimes(1);
    sessions.release(CHAT, A);
    expect(coordination.release).toHaveBeenCalledWith(`mount:${A}`);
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
