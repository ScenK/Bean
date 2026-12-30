import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { claimSchedulerLease, getDesktopChat, HOME_THREAD_ID, ownsSchedulerLease, type ChatItem, type ChatRequest, type ConverseResult } from "@bean/core";
import { THREAD_ITEMS_MAX, THREAD_LIVE_SLACK } from "@bean/core/chat-transcript";
import { buildRoomHandlers, ChatRoomStore, type ChatRoom } from "../src/chat-rooms.js";
import { createDelegateTasks } from "../src/delegate-tasks.js";
import { REMOTE_OPS } from "../src/remote.js";
import { createRoomAdapters, type RoomAdapters } from "../src/room-adapters.js";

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

const make = (): RoomAdapters => {
  let n = 0;
  return createRoomAdapters({
    redeliver, rooms, isIncognito: () => offRecord, beanName: () => "Bean", newId: () => `n${++n}`,
    threads: { bind: vi.fn(), offRecord: () => false, logOf: () => logged, holderOf: () => undefined, logged: vi.fn() } as never,
    setIncognito: (_k, on) => { offRecord = on; },
  });
};
beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW) });
  file = join(mkdtempSync(join(tmpdir(), "bean-room-adapters-")), "bean.db");
  ownsSchedulerLease(file, "me"); // makes the tables
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
  listChanged.mockClear();
  redeliver.mockClear();
  rooms = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", listChanged });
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
const req = (message: string, turnId: string, more: Partial<ChatRequest> = {}): ChatRequest => ({ history: [], message, turnId, source: "typed", chatId: A, ...more });
const says = (reply: string, more: Partial<ConverseResult> = {}) => async (): Promise<ConverseResult> => ({ reply, ...more });
/** A finished turn, so a chat (with the cards `more` proposes) exists. */
const turn = async (more: Partial<ConverseResult> = {}, id = "t1"): Promise<ChatRoom> => {
  await adapters.chat(M, req("hi", id), says("hello", more));
  return room();
};
const card = (kind: ChatItem["kind"]) => items().find((it) => it.kind === kind)! as ChatItem & { id: string; state?: string; result?: string };
const deferred = <T>() => { let resolve!: (v: T) => void, reject!: (e: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

describe("a Bean turn", () => {
  test("the first message makes the chat, its row included, before the turn runs; the reply lands and is saved", async () => {
    const answer = deferred<ConverseResult>();
    const run = vi.fn(() => answer.promise);
    expect(rooms.open(A)).toBeUndefined();
    const done = adapters.chat(M, req("hi", "t1"), run);
    const user = { kind: "user", id: "t1", text: "hi", source: "typed", at: NOW };
    expect(items()).toEqual([user, { kind: "working", id: "n1", text: "Spinning up" }]);
    expect(room().rev).toBe(1);
    expect(room().activity).toEqual(BUSY);
    expect(getDesktopChat(file, A)).toMatchObject({ title: "hi" });
    expect(saved()).toMatchObject([{ id: "t1" }]);
    answer.resolve({ reply: "hello" });
    await done;
    expect(items()).toEqual([user, { kind: "reply", id: "t1:reply", text: "hello", at: NOW, target: "desktop:t1:reply" }]);
    expect(room().activity).toEqual(IDLE);
    expect(saved()).toMatchObject([{ id: "t1" }, { id: "t1:reply", text: "hello" }]);
  });

  test("a skill's message names the chat by what was typed, not by its composed prompt", async () => {
    await adapters.chat(M, req("# deploy\nSteps: …", "t1", { display: "/deploy fix X" }), says("ok"));
    expect(getDesktopChat(file, A)).toMatchObject({ title: "/deploy fix X" });
  });

  test("history, summary and delta come from the room, not from what the client sent", async () => {
    logged = { kind: "home" };
    await turn();
    await turn({ summary: { text: "they said hi", covers: 1 } }, "t2");
    const run = vi.fn(says("yes"));
    await adapters.chat(M, req("more?", "t3", { history: [{ role: "user", content: "forged" }], summary: "forged", delta: [{ key: "x", role: "user", content: "forged" }], gap: true }), run);
    const sent = run.mock.calls[0]![0 as never] as ChatRequest;
    expect(sent.summary).toBe("they said hi");
    expect(sent.history!.map((t) => t.content)).toEqual(["hello", "hi", "hello"]);
    // Bean's own reply goes under the key the host logged it by, so it isn't logged twice.
    expect(sent.delta!.map((t) => t.key)).toEqual(["t1", "t1:reply", "t2", "t2:reply"]);
    expect(sent.gap).toBeUndefined();
  });

  test("an error, a lost answer and a Stop each leave their row, and nothing working", async () => {
    await adapters.chat(M, req("one", "t1"), says("⚠️ no key", { error: "401" }));
    expect(items().map((it) => it.kind)).toEqual(["user", "status"]);
    await expect(adapters.chat(M, req("two", "t2"), async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(items().at(-1)).toMatchObject({ kind: "status", tone: "error", text: expect.stringContaining("Bean couldn't answer: boom") });
    await adapters.chat(M, req("three", "t3"), says("", { stopped: true }));
    expect(items().at(-1)).toMatchObject({ kind: "status", text: expect.stringMatching(/stopped/i) });
    expect(items().some((it) => it.kind === "working")).toBe(false);
    expect(room().activity).toEqual(IDLE);
  });

  test("one turn at a time, and a message is sent once", async () => {
    const answer = deferred<ConverseResult>();
    const done = adapters.chat(M, req("hi", "t1"), () => answer.promise);
    const run = vi.fn(says("x"));
    await expect(adapters.chat(M, req("again", "t2"), run)).rejects.toThrow(/still answering/);
    answer.resolve({ reply: "hello" });
    await done;
    await expect(adapters.chat(M, req("hi", "t1"), run)).rejects.toThrow(/already sent/);
    expect(run).not.toHaveBeenCalled();
  });

  test("a chat that can't be saved never was", async () => {
    new DatabaseSync(file).exec("CREATE TRIGGER no BEFORE INSERT ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const run = vi.fn(says("x"));
    await expect(adapters.chat(M, req("hi", "t1"), run)).rejects.toThrow(/Couldn't save this chat: .*disk full/);
    expect(run).not.toHaveBeenCalled();
    expect(rooms.open(A)).toBeUndefined();
  });

  test("an off-the-record first message makes a room in memory only", async () => {
    await adapters.chat(M, req("psst", "t1", { incognito: true }), says("ok"));
    expect(items().map((it) => it.kind)).toEqual(["user", "reply"]);
    expect(room().meta).toMatchObject({ incognito: true, notSaved: true, dirty: false });
    vi.advanceTimersByTime(60_000);
    expect(saved()).toBeUndefined();
  });

  test("Home is there from the start: its first message makes the row, a second open changes nothing", async () => {
    await adapters.chat(M, req("hi", "t1", { chatId: HOME_THREAD_ID }), says("hello"));
    const { rev } = room(HOME_THREAD_ID);
    expect(room(HOME_THREAD_ID).rev).toBe(rev);
    expect(saved(HOME_THREAD_ID)).toHaveLength(2);
  });

  test("a task chat spun off Home: Home gets one link, once its first message is in", async () => {
    await adapters.chat(M, req("hi", "t1", { spinOff: { title: "Fix login" } }), says("ok"));
    await adapters.chat(M, req("more", "t2", { spinOff: { title: "Fix login" } }), says("ok"));
    expect(getDesktopChat(file, A)).toMatchObject({ title: "Fix login" });
    expect(saved(HOME_THREAD_ID)).toMatchObject([{ kind: "task-link", threadId: A, title: "Fix login" }]);
    expect(saved(HOME_THREAD_ID)).toHaveLength(1);
  });

  test("a request that names no chat, from a window that views none, runs as before", async () => {
    const run = vi.fn(says("x"));
    const r = { history: [{ role: "user" as const, content: "h" }], message: "m" };
    await adapters.chat(M, r, run);
    expect(run).toHaveBeenCalledWith(r);
    expect(() => adapters.observe(M, "delegate", { taskId: "x", type: "output", line: "l" })).not.toThrow();
  });
});

describe("cards", () => {
  const signal = { id: "c1", kind: "signal" as const, action: "set" as const, title: "release", change: "ready → hold", lines: [] };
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

  test("a skill run's card is claimed by the turn it starts", async () => {
    await turn({ proposedRun: { skillName: "tidy", projectPath: "", instruction: "go", composedPrompt: "p" } as never });
    const { id } = card("proposal");
    await adapters.chat(M, req("p", "t2", { source: "skill", cardId: id }), says("done"));
    expect(card("proposal").state).not.toBe("pending");
    await expect(adapters.chat(M, req("p", "t3", { source: "skill", cardId: id }), says("done"))).rejects.toThrow(/already used/);
  });

  test("a skill run or an agent hand-off never claims another kind of card", async () => {
    await turn({ proposedNote: { title: "Plan", body: "- a" } });
    const cardId = card("note").id;
    const run = vi.fn();
    await expect(adapters.chat(M, req("p", "t2", { source: "skill", cardId }), run)).rejects.toThrow(/already used/);
    expect(await adapters.liveStart(M, { agent: "claude", ask: "look", projectPath: "/p", chatId: A, cardId }, run)).toHaveProperty("error");
    expect(run).not.toHaveBeenCalled();
    expect(card("note").state).toBe("pending");
  });

  test("send, sprout draft and coordination cards are found by their host's own id", async () => {
    await turn({
      sendCard: { id: "p1", text: "yo", options: [] } as never, routineDraft: { id: "d1", name: "daily" } as never, coordinationCard: signal,
    });
    expect(room().activity).toEqual(ASKS);
    await adapters.send(M, "p1", async () => ({ ok: false as const, error: "offline" }));
    expect(card("send").state).toBe("pending");
    await adapters.send(M, "p1", async () => ({ ok: true as const, label: "#dev" }));
    expect(card("send").state).toBe("sent");
    await adapters.routineDraft(M, "d1", async () => ({ ok: true as const, name: "daily" }));
    expect(card("routine").state).toBe("saved");
    await adapters.coordination(M, "c1", async () => ({ done: true }));
    expect(card("coordination").state).toBe("done");
    expect(room().activity).toEqual(IDLE);
  });

  test("a coordination card's Cancel dismisses it", async () => {
    await turn({ coordinationCard: signal });
    await adapters.coordination(M, { cancel: "c1" }, async () => ({ done: true }));
    expect(card("coordination").state).toBe("dismissed");
  });
});

describe("a delegate run", () => {
  const propose = () => turn({ proposedDelegate: { projectPath: "/p", instruction: "fix", composedPrompt: "fix it" } });
  const start = (run: () => Promise<string>) => adapters.delegate(M, { projectPath: "/p", prompt: "fix it", instruction: "fix", chatId: A, cardId: card("delegate").id }, run);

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
    await expect(start(async () => { throw new Error("no cli"); })).rejects.toThrow("no cli");
    expect(card("delegate")).toMatchObject({ state: "failed", error: "no cli" });
    expect(room().activity).toEqual(IDLE);
    await turn({ proposedDelegate: { projectPath: "/p", instruction: "fix", composedPrompt: "fix it" } }, "t2");
    const again = items().findLast((it) => it.kind === "delegate")!;
    await adapters.delegate(M, { projectPath: "/p", prompt: "fix it", instruction: "fix", cardId: again.id }, async () => "k1");
    adapters.observe(M, "delegate", { taskId: "k1", type: "cancelled" });
    expect(items().find((it) => it.id === again.id)).toMatchObject({ state: "cancelled" });
  });

  test("a `/skill` run is a new chat's first message", async () => {
    await adapters.delegate(M, { projectPath: "/p", prompt: "fix it", instruction: "/fix", chatId: B, cardId: "d1" }, async () => "k1");
    expect(items(B)).toMatchObject([{ kind: "reply" }, { kind: "delegate", id: "d1", state: "running", taskId: "k1" }]);
    expect(saved(B)).toBeDefined();
  });
});

describe("loopback", () => {
  const outcome = (id: string, more: Partial<ChatRequest> = {}) => req("It finished.", id, { source: "loopback", settledTask: "k1", ...more });

  test("one per run: a reload, or the room evicted and opened again, gets the duplicate answer", async () => {
    await turn();
    const run = vi.fn(says("great"));
    expect(await adapters.chat(M, outcome("t2"), run)).toMatchObject({ reply: "great", loopback: { claimed: true } });
    const before = room().rev;
    expect(await adapters.chat(M, outcome("t3"), run)).toEqual({ reply: "", loopback: { claimed: false, duplicate: true } });
    expect(room().rev).toBe(before);
    adapters.release(M);
    expect(rooms.peek(A)).toBeUndefined();
    expect(await adapters.chat("c0000000-0000-4000-8000-000000000002", outcome("t4"), run)).toEqual({ reply: "", loopback: { claimed: false, duplicate: true } });
    expect(run).toHaveBeenCalledTimes(1);
    // A sprout's run is claimed by its job.
    const job = { settledTask: undefined, jobId: "j1" };
    const M2 = "c0000000-0000-4000-8000-000000000002";
    expect((await adapters.chat(M2, outcome("t5", job), run)).loopback).toEqual({ claimed: true });
    expect((await adapters.chat(M2, outcome("t6", job), run)).loopback).toEqual({ claimed: false, duplicate: true });
  });

  test("a duplicate gets its answer while the first is still running, the same turn sent again too; a refused turn claims nothing", async () => {
    const typed = deferred<ConverseResult>();
    const one = adapters.chat(M, req("hi", "t1"), () => typed.promise);
    const run = vi.fn(says("x"));
    await expect(adapters.chat(M, outcome("t2"), run)).rejects.toThrow(/still answering/);
    typed.resolve({ reply: "hello" });
    await one;
    const answer = deferred<ConverseResult>();
    const first = adapters.chat(M, outcome("t2"), () => answer.promise);
    for (const id of ["t2", "t3"]) expect(await adapters.chat(M, outcome(id), run)).toEqual({ reply: "", loopback: { claimed: false, duplicate: true } });
    answer.resolve({ reply: "great" });
    expect((await first).loopback).toEqual({ claimed: true });
    expect(run).not.toHaveBeenCalled();
  });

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
    const ref = { chatId: A, cardId: card("sprout").id };
    await adapters.sproutRun(M, ref, async () => ({ jobId: "j1" }));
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
    await adapters.sproutRun(M, { chatId: A, cardId: card("sprout").id }, async () => { expect(adapters.deliverSprout(A, end("j1"), "daily")).toBe(false); return { jobId: "j1" }; });
    expect(card("sprout").state).toBe("running");
    await vi.runAllTimersAsync();
    expect(redeliver).toHaveBeenCalled();
    adapters.deliverSprout(A, end("j1"), "daily");
    expect(card("sprout").state).toBe("done");
  });

  test("held is offered again; refused is over", async () => {
    await turn({ sproutRun: plan });
    const ref = { chatId: A, cardId: card("sprout").id };
    await adapters.sproutRun(M, ref, async () => ({ reason: "held", blocked: { on: "ready", text: "held", canForce: true } }));
    expect(card("sprout").state).toBe("pending");
    await adapters.sproutRun(M, ref, async () => ({ reason: "Paused" }));
    expect(card("sprout")).toMatchObject({ state: "done", result: "Paused" });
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
    await adapters.todo(M, { chatId: A, cardId: card("todo").id }, "queue", async () => ({ jobId: "j2", outcome: "queued", ahead: 2 }) as never);
    expect(card("todo")).toMatchObject({ state: "queued", jobId: "j2", result: "Queued · 2 ahead — I'll report here when it runs." });
    adapters.deliverSprout(A, end("j2"), "drain");
    expect(card("todo").state).toBe("done");
  });
});

describe("live agents", () => {
  const started = (sessionId: string, agent: string) => adapters.observe(M, "live", { sessionId, agent, mountId: M, seq: 1, type: "started", projectPath: "/p", handedOver: 0 });
  const event = (sessionId: string, agent: string, e: object) => adapters.observe(M, "live", { sessionId, agent, mountId: M, seq: 2, ...e });
  const start = (agent: string, more: object = {}, over: object = {}) => {
    const run = vi.fn(async (_req: unknown) => { started(`s-${agent}`, agent); return { sessionId: `s-${agent}`, handedOver: 0, ...over } as never; });
    return { run, res: adapters.liveStart(M, { agent, ask: "look", projectPath: "/p", chatId: A, userRowId: "u1", ...more }, run) };
  };

  test("one row for every agent it goes to, whichever leg comes first; Bean's leg joins it", async () => {
    await start("claude").res;
    await start("codex").res;
    await adapters.chat(M, req("look", "u1", { coRecipients: ["claude", "codex"] as never }), says("me too"));
    const users = items().filter((it) => it.kind === "user");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ id: "u1", text: "look" });
    expect([...(users[0] as { targets: string[] }).targets].sort()).toEqual(["bean", "claude", "codex"]);
    expect(room().activity.live).toBe(true);
  });

  test("a reopened session that never opens gives back what only it was asked, and offers Retry on a shared message", async () => {
    await start("codex").res; // u1, shared below
    adapters.liveResume(M, "cli-old", undefined, () => ({ sessionId: "s-re", agent: "claude", projectPath: "/p", scratch: false }) as never);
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
    await adapters.chat(M, req("and you?", "t2"), says("fine"));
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

  test("a new chat whose only message the agent refused never was", async () => {
    const res = await adapters.liveStart(M, { agent: "claude", ask: "look", projectPath: "/p", chatId: A, spinOff: {} }, async () => ({ error: "no cli" }));
    expect(res).toEqual({ error: "no cli" });
    expect(rooms.open(A)).toBeUndefined();
    expect(saved()).toBeUndefined();
    expect(saved(HOME_THREAD_ID)).toBeUndefined();
  });
});

describe("a plan", () => {
  const state = (over: object) => ({ mountId: M, planId: "pl1", generation: 1, state: "running", stepIndex: 0, steps: [{ id: "s1", status: "running", rounds: 0 }], cause: "system", ...over });

  test("start, checkpoint and end move its card, whichever of the push and the answer comes first", async () => {
    await turn({ proposedPlan: { plan: { actionLine: "Ship it", steps: [{ id: "s1", kind: "agent", cli: "claude", instruction: "go", checkpoint: true }] } } as never });
    expect(room().activity).toEqual(ASKS);
    await adapters.planStart(M, async () => { adapters.observe(M, "plan", state({})); return { planId: "pl1" }; });
    expect(card("plan")).toMatchObject({ planId: "pl1", run: { state: "running" } });
    expect(room().activity.working).toBe(true);
    adapters.observe(M, "plan", state({ generation: 2, state: "checkpoint" }));
    expect(card("plan")).toMatchObject({ run: { state: "checkpoint", generation: 2 } });
    adapters.release(M);
    adapters.observe(M, "plan", state({ generation: 3, state: "done", stepIndex: null, steps: [{ id: "s1", status: "done", rounds: 0 }] }));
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
    const run = vi.fn(says("ok"));
    const spinOff = { title: "Fix login", brief: "They want SSO." };
    await adapters.chat(M, req("hi", "t1", { spinOff }), run);
    expect(items()[0]).toMatchObject({ kind: "summary", text: expect.stringContaining("They want SSO.") });
    expect((run.mock.calls[0]![0 as never] as ChatRequest).summary).toContain("They want SSO.");
    await adapters.chat(M, req("more", "t2", { spinOff }), says("ok"));
    expect(items().filter((it) => it.kind === "summary")).toHaveLength(1);
  });

  test("a reload takes only the view: the turn goes on, and the same mount views it again", async () => {
    const answer = deferred<ConverseResult>();
    const done = adapters.chat(M, req("hi", "t1"), () => answer.promise);
    rooms.subscribe(A, { mountId: M });
    expect(adapters.leaveView(M)).toBe(true);
    expect(room().viewerIds()).toEqual([]);
    answer.resolve({ reply: "hello" });
    await done;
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
  test("a live agent's or a delegate's start makes it in memory only; turned off again it still isn't saved", async () => {
    await adapters.delegate(M, { projectPath: "/p", prompt: "go", instruction: "go", chatId: A, cardId: "d1", incognito: true } as never, async () => "task-1");
    expect(rooms.peek(A)).toMatchObject({ ephemeral: true, incognito: true });
    offRecord = false; // another window's
    await adapters.chat("c0000000-0000-4000-8000-000000000002", req("hi", "t1", { chatId: B, notSaved: true }), says("hello"));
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
