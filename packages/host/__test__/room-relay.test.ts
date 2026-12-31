import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimSchedulerLease, deleteDesktopChat, getDesktopChat, ownsSchedulerLease, saveDesktopChat, type LiveCli, type LiveSessionCallbacks } from "@bean/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildChatThreadHandlers } from "../src/chat.js";
import { ChatRoomStore, ROOM_GONE } from "../src/chat-rooms.js";
import { createChatSessions, type ChatSessions } from "../src/chat-sessions.js";
import { roomMetaGuard, roomRelayGuard } from "../src/contract.js";
import { createLiveTasks } from "../src/live-tasks.js";
import { createRoomAdapters } from "../src/room-adapters.js";
import { buildRoomLiveHandler } from "../src/room-live.js";
import { buildRoomRelayHandler, newRound, newTalk, RELAY_MAX, relayNext, replied, type Talk } from "../src/room-relay.js";

/** A round where replies were passed on already, unless `passed` says otherwise. */
const talk = (said: Array<[LiveCli, string]>, from: Talk = { ...newTalk(), passed: 1 }): Talk => said.reduce((t, [a, text]) => replied(t, a, text), from);

describe("relayNext", () => {
  it("hands the newest reply to the agent quiet the longest", () => {
    expect(relayNext(talk([["codex", "a"], ["claude", "b"], ["agy", "c"]]), ["claude", "codex", "agy"])).toEqual({ from: "agy", to: "codex" });
    expect(relayNext(talk([["claude", "a"]]), ["claude", "codex"])).toEqual({ from: "claude", to: "codex" });
    expect(relayNext(newTalk(), ["claude", "codex"])).toBeUndefined();
  });
  it("ends once every agent has nothing to add", () => {
    const two = talk([["claude", "a"], ["codex", "agreed\n\n🤝\n"]]);
    expect(relayNext(two, ["claude", "codex"])).toEqual({ from: "codex", to: "claude" }); // one mark isn't enough
    expect(relayNext(talk([["claude", "🤝"]], two), ["claude", "codex"])).toBe("done");
    expect(relayNext(talk([["claude", "but Z"], ["codex", "🤝"]], two), ["claude", "codex"])).toEqual({ from: "codex", to: "claude" });
    expect(relayNext(two, ["claude", "codex", "agy"])).toEqual({ from: "codex", to: "agy" });
    expect(relayNext(talk([["agy", "🤝"]], two), ["claude", "codex", "agy"])).toEqual({ from: "agy", to: "claude" });
    expect(relayNext(talk([["agy", "🤝"], ["claude", "🤝"]], two), ["claude", "codex", "agy"])).toBe("done");
    expect(relayNext(talk([["codex", "🤝"]], two), ["claude", "codex", "agy"])).toEqual({ from: "codex", to: "agy" }); // the same agent twice
    expect(relayNext(talk([["claude", "a"], ["codex", "🤝 but one thing"]]), ["claude", "codex"])).toEqual({ from: "codex", to: "claude" });
  });
  it("a new round forgets earlier marks, and one on an answer to the user doesn't count", () => {
    const again = newRound(talk([["claude", "a"], ["codex", "🤝"]]));
    expect(relayNext(again, ["claude", "codex"])).toEqual({ from: "codex", to: "claude" });
    expect(relayNext(talk([["agy", "🤝"]], { ...again, passed: 1 }), ["claude", "codex", "agy"])).toEqual({ from: "agy", to: "claude" });
    expect(relayNext(talk([["codex", "🤝"]], newTalk()), ["claude", "codex"])).toEqual({ from: "codex", to: "claude" });
  });
});

