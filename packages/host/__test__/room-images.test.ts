import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claimSchedulerLease, ownsSchedulerLease, stageImages } from "@bean/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatRoomStore } from "../src/chat-rooms.js";
import type { RoomStageImage, StagedRef } from "../src/contract.js";
import { createRoomAdapters, type LiveRef, type OpenSession } from "../src/room-adapters.js";
import { buildRoomImageHandler, PRIVATE_IMAGE_REFUSED, STAGED_IMAGES_MAX, stagedGone } from "../src/room-images.js";

// Staged agent images on a real room store (#1942).
/** Runs after an image is written and before the host hears of it. */
let written: (() => void) | undefined;
vi.mock("@bean/core", async (real) => {
  const core = await real<typeof import("@bean/core")>();
  return { ...core, stageImages: vi.fn(async (...a: Parameters<typeof stageImages>) => { const r = await core.stageImages(...a); written?.(); return r; }) };
});

const [C, D] = ["a0000000-0000-4000-8000-00000000000a", "a0000000-0000-4000-8000-00000000000b"];
const PNG = { data: Buffer.from("png").toString("base64"), mimeType: "image/png" };
const [CHANGED, OTHER] = [/This chat changed/, /different one/];
let rooms: ChatRoomStore;
let adapters: ReturnType<typeof createRoomAdapters>;
let off: Set<string>;
let open: OpenSession[];
const start1 = (): void => {
  open = [{ sessionId: "s1", agent: "claude", project: "/p", turns: 0, started: false }];
  adapters.syncLives(C);
  adapters.observeLive(C, { type: "started", sessionId: "s1", agent: "claude", projectPath: "/p" } as never);
};
let handle: ReturnType<typeof buildRoomImageHandler>;
beforeEach(() => {
  const dbFile = join(mkdtempSync(join(tmpdir(), "bean-room-images-")), "bean.db");
  ownsSchedulerLease(dbFile, "me"); // makes the tables
  claimSchedulerLease(dbFile, "me", "me", Date.now(), 90_000);
  off = new Set();
  open = [];
  written = undefined;
  rooms = new ChatRoomStore({ dbFile, leaseHolder: () => "me", unmade: (id) => adapters.images.unmade(id), closed: (id) => adapters.images.closed(id) });
  adapters = createRoomAdapters({
    rooms, livesIn: (id) => (id === C ? open : []), beanName: () => "Bean", isIncognito: (k) => off.has(k), setIncognito: (k, on) => { if (on) off.add(k); else off.delete(k); },
    threads: { bind: vi.fn(), offRecord: () => false, logOf: () => undefined, holdersOf: () => [], logged: vi.fn() } as never,
  });
  handle = buildRoomImageHandler(adapters.images, (_c, m) => m as string);
});
afterEach(() => { rooms.closeAll(); adapters.images.dropAll(); });

