import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chatPlanProgress, claimSchedulerLease, HOME_THREAD_ID, openChatPlan, ownsSchedulerLease, saveChatPlan, saveDesktopChat, type ChatItem, type CommandStepOutcome, type DeviceKind,
  type InteractivePlan, type PlanProgress, type PlanState,
} from "@bean/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatRoomStore, ROOM_GONE } from "../src/chat-rooms.js";
import { roomCardGuard, roomPlanGuard, type RoomCard, type RoomPlan, type RoomPlanDo } from "../src/contract.js";
import { createPlanTasks, type PlanTasks } from "../src/plan-tasks.js";
import { createRoomAdapters, type RoomAdapters } from "../src/room-adapters.js";
import { buildRoomCardHandler } from "../src/room-cards.js";
import { buildRoomPlanHandler } from "../src/room-plan.js";

// A chat's plan, from its card's Start to its last control, on a real room store and a real executor (#1949).
const [C, M1, M2] = ["a0000000-0000-4000-8000-00000000000a", "m1", "m2"];
const P = "/p";
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
const PLAN: InteractivePlan = { projectPath: P, steps: [
  { kind: "command", id: "a", command: "make" }, { kind: "command", id: "b", command: "push", checkpoint: "push" }, { kind: "command", id: "c", command: "check" },
] };

let dbFile: string;
let rooms: ChatRoomStore;
let adapters: RoomAdapters;
let plans: PlanTasks;
let handle: ReturnType<typeof buildRoomPlanHandler>;
let latch: string | undefined;
let allow: Promise<boolean>;
let commands: { command: string; done: (o: CommandStepOutcome) => void }[];
let finale: Promise<{ body: string }>;
const createSprout = vi.fn();
const archiveNote = vi.fn();
const starts = vi.fn();

beforeEach(() => {
  dbFile = join(mkdtempSync(join(tmpdir(), "bean-room-plan-")), "bean.db");
  ownsSchedulerLease(dbFile, "me"); // makes the tables
  claimSchedulerLease(dbFile, "me", "me", Date.now(), 90_000);
  [latch, allow, commands, finale] = [undefined, Promise.resolve(true), [], Promise.resolve({ body: "b" })];
  createSprout.mockReset().mockResolvedValue(undefined);
  archiveNote.mockReset().mockResolvedValue(true);
  starts.mockReset();
  rooms = new ChatRoomStore({ dbFile, leaseHolder: () => "me", shellOf: (m) => (m === M2 ? "phone" : "local"), deviceOf: (s): DeviceKind => (s === "phone" ? "ios" : "mac") });
  let n = 0;
  plans = createPlanTasks({
    live: { start: vi.fn(), send: vi.fn(), resume: vi.fn(), stop: vi.fn(), interrupt: () => true, sessionOf: () => undefined, turnsOf: () => undefined } as never,
    ownerOf: (chatId) => ({ chatId, clientId: 1, mountId: M1 }), saved: (id) => rooms.peek(id)?.ephemeral === false, enabledClis: () => ["claude", "codex"], projectAllowed: () => allow,
    runCommand: (command, { signal }) => new Promise((done, fail) => { commands.push({ command, done }); signal.addEventListener("abort", () => fail(new Error("stopped"))); }),
    evaluate: vi.fn(), summarize: () => finale, saveNote: async () => "note-1", archiveNote, createSprout, refuseStart: () => latch,
    push: (id, e) => adapters.observePlan(id, e), newId: () => `plan-${++n}`,
  });
  adapters = createRoomAdapters({
    rooms, livesIn: () => [], beanName: () => "Bean", isIncognito: () => false, setIncognito: () => {},
    threads: { bind: vi.fn(), offRecord: () => false, logOf: () => undefined, holdersOf: () => [], logged: vi.fn() } as never,
    runner: { run: vi.fn(), refuse: () => latch, cancelTask: vi.fn() },
    cards: { plan: (id: string, plan: InteractivePlan, cardId: string) => { starts(plan); return plans.start(id, plan, cardId); }, planProgress: (id: string) => chatPlanProgress(dbFile, id) } as never,
  });
  handle = buildRoomPlanHandler({ rooms, adapters, plans, sessions: { key: (_c: unknown, m: unknown) => m as string } as never, refuseStart: () => latch });
  saveDesktopChat(dbFile, { id: C, title: "work", itemsJson: "[]" });
  rooms.subscribe(C, { mountId: M1 });
  rooms.subscribe(C, { mountId: M2 });
});
afterEach(() => { plans.releaseAll(); rooms.closeAll(); });