// The loop on real rooms, real chat sessions and a real session registry; only the CLIs are fake.
const C = "a0000000-0000-4000-8000-00000000000a";
const [M1, M2] = ["c0000000-0000-4000-8000-000000000001", "c0000000-0000-4000-8000-000000000002"] as const;
const PAUSED = "Paused — send a message to go on.";
const PLAN_WAITS = "Let them talk waits while the plan runs.";
let dbFile: string;
let rooms: ChatRoomStore;
let adapters: ReturnType<typeof createRoomAdapters>;
let live: ReturnType<typeof createLiveTasks>;
let sessions: ChatSessions;
let switchTo: ReturnType<typeof buildRoomRelayHandler>;
let control: ReturnType<typeof buildRoomLiveHandler>;
let cbs: Partial<Record<LiveCli, LiveSessionCallbacks>>;
let sent: { to: LiveCli; text: string }[];
let takes: boolean; // what an engine's send answers
let latch: string | undefined;
const steer = vi.fn();
const talked = vi.fn();
const agentWaits = vi.fn();

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
const room = () => rooms.peek(C)!;
const relay = () => room().meta.relay;
const said = () => room().state.items.flatMap((it) => (it.kind === "status" ? [it.text] : []));
const idOf = (agent: LiveCli) => live.liveOf(C).find((l) => l.agent === agent)!.sessionId;
const start = async (agent: LiveCli, ask: string): Promise<void> => {
  expect(await sessions.liveStart(1, M1, { chatId: C, agent, projectPath: "/p", ask })).toHaveProperty("sessionId");
};
const send = (agent: LiveCli, text: string) => sessions.liveSend(1, M1, idOf(agent), text);
/** `agent` picks up what it was sent and its turn ends. */
const reply = async (agent: LiveCli, result: string, extra: object = {}): Promise<void> => {
  cbs[agent]!.onConsumed!(1);
  cbs[agent]!.onTurnComplete({ result, ...extra });
  await flush();
};
const flip = async (enabled = true, over: object = {}) => {
  const r = await switchTo(1, { chatId: C, incarnation: room().incarnation, mountId: M1, clientMsgId: randomUUID(), enabled, ...over });
  await flush();
  return r;
};
const stop = async (agent: LiveCli) => {
  const l = live.liveOf(C).find((x) => x.agent === agent)!;
  return control(1, { chatId: C, incarnation: room().incarnation, mountId: M1, clientMsgId: randomUUID(), do: "interrupt", sessionId: l.sessionId, turns: l.turns });
};
const plan = (state: string) => room().apply({ type: "card", step: "propose", cards: [{ kind: "plan", id: "plan", state: "started", planId: "x", plan: { projectPath: "/p", steps: [] }, run: { state, steps: [] } } as never] });
const planOver = async (): Promise<void> => {
  await adapters.planControl(M1, "x", async () => ({ error: "over", gone: true }) as never);
  await flush();
};

