import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimSchedulerLease, ownsSchedulerLease, saveDesktopChat, type LiveCli } from "@bean/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatRoomStore, ROOM_GONE } from "../src/chat-rooms.js";
import { roomLiveGuard, type RoomLive, type RoomLiveDo } from "../src/contract.js";
import { createRoomAdapters, type OpenSession } from "../src/room-adapters.js";
import { ALREADY_OPEN, buildRoomLiveHandler } from "../src/room-live.js";

// A chat's agent controls on a real room store (#1944).
const [C, D] = ["a0000000-0000-4000-8000-00000000000a", "a0000000-0000-4000-8000-00000000000b"];
const OVER = "That turn is already over.";
let rooms: ChatRoomStore;
let adapters: ReturnType<typeof createRoomAdapters>;
let handle: ReturnType<typeof buildRoomLiveHandler>;
let open: OpenSession[];
let ranIn: string | undefined;
let allowed: boolean;
const sessions = { liveStop: vi.fn(), liveInterrupt: vi.fn(), liveResume: vi.fn(), liveBoundSelect: vi.fn(), liveBotSteer: vi.fn() };

beforeEach(() => {
  const dbFile = join(mkdtempSync(join(tmpdir(), "bean-room-live-")), "bean.db");
  ownsSchedulerLease(dbFile, "me"); // makes the tables
  claimSchedulerLease(dbFile, "me", "me", Date.now(), 90_000);
  [open, ranIn, allowed] = [[], "/p", true];
  for (const f of Object.values(sessions)) f.mockReset();
  sessions.liveInterrupt.mockReturnValue(true);
  sessions.liveResume.mockImplementation((_c: number, _k: string, cli: string) => {
    open.push({ sessionId: "s2", agent: "claude", project: "/p", turns: 0, started: false, cli, reopened: true });
    return { sessionId: "s2", agent: "claude", projectPath: "/p" };
  });
  rooms = new ChatRoomStore({ dbFile, leaseHolder: () => "me" });
  adapters = createRoomAdapters({
    rooms, livesIn: (id) => (id === C ? open : []), beanName: () => "Bean", isIncognito: () => false, setIncognito: () => {},
    threads: { bind: vi.fn(), offRecord: () => false, logOf: () => undefined, holdersOf: () => [], logged: vi.fn() } as never,
  });
  handle = buildRoomLiveHandler({
    rooms, adapters, sessions: { key: (_c: unknown, m: unknown) => m as string, ...sessions } as never,
    isOpen: (_id, agent: LiveCli) => open.some((s) => s.agent === agent), projectOf: () => ranIn,
    projectAllowed: async () => allowed, projectView: (path) => ({ path, name: path.split("/").at(-1) || "Scratch" }),
  });
  const receipt = (sessionId: string, agent: LiveCli) => ({ sessionId, agent, label: agent });
  saveDesktopChat(dbFile, { id: C, title: "work", itemsJson: JSON.stringify([
    { kind: "status", id: "ended", text: "Claude Code ended", tone: "info", receipt: receipt("cli-1", "claude") },
    { kind: "status", id: "codex", text: "Codex ended", tone: "info", receipt: receipt("cli-2", "codex") },
    { kind: "user", id: "said", text: "hi" },
  ]) });
  saveDesktopChat(dbFile, { id: D, title: "other", itemsJson: "[]" });
  rooms.subscribe(C, { mountId: "m1" });
  rooms.subscribe(D, { mountId: "m2" });
});
afterEach(() => rooms.closeAll());

const ask = (what: RoomLiveDo, over: Partial<{ chatId: string; incarnation: string; mountId: string; clientMsgId: string }> = {}, client = 1) =>
  handle(client, { chatId: C, incarnation: rooms.peek(C)!.incarnation, mountId: "m1", clientMsgId: randomUUID(), ...what, ...over } as RoomLive);
const resume = (rowId = "ended", over = {}) => ask({ do: "resume", rowId }, over);

