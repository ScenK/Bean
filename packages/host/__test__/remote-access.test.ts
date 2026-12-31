import { chmodSync, existsSync, mkdtempSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { claimSchedulerLease, releaseSchedulerLease } from "@bean/core";
import { buildHandshake, checkHandshake, CONTRACT_VERSION } from "../src/contract.js";
import { createHost } from "../src/host.js";
import { encodeFrame, frameReader, listenRemote, REMOTE_OPS } from "../src/remote.js";

// The Mac app's side of other devices (#1977): its listener, what they may not do there, and the one order they are shut out in.
const PHONE_KEY = "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const [P, P2, L] = ["a0000000-0000-4000-8000-000000000002", "a0000000-0000-4000-8000-000000000003", "a0000000-0000-4000-8000-000000000004"];
const [SAVED, PRIVATE] = ["b0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000002"];
const APP = buildHandshake("1.0.0", "darwin", [], { ops: Object.keys(REMOTE_OPS).filter((op) => !op.startsWith("coreUpdate")), app: true });

let dir: string;
let path: string;
let host: Awaited<ReturnType<typeof createHost>>;
let quit: (() => void)[];
let events: string[];
const stop = vi.fn((o: { wipe: boolean }) => { events.push(`push ${o.wipe}`); });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bean-access-"));
  chmodSync(dir, 0o700);
  path = join(dir, "core.sock");
  [quit, events] = [[], []];
  stop.mockClear();
  host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), pushController: { stop },
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === 1, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
    onLease: (held) => { if (!held) void host.shutdownRemote("lease lost"); },
  });
});
afterEach(async () => {
  await host.shutdownRemote("test over");
  for (const fn of quit) fn();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const open = async (): Promise<void> => {
  host.openRemote((gate) => listenRemote(dir, { handshake: APP, role: "desktop", attachments: host.attachments, handlers: host.handlers, ...gate }), (err) => { throw err; });
  await vi.waitFor(() => expect(existsSync(path)).toBe(true));
};
const frames = (sock: Socket) => {
  const got: Record<string, unknown>[] = [];
  sock.on("data", frameReader((m) => got.push(m as Record<string, unknown>), () => {}));
  sock.on("error", () => {});
  return got;
};
const phone = async (keyId = PHONE_KEY) => {
  const sock = connect(path);
  const got = frames(sock);
  const log = events; // this test's
  const closed = new Promise<void>((r) => { sock.once("close", () => { log.push("closed"); r(); }); });
  sock.write(encodeFrame({ type: "bridge", mode: "paired", expectedRole: "desktop", keyId, device: "ios" })!);
  sock.write(encodeFrame({ type: "attach", shellId: PHONE_KEY, contract: CONTRACT_VERSION })!);
  const next = async (type: string): Promise<Record<string, any>> => vi.waitFor(() => {
    const i = got.findIndex((m) => m.type === type);
    expect(i, type).toBeGreaterThanOrEqual(0);
    return got.splice(i, 1)[0]!;
  });
  let id = 0;
  return {
    sock, next, closed,
    call: async (op: string, ...args: unknown[]) => { sock.write(encodeFrame({ type: "call", id: ++id, op, args })!); return next("result"); },
  };
};
const say = (chatId: string, mountId: string, incognito = false) => ({
  chatId, mountId, clientMsgId: crypto.randomUUID(), message: "hi", source: "typed", create: incognito ? { incognito: true } : {},
});

test("the Mac's handshake reaches a device whole, and names the app on a version mismatch too", async () => {
  const wire = JSON.parse(JSON.stringify(APP));
  expect(checkHandshake(wire)).toMatchObject({ ok: true, handshake: { app: true, capabilities: [] } });
  expect(checkHandshake(wire, { min: 99, max: 99 })).toMatchObject({ ok: false, reason: "version", older: "core", app: true });
  expect(checkHandshake({ ...wire, app: "yes" })).toMatchObject({ ok: false, reason: "malformed" });
  expect(buildHandshake("1", "linux", [])).not.toHaveProperty("app");
  await open();
  const p = await phone();
  expect((await p.next("attached")).handshake).toMatchObject({ app: true, capabilities: [] });
});

test("a device can't update the Mac app or touch its system controls", async () => {
  await open();
  const p = await phone();
  await p.next("attached");
  for (const [op, ...args] of [["coreUpdateStatus"], ["coreUpdateApply", true]] as [string, ...unknown[]][]) {
    expect(await p.call(op, ...args)).toMatchObject({ ok: false, error: expect.stringMatching(/not allowed over a remote attach/) });
  }
  expect(await p.call("saveConfig", { systemControls: true })).toMatchObject({ ok: false, error: expect.stringMatching(/only be changed on that Mac/) });
  expect(host.runtime.getSystemControls()).toBe(false);
  expect(await p.call("saveConfig", { model: "m2" })).toMatchObject({ ok: true });
  const raw = connect(path);
  const got = frames(raw);
  raw.write(encodeFrame({ type: "update", force: true })!);
  await vi.waitFor(() => expect(got[0]).toMatchObject({ type: "error", message: expect.stringMatching(/from its own app/) }));
});

test("switched off: saved before any socket goes, then the private chats and every device, then the pushes; saved chats stay", async () => {
  await open();
  const p = await phone();
  await p.next("attached");
  const waiting = connect(path); // never says who it is
  frames(waiting);
  const waitingClosed = new Promise<void>((r) => { waiting.once("close", () => r()); });
  await p.call("chatAttach", P);
  await p.call("chatAttach", P2);
  expect(await p.call("roomSend", say(SAVED, P))).toMatchObject({ ok: true });
  expect(await p.call("roomSend", say(PRIVATE, P2, true))).toMatchObject({ ok: true });
  expect(host.chatRooms.remotePrivates()).toEqual([{ chatId: PRIVATE, owner: `key:${PHONE_KEY}` }]);
  const off = host.shutdownRemote("switched off", {
    wipe: true,
    persistOff: async () => {
      // Whatever still comes is ignored, and nobody has been hung up on yet.
      p.sock.write(encodeFrame({ type: "call", id: 99, op: "chatAttach", args: [L] })!);
      await new Promise((r) => setTimeout(r, 30));
      expect(p.sock.destroyed).toBe(false);
      expect(host.handlers.chat.clientOf(L)).toBeUndefined();
      events.push("saved");
    },
  });
  expect(await off).toEqual({});
  await Promise.all([p.closed, waitingClosed]);
  expect(events[0]).toBe("saved");
  expect(stop.mock.calls).toEqual([[{ wipe: true }]]);
  expect(existsSync(path)).toBe(false);
  expect(host.chatRooms.peek(PRIVATE)).toBeUndefined();
  expect(host.chatRooms.remotePrivates()).toEqual([]);
  expect(host.chatRooms.open(SAVED)).toBeDefined();
  expect(host.attachments.seen()).toEqual([{ id: `key:${PHONE_KEY}`, device: "ios", connected: false, leftAt: expect.any(Number) }]);

  // On again: the same phone starts afresh, its old mount is unknown, its private chat over and its saved one there.
  await open();
  const again = await phone();
  await again.next("attached");
  expect(await again.call("roomSubscribe", SAVED, { mountId: P })).toMatchObject({ ok: false, error: expect.stringMatching(/unknown chat session/) });
  await again.call("chatAttach", L);
  expect(await again.call("roomSubscribe", PRIVATE, { mountId: L })).toMatchObject({ ok: false, error: expect.stringMatching(/isn't here any more/) });
  expect(await again.call("roomSubscribe", SAVED, { mountId: L })).toMatchObject({ ok: true });
});

test("a failed save still shuts everyone out, and says so", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await open();
  const p = await phone();
  await p.next("attached");
  expect(await host.shutdownRemote("switched off", { wipe: true, persistOff: () => Promise.reject(new Error("disk full")) })).toEqual({ saveError: new Error("disk full") });
  await p.closed;
  expect(existsSync(path)).toBe(false);
});

test("a private chat ends for a device in its grace, with the turn that runs there under any of its windows", async () => {
  await open();
  const at = host.attachments.attach(PHONE_KEY, vi.fn(), { keyId: PHONE_KEY, device: { kind: "ios" } });
  if (!at.ok) throw new Error(at.message);
  const chats = host.handlers.chat;
  chats.attach(at.clientId, P);
  chats.attach(at.clientId, P2);
  const abort = vi.spyOn(AbortController.prototype, "abort");
  const rooms = host.handlers.rooms!;
  expect(rooms.send(at.clientId, say(PRIVATE, P, true) as never)).toMatchObject({ state: "running" });
  rooms.subscribe(at.clientId, PRIVATE, { mountId: P2 });
  host.attachments.disconnected(at.generation);
  expect(host.chatRooms.remotePrivates()).toHaveLength(1);
  abort.mockClear();
  void host.shutdownRemote("quit"); // a quit can't wait for it
  expect(abort).toHaveBeenCalled();
  expect(host.chatRooms.peek(PRIVATE)).toBeUndefined();
  expect(stop.mock.calls).toEqual([[{ wipe: false }]]);
});

test("losing the lease shuts every device out before anything else, without saving it as off", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  for (const fn of quit) fn();
  quit = [];
  host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), pushController: { stop },
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === 1, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
    onLease: (held) => { if (!held) void host.shutdownRemote("lease lost"); },
  });
  await open();
  const p = await phone();
  await p.next("attached");
  releaseSchedulerLease(join(dir, "bean.db"), host.schedulerLease.holderId());
  claimSchedulerLease(join(dir, "bean.db"), "next", "bean-core", Date.now(), 90_000);
  vi.advanceTimersByTime(30_000);
  await p.closed;
  expect(existsSync(path)).toBe(false);
  expect(stop.mock.calls).toEqual([[{ wipe: false }]]);
  host.openRemote(() => { throw new Error("must not listen"); }, vi.fn()); // not without the lease
});

test("while a core switch is saved nothing new is taken, and everyone stays connected", async () => {
  await open();
  const p = await phone();
  await p.next("attached");
  host.fenceRemote("Switching cores.");
  expect(await p.call("chatAttach", P)).toMatchObject({ ok: false, error: "Switching cores." });
  expect(await (await phone(PHONE_KEY.replace("3", "4"))).next("error")).toMatchObject({ message: "Switching cores." });
  host.fenceRemote(undefined);
  expect(await p.call("chatAttach", P)).toMatchObject({ ok: true });
});