beforeEach(async () => {
  agentWaits.mockClear();
  const dir = mkdtempSync(join(tmpdir(), "bean-room-relay-"));
  dbFile = join(dir, "bean.db");
  ownsSchedulerLease(dbFile, "me"); // makes the tables
  claimSchedulerLease(dbFile, "me", "me", Date.now(), 90_000);
  [cbs, sent, takes, latch] = [{}, [], true, undefined];
  let n = 0;
  live = createLiveTasks({
    dir, enabledClis: () => ["claude", "codex", "opencode"], cliModels: () => [], projectAllowed: async () => true, scratchPath: "/scratch", findResumable: () => ({ refusal: "none" }),
    send: (e, chatId) => adapters.observeLive(chatId, e), onChange: (id) => { adapters.syncLives(id); rooms.livesChanged(id); }, newId: () => `s${++n}`,
    engine: (req, cb) => {
      const cli = req.cli as LiveCli;
      cbs[cli] = cb;
      return { pid: undefined, send: (text) => { if (takes) sent.push({ to: cli, text }); return takes; }, interrupt: () => true, stop: () => cb.onExit() };
    },
  });
  rooms = new ChatRoomStore({ dbFile, leaseHolder: () => "me", push: () => true, liveOf: (id) => live.liveOf(id), talked });
  const threads = buildChatThreadHandlers({
    dbFile, getDesktopChat, blocksDelete: rooms.blocksDelete.bind(rooms), deleteDesktopChat: (f, id) => { deleteDesktopChat(f, id); },
    starDesktopChat: () => undefined, renameDesktopChat: () => undefined, groupDesktopChats: () => [], renameDesktopChatGroup: () => [], listDesktopChats: () => [],
  });
  adapters = createRoomAdapters({
    notices: { turnOver: vi.fn(), agentWaits }, rooms, threads, livesIn: live.openIn, beanName: () => "Bean", isIncognito: () => false, setIncognito: () => {},
    relaySend: (chatId, id, text, delta) => live.send({ chatId, clientId: -1, mountId: "" }, id, text, delta),
  });
  sessions = createChatSessions({
    rooms: adapters, threads, liveTasks: live, plans: { steer, release: vi.fn(), observe: vi.fn() } as never, memory: { open: vi.fn(), release: vi.fn(), isIncognito: () => false } as never,
    sends: { release: vi.fn() }, routineDrafts: { release: vi.fn() }, coordination: { release: vi.fn() } as never, delegateTasks: { cancelMount: vi.fn(), busy: () => false } as never,
    isChatClient: () => true, push: vi.fn(), chat: vi.fn() as never, linkedNote: async () => undefined, sproutRun: vi.fn() as never,
  } as never);
  const fence = { rooms, adapters, sessions };
  switchTo = buildRoomRelayHandler({ ...fence, relay: adapters.relay, refuseStart: () => latch });
  control = buildRoomLiveHandler({ ...fence, isOpen: () => true, projectOf: () => undefined, projectAllowed: async () => true, projectView: (path) => ({ path, name: path }) });
  saveDesktopChat(dbFile, { id: C, title: "work", itemsJson: "[]" });
  sessions.attach(1, M1);
  sessions.attach(1, M2);
  rooms.subscribe(C, { mountId: M1 });
  await start("claude", "idea?");
  await reply("claude", "do X");
  await start("codex", "and you?");
  await reply("codex", "do Y");
  steer.mockClear();
  talked.mockClear();
});
afterEach(() => rooms.closeAll());

it("takes only its own shape, from a window in the chat on the room it has, and runs each request once", async () => {
  const req = { chatId: C, incarnation: room().incarnation, mountId: M1, clientMsgId: randomUUID(), enabled: true };
  expect(roomRelayGuard(req)).toBe(true);
  for (const bad of [{ ...req, enabled: "on" }, { ...req, enabled: undefined }, { ...req, max: 99 }, { ...req, chatId: "x" }]) expect(roomRelayGuard(bad), JSON.stringify(bad)).toBe(false);
  expect(await flip(true, { incarnation: randomUUID() })).toEqual({ refused: ROOM_GONE, code: "gone" });
  expect(await flip(true, { mountId: M2 })).toMatchObject({ refused: ROOM_GONE });
  expect(relay()).toBeUndefined();
  const { clientMsgId } = req;
  expect(await flip(true, { clientMsgId })).toEqual({ ok: true });
  await flip(false);
  expect(await flip(true, { clientMsgId })).toEqual({ ok: true }); // a late repeat
  expect(relay()).toBeUndefined();
});

it("off: nothing is passed on. On: the newest reply goes over, each answer goes back, until both are done, which turns it off", async () => {
  expect(sent).toEqual([]);
  expect(relay()).toBeUndefined();
  await flip();
  expect(relay()).toEqual({ enabled: true, passed: 1, max: 10 });
  expect(roomMetaGuard(room().meta)).toBe(true);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.to).toBe("claude");
  expect(sent[0]!.text).toContain("Codex replied in this chat");
  expect(said()).toContain("Codex → Claude Code");
  await reply("claude", "Y, but Z");
  expect(sent[1]!.to).toBe("codex");
  expect(relay()).toMatchObject({ passed: 2 });
  await reply("codex", "No, not Z. Your call?\n🤝");
  expect(sent[2]!.to).toBe("claude"); // a mark on a disagreement doesn't cut the other one off
  await reply("claude", "Still Z");
  expect(sent[3]!.to).toBe("codex");
  await reply("codex", "Agreed.\n🤝");
  await reply("claude", "🤝");
  expect(sent).toHaveLength(5);
  expect(relay()).toBeUndefined();
  expect(said().at(-1)).toBe("Claude Code and Codex are done — over to you.");
  // The next answer is the user's; turned back on, it goes over.
  send("claude", "and tests?");
  await reply("claude", "yes");
  expect(sent.map((s) => s.to)).toEqual(["claude", "codex", "claude", "codex", "claude", "claude"]);
  await flip();
  expect(sent.at(-1)!.to).toBe("codex");
  expect(relay()).toMatchObject({ passed: 1 });
});