it("takes only the shapes it knows, whole", async () => {
  const key = { chatId: C, incarnation: randomUUID(), mountId: "m1", clientMsgId: randomUUID() };
  expect(roomLiveGuard({ ...key, do: "end", sessionIds: [] })).toBe(true);
  for (const bad of [{ do: "end" }, { do: "end", sessionIds: "s1" }, { do: "interrupt", sessionId: "s1" }, { do: "interrupt", sessionId: "s1", turns: -1 }, { do: "resume" },
    { do: "steerDiscord", sessionId: "s1" }, { do: "botSteer", text: "go" }, { do: "resume", rowId: "r", sessionId: "s1" }, { do: "kill" }]) expect(roomLiveGuard({ ...key, ...bad }), JSON.stringify(bad)).toBe(false);
  await expect(handle(1, { ...key, do: "end" } as never)).rejects.toThrow(/malformed/);
});

it("only for a window in the chat, on the room it has", async () => {
  const gone = { refused: ROOM_GONE, code: "gone" };
  expect(await ask({ do: "end", sessionIds: ["s1"] }, { incarnation: randomUUID() })).toEqual(gone);
  expect(await ask({ do: "end", sessionIds: ["s1"] }, { mountId: "m2" })).toEqual(gone);
  expect(await ask({ do: "end", sessionIds: ["s1"] }, { chatId: D, incarnation: rooms.peek(D)!.incarnation })).toEqual(gone);
  expect(sessions.liveStop).not.toHaveBeenCalled();
});

it("End ends just the sessions it names and the grant once; no names = only the grant", async () => {
  expect(await ask({ do: "end", sessionIds: ["s1", "s3"] })).toEqual({ ok: true });
  expect(sessions.liveStop.mock.calls).toEqual([[1, "m1", "s1", true], [1, "m1", "s3"]]);
  sessions.liveStop.mockClear();
  expect(await ask({ do: "end", sessionIds: [] })).toEqual({ ok: true });
  expect(sessions.liveStop.mock.calls).toEqual([[1, "m1", "", true]]);
});

it("the same request runs once; its id can't be used for another one", async () => {
  const clientMsgId = randomUUID();
  expect(await ask({ do: "end", sessionIds: ["s1"] }, { clientMsgId })).toEqual({ ok: true });
  expect(await ask({ do: "end", sessionIds: ["s1"] }, { clientMsgId })).toEqual({ ok: true });
  expect(sessions.liveStop).toHaveBeenCalledTimes(1);
  expect(await ask({ do: "end", sessionIds: ["s2"] }, { clientMsgId })).toEqual({ refused: expect.stringMatching(/already used/) });
});

it("Stop carries the turns the window had seen", async () => {
  expect(await ask({ do: "interrupt", sessionId: "s1", turns: 3 })).toEqual({ ok: true });
  expect(sessions.liveInterrupt).toHaveBeenCalledWith(1, "m1", "s1", 3);
  sessions.liveInterrupt.mockReturnValue(false);
  expect(await ask({ do: "interrupt", sessionId: "s1", turns: 2 })).toEqual({ refused: OVER });
});