type Over = Partial<{ incarnation: string; clientMsgId: string; minLabel: number; image: typeof PNG; create: object }>;
const stage = (k = "m1", chatId = C, over: Over = {}) => handle(1, { do: "stage", chatId, mountId: k, clientMsgId: randomUUID(), image: PNG, ...over } as RoomStageImage) as Promise<{ ok: true; id: string; label: number }>;
const invalidate = (k = "m1", over: object = {}) => handle(1, { do: "invalidate", chatId: C, mountId: k, clientMsgId: randomUUID(), stickyPrivate: true, ...over });
const live = (k: string, ref: LiveRef & { ask: string }, res: object = { sessionId: "s1", handedOver: 0 }) => {
  const run = vi.fn(async (_r: unknown) => res as never);
  return adapters.liveStart(k, { agent: "claude", projectPath: "/p", userRowId: randomUUID(), row: { text: "look" }, ...ref }, run).then((r) => ({ r, sent: run.mock.calls[0]?.[0] as { ask: string; label?: string } | undefined }));
};
const ref = ({ id, label }: { id: string; label: number }, agent?: StagedRef["agent"]): StagedRef => ({ id, label, ...(agent ? { agent } : {}) });
const pathOf = (k: string, x: StagedRef, chatId = C): string => (adapters.images.expand(k, chatId, [x], "claude", "") as { text: string }).text.replace(/^\s*\[Image #\d+\]: /, "");
/** Gives a chat its room, as its first message does, with window `k` in it. */
const start = async (k = "m1", ref_: LiveRef = {}) => {
  await live(k, { chatId: C, ask: "look", ...ref_ });
  rooms.subscribe(C, { mountId: k });
  return { incarnation: rooms.peek(C)!.incarnation };
};

it("a cold chat's image is kept under its chat id, for the one window that staged it", async () => {
  const a = await stage();
  expect(a).toEqual({ ok: true, id: expect.any(String), label: 1 });
  const path = pathOf("m1", ref(a));
  expect(path).toContain(`/${C}/`);
  expect(path).not.toContain(a.id);
  expect(readFileSync(path, "utf8")).toBe("png");
  expect(await stage("m2")).toEqual({ refused: expect.stringMatching(OTHER) });
  expect(await invalidate("m2")).toEqual({ refused: expect.stringMatching(OTHER) });
  adapters.release("m2");
  expect((await live("m2", { chatId: C, ask: "look", staged: [ref(a)] })).r).toEqual({ error: expect.stringMatching(OTHER) }); // nor takes the chat's id
  expect((await live("m2", { chatId: D, ask: "look", staged: [ref(a)] })).r).toEqual({ error: stagedGone(1) }); // nor its image
  expect(await stage("m1", D)).toEqual({ refused: expect.stringMatching(OTHER) }); // one window, one chat
  expect(existsSync(path)).toBe(true);
  adapters.release("m1"); // abandoned
  expect(existsSync(dirname(path))).toBe(false);
});

it("pastes at the same time get rising numbers, never one the window already used", async () => {
  expect((await Promise.all([stage(), stage(), stage()])).map((r) => r.label)).toEqual([1, 2, 3]);
  expect((await Promise.all([stage("m1", C, { minLabel: 7 }), stage("m1", C, { minLabel: 7 })])).map((r) => r.label)).toEqual([7, 8]);
  await invalidate("m1", { stickyPrivate: undefined });
  expect((await stage()).label).toBe(9);
});

it("the same request again gets the first answer; other bytes under its id are refused", async () => {
  const clientMsgId = randomUUID();
  const [a, b] = await Promise.all([stage("m1", C, { clientMsgId }), stage("m1", C, { clientMsgId })]);
  expect(b).toEqual(a);
  expect(await stage("m1", C, { clientMsgId, image: { ...PNG, data: "AAAA" } })).toEqual({ refused: expect.stringContaining("already sent") });
  expect(readdirSync(dirname(pathOf("m1", ref(a))))).toHaveLength(1);
});

it("dropping images twice under one request leaves what was staged in between", async () => {
  await stage();
  const again = { clientMsgId: randomUUID(), stickyPrivate: undefined };
  expect(await invalidate("m1", again)).toEqual({ ok: true });
  const b = await stage();
  expect(await invalidate("m1", again)).toEqual({ ok: true });
  expect(existsSync(pathOf("m1", ref(b)))).toBe(true);
});

it("a disk error is logged, and the window isn't told the path", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(stageImages).mockRejectedValueOnce(Object.assign(new Error("ENOSPC: no space left, open '/tmp/x/1.png'"), { code: "ENOSPC" }));
  const r = await stage();
  expect(r).toEqual({ refused: expect.stringContaining("Couldn't attach that image") });
  expect(JSON.stringify(r)).not.toContain("/tmp");
  expect(log).toHaveBeenCalled();
  log.mockRestore();
});

it("what a chat may hold is reserved before the write, and given back when it fails", async () => {
  expect(await stage("m1", C, { image: { ...PNG, mimeType: "image/gif" } })).toEqual({ refused: expect.stringContaining("PNG, JPEG and WebP") });
  const all = await Promise.all(Array.from({ length: STAGED_IMAGES_MAX + 2 }, () => stage()));
  expect(all.filter((r) => "refused" in r)).toHaveLength(2);
  adapters.release("m1");
  // By size too: 10 MB each, 256 MB for the chat. Nothing is really written.
  const big = { ...PNG, data: "A".repeat(13_900_000) };
  vi.mocked(stageImages).mockImplementation(async () => ["/nowhere.png"]);
  try {
    const sized = await Promise.all(Array.from({ length: 27 }, () => stage("m3", D, { image: big })));
    expect(sized.findIndex((r) => "refused" in r)).toBe(25);
  } finally { vi.mocked(stageImages).mockReset(); }
});

it("going off the record drops a cold chat's images, one being written too, and takes no more", async () => {
  const real = await vi.importActual<typeof import("@bean/core")>("@bean/core");
  vi.mocked(stageImages).mockImplementation(async (...a) => { const r = await real.stageImages(...a); written?.(); return r; });
  const a = await stage();
  const dir = dirname(pathOf("m1", ref(a)));
  written = () => { written = undefined; void invalidate(); };
  expect(await stage()).toEqual({ refused: PRIVATE_IMAGE_REFUSED });
  expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  expect(await stage()).toEqual({ refused: PRIVATE_IMAGE_REFUSED });
  expect((await live("m1", { chatId: C, ask: "look", staged: [ref(a)] })).r).toEqual({ error: stagedGone(1) });
  expect(await stage("m2", D, { create: { notSaved: true } })).toEqual({ refused: PRIVATE_IMAGE_REFUSED });
});

it("the room takes over what its window staged, and keeps it until it closes", async () => {
  const a = await stage();
  const path = pathOf("m1", ref(a));
  const at = await start("m1", { staged: [ref(a)] });
  expect(existsSync(path)).toBe(true);
  // The chat has a room now: its opening must be named.
  expect(await stage()).toEqual({ refused: expect.stringMatching(CHANGED) });
  expect(await stage("m1", C, { incarnation: randomUUID() })).toEqual({ refused: expect.stringMatching(CHANGED) });
  expect(await stage("m2", C, at)).toEqual({ refused: "That chat isn't here any more." });
  expect(await stage("m1", C, at)).toMatchObject({ label: 2 });
  rooms.subscribe(C, { mountId: "m2" });
  adapters.release("m1");
  rooms.releaseMount("m1");
  expect(existsSync(path)).toBe(true); // another window is in it
  adapters.observeLive(C, { type: "ended", sessionId: "s1" } as never);
  rooms.peek(C)!.close();
  expect(existsSync(dirname(path))).toBe(false);
});

it("a reload keeps a cold chat's images and a saved chat's room for the window that comes back", async () => {
  expect(adapters.leaveView("m1")).toBe(false);
  const a = await stage();
  expect(adapters.leaveView("m1")).toBe(true);
  const at = await start("m1", { staged: [ref(a)] });
  start1();
  adapters.observeLive(C, { type: "ended", sessionId: "s1" } as never);
  const b = await stage("m1", C, at);
  expect(adapters.leaveView("m1")).toBe(true);
  adapters.release("m9"); // another window goes: the rooms nobody uses are swept
  expect(rooms.peek(C)?.incarnation).toBe(at.incarnation);
  expect(existsSync(pathOf("m1", ref(b)))).toBe(true);
  adapters.release("m1"); // the window is gone: nothing holds the room for them
  expect(rooms.peek(C)?.staged ?? false).toBe(false);
});

it("a refused first message gives the images back to the draft", async () => {
  const a = await stage();
  const { r } = await live("m1", { chatId: C, ask: "look", staged: [ref(a)] }, { error: "no" });
  expect(r).toEqual({ error: "no" });
  expect(rooms.peek(C)).toBeUndefined();
  expect(existsSync(pathOf("m1", ref(a)))).toBe(true);
  expect((await stage()).label).toBe(2); // no room again: none is named
  expect((await live("m1", { chatId: C, ask: "look", staged: [ref(a)] })).sent?.ask).toContain(".png");
});

it("a saved chat that goes off the record loses its images before its row, even when the row can't go", async () => {
  const at = await start();
  const a = await stage("m1", C, at);
  const path = pathOf("m1", ref(a));
  vi.spyOn(rooms as never, "forget").mockImplementation((() => { expect(existsSync(path)).toBe(false); throw new Error("locked"); }) as never);
  expect(adapters.setIncognito("m1", true, () => false)).toContain("locked");
  expect(await stage("m1", C, at)).toEqual({ refused: PRIVATE_IMAGE_REFUSED });
  expect(adapters.setIncognito("m1", false, () => false)).toBeUndefined();
  expect(await stage("m1", C, at)).toEqual({ refused: PRIVATE_IMAGE_REFUSED }); // for good
  vi.restoreAllMocks();
});

it("a start gets a path line only for the images it names and its agent may read; the chat and the run log keep the label", async () => {
  const [a, b, c] = await Promise.all([stage(), stage(), stage()]);
  const quote = { id: "q", from: "you", text: "old [Image #3]" };
  const { sent } = await live("m1", { chatId: C, ask: "> old [Image #3]\n\nlook [Image #1] [Image #2]", row: { text: "look [Image #1] [Image #2]", quote }, staged: [ref(b), ref(a), ref(c, "codex")] });
  expect(sent!.ask).toBe(`> old [Image #3]\n\nlook [Image #1] [Image #2]\n\n[Image #1]: ${pathOf("m1", ref(a))}\n[Image #2]: ${pathOf("m1", ref(b))}`);
  expect(sent!.label).toBe("look [Image #1] [Image #2]");
  expect(JSON.stringify(rooms.peek(C)!.state.items)).not.toContain(".png");
});

it("a message to an open or a reopened session does the same, and one with an image that is gone never goes out", async () => {
  const at = await start();
  start1();
  const a = await stage("m1", C, at);
  const run = vi.fn((_d: unknown, _t: unknown) => ({ caughtUp: 0, truncated: false }));
  const say = (session: string, staged: StagedRef[]) => adapters.liveSend("m1", session, "see [Image #1]", undefined, { userRowId: randomUUID(), row: { text: "see [Image #1]" }, staged }, run as never);
  say("s1", [ref(a)]);
  expect(run.mock.lastCall![1]).toBe(`see [Image #1]\n\n[Image #1]: ${pathOf("m1", ref(a))}`);
  adapters.liveResume("m1", "cli-1", undefined, () => {
    open.push({ sessionId: "s2", agent: "claude", project: "/p", turns: 0, started: false });
    adapters.syncLives(C);
    return { sessionId: "s2", agent: "claude", projectPath: "/p" } as never;
  });
  say("s2", [ref(a)]);
  expect(run.mock.lastCall![1]).toContain(pathOf("m1", ref(a)));
  for (const [session, x] of [["s1", { id: randomUUID(), label: 4 }], ["s1", { ...ref(a), label: 4 }], ["nope", { ...ref(a), label: 4 }]] as const) expect(say(session, [x])).toEqual({ error: stagedGone(4) });
  expect(run).toHaveBeenCalledTimes(2);
  // The chat says so, in place of the message.
  expect(rooms.peek(C)!.state.items.filter((it) => it.kind === "status" && it.text.includes(stagedGone(4).slice(0, -1)))).toHaveLength(2);
});

it("a malformed request is refused before anything", async () => {
  // The same folder on a Mac's disk, so another window could drop this chat's files.
  const a = await stage();
  await expect(invalidate("m2", { chatId: C.toUpperCase() })).rejects.toThrow(/malformed/);
  expect(existsSync(pathOf("m1", ref(a)))).toBe(true);
  await expect(handle(1, { do: "stage", chatId: "../x", mountId: "m1", clientMsgId: C, image: PNG })).rejects.toThrow(/malformed/);
});