it("a passed-on reply never steers a plan, writes no user row and starts no memory episode", async () => {
  const users = () => room().state.items.filter((it) => it.kind === "user").length;
  const before = users();
  await flip();
  await reply("claude", "one");
  await reply("codex", "two");
  expect(sent).toHaveLength(3);
  expect(steer).not.toHaveBeenCalled();
  expect(users()).toBe(before);
  expect(talked.mock.calls.length).toBeGreaterThan(0);
  expect(talked.mock.calls.every(([, typed]) => typed === false)).toBe(true); // only typed words start one
  send("claude", "mine");
  expect(steer).toHaveBeenCalledTimes(1);
});

it(`turns off after ${RELAY_MAX} replies, and turning it back on goes on`, async () => {
  await flip();
  for (let i = 0; i < RELAY_MAX; i++) await reply(i % 2 ? "codex" : "claude", `point ${i}`);
  expect(sent).toHaveLength(RELAY_MAX);
  expect(relay()).toBeUndefined();
  expect(said().at(-1)).toBe("Claude Code and Codex paused after 10 replies — turn Let them talk back on to continue.");
  await flip();
  expect(sent).toHaveLength(RELAY_MAX + 1);
  expect(relay()).toMatchObject({ passed: 1 });
});

it("Stop pauses it at once, also when the turn just made it or the other agent finishes later, until the user speaks", async () => {
  await flip(); // claude is answering
  send("codex", "and?");
  expect(await stop("claude")).toEqual({ ok: true });
  expect(relay()).toMatchObject({ paused: true });
  expect(said().filter((t) => t === PAUSED)).toHaveLength(1);
  await reply("claude", "just made it");
  await reply("codex", "mine");
  expect(sent).toHaveLength(2);
  send("claude", "go on");
  expect(relay()).toEqual({ enabled: true, passed: 0, max: 10 });
  await reply("claude", "ok");
  expect(sent).toHaveLength(4);
  expect(sent[3]!.to).toBe("codex");
  expect(said().filter((t) => t === PAUSED)).toHaveLength(1);
});

it.each([["interrupted", "half", { interrupted: true }], ["failed", "oops", { failed: "limit" }], ["empty", "", {}]])("a turn that ended %s is not passed on", async (_what, text, extra) => {
  await flip();
  await reply("claude", text, extra);
  expect(sent).toHaveLength(1);
  expect(relay()).toMatchObject({ paused: true });
  expect(said().at(-1)).toBe(PAUSED);
});

it("a user message goes first: nothing is passed on while one waits or an agent works", async () => {
  await flip(); // claude is answering
  send("claude", "wait");
  send("codex", "one more thing");
  await reply("claude", "first");
  expect(sent).toHaveLength(3); // claude has the user's to answer
  await reply("claude", "second");
  expect(sent).toHaveLength(3); // codex still works
  await reply("codex", "third");
  expect(sent).toHaveLength(4);
  expect(sent[3]!.to).toBe("claude");
  expect(sent[3]!.text).toContain("Codex replied");
});

it("a leg that can't be sent pauses it with a line instead of trying again", async () => {
  takes = false;
  await flip();
  expect(relay()).toMatchObject({ paused: true });
  expect(said().at(-1)).toMatch(/^Claude Code didn't get Codex's reply: .*\. Paused — send a message to go on\.$/);
  takes = true;
  await flush();
  expect(sent).toEqual([]);
});