it("End and Stop go through while the chat can't be written; the others don't", async () => {
  vi.spyOn(rooms.peek(C)!, "refusal", "get").mockReturnValue("readOnly" as never);
  expect(await ask({ do: "end", sessionIds: ["s1"] })).toEqual({ ok: true });
  expect(await ask({ do: "interrupt", sessionId: "s1", turns: 0 })).toEqual({ ok: true });
  for (const what of [{ do: "resume", rowId: "ended" }, { do: "steerDiscord", sessionId: "s1", generation: "g" }, { do: "botSteer", text: "go", generation: "g" }] as RoomLiveDo[]) {
    expect(await ask(what)).toEqual({ refused: expect.stringMatching(/can't be changed/) });
  }
  expect(sessions.liveResume).not.toHaveBeenCalled();
});

it("a double tap on Continue live opens one session, also while the bot is letting go of it", async () => {
  let release!: () => void;
  const opens = sessions.liveResume.getMockImplementation()!;
  sessions.liveResume.mockImplementationOnce(async (...a: unknown[]) => { await new Promise<void>((r) => { release = r; }); return opens(...a); });
  const first = resume();
  expect(await resume()).toEqual({ refused: ALREADY_OPEN });
  rooms.subscribe(C, { mountId: "m3" });
  expect(await ask({ do: "resume", rowId: "ended" }, { mountId: "m3" }, -1)).toEqual({ refused: ALREADY_OPEN }); // another computer's tap (#1972)
  expect(ALREADY_OPEN).toBe("Already open in this chat.");
  release();
  expect(await first).toEqual({ ok: true });
  expect(await resume()).toEqual({ refused: ALREADY_OPEN });
  expect(sessions.liveResume.mock.calls).toEqual([[1, "m1", "cli-1"]]);
  expect(await resume("codex")).toEqual({ ok: true }); // another agent's
});

it("Continue live passes on why the registry refused, and may be tried again", async () => {
  sessions.liveResume.mockReturnValueOnce({ error: "Codex is still running it.", code: "cap" }).mockReturnValueOnce({ error: "Claude Code is still running in the Discord bot." });
  expect(await resume()).toEqual({ refused: "Codex is still running it.", code: "cap" });
  expect(await resume()).toEqual({ refused: "Claude Code is still running in the Discord bot." });
  expect(await resume()).toEqual({ ok: true });
});

it("a row with no session, or a session that wouldn't reopen, is gone", async () => {
  expect(await resume("said")).toMatchObject({ code: "gone" });
  expect(await resume("nope")).toMatchObject({ code: "gone" });
  adapters.rejectedReceipts(rooms.peek(C)!).add("cli-1");
  expect(await resume()).toEqual({ refused: "That session couldn't be reopened.", code: "gone" });
  expect(sessions.liveResume).not.toHaveBeenCalled();
  expect(adapters.rejectedReceipts(rooms.peek(D)!).size).toBe(0); // each room its own
});

it("a reopened session that fails before it ever ran is remembered as rejected", () => {
  open = [{ sessionId: "s2", agent: "claude", project: "/p", turns: 0, started: false, cli: "cli-1", reopened: true }];
  adapters.syncLives(C);
  adapters.observeLive(C, { type: "started", sessionId: "s2", agent: "claude", projectPath: "/p", waiting: true } as never);
  open = [];
  adapters.observeLive(C, { type: "ended", sessionId: "s2", agent: "claude", reason: "failed", error: "expired" } as never);
  expect([...adapters.rejectedReceipts(rooms.peek(C)!)]).toEqual(["cli-1"]);
});

it("a run from a project that isn't configured never opens, unless it's the linked thread's own", async () => {
  allowed = false;
  expect(await resume()).toEqual({ refused: "Claude Code's last session ran in /p, which isn't a configured project.", code: "project" });
  expect(sessions.liveResume).not.toHaveBeenCalled();
  rooms.peek(C)!.setBinding({ project: "/p", delivery: { state: "ok" } } as never);
  expect(await resume()).toEqual({ ok: true });
});

it("who Discord steers, and a message to the bot's session, go by the link they were made under", async () => {
  sessions.liveBoundSelect.mockReturnValueOnce({ threadAgent: { sessionId: "s1", cli: "claude" } }).mockReturnValueOnce({ error: "This chat isn't linked any more." });
  expect(await ask({ do: "steerDiscord", sessionId: "s1", generation: "g1" })).toEqual({ ok: true });
  expect(await ask({ do: "steerDiscord", sessionId: "s1", generation: "g0" })).toEqual({ refused: "This chat isn't linked any more." });
  expect(sessions.liveBoundSelect.mock.calls).toEqual([[1, "m1", "s1", "g1"], [1, "m1", "s1", "g0"]]);
  sessions.liveBotSteer.mockResolvedValueOnce({ ok: true });
  expect(await ask({ do: "botSteer", text: "stop", generation: "g1" })).toEqual({ ok: true });
  expect(sessions.liveBotSteer).toHaveBeenCalledWith(1, "m1", "stop", "g1");
});
