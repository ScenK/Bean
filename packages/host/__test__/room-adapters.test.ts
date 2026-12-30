import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { claimSchedulerLease, getDesktopChat, HOME_THREAD_ID, ownsSchedulerLease, type ChatItem, type ChatRequest, type ConverseResult, type LiveCli, type PlanUpdate } from "@bean/core";
import { THREAD_ITEMS_MAX, THREAD_LIVE_SLACK } from "@bean/core/chat-transcript";
import { buildRoomHandlers, ChatRoomStore, type ChatRoom } from "../src/chat-rooms.js";
import { createDelegateTasks } from "../src/delegate-tasks.js";
import { roomMetaGuard, type RoomCard, type RoomSend } from "../src/contract.js";
import { REMOTE_OPS } from "../src/remote.js";
import type { LiveStartResult } from "../src/live-tasks.js";
import { createRoomAdapters, type OpenSession, type RoomAdapters } from "../src/room-adapters.js";

const M = "c0000000-0000-4000-8000-000000000001"; // a chat window's mount
const A = "a0000000-0000-4000-8000-000000000001";
const B = "a0000000-0000-4000-8000-000000000002";
const NOW = "2026-12-01T10:00:00.000Z";
const IDLE = { working: false, live: false, awaiting: false };
const BUSY = { ...IDLE, working: true };
const ASKS = { ...IDLE, awaiting: true };

let file: string;
let rooms: ChatRoomStore;
let adapters: RoomAdapters;
let logged: { kind: string } | undefined;
let offRecord: boolean;
const listChanged = vi.fn();
const redeliver = vi.fn();
/** What the next turn, or the next confirmed card, does. */
let run: (req: ChatRequest) => Promise<ConverseResult>;
let act: () => Promise<unknown>;