it.each(["running", "paused", "checkpoint"])("waits for a plan that is %s, says so once, and goes on after it", async (state) => {
  plan(state);
  await flip();
  expect(sent).toEqual([]);
  send("claude", "hm");
  await reply("claude", "hm yes");
  expect(sent).toHaveLength(1);
  expect(said().filter((t) => t === PLAN_WAITS)).toHaveLength(1);
  await planOver();
  expect(sent).toHaveLength(2);
  expect(sent[1]!.to).toBe("codex");
});

it("only sessions the user messaged take part, and it goes off with one of them left", async () => {
  await live.start({ chatId: C, clientId: 1, mountId: M1 }, { agent: "opencode", projectPath: "/p", ask: "a plan's step" });
  await reply("opencode", "step done");
  await flip();
  expect(sent.map((s) => s.to)).toEqual(["claude"]); // codex → claude, never opencode's
  live.stop({ chatId: C, clientId: 1, mountId: M1 }, idOf("codex"));
  await flush();
  expect(relay()).toBeUndefined();
  expect(said()).not.toContain(PAUSED);
  await reply("claude", "alone");
  expect(sent).toHaveLength(1);
  expect(await flip()).toEqual({ refused: "Message two agents here first." });
});

it("goes on with no window looking, and keeps its room", async () => {
  await flip();
  const { incarnation } = room();
  rooms.unsubscribe(room().cursor, M1);
  await reply("claude", "one");
  await reply("codex", "two");
  expect(sent).toHaveLength(3);
  expect(rooms.subscribe(C, { mountId: M1 })).toMatchObject({ incarnation, meta: { relay: { passed: 3 } } });
});

it("holds its room while it is on", async () => {
  const r = rooms.create("a0000000-0000-4000-8000-00000000000b", { title: "x" });
  expect(r.held).toBe(false);
  r.relay = { enabled: true, passed: 0, max: 10 };
  expect(r.held).toBe(true);
});

it("a lost lease or a core update turns it off with a line, and an update lets nobody turn it on", async () => {
  await flip();
  latch = "Bean is updating.";
  adapters.relay.stopAll("Let them talk is off: Bean is updating.");
  expect(relay()).toBeUndefined();
  expect(said().at(-1)).toBe("Let them talk is off: Bean is updating.");
  await reply("claude", "one");
  expect(sent).toHaveLength(1);
  expect(await flip()).toEqual({ refused: latch });
  rooms.leaseLost();
  latch = undefined;
  expect(await flip()).toEqual({ refused: expect.stringMatching(/can't be changed/) });
});

it("is off after a restart, and its lines are still there", async () => {
  await flip();
  expect(relay()).toBeDefined();
  rooms.closeAll();
  rooms = new ChatRoomStore({ dbFile, leaseHolder: () => "me" });
  expect(rooms.open(C)!.meta.relay).toBeUndefined();
  expect(said().at(-1)).toBe("Codex → Claude Code");
});

it("an agent is said to wait for the user only when nothing goes on without them (#1979)", async () => {
  agentWaits.mockClear();
  await send("claude", "look");
  await reply("claude", "done");
  expect(agentWaits.mock.calls).toEqual([[C, "claude", `${idOf("claude")}:${live.liveOf(C).find((l) => l.agent === "claude")!.turns}`]]);
  await send("claude", "stop");
  await reply("claude", "", { interrupted: true });
  expect(agentWaits).toHaveBeenCalledOnce();
  await send("codex", "look too");
  await reply("codex", "seen");
  expect(agentWaits).toHaveBeenCalledTimes(2);
  await send("claude", "a step");
  plan("running"); // its steps' turns: the plan tells of itself
  await reply("claude", "step done");
  expect(agentWaits).toHaveBeenCalledTimes(2);
  plan("done");
  await flip();
  await send("claude", "talk");
  await reply("claude", "and you, codex?");
  expect(agentWaits).toHaveBeenCalledTimes(2); // passed on to codex
});
