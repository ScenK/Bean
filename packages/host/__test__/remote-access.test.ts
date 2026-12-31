import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
const PHONES = [{ role: "desktop", n: 1 }, { role: "headless", n: 2 }].map(({ role, n }) => (
  { shellId: `key:${n}`, ownerRole: role, token: String(n).repeat(64), mac: SAVED, device: "ios", registeredAt: 1, version: `v${n}` }));
const phonesFile = (): string => join(dir, "phones.json");
/** Whose phones are registered. */
const registered = (): string[] => (JSON.parse(readFileSync(phonesFile(), "utf8")) as { phones: { ownerRole: string }[] }).phones.map((p) => p.ownerRole);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bean-access-"));
  chmodSync(dir, 0o700);
  path = join(dir, "core.sock");
  [quit, events] = [[], []];
  writeFileSync(phonesFile(), JSON.stringify({ phones: PHONES }), { mode: 0o600 });
  host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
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
const phone = async (keyId = PHONE_KEY, device = "ios") => {
  const sock = connect(path);
  const got = frames(sock);
  const log = events; // this test's
  const closed = new Promise<void>((r) => { sock.once("close", () => { log.push("closed"); r(); }); });
  sock.write(encodeFrame({ type: "bridge", mode: "paired", expectedRole: "desktop", keyId, device })!);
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
  expect(registered()).toEqual(["headless"]);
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
  expect(registered()).toEqual(["desktop", "headless"]);
});

test("losing the lease shuts every device out before anything else, without saving it as off", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  for (const fn of quit) fn();
  quit = [];
  host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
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
  expect(registered()).toEqual(["desktop", "headless"]);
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

test("a phone registers for pushes by its key alone (#1978); no other device or window can", async () => {
  await open();
  const p = await phone();
  expect((await p.next("attached")).handshake.ops).toEqual(expect.arrayContaining(["pushRegister", "pushUnregister", "pushStatus", "pushTest"]));
  const req = { token: "ab".repeat(32), mac: SAVED };
  for (const bad of [{ ...req, token: "AB".repeat(32) }, { ...req, token: "abc" }, { ...req, token: "a".repeat(65) }, { ...req, token: "ab".repeat(257) }, { ...req, mac: "x" }, { ...req, shellId: "key:2" }]) {
    expect(await p.call("pushRegister", bad)).toMatchObject({ ok: false, error: "Malformed arguments for pushRegister." });
  }
  expect(await p.call("pushRegister", req)).toMatchObject({ ok: true, value: { ok: true } });
  expect(JSON.parse(readFileSync(phonesFile(), "utf8")).phones.at(-1)).toMatchObject({ ...req, shellId: `key:${PHONE_KEY}`, ownerRole: "desktop", device: "ios" });

  const mac = await phone(PHONE_KEY.replace("3", "4"), "mac");
  const { ops } = (await mac.next("attached")).handshake;
  expect(ops).toEqual(expect.arrayContaining(["pushStatus", "pushTest"]));
  expect(ops.filter((op: string) => /Register|Unregister/.test(op))).toEqual([]);
  for (const [op, ...args] of [["pushRegister", req], ["pushUnregister"]] as [string, ...unknown[]][]) {
    expect(await mac.call(op, ...args)).toMatchObject({ ok: false, error: expect.stringMatching(/not allowed over a remote attach/) });
  }
  expect(() => host.handlers.push.register(1, req)).toThrow(/Only a paired/);
  expect(() => host.handlers.push.unregister(1)).toThrow(/Only a paired/);
  expect(await mac.call("pushStatus")).toMatchObject({ value: { key: "missing", phoneCount: 2 } });
  expect(await mac.call("pushTest")).toMatchObject({ value: { sent: 0, total: 2, error: "No Apple key" } });
  for (let i = 0; i < 2; i++) expect(await p.call("pushUnregister")).toMatchObject({ ok: true, value: { ok: true } });
  expect(registered()).toEqual(["desktop", "headless"]);
});

test("switching off refuses a phone from its first moment, and wipes what is there; the Mac's own test needs it on (#1978)", async () => {
  expect(await host.handlers.push.test()).toMatchObject({ sent: 0, error: expect.stringMatching(/isn't serving/) });
  await open();
  const at = host.attachments.attach(PHONE_KEY, vi.fn(), { keyId: PHONE_KEY, device: { kind: "ios" } });
  if (!at.ok) throw new Error(at.message);
  const req = { token: "ab".repeat(32), mac: SAVED };
  await host.shutdownRemote("switched off", { wipe: true, persistOff: async () => {
    expect(() => host.handlers.push.register(at.clientId, req)).toThrow(/isn't serving/);
  } });
  expect(() => host.handlers.push.register(at.clientId, req)).toThrow();
  expect(registered()).toEqual(["headless"]);
  await open(); // on again
  expect(await host.handlers.push.test()).toMatchObject({ error: "No Apple key" });
});

test("phones that couldn't be forgotten are said, and everyone is out all the same (#1978)", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await open();
  chmodSync(phonesFile(), 0o644);
  expect(await host.shutdownRemote("switched off", { wipe: true })).toEqual({ wipeError: expect.objectContaining({ message: expect.stringMatching(/phones\.json/) }) });
  expect(existsSync(path)).toBe(false);
});