const room = () => rooms.peek(C)!;
const card = (id = "card") => room().state.items.find((it): it is Extract<ChatItem, { kind: "plan" }> => it.kind === "plan" && it.id === id);
const at = () => room().meta.plan;
const propose = (over: object = {}, id = "card") => room().apply({ type: "card", step: "propose", cards: [{ kind: "plan", id, plan: PLAN, state: "pending", ...over } as ChatItem] });
const tap = async (over: Partial<RoomCard> = {}, m = M1) => buildRoomCardHandler(adapters.cards, (_c, x) => x as string)(m === M1 ? 1 : 2, {
  chatId: C, incarnation: room().incarnation, mountId: m, clientMsgId: randomUUID(), cardId: "card", do: "confirm", ...over,
});
const ask = (what: RoomPlanDo, m = M1, over: object = {}) =>
  handle(m === M1 ? 1 : 2, { chatId: C, incarnation: room().incarnation, mountId: m, clientMsgId: randomUUID(), ...what, ...over } as RoomPlan);
const pass = async (i: number): Promise<void> => { commands[i]!.done({ exitCode: 0, output: "" }); await flush(); };
const running = async (plan: InteractivePlan = PLAN): Promise<void> => { propose({ plan }); expect(await tap()).toMatchObject({ accepted: true }); await flush(); };
/** Waiting for the user's OK before step b. */
const waiting = async (plan?: InteractivePlan) => { await running(plan); await pass(0); expect(at()).toMatchObject({ state: "checkpoint", stepId: "b" }); return at()!; };
const STALE = { refused: expect.stringMatching(/moved on/) };

it("takes only the shapes it knows, whole", () => {
  const key = { chatId: C, incarnation: randomUUID(), mountId: M1, clientMsgId: randomUUID() };
  const p = { planId: "p", generation: 1 };
  for (const ok of [
    { do: "stop", planId: "p" }, { do: "stop", cardId: "c" }, { do: "pause", ...p, state: "running", stepId: null }, { do: "approve", ...p, stepId: "b" }, { do: "resume", ...p }, { do: "retry", ...p }, { do: "skip", ...p },
    { do: "oneMore", ...p }, { do: "continueExpired", ...p }, { do: "reassign", ...p, stepId: "b", cli: "codex" }, { do: "graduate", planId: "p", name: "n" }, { do: "undoNote", planId: "p", version: 1 }, { do: "status", planId: "p" },
  ]) expect(roomPlanGuard({ ...key, ...ok }), JSON.stringify(ok)).toBe(true);
  for (const bad of [
    { do: "stop" }, { do: "stop", planId: "p", cardId: "c" }, { do: "pause", planId: "p" }, { do: "pause", ...p, state: "paused", stepId: "b" }, { do: "pause", ...p, state: "running" }, { do: "approve", ...p }, { do: "resume", planId: "p" },
    { do: "reassign", ...p, stepId: "b", cli: "bash" }, { do: "graduate", planId: "p", name: "n", generation: 1 }, { do: "undoNote", planId: "p" }, { do: "skip", planId: "p", generation: -1 }, { do: "kill", planId: "p" },
  ]) expect(roomPlanGuard({ ...key, ...bad }), JSON.stringify(bad)).toBe(false);
  const start = { chatId: C, incarnation: randomUUID(), mountId: M1, clientMsgId: randomUUID(), cardId: "x", do: "confirm" };
  expect(roomCardGuard({ ...start, local: { fromCardId: "c" } })).toBe(true);
  for (const local of [{ fromCardId: "c", plan: PLAN }, { fromCardId: "c", skillName: "s", rest: "" }, { fromCardId: "" }]) expect(roomCardGuard({ ...start, local })).toBe(false);
});