/** The host's sessions, all in A. */
let open: OpenSession[];
const admitted = (sessionId: string, agent: string, more: Partial<OpenSession> = {}): void => {
  open = [...open.filter((o) => o.sessionId !== sessionId), { sessionId, agent: agent as LiveCli, project: "/p", turns: 0, started: false, ...more }];
  adapters.syncLives(A);
};
const make = (): RoomAdapters => {
  let n = 0;
  return createRoomAdapters({
    livesIn: (id) => (id === A ? open : []), redeliver, rooms, isIncognito: () => offRecord, beanName: () => "Bean", newId: () => `n${++n}`,
    threads: { bind: vi.fn(), offRecord: () => false, logOf: () => logged, holdersOf: () => [], logged: vi.fn() } as never,
    setIncognito: (_k, on) => { offRecord = on; },
    runner: { run: (_k, sent) => run(sent), refuse: () => undefined, cancelTask: vi.fn() },
    cards: { delegateRefusal: async () => undefined, delegate: () => act(), sproutRun: () => act(), todo: () => act() } as never,
  });
};
beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW) });
  file = join(mkdtempSync(join(tmpdir(), "bean-room-adapters-")), "bean.db");
  ownsSchedulerLease(file, "me"); // makes the tables
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
  listChanged.mockClear();
  redeliver.mockClear();
  rooms = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", listChanged, opened: (r) => adapters.syncLives(r.chatId) });
  open = [];
  logged = undefined;
  offRecord = false;
  adapters = make();
});
afterEach(() => {
  rooms.closeAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const room = (id = A): ChatRoom => rooms.open(id)!;
const items = (id = A): readonly ChatItem[] => room(id).state.items;
const saved = (id = A): ChatItem[] | undefined => { const r = getDesktopChat(file, id); return r && JSON.parse(r.itemsJson) as ChatItem[]; };
const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
/** A message to Bean, which `answer` answers. Throws why it is refused. */
const chat = async (message: string, id: string, answer: typeof run, more: Partial<RoomSend> = {}, m = M): Promise<void> => {
  run = answer;
  const r = adapters.turns.send(1, m, { chatId: A, mountId: m, clientMsgId: id, message, source: "typed", ...(rooms.open(more.chatId ?? A) ? {} : { create: {} }), ...more });
  if ("refused" in r) throw new Error(r.refused);
  await flush();
};
/** A tap on a card, which does `does`. */
const tap = async (cardId: string, does: typeof act, more: Partial<RoomCard> = {}): Promise<void> => {
  act = does;
  expect(await adapters.cards.confirm(1, () => M, { chatId: A, mountId: M, clientMsgId: crypto.randomUUID(), cardId, do: "confirm", ...more })).toMatchObject({ accepted: true });
  await flush();
};
const says = (reply: string, more: Partial<ConverseResult> = {}) => async (): Promise<ConverseResult> => ({ reply, ...more });
/** A finished turn, so a chat (with the cards `more` proposes) exists. */
const turn = async (more: Partial<ConverseResult> = {}, id = "t1"): Promise<ChatRoom> => {
  await chat("hi", id, says("hello", more));
  return room();
};
const card = (kind: ChatItem["kind"]) => items().find((it) => it.kind === kind)! as ChatItem & { id: string; state?: string; result?: string };
const deferred = <T>() => { let resolve!: (v: T) => void, reject!: (e: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

describe("a Bean turn", () => {
  test("the first message makes the chat, its row included, before the turn runs; the reply lands and is saved", async () => {
    const answer = deferred<ConverseResult>();
    expect(rooms.open(A)).toBeUndefined();
    await chat("hi", "t1", () => answer.promise);
    const user = { kind: "user", id: "t1", text: "hi", source: "typed", at: NOW };
    expect(items()).toEqual([user, { kind: "working", id: "n1", text: "Spinning up" }]);
    expect(room().rev).toBe(1);
    expect(room().activity).toEqual(BUSY);
    expect(getDesktopChat(file, A)).toMatchObject({ title: "hi" });
    expect(saved()).toMatchObject([{ id: "t1" }]);
    answer.resolve({ reply: "hello" });
    await flush();
    expect(items()).toEqual([user, { kind: "reply", id: "t1:reply", text: "hello", at: NOW, target: "desktop:t1:reply" }]);
    expect(room().activity).toEqual(IDLE);
    expect(saved()).toMatchObject([{ id: "t1" }, { id: "t1:reply", text: "hello" }]);
  });

  test("a skill's message names the chat by what was typed, not by its composed prompt", async () => {
    await chat("# deploy\nSteps: …", "t1", says("ok"), { source: "skill", display: "/deploy fix X" });
    expect(getDesktopChat(file, A)).toMatchObject({ title: "/deploy fix X" });
  });

  test("history, summary and delta come from the room", async () => {
    logged = { kind: "home" };
    await turn();
    await turn({ summary: { text: "they said hi", covers: 1 } }, "t2");
    const answer = vi.fn(says("yes"));
    await chat("more?", "t3", answer);
    const sent = answer.mock.calls[0]![0 as never] as ChatRequest;
    expect(sent.summary).toBe("they said hi");
    expect(sent.history!.map((t) => t.content)).toEqual(["hello", "hi", "hello"]);
    // Bean's own reply goes under the key the host logged it by, so it isn't logged twice.
    expect(sent.delta!.map((t) => t.key)).toEqual(["t1", "t1:reply", "t2", "t2:reply"]);
    expect(sent.gap).toBeUndefined();
  });

  test("an error, a lost answer and a Stop each leave their row, and nothing working", async () => {
    await chat("one", "t1", says("⚠️ no key", { error: "401" }));
    expect(items().map((it) => it.kind)).toEqual(["user", "status"]);
    await chat("two", "t2", async () => { throw new Error("boom"); });
    expect(items().at(-1)).toMatchObject({ kind: "status", tone: "error", text: expect.stringContaining("Bean couldn't answer: boom") });
    await chat("three", "t3", says("", { stopped: true }));
    expect(items().at(-1)).toMatchObject({ kind: "status", text: expect.stringMatching(/stopped/i) });
    expect(items().some((it) => it.kind === "working")).toBe(false);
    expect(room().activity).toEqual(IDLE);
  });

  test("a turn that ends without words says so once, also when the chat opens again; it isn't Bean's words, nor to try again (#1939)", async () => {
    await chat("remind me", "t1", says(" \n", { summary: { text: "they said hi", covers: 0 } }));
    const line = { kind: "status", tone: "info", text: "Bean finished without writing a reply." };
    const lines = () => items().filter((it) => it.kind === "status");
    expect(lines()).toEqual([{ ...line, id: expect.any(String) }]);
    rooms.closeAll();
    rooms = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", listChanged });
    adapters = make();
    expect(lines()).toMatchObject([line]);
    const answer = vi.fn(says("yes"));
    await chat("and?", "t2", answer);
    expect(JSON.stringify(answer.mock.calls[0]![0 as never])).not.toContain("without writing");
  });

  test.each<[string, Partial<ConverseResult>]>([
    ["a card", { proposedNote: { title: "N", body: "b" } as never }],
    ["a notice", { delegateNotice: "Not the same task." }],
    ["a receipt", { remembered: [{ text: "likes tea" } as never] }],
    ["an image", { generatedImages: [{ path: "/tmp/a.png" }] }],
    ["a continued run", { continuedDelegate: { taskId: "job", proposal: { cli: "claude", projectPath: "/p", instruction: "go" } as never } }],
    ["a failure", { error: "401" }],
    ["a Stop", { stopped: true }],
  ])("a wordless turn that left %s gets no extra line (#1939)", async (_what, more) => {
    await chat("hi", "t1", says("", more));
    expect(items()).toHaveLength(2);
    expect(JSON.stringify(items())).not.toContain("without writing");
  });

  test("a chat that can't be saved never was", async () => {
    new DatabaseSync(file).exec("CREATE TRIGGER no BEFORE INSERT ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const answer = vi.fn(says("x"));
    await expect(chat("hi", "t1", answer)).rejects.toThrow(/Couldn't save this chat: .*disk full/);
    expect(answer).not.toHaveBeenCalled();
    expect(rooms.open(A)).toBeUndefined();
  });

  test("an off-the-record first message makes a room in memory only", async () => {
    await chat("psst", "t1", says("ok"), { create: { incognito: true } });
    expect(items().map((it) => it.kind)).toEqual(["user", "reply"]);
    expect(room().meta).toMatchObject({ incognito: true, notSaved: true, dirty: false });
    vi.advanceTimersByTime(60_000);
    expect(saved()).toBeUndefined();
  });

  test("Home is there from the start: its first message makes the row, a second open changes nothing", async () => {
    await chat("hi", "t1", says("hello"), { chatId: HOME_THREAD_ID });
    const { rev } = room(HOME_THREAD_ID);
    expect(room(HOME_THREAD_ID).rev).toBe(rev);
    expect(saved(HOME_THREAD_ID)).toHaveLength(2);
  });

  test("a task chat spun off Home: Home gets one link, once its first message is in", async () => {
    await chat("hi", "t1", says("ok"), { create: { spinOff: { title: "Fix login" } } });
    await chat("more", "t2", says("ok"), { create: { spinOff: { title: "Fix login" } } });
    expect(getDesktopChat(file, A)).toMatchObject({ title: "Fix login" });
    expect(saved(HOME_THREAD_ID)).toMatchObject([{ kind: "task-link", threadId: A, title: "Fix login" }]);
    expect(saved(HOME_THREAD_ID)).toHaveLength(1);
  });

  test("a run's event for a window in no chat changes nothing", () => {
    adapters.observe(M, "delegate", { taskId: "x", type: "output", line: "l" });
    expect([...rooms.activeIds()]).toEqual([]);
  });

});

describe("cards", () => {
  test("note and skill: claimed by one tap, then saved; a failure offers it again", async () => {
    await turn({ proposedNote: { title: "Plan", body: "- a" }, proposedSkill: { name: "tidy", body: "x" } });
    expect(room().activity).toEqual(ASKS);
    const ref = { chatId: A, cardId: card("note").id };
    await expect(adapters.note("local", ref, "Plan", async () => { throw new Error("disk"); })).rejects.toThrow("disk");
    await expect(adapters.note("local", ref, "Plan", async () => { throw new Error("Plan changed since Bean read it"); })).rejects.toThrow("changed since");
    expect(JSON.stringify(items())).toContain("This note changed since Bean read it — ask again to redraft.");
    expect(card("note").state).toBe("pending");
    const { rev } = room();
    const slug = deferred<string>();
    const first = adapters.note("local", ref, "Plan", () => slug.promise);
    expect(card("note").state).toBe("saving");
    const second = vi.fn(async () => "s");
    await expect(adapters.note("local", ref, "Plan", second)).rejects.toThrow(/already used/);
    expect(second).not.toHaveBeenCalled();
    slug.resolve("plan");
    expect(await first).toBe("plan");
    expect(card("note").state).toBe("saved");
    expect(items().at(-1)).toMatchObject({ kind: "status", tone: "done", text: '✓ Saved to Notes — "Plan"' });
    expect(room().rev).toBeGreaterThan(rev);
    await adapters.skill("local", { chatId: A, cardId: card("skill").id }, "tidy", async () => undefined);
    expect(card("skill").state).toBe("saved");
    expect(room().activity).toEqual(IDLE);
    await expect(adapters.note("local", { chatId: A, cardId: "gone" }, "Plan", second)).rejects.toThrow(/isn't in this chat/);
  });

  test("a skill run never claims another kind of card", async () => {
    await turn({ proposedNote: { title: "Plan", body: "- a" } });
    const cardId = card("note").id;
    const none = vi.fn();
    await expect(chat("p", "t2", none, { source: "skill", cardId })).rejects.toThrow(/isn't in this chat/);
    expect(none).not.toHaveBeenCalled();
    expect(card("note").state).toBe("pending");
  });

  test("a start that carries an offer's card, as an app from before #1946 sends it, runs nothing and leaves the card", async () => {
    await turn({ proposedLiveSession: { projectPath: "/p", instruction: "fix" } });
    const none = vi.fn();
    const rows = items().length;
    expect(await adapters.liveStart(M, { agent: "claude", ask: "fix", projectPath: "/p", chatId: A, cardId: card("offer").id }, none)).toEqual({ error: "Update this app to start from that card." });
    expect(none).not.toHaveBeenCalled();
    expect(card("offer").state).toBe("pending");
    expect(items()).toHaveLength(rows);
  });

});

describe("a delegate run", () => {
  const propose = () => turn({ proposedDelegate: { projectPath: "/p", instruction: "fix", composedPrompt: "fix it" } });
  const start = (does: () => Promise<string>) => tap(card("delegate").id, does);

  test("started, output and done move its card; the run outlives the window", async () => {
    await propose();
    expect(room().activity).toEqual(ASKS);
    await start(async () => "k1");
    adapters.observe(M, "delegate", { taskId: "k1", type: "started", projectPath: "/p", instruction: "fix" });
    adapters.observe(M, "delegate", { taskId: "k1", type: "output", line: "working on it" });
    expect(card("delegate")).toMatchObject({ state: "running", taskId: "k1", tail: ["working on it"] });
    expect(room().activity).toEqual(BUSY);
    adapters.release(M);
    adapters.observe(M, "delegate", { taskId: "k1", type: "done", result: "fixed" });
    expect(rooms.peek(A)).toBeUndefined(); // nobody holds it now
    expect(card("delegate").state).toBe("done");
    expect(room().activity).toEqual(IDLE);
    expect(saved()!.find((it) => it.kind === "delegate")).toMatchObject({ state: "done" });
  });

  test("a run over before its start is answered still ends its card", async () => {
    await propose();
    await start(async () => {
      adapters.observe(M, "delegate", { taskId: "k1", type: "started", projectPath: "/p", instruction: "fix" });
      adapters.observe(M, "delegate", { taskId: "k1", type: "failed", message: "no such model" });
      return "k1";
    });
    expect(card("delegate")).toMatchObject({ state: "failed", taskId: "k1" });
    expect(room().activity).toEqual(IDLE);
  });

  test("the real registry: a run refused inside its own spawn fails its card (OpenCode with browser tools)", async () => {
    await propose();
    const tasks = createDelegateTasks({
      projectAllowed: async () => true, skillBrowser: async () => true, resolveCli: () => ({ cli: "opencode" }), newId: () => "k1", dir: join(file, ".."),
      send: (e) => adapters.observe(M, "delegate", e),
    });
    const asked = { projectPath: "/p", prompt: "fix it", instruction: "fix", skillName: "web", mountId: M };
    await start(() => tasks.start(asked));
    expect(card("delegate")).toMatchObject({ state: "failed", taskId: "k1" });
    expect(room().activity).toEqual(IDLE);
    expect(tasks.hasMount(M)).toBe(false);
  });

  test("cancelled, and a start that failed", async () => {
    await propose();
    await start(async () => { throw new Error("no cli"); });
    expect(card("delegate")).toMatchObject({ state: "failed", error: "no cli" });
    expect(room().activity).toEqual(IDLE);
    await turn({ proposedDelegate: { projectPath: "/p", instruction: "fix", composedPrompt: "fix it" } }, "t2");
    const again = items().findLast((it) => it.kind === "delegate")!;
    await tap(again.id, async () => "k1");
    adapters.observe(M, "delegate", { taskId: "k1", type: "cancelled" });
    expect(items().find((it) => it.id === again.id)).toMatchObject({ state: "cancelled" });
  });

});

describe("loopback", () => {
  test("claims are per chat, and the oldest go first", () => {
    expect(adapters.claimLoopback(A, "k")).toEqual({ claimed: true });
    expect(adapters.claimLoopback(B, "k")).toEqual({ claimed: true });
    for (let i = 0; i < 999; i++) adapters.claimLoopback(A, `x${i}`);
    expect(adapters.claimLoopback(B, "k")).toEqual({ claimed: false, duplicate: true });
    expect(adapters.claimLoopback(A, "k")).toEqual({ claimed: true });
  });
});

describe("sprout and todo cards", () => {
  const plan = { routine: "daily", action: "run" } as never;
  const end = (jobId: string) => ({ jobId, status: "ok" as const, text: "All good" });

  test("admitted by job id, ended by it; the end reaches a chat nobody has open", async () => {
    await turn({ sproutRun: plan });
    await tap(card("sprout").id, async () => ({ jobId: "j1" }));
    expect(card("sprout")).toMatchObject({ state: "running", jobId: "j1" });
    expect(room().activity).toEqual(BUSY);
    adapters.release(M);
    rooms.evict(A);
    adapters.deliverSprout(A, end("j1"), "daily");
    expect(card("sprout").state).toBe("done");
    expect(room().activity).toEqual(IDLE);
  });

  test("an end that beats the start's answer waits for it", async () => {
    await turn({ sproutRun: plan });
    await tap(card("sprout").id, async () => { expect(adapters.deliverSprout(A, end("j1"), "daily")).toBe(false); return { jobId: "j1" }; });
    expect(card("sprout").state).toBe("running");
    await vi.runAllTimersAsync();
    expect(redeliver).toHaveBeenCalled();
    adapters.deliverSprout(A, end("j1"), "daily");
    expect(card("sprout").state).toBe("done");
  });

  test("Check now and Schedule settle without a run", async () => {
    await turn({ sproutRun: plan });
    await adapters.sproutCheck("local", { chatId: A, cardId: card("sprout").id }, async () => ({ newItems: 0 }) as never);
    expect(card("sprout").state).toBe("done");
    await turn({ sproutRun: { name: "daily", mode: "once", at: NOW } as never }, "t2");
    const once = items().findLast((it) => it.kind === "sprout")!;
    await adapters.sproutOnce("local", { chatId: A, cardId: once.id }, async () => ({ status: "scheduled", at: NOW }) as never);
    expect(items().find((it) => it.id === once.id)).toMatchObject({ state: "scheduled" });
  });

  test("a todo queues, then its run's end settles it", async () => {
    await turn({ proposedTodo: { routine: "drain", text: "fix" } as never });
    await tap(card("todo").id, async () => ({ jobId: "j2", outcome: "queued", ahead: 2 }), { do: "queue" });
    expect(card("todo")).toMatchObject({ state: "queued", jobId: "j2", result: "Queued · 2 ahead — I'll report here when it runs." });
    adapters.deliverSprout(A, end("j2"), "drain");
    expect(card("todo").state).toBe("done");
  });
});

describe("live agents", () => {
  const started = (sessionId: string, agent: string) => { admitted(sessionId, agent); told(sessionId, agent); };
  const told = (sessionId: string, agent: string) => adapters.observeLive(A, { sessionId, agent, mountId: M, seq: 1, type: "started", projectPath: "/p", handedOver: 0 });
  const event = (sessionId: string, agent: string, e: object) => adapters.observeLive(A, { sessionId, agent, mountId: M, seq: 2, ...e });
  const start = (agent: string, more: object = {}, over: object = {}) => {
    const run = vi.fn(async (_req: unknown) => { started(`s-${agent}`, agent); return { sessionId: `s-${agent}`, handedOver: 0, ...over } as never; });
    return { run, res: adapters.liveStart(M, { agent, ask: "look", projectPath: "/p", chatId: A, userRowId: "u1", ...more }, run) };
  };

  test("one row for every agent it goes to, whichever leg comes first; Bean's leg joins it", async () => {
    await start("claude").res;
    await start("codex").res;
    await chat("look", "u1", says("me too"), { coRecipients: ["claude", "codex"] });
    const users = items().filter((it) => it.kind === "user");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ id: "u1", text: "look" });
    expect([...(users[0] as { targets: string[] }).targets].sort()).toEqual(["bean", "claude", "codex"]);
    expect(room().activity.live).toBe(true);
  });

  test("a reopened session that never opens gives back what only it was asked, and offers Retry on a shared message", async () => {
    await start("codex").res; // u1, shared below
    adapters.liveResume(M, "cli-old", undefined, () => { admitted("s-re", "claude"); return { sessionId: "s-re", agent: "claude", projectPath: "/p", scratch: false } as never; });
    const ok = () => ({ ok: true }) as never;
    adapters.liveSend(M, "s-re", "look", undefined, { chatId: A, userRowId: "u1", row: { text: "look" } } as never, ok);
    adapters.liveSend(M, "s-re", "just you", undefined, { chatId: A, userRowId: "u2", row: { text: "just you" } } as never, ok);
    expect(items().some((it) => it.id === "u2")).toBe(true);
    event("s-re", "claude", { type: "ended", reason: "failed", error: "Couldn't reopen that session." });
    expect(items().some((it) => it.id === "u2")).toBe(false);
    expect(items().find((it) => it.id === "u1")).not.toHaveProperty("targets", expect.arrayContaining(["claude"]));
    expect(items().filter((it) => it.kind === "status").slice(-2)).toMatchObject([
      { text: expect.stringMatching(/^Claude Code didn't get this: Couldn't reopen/), deliveryRetry: { rowId: "u1", agent: "claude" } },
      { text: "Couldn't reopen that session. Send it again to start a fresh Claude Code session." },
    ]);
  });

  test("a turn streams, lands and moves the agent's cursor; the end closes the session", async () => {
    await turn();
    const { run, res } = start("claude", {}, { handedOver: 2 });
    await res;
    expect((run.mock.calls[0]![0] as { history: unknown }).history).toHaveLength(2); // the room's own, handed over
    expect(items().some((it) => it.kind === "status" && it.text === "Handed over 2 messages → Claude Code")).toBe(true);
    expect(items().find((it) => it.id === "u1")).toHaveProperty("pending");
    event("s-claude", "claude", { type: "consumed", count: 1 });
    expect(items().find((it) => it.id === "u1")).not.toHaveProperty("pending");
    event("s-claude", "claude", { type: "text", text: "on it" });
    expect(room().activity).toEqual({ working: true, live: true, awaiting: false });
    event("s-claude", "claude", { type: "session", receipt: { sessionId: "cli1", agent: "claude", label: "claude" } });
    event("s-claude", "claude", { type: "turn", result: "fixed" });
    const reply = items().findLast((it) => it.kind === "reply");
    expect(reply).toMatchObject({ agent: "claude", text: "fixed", cursor: { session: "cli1" } });
    expect(room().activity).toEqual({ working: false, live: true, awaiting: false });
    event("s-claude", "claude", { type: "ended", reason: "stopped" });
    expect(items().at(-1)).toMatchObject({ kind: "status", text: "Claude Code ended (1 turn)", receipt: { sessionId: "cli1" } });
    expect(room().activity).toEqual(IDLE);
  });

  test("a send brings what the agent missed, from the room; a refused one leaves no message", async () => {
    await start("claude").res;
    event("s-claude", "claude", { type: "consumed", count: 1 });
    event("s-claude", "claude", { type: "turn", result: "ok" });
    await chat("and you?", "t2", says("fine"));
    const run = vi.fn((_d: unknown) => ({ caughtUp: 2 }) as never);
    adapters.liveSend(M, "s-claude", "go on", [{ role: "user", text: "forged" }], { userRowId: "u2" }, run);
    expect(run.mock.calls[0]![0]).toMatchObject([{ text: "and you?" }, { text: "fine" }]);
    expect(items().find((it) => it.id === "u2")).toMatchObject({ kind: "user", text: "go on", to: "claude" });
    adapters.liveSend(M, "s-claude", "more", undefined, { userRowId: "u3" }, () => ({ error: "Too many waiting." }));
    expect(items().some((it) => it.id === "u3")).toBe(false);
    expect(items().at(-1)).toMatchObject({ kind: "status", tone: "error", text: "Claude Code didn't get this: Too many waiting" });
  });

  test("a refusal with a long run of whitespace is trimmed in linear time (#1910)", async () => {
    await start("claude").res;
    const reason = "a" + "\t".repeat(80_000) + "b";
    vi.useRealTimers(); // the fake clock would read 0 ms
    const began = performance.now();
    adapters.liveSend(M, "s-claude", "more", undefined, { userRowId: "u2" }, () => ({ error: `${reason}.` }));
    expect(performance.now() - began).toBeLessThan(500); // backtracking took seconds
    const last = items().at(-1);
    expect(last?.kind === "status" && last.text === `Claude Code didn't get this: ${reason}`).toBe(true);
  });

  test("a reply passed on between agents has no user row", async () => {
    await start("claude").res;
    await start("codex", { userRowId: "u2" }).res;
    event("s-claude", "claude", { type: "consumed", count: 1 });
    event("s-claude", "claude", { type: "turn", result: "ok" });
    adapters.liveSend(M, "s-codex", "Claude Code said:", undefined, { relayed: "claude" }, () => ({ caughtUp: 1 }) as never);
    expect(items().filter((it) => it.kind === "user").map((it) => it.id)).toEqual(["u1", "u2"]);
    expect(items().some((it) => it.kind === "status" && it.text === "Claude Code → Codex")).toBe(true);
  });

  test("a late event reaches only the opening of the room that let its session in, and opens none (#1943)", async () => {
    await start("claude").res;
    const was = room();
    was.close();
    event("s-claude", "claude", { type: "text", text: "late" });
    expect(rooms.peek(A)).toBeUndefined();
    const now = room();
    const before = now.state.items;
    event("s-claude", "claude", { type: "text", text: "late" });
    event("s-claude", "claude", { type: "turn", result: "late" });
    expect(adapters.liveSend(M, "s-claude", "hi", undefined, { userRowId: "u9" }, () => ({ caughtUp: 0, truncated: false }))).toEqual({ caughtUp: 0, truncated: false });
    event("s-claude", "claude", { type: "ended", reason: "ended" });
    expect(now.state.items).toBe(before);
    expect(now.activity.live).toBe(false);
    event("s-other", "claude", { type: "text", text: "whose?" }); // no such session here
    expect(now.state.items).toBe(before);
  });

  test("one still starting is its admitting room's too: neither its start nor what follows lands in a later opening (#1943)", async () => {
    let answer!: (r: LiveStartResult) => void;
    const res = adapters.liveStart(M, { agent: "claude", ask: "look", projectPath: "/p", chatId: A, userRowId: "u1" }, () => { admitted("s1", "claude"); return new Promise((r) => { answer = r; }); });
    room().close();
    const now = room();
    const before = now.state.items;
    told("s1", "claude");
    event("s1", "claude", { type: "turn", result: "late" });
    answer({ sessionId: "s1", handedOver: 0 });
    await res;
    expect(now.state.items).toBe(before);
    expect(adapters.liveSend(M, "s1", "hi", undefined, { userRowId: "u9" }, () => ({ caughtUp: 0, truncated: false }))).toEqual({ caughtUp: 0, truncated: false });
    expect(now.state.items).toBe(before);
  });

  test("one Discord started with no room open is the first room's that opens: sends and events reach it (#1943)", async () => {
    await chat("hi", "u0", says("hello"));
    room().close();
    adapters = make();
    admitted("s1", "claude", { started: true, cli: "c1", turns: 2, receipt: { sessionId: "c1", agent: "claude", label: "claude · c1" } });
    told("s1", "claude");
    expect(rooms.peek(A)).toBeUndefined();
    adapters.view(M, A, () => rooms.subscribe(A, { mountId: M }));
    const sent = vi.fn(() => ({ caughtUp: 0, truncated: false }));
    expect(adapters.liveSend(M, "s1", "go on", undefined, { userRowId: "u1" }, sent)).toEqual({ caughtUp: 0, truncated: false });
    expect(items().find((it) => it.id === "u1")).toMatchObject({ text: "go on", live: { session: "c1", project: "/p" } });
    event("s1", "claude", { type: "consumed", count: 1 });
    event("s1", "claude", { type: "turn", result: "on it" });
    expect(items().some((it) => it.kind === "reply" && it.text === "on it")).toBe(true);
    event("s1", "claude", { type: "ended", reason: "ended" });
    expect(items().at(-1)).toMatchObject({ kind: "status", receipt: { sessionId: "c1" } });
  });

  test("a start the core refused leaves nothing open", async () => {
    await adapters.liveStart(M, { agent: "claude", ask: "look", projectPath: "/p", chatId: A, userRowId: "u1" }, async () => {
      admitted("s1", "claude");
      expect(room().activity.live).toBe(true);
      open = [];
      adapters.syncLives(A);
      expect(room().activity.live).toBe(false);
      return { error: "no" };
    });
  });

  test("a live push to a mount isn't told a second time; one no window holds still lands (#1943)", async () => {
    await start("claude").res;
    const push = { sessionId: "s-claude", agent: "claude", mountId: M, seq: 3, type: "turn", result: "once" };
    adapters.observeLive(A, push as never);
    adapters.observe(M, "live", push);
    expect(items().filter((it) => it.kind === "reply" && it.text === "once")).toHaveLength(1);
    expect(adapters.mountsOf(A)).toEqual([M]);
    rooms.open(A)!.setLive(true);
    adapters.release(M); // a linked chat's session runs on
    adapters.observeLive(A, { ...push, mountId: "", result: "while away" } as never);
    expect(rooms.peek(A)!.state.items.some((it) => it.kind === "reply" && it.text === "while away")).toBe(true);
  });

  test("a new chat whose only message the agent refused never was", async () => {
    const res = await adapters.liveStart(M, { agent: "claude", ask: "look", projectPath: "/p", chatId: A, spinOff: {} }, async () => ({ error: "no cli" }));
    expect(res).toEqual({ error: "no cli" });
    expect(rooms.open(A)).toBeUndefined();
    expect(saved()).toBeUndefined();
    expect(saved(HOME_THREAD_ID)).toBeUndefined();
  });
});

describe("a plan", () => {
  const state = (over: object) => ({ planId: "pl1", generation: 1, state: "running", stepIndex: 0, steps: [{ id: "s1", status: "running", rounds: 0 }], cause: "system", ...over }) as PlanUpdate;

  test("start, checkpoint and end move its card, whichever of the push and the answer comes first", async () => {
    await turn({ proposedPlan: { plan: { actionLine: "Ship it", steps: [{ id: "s1", kind: "agent", cli: "claude", instruction: "go", checkpoint: true }] } } as never });
    expect(room().activity).toEqual(ASKS);
    await adapters.planStart(M, async () => { adapters.observePlan(A, state({})); return { planId: "pl1" }; });
    expect(card("plan")).toMatchObject({ planId: "pl1", run: { state: "running" } });
    expect(room().activity.working).toBe(true);
    expect(room().meta.plan).toMatchObject({ planId: "pl1", state: "running", stepId: "s1", stepIndex: 0, totalSteps: 1 });
    adapters.observePlan(A, state({ generation: 2, state: "checkpoint", expiresAt: 99 }));
    expect(card("plan")).toMatchObject({ run: { state: "checkpoint", generation: 2 } });
    // It waits: no spinner, but it is said, and the chat can't be deleted from under it.
    const notice = { planId: "pl1", generation: 2, stepId: "s1", step: 1, state: "checkpoint", expiresAt: 99, cause: "system" };
    expect(room().activity).toEqual({ ...ASKS, plan: "checkpoint", planNotice: notice });
    expect(room().meta.plan).toEqual({ cardId: card("plan")!.id, planId: "pl1", state: "checkpoint", generation: 2, expiresAt: 99, stepId: "s1", stepIndex: 0, totalSteps: 1 });
    expect(roomMetaGuard(room().meta)).toBe(true);
    expect(rooms.blocksDelete(A, true)).toMatchObject({ running: true, reason: expect.stringMatching(/plan is waiting/) });
    // Work beside it still shows, and so does a paused step's command while it finishes.
    room().apply({ type: "delegate", step: "continued", id: "d1", taskId: "t1", proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" }, buffered: [] });
    expect(room().activity).toMatchObject({ working: true, awaiting: true, plan: "checkpoint" });
    room().apply({ type: "delegate", step: "event", id: "e1", event: { taskId: "t1", type: "cancelled" } });
    expect(room().activity.working).toBe(false);
    adapters.observePlan(A, state({ generation: 3, state: "paused", active: { kind: "command", command: "x" }, cause: "user" }));
    expect(room().activity).toMatchObject({ working: true, plan: "paused", planNotice: { state: "paused", cause: "user" } });
    adapters.observePlan(A, state({ generation: 4, state: "interrupted", stepIndex: null, expired: { stepIndex: 0 }, continuable: true }));
    expect(room().activity).toMatchObject({ working: false, planNotice: { state: "expired", step: 1 } });
    expect(room().activity.plan).toBeUndefined();
    adapters.release(M);
    adapters.observePlan(A, state({ generation: 5, state: "done", stepIndex: null, steps: [{ id: "s1", status: "done", rounds: 0 }] }));
    expect(card("plan")).toMatchObject({ run: { state: "done" } });
    expect(room().activity).toEqual(IDLE);
  });

  test("an interrupted plan's rest, offered by the window alone, joins the chat once it starts; a malformed one never does", async () => {
    await turn();
    const cardId = "again-1";
    await adapters.planStart(M, async () => ({ error: "bad plan" }), { plan: { steps: "x" }, cardId });
    expect(items().some((it) => it.kind === "plan")).toBe(false);
    const plan = { projectPath: "/p", steps: [{ id: "s1", kind: "delegate", cli: "claude", instruction: "go" }] };
    await adapters.planStart(M, async () => ({ planId: "pl2" }), { plan, cardId });
    expect(card("plan")).toMatchObject({ id: cardId, planId: "pl2", plan });
  });

  test("a start that's refused offers it again", async () => {
    await turn({ proposedPlan: { plan: { actionLine: "Ship it", steps: [] } } as never });
    await adapters.planStart(M, async () => ({ error: "busy" }));
    expect(room().activity).toEqual(ASKS);
  });
});

describe("a window's chat (#1890)", () => {
  test("a spun-off chat opens with the gathered context, told to Bean once", async () => {
    const answer = vi.fn(says("ok"));
    const spinOff = { title: "Fix login", brief: "They want SSO." };
    await chat("hi", "t1", answer, { create: { spinOff } });
    expect(items()[0]).toMatchObject({ kind: "summary", text: expect.stringContaining("They want SSO.") });
    expect((answer.mock.calls[0]![0 as never] as ChatRequest).summary).toContain("They want SSO.");
    await chat("more", "t2", says("ok"), { create: { spinOff } });
    expect(items().filter((it) => it.kind === "summary")).toHaveLength(1);
  });

  test("a reload takes only the view: the turn goes on, and the same mount views it again", async () => {
    const answer = deferred<ConverseResult>();
    await chat("hi", "t1", () => answer.promise);
    rooms.subscribe(A, { mountId: M });
    expect(adapters.leaveView(M)).toBe(true);
    expect(room().viewerIds()).toEqual([]);
    answer.resolve({ reply: "hello" });
    await flush();
    expect(rooms.subscribe(A, { mountId: M })).toMatchObject({ items: [{ id: "t1" }, { id: "t1:reply", text: "hello" }] });
    expect(adapters.leaveView("c0000000-0000-4000-8000-000000000009")).toBe(false); // no chat to come back to
  });

  test("a link's rows: refused thread, then linked, then unlinked with what the thread leaves", async () => {
    await turn();
    adapters.linked(M, { unlinked: true } as never, "ops");
    expect(items().at(-1)).toMatchObject({ kind: "status", link: { action: "retry" } });
    adapters.linked(M, { linked: { title: "ops", conversationId: "c1" } } as never);
    expect(items().filter((it) => it.kind === "status" && it.link)).toMatchObject([{ text: "Linked to Discord · #ops", link: { action: "open", conversationId: "c1" } }]);
    adapters.unlinked(M, { summary: "They shipped it.", reason: "unlinked", title: "ops" });
    expect(items().find((it) => it.kind === "summary")).toMatchObject({ text: "They shipped it." });
    adapters.adopted(A, { agent: "claude", sessionId: "s-123456" }, "ops");
    expect(items().at(-1)).toMatchObject({ kind: "status", text: "Claude Code session from #ops", receipt: { sessionId: "s-123456" } });
  });
});

// #1891: no op says a chat went off the record before it has a room, so its first message does.
describe("a chat private from its first message", () => {
  test("a live agent's start or a message makes it in memory only; turned off again it still isn't saved", async () => {
    await adapters.liveStart(M, { agent: "claude", ask: "look", projectPath: "/p", chatId: A, incognito: true }, async () => ({ sessionId: "s1", handedOver: 0 }) as never);
    expect(rooms.peek(A)).toMatchObject({ ephemeral: true, incognito: true });
    offRecord = false; // another window's
    await chat("hi", "t1", says("hello"), { chatId: B, create: { notSaved: true } }, "c0000000-0000-4000-8000-000000000002");
    expect(rooms.peek(B)).toMatchObject({ ephemeral: true, incognito: false });
    expect([getDesktopChat(file, A), getDesktopChat(file, B)]).toEqual([undefined, undefined]);
  });
});

test("an open chat is kept about as long as a saved one", async () => {
  await turn();
  for (let i = 0; i < THREAD_ITEMS_MAX + THREAD_LIVE_SLACK + 5; i++) room().apply({ type: "appendSystem", row: { kind: "status", id: `s${i}`, text: "x" } });
  expect(items().length).toBeLessThanOrEqual(THREAD_ITEMS_MAX + THREAD_LIVE_SLACK);
  expect(items().at(-1)).toMatchObject({ id: `s${THREAD_ITEMS_MAX + THREAD_LIVE_SLACK + 4}` });
});

// #1886: a client asks for things to happen; only the host says what became of the chat.
test("no remote op or handler takes a transcript action", () => {
  const src = (name: string): string => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
  expect(Object.keys(REMOTE_OPS).filter((k) => /mutate|transcript/i.test(k))).toEqual([]);
  for (const f of ["remote.ts", "contract.ts"]) expect(src(f), f).not.toMatch(/TranscriptAction|roomMutate|room\.apply|roomAdapters/);
  expect(Object.keys(buildRoomHandlers(rooms, { key: () => M, holder: () => 1 })).filter((k) => /mutate|apply/i.test(k))).toEqual([]);
});