it("only for a window in the chat, on the room it has; the same request again gets the first answer", async () => {
  await waiting();
  expect(await ask({ do: "stop", planId: "plan-1" }, M1, { incarnation: randomUUID() })).toEqual({ refused: ROOM_GONE, code: "gone" });
  expect(at()?.state).toBe("checkpoint");
  const once = { clientMsgId: randomUUID() };
  const approve = { do: "approve" as const, planId: "plan-1", stepId: "b", generation: at()!.generation };
  expect(await Promise.all([ask(approve, M1, once), ask(approve, M1, once)])).toEqual([{ ok: true }, { ok: true }]);
  await flush();
  expect(commands.map((c) => c.command)).toEqual(["make", "push"]);
  expect(await ask({ ...approve, stepId: "c" }, M1, once)).toEqual({ refused: expect.stringMatching(/already used/) });
});

describe("Start", () => {
  it("two devices at once start one plan; the other hears who has it", async () => {
    propose();
    const [a, b] = await Promise.all([tap({}, M2), tap()]);
    expect(a).toMatchObject({ accepted: true });
    expect(b).toMatchObject({ accepted: false, actedBy: "ios" });
    await flush();
    expect(starts).toHaveBeenCalledOnce();
    expect(card()).toMatchObject({ state: "started", planId: "plan-1", actedBy: "ios" });
  });

  it("names the room it saw, in a saved chat that isn't Home, and not during an update", async () => {
    propose();
    expect(await tap({ incarnation: undefined })).toMatchObject({ accepted: false });
    expect(await tap({ incarnation: randomUUID() })).toMatchObject({ accepted: false });
    expect(await tap({ edits: { kind: "note", title: "a", body: "b" } })).toMatchObject({ accepted: false });
    latch = "Updating.";
    expect(await tap()).toMatchObject({ accepted: false, reason: "Updating." });
    const home = rooms.open(HOME_THREAD_ID)!;
    home.apply({ type: "card", step: "propose", cards: [{ kind: "plan", id: "card", plan: PLAN, state: "pending" }] });
    latch = undefined;
    rooms.subscribe(HOME_THREAD_ID, { mountId: "m3" });
    expect(await tap({ chatId: HOME_THREAD_ID, incarnation: home.incarnation, mountId: "m3" })).toMatchObject({ accepted: false, reason: expect.stringMatching(/Home/) });
    expect(starts).not.toHaveBeenCalled();
    expect(card()?.state).toBe("pending");
  });

  it("one that can't start is offered again, as nobody's", async () => {
    allow = Promise.resolve(false);
    propose();
    expect(await tap()).toMatchObject({ accepted: true });
    await flush();
    expect(card()).toMatchObject({ state: "pending", error: expect.stringMatching(/isn't configured/) });
    expect(card()?.actedBy).toBeUndefined();
  });

  it("an older app's start runs only the plan on the stored card", async () => {
    const run = vi.fn(async () => ({ planId: "x" }));
    propose();
    for (const id of [undefined, "other"]) expect(await adapters.planStart(M1, id, run)).toEqual({ error: expect.stringMatching(/isn't in this chat/) });
    expect(run).not.toHaveBeenCalled();
    await adapters.planStart(M1, "card", run);
    expect(run).toHaveBeenCalledExactlyOnceWith(PLAN, "card");
  });
});

describe("Pause and approval", () => {
  const see = (p: { generation: number; stepId?: string }) => ({ do: "pause" as const, planId: "plan-1", generation: p.generation, state: "checkpoint" as const, stepId: p.stepId ?? null });
  it("Pause first: the approval is refused", async () => {
    const seen = await waiting();
    const [p, a] = await Promise.all([ask(see(seen)), ask({ do: "approve", planId: "plan-1", stepId: "b", generation: seen.generation }, M2)]);
    expect(p).toEqual({ ok: true });
    expect(a).toEqual(STALE);
    expect(at()).toMatchObject({ state: "paused" });
    expect(commands).toHaveLength(1);
    expect(await ask(see(seen))).toEqual({ ok: true }); // paused already
  });
  it("Approve first: the pause is refused, until it names what runs now", async () => {
    const seen = await waiting();
    const [a, p] = await Promise.all([ask({ do: "approve", planId: "plan-1", stepId: "b", generation: seen.generation }, M2), ask(see(seen))]);
    expect([a, p]).toEqual([{ ok: true }, STALE]);
    await flush();
    expect(at()).toMatchObject({ state: "running", stepId: "b" });
    expect(await ask({ ...see(at()!), state: "running", stepId: "a" })).toEqual(STALE);
    expect(await ask({ ...see(at()!), state: "running" })).toEqual({ ok: true });
  });
  it("the second approval hears who was first", async () => {
    const what = { do: "approve" as const, planId: "plan-1", stepId: "b", generation: (await waiting()).generation };
    expect(await ask(what, M2)).toEqual({ ok: true });
    expect(await ask(what)).toEqual({ refused: expect.any(String), actedBy: "ios" });
    const { do: act, planId, stepId, generation } = what;
    expect(await ask({ generation, stepId, planId, do: act })).toMatchObject({ actedBy: "ios" }); // in any order of its fields
    expect(await ask({ ...what, stepId: "a" })).toEqual({ refused: expect.any(String) }); // not the same tap
  });
});

describe("Stop", () => {
  it("while it is starting: nothing runs, and the card can start again", async () => {
    let ok!: (v: boolean) => void;
    allow = new Promise((r) => { ok = r; });
    propose();
    await tap();
    expect(at()).toMatchObject({ state: "starting", cardId: "card" });
    expect(await ask({ do: "stop", cardId: "nope" })).toEqual({ refused: expect.any(String) });
    expect(await ask({ do: "stop", cardId: "card" })).toEqual({ ok: true });
    ok(true);
    await flush();
    expect(commands).toEqual([]);
    expect(card()).toMatchObject({ state: "pending", error: "You stopped it before it started." });
  });
  it.each([["by its plan", { do: "stop", planId: "plan-1" }], ["by its card", { do: "stop", cardId: "card" }]] as const)("running, waiting and ended already, %s", async (_n, what) => {
    await running();
    expect(await ask(what)).toEqual({ ok: true });
    expect(card()).toMatchObject({ run: { state: "stopped" } });
    expect(at()).toBeUndefined();
    expect(await ask(what)).toEqual({ ok: true });
  });
  it("waiting for approval", async () => {
    await waiting();
    expect(await ask({ do: "stop", planId: "plan-1" })).toEqual({ ok: true });
    expect(card()?.run?.state).toBe("stopped");
  });
  it("while it writes its note: the note isn't written", async () => {
    let end!: (v: { body: string }) => void;
    finale = new Promise((r) => { end = r; });
    await running({ projectPath: P, steps: [PLAN.steps[0]!], noteFinale: { title: "N" } });
    await pass(0);
    expect(at()).toMatchObject({ state: "running" });
    const stopped = ask({ do: "stop", planId: "plan-1" });
    end({ body: "b" });
    expect(await stopped).toEqual({ ok: true });
    expect(card()?.run).toMatchObject({ state: "done", reason: expect.stringMatching(/Stopped by you/) });
    expect(card()?.run?.note).toBeUndefined();
  });
  it("never ends a newer plan of the chat, nor one it doesn't know", async () => {
    await running();
    await ask({ do: "stop", planId: "plan-1" });
    propose({}, "next");
    await tap({ cardId: "next" });
    await flush();
    for (const what of [{ do: "stop", planId: "plan-1" }, { do: "stop", cardId: "card" }, { do: "stop", planId: "zzz" }] as const) expect(await ask(what)).toEqual({ ok: true });
    expect(at()).toMatchObject({ planId: "plan-2", state: "running" });
  });
});

it("a control names the generation it saw", async () => {
  const seen = await waiting();
  await ask({ do: "pause", planId: "plan-1", generation: seen.generation, state: "checkpoint", stepId: "b" });
  const { generation } = at()!;
  for (const act of ["resume", "retry", "skip", "oneMore"] as const) expect(await ask({ do: act, planId: "plan-1", generation: generation - 1 }), act).toEqual(STALE);
  expect(await ask({ do: "reassign", planId: "plan-1", stepId: "b", cli: "codex", generation: generation - 1 })).toEqual(STALE);
  expect(await ask({ do: "continueExpired", planId: "plan-1", generation: generation - 1 })).toEqual(STALE);
  expect(await ask({ do: "skip", planId: "plan-1", generation })).toEqual({ ok: true });
  await flush();
  expect(at()).toMatchObject({ state: "running", stepId: "c" });
});

it("a core update holds what goes on, never Stop, Pause or status", async () => {
  const { generation } = await waiting();
  latch = "Updating.";
  const p = { planId: "plan-1", generation };
  for (const what of [{ do: "approve", ...p, stepId: "b" }, { do: "reassign", ...p, stepId: "b", cli: "codex" }, ...(["resume", "retry", "skip", "oneMore", "continueExpired"] as const).map((act) => ({ do: act, ...p }))] as RoomPlanDo[]) {
    expect(await ask(what), what.do).toEqual({ refused: "Updating." });
  }
  expect(await ask({ do: "status", planId: "plan-1" })).toEqual({ ok: true });
  expect(await ask({ do: "pause", ...p, state: "checkpoint", stepId: "b" })).toEqual({ ok: true });
  expect(await ask({ do: "stop", planId: "plan-1" })).toEqual({ ok: true });
});

it("a finished plan: its note is undone at the version seen, and it saves as a new sprout only", async () => {
  await running({ projectPath: P, steps: [PLAN.steps[0]!], noteFinale: { title: "N" } });
  await pass(0);
  expect(card()?.run?.note).toMatchObject({ version: 1 });
  expect(await ask({ do: "undoNote", planId: "plan-1", version: 2 })).toEqual({ refused: expect.stringMatching(/changed since/) });
  expect(archiveNote).not.toHaveBeenCalled();
  expect(await ask({ do: "undoNote", planId: "plan-1", version: 1 })).toEqual({ ok: true });
  expect(card()?.run?.note).toBeUndefined();
  createSprout.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "EEXIST" }));
  expect(await ask({ do: "graduate", planId: "plan-1", name: "daily" })).toEqual({ refused: expect.stringMatching(/already exists/) });
  expect(card()?.sprout).toBeUndefined();
  expect(await ask({ do: "graduate", planId: "plan-1", name: "daily" })).toEqual({ ok: true });
  expect(card()?.sprout).toBe("daily");
});

describe("the rest of an interrupted plan", () => {
  const cut = (over: Partial<PlanProgress> = {}, state: PlanState = "interrupted"): void => {
    const p: PlanProgress = { planId: "old", steps: ["a", "b", "c"].map((id) => ({ id, who: "command" })), statuses: ["passed", "passed", "interrupted"], rounds: [1, 1, 0], current: 2, state: "running" };
    const entry = openChatPlan(dbFile, C, p)!;
    saveChatPlan(dbFile, entry.id, { ...p, state, ...over });
  };
  const old = (over: object = {}) => propose({ state: "started", ranAs: "old", run: { state: "interrupted", generation: 1, stepIndex: null, steps: [], cause: "system" }, ...over });
  const go = (over: Partial<RoomCard> = {}, m = M1) => tap({ cardId: "rest", local: { fromCardId: "card" }, ...over }, m);

  it("runs what the core itself works out, once", async () => {
    old();
    cut();
    const [a, b] = await Promise.all([go({}, M2), go()]);
    expect(a).toMatchObject({ accepted: true });
    expect(b).toMatchObject({ accepted: false, actedBy: "ios" });
    await flush();
    expect(starts).toHaveBeenCalledExactlyOnceWith({ projectPath: P, steps: [PLAN.steps[2]] });
    expect(card("rest")).toMatchObject({ planId: "plan-1", note: "Step 3 may already have done some of this.", actedBy: "ios" });
  });

  it("one that can't start stays offered, and starts from its own card", async () => {
    old();
    cut();
    allow = Promise.resolve(false);
    await go();
    await flush();
    expect(card("rest")).toMatchObject({ state: "pending", error: expect.any(String) });
    allow = Promise.resolve(true);
    // It is the chat's card now: a source named for it, true or not, is refused.
    for (const fromCardId of ["card", "nope"]) expect(await go({ local: { fromCardId } })).toMatchObject({ accepted: false });
    expect(starts).toHaveBeenCalledOnce();
    expect(await tap({ cardId: "rest" })).toMatchObject({ accepted: true });
    await flush();
    expect(at()).toMatchObject({ cardId: "rest", state: "running" });
  });

  it("never runs another plan the chat offers", async () => {
    old();
    cut();
    propose({}, "other");
    for (const fromCardId of ["nope", "card"]) expect(await go({ cardId: "other", local: { fromCardId } })).toMatchObject({ accepted: false });
    await flush();
    expect(starts).not.toHaveBeenCalled();
    expect(card("other")?.state).toBe("pending");
  });

  it.each<[string, () => void, Partial<RoomCard>?]>([
    ["a card that isn't there", () => cut()],
    ["no saved progress", () => old()],
    ["progress of another plan", () => { old({ ranAs: "older" }); cut(); }],
    ["a newer plan ran since", () => { old(); cut(); cut({ planId: "new" }); }],
    ["one that finished", () => { old(); cut({}, "done"); }],
    ["other steps", () => { old(); cut({ steps: ["a", "x", "c"].map((id) => ({ id, who: "command" })) }); }],
    ["the steps in another order", () => { old(); cut({ steps: ["b", "a", "c"].map((id) => ({ id, who: "command" })) }); }],
    ["fewer steps", () => { old(); cut({ steps: [{ id: "a", who: "command" }] }); }],
    ["a step that isn't one", () => { old(); cut({ current: 7 }); }],
    ["a stored plan that can't run", () => { old({ plan: { ...PLAN, steps: [...PLAN.steps.slice(0, 2), { kind: "command", id: "c", command: "x", evil: true }] } }); cut(); }],
    ["a newer card", () => { old(); cut(); propose({ state: "started", planId: "z", run: { state: "running", generation: 1, stepIndex: 0, steps: [], cause: "user" } }, "newer"); }],
    ["a new chat", () => { old(); cut(); }, { create: {} }],
    ["edits", () => { old(); cut(); }, { edits: { kind: "note", title: "a", body: "b" } }],
  ])("refused, with nothing added: %s", async (_n, make, over) => {
    make();
    const before = room().state.items.length;
    expect(await go(over)).toMatchObject({ accepted: false });
    await flush();
    expect(starts).not.toHaveBeenCalled();
    expect(room().state.items).toHaveLength(before);
  });
});
