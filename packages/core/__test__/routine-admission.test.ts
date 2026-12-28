// The admission gate (#1666): `requires` guards, held cron slots (the real store), and "Run anyway".
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyGroupHold, BLOCKED_REASON, consumeHeldSlot, createRoutineScheduler, deleteHeldSlot, dropHeldSlot, getHeldSlot, GROUP_PAUSED_REASON, listGroupHolds, listHeldSlots, upsertHeldSlot,
  type Routine, type RoutineRunResult, type RoutineSchedulerDeps, type RoutineState, type SignalEntry, type TodoItem, type WatchItem,
} from "../src/index.js";
import { closeDb } from "../src/db.js";

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-gate-")); file = join(dir, "bean.db"); });
afterEach(() => { vi.useRealTimers(); closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const d = (h: number, mi = 0, day = 12): Date => new Date(2026, 6, day, h, mi);
const iso = (h: number, mi = 0, day = 12): string => d(h, mi, day).toISOString();
const base: Routine = {
  name: "s", enabled: true, cron: "0 * * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {},
  requires: [{ mode: "blockIf", key: "deploy", is: "busy" }],
};
const noCron = (over: Partial<Routine>): Routine => { const { cron: _, ...r } = base; return { ...r, ...over }; };

function rig(def: Routine, over: Partial<RoutineSchedulerDeps> = {}) {
  const w = {
    def, clock: d(6, 30), states: { s: { lastRun: iso(6), history: [] } } as Record<string, RoutineState>,
    signals: [] as SignalEntry[], queue: [] as string[], items: [] as WatchItem[], claimed: [] as string[], seen: new Set<string>(),
  };
  const block = (on = true): void => { w.signals = on ? [{ key: "deploy", value: "busy", setBy: "w", updatedAt: iso(6), version: 1 }] : []; };
  block();
  const item = (id: string): TodoItem => ({ id, routine: "s", text: id, status: "running", createdAt: "x", order: 0 });
  const claim = async (id?: string): Promise<TodoItem | undefined> => {
    const i = id === undefined ? 0 : w.queue.indexOf(id);
    const got = i < 0 ? undefined : w.queue.splice(i, 1)[0];
    if (got) w.claimed.push(got);
    return got ? item(got) : undefined;
  };
  const deps: RoutineSchedulerDeps = {
    loadRoutines: async () => [w.def],
    loadStates: async () => w.states,
    saveStates: async (s) => { w.states = s; },
    runRoutine: vi.fn(async (r: Routine, todo?: TodoItem, _s?: AbortSignal, next?: (n: string) => Promise<TodoItem | undefined>): Promise<RoutineRunResult> => {
      if (r.todoDriven && !todo) while (await next!(r.name)); // a drain, like the runner's
      const at = w.clock.toISOString();
      return { record: { id: `r${at}`, startedAt: at, finishedAt: at, status: "ok", digest: "d", steps: [] }, digest: "d", results: [] };
    }),
    deliverDigest: vi.fn(async () => {}),
    saveRoutine: vi.fn(async (r: Routine) => { w.def = r; }),
    now: () => w.clock,
    hasPendingTodos: async () => w.queue.length > 0,
    claimTodo: () => claim(), claimTodoById: (id) => claim(id),
    queueItems: async (_r, items) => { for (const i of items) { w.queue.push(i.text); w.seen.add(i.id); } },
    pollWatch: vi.fn(async () => w.items),
    watchSeen: {
      isSeeded: () => true, seed: () => {},
      unseen: (_r, ids) => ids.filter((i) => !w.seen.has(i)),
      markNew: (_r, ids) => ids.filter((i) => !w.seen.has(i) && w.seen.add(i)),
    },
    signals: () => w.signals,
    heldSlots: {
      get: (r) => getHeldSlot(file, r), upsert: (s) => upsertHeldSlot(file, s), consume: (r, at) => consumeHeldSlot(file, r, at),
      drop: (r, at) => dropHeldSlot(file, r, at), delete: (r) => deleteHeldSlot(file, r),
    },
    ...over,
  };
  let sched = createRoutineScheduler(deps);
  const tick = async (at: Date): Promise<void> => { w.clock = at; await sched.tick(); };
  /** A new process on the same data: start()'s missed sweep, then a tick. */
  const restart = async (at: Date): Promise<void> => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    w.clock = at;
    sched = createRoutineScheduler(deps);
    sched.start();
    await sched.tick();
    sched.stop();
  };
  return { w, deps, block, tick, restart, held: () => getHeldSlot(file, "s"), runs: () => vi.mocked(deps.runRoutine).mock.calls.length, get sched() { return sched; } };
}

describe("held cron slots", () => {
  it("holds the first blocked slot, moves to the latest one keeping when it began, then runs once", async () => {
    const t = rig(base);
    await t.tick(d(7, 1));
    expect(t.held()).toMatchObject({ slotAt: iso(7), blockedSince: iso(7, 1) });
    await t.tick(d(9, 1)); // 08:00 and 09:00 passed
    expect(t.held()).toMatchObject({ slotAt: iso(9), blockedSince: iso(7, 1) });
    expect(t.w.states.s).toEqual({ lastRun: iso(6), history: [] }); // no record, nothing stamped
    t.block(false);
    await t.tick(d(9, 5));
    await t.tick(d(9, 6));
    expect(t.runs()).toBe(1);
    expect(t.held()).toMatchObject({ slotAt: iso(9) });
    expect(t.held()?.blockedSince).toBeUndefined();
    expect(t.w.states.s!.history).toHaveLength(1);
  });

  it("a needs guard holds while its signal was never set", async () => {
    const t = rig({ ...base, requires: [{ mode: "needs", key: "build", is: "green" }] });
    await t.tick(d(7, 1));
    expect(t.runs()).toBe(0);
    t.w.signals = [{ key: "build", value: "green", setBy: "w", updatedAt: iso(7), version: 1 }];
    await t.tick(d(7, 2));
    expect(t.runs()).toBe(1);
  });

  it("dropHeld refuses a slot that moved on; a dropped one never comes back, even after a restart", async () => {
    const t = rig(base);
    await t.tick(d(7, 1));
    await t.tick(d(8, 1));
    expect(await t.sched.dropHeld("s", iso(7))).toBe(false);
    expect(t.held()?.blockedSince).toBeDefined();
    expect(await t.sched.dropHeld("s", iso(8))).toBe(true);
    expect(await t.sched.dropHeld("s", iso(8))).toBe(false);
    await t.tick(d(8, 2));
    const missed = vi.fn();
    t.deps.onMissed = missed;
    await t.restart(d(8, 10)); // .state.json still says 06:00
    expect(t.held()?.blockedSince).toBeUndefined();
    t.block(false);
    await t.tick(d(8, 11));
    expect(t.runs()).toBe(0);
    expect(missed).not.toHaveBeenCalled();
    await t.tick(d(9, 1));
    expect(t.runs()).toBe(1);
  });

  it("a restart keeps a held slot (the latest passed) and doesn't report it missed", async () => {
    const missed = vi.fn();
    const t = rig(base, { onMissed: missed });
    await t.tick(d(7, 1));
    await t.restart(d(10, 20));
    expect(missed).not.toHaveBeenCalled();
    expect(t.held()).toMatchObject({ slotAt: iso(10), blockedSince: iso(7, 1) });
    t.block(false);
    await t.tick(d(10, 21));
    expect(t.runs()).toBe(1);
  });

  it("skipNext drops only the held slot; the next one still runs", async () => {
    const t = rig(base);
    await t.tick(d(7, 1));
    expect(await t.sched.pause(base, { skipNext: true })).toMatchObject({ skipped: iso(7) });
    expect(t.w.states.s!.pausedUntil).toBeUndefined();
    t.block(false);
    await t.tick(d(7, 2));
    expect(t.runs()).toBe(0);
    await t.tick(d(8, 1));
    expect(t.runs()).toBe(1);
  });

  it("a dated pause and a run by hand consume it", async () => {
    const t = rig(base);
    await t.tick(d(7, 1));
    await t.sched.pause(base, { until: d(9, 30) });
    expect(t.held()?.blockedSince).toBeUndefined();
    t.block(false);
    await t.tick(d(9, 31));
    expect(t.runs()).toBe(0);
    t.block();
    await t.tick(d(10, 1));
    expect(t.held()).toMatchObject({ slotAt: iso(10), blockedSince: iso(10, 1) });
    t.block(false);
    expect(await t.sched.runNow("s")).toMatchObject({ started: true });
    await t.tick(d(10, 2));
    expect(t.runs()).toBe(1);
  });

  it("off and on again, or a cron edit, never runs the old slot", async () => {
    const t = rig(base);
    await t.tick(d(7, 1));
    t.w.def = { ...base, enabled: false };
    await t.tick(d(7, 2)); // a bot's own save: the tick settles it
    expect(t.held()?.blockedSince).toBeUndefined();
    t.w.def = base;
    await t.sched.settleHeld(base);
    await t.tick(d(8, 1));
    await t.tick(d(9, 1));
    expect(t.held()?.blockedSince).toBeDefined();
    t.w.def = { ...base, cron: "30 * * * *" };
    t.block(false);
    await t.tick(d(9, 40)); // 09:30 passed before the edit was seen
    expect(t.held()).toBeUndefined();
    await t.tick(d(9, 41));
    expect(t.runs()).toBe(0);
    await t.tick(d(10, 31));
    expect(t.runs()).toBe(1);
  });

  it("expiry drops it and says it was on hold, naming no signal", async () => {
    const t = rig({ ...base, until: iso(8, 30) });
    await t.tick(d(7, 1));
    await t.tick(d(8, 31));
    expect(t.held()).toBeUndefined();
    const digest = vi.mocked(t.deps.deliverDigest).mock.calls[0]![1].digest;
    expect(digest).toContain("it was on hold");
    expect(digest).not.toContain("deploy");
  });

  it("an empty queue consumes the slot instead of holding it", async () => {
    const t = rig({ ...base, todoDriven: true });
    await t.tick(d(7, 1));
    expect(t.held()).toBeUndefined();
    expect(t.w.states.s!.lastRun).toBe(iso(7, 1));
    t.w.queue = ["a"];
    await t.tick(d(8, 1));
    expect(t.held()?.blockedSince).toBeDefined();
    t.w.queue = [];
    await t.tick(d(8, 2));
    expect(t.held()?.blockedSince).toBeUndefined();
  });

  it("malformed guards consume the slot, held or not", async () => {
    const t = rig(base);
    await t.tick(d(7, 1));
    t.w.def = { ...base, requires: [{ mode: "nope" }] as never };
    await t.tick(d(7, 2));
    expect(t.held()?.blockedSince).toBeUndefined();
    expect(t.runs()).toBe(0);
  });

  it("unreadable signals start nothing, and don't stop other sprouts", async () => {
    const other: Routine = { ...base, name: "other", requires: undefined };
    const t = rig(base, { signals: () => { throw new Error("locked"); } });
    t.deps.loadRoutines = async () => [base, other];
    t.w.states.other = { lastRun: iso(6), history: [] };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await t.tick(d(7, 1));
    err.mockRestore();
    expect(vi.mocked(t.deps.runRoutine).mock.calls.map((c) => c[0].name)).toEqual(["other"]);
  });

  it("the store never holds a consumed slot again; another schedule replaces the row", () => {
    const slot = { routine: "s", cron: "0 * * * *", tz: "UTC", slotAt: iso(7), blockedSince: iso(7, 1) };
    upsertHeldSlot(file, slot);
    consumeHeldSlot(file, "s", iso(7));
    upsertHeldSlot(file, slot);
    expect(getHeldSlot(file, "s")?.blockedSince).toBeUndefined();
    upsertHeldSlot(file, { ...slot, cron: "5 * * * *", slotAt: iso(6, 5) });
    expect(listHeldSlots(file)).toEqual([{ ...slot, cron: "5 * * * *", slotAt: iso(6, 5) }]);
  });
});

describe("watches and queues", () => {
  const watch = { kind: "command" as const, command: "x", everyMinutes: 5 };

  it("a blocked todo-driven watch keeps queueing without claiming, then drains", async () => {
    const t = rig(noCron({ watch, todoDriven: true }));
    t.w.items = [{ id: "1", text: "one" }];
    await t.tick(d(7));
    await t.tick(d(7, 6));
    expect(t.deps.pollWatch).toHaveBeenCalledTimes(2);
    expect([t.w.queue.length, t.runs()]).toEqual([1, 0]);
    t.block(false);
    await t.tick(d(7, 7));
    expect(t.w.claimed).toHaveLength(1);
  });

  it("a blocked notify-only watch leaves new items unseen and delivers them once after", async () => {
    const t = rig(noCron({ watch, steps: [] }));
    t.w.items = [{ id: "1", text: "one" }];
    await t.tick(d(7));
    expect(await t.sched.checkNow("s")).toMatchObject({ newItems: 0, blocked: { canForce: true } });
    expect(t.w.seen.size).toBe(0);
    expect(t.deps.deliverDigest).not.toHaveBeenCalled();
    expect(t.w.states.s!.history).toEqual([]);
    t.block(false);
    await t.tick(d(7, 6));
    await t.tick(d(7, 12));
    expect(t.deps.deliverDigest).toHaveBeenCalledOnce();
  });

  it("checkNow with force delivers a blocked notify-only watch's items", async () => {
    const t = rig(noCron({ watch, steps: [] }));
    t.w.items = [{ id: "1", text: "one" }];
    expect(await t.sched.checkNow("s", true)).toEqual({ newItems: 1 });
    expect(t.deps.deliverDigest).toHaveBeenCalledOnce();
  });

  it("a cron slot sees the signals a poll in the same tick just changed", async () => {
    const t = rig(base);
    const writer = noCron({ name: "w", watch, steps: [], requires: undefined });
    t.deps.loadRoutines = async () => [base, writer];
    t.deps.pollWatch = async () => { t.block(false); return []; };
    await t.tick(d(7, 1));
    expect(t.runs()).toBe(1);
  });

  it("a triggered sprout drains its queue once unblocked", async () => {
    const t = rig(noCron({ triggered: true, todoDriven: true }));
    t.w.queue = ["a", "b"];
    await t.tick(d(7));
    expect(t.runs()).toBe(0);
    t.block(false);
    await t.tick(d(7, 1));
    expect(t.w.claimed).toEqual(["a", "b"]);
  });

  it("a guard that starts to block mid-drain stops the next claim", async () => {
    const t = rig(noCron({ triggered: true, todoDriven: true }));
    t.block(false);
    t.w.queue = ["a", "b"];
    const claim = t.deps.claimTodo!;
    t.deps.claimTodo = async (n) => { const got = await claim(n); t.block(); return got; };
    await t.tick(d(7));
    expect(t.w.queue).toEqual(["b"]);
  });
});

describe("runs by hand", () => {
  it("are refused while blocked, with the signal only in the owner's text; force runs once and consumes the held slot", async () => {
    const t = rig(base);
    await t.tick(d(7, 1));
    const refusal = { reason: BLOCKED_REASON, blocked: { text: "deploy = busy", canForce: true } };
    expect(await t.sched.startRunNow("s")).toEqual({ started: false, ...refusal });
    expect(await t.sched.trigger("s", "run")).toEqual({ status: "refused", ...refusal });
    expect(BLOCKED_REASON).not.toContain("deploy");
    const before = structuredClone(t.w.signals);
    expect(await t.sched.runNow("s", {}, true)).toMatchObject({ started: true, status: "ok" });
    expect(t.held()?.blockedSince).toBeUndefined();
    expect(t.w.signals).toEqual(before);
    await t.tick(d(7, 2));
    expect(t.runs()).toBe(1);
    await t.tick(d(8, 1));
    expect(t.held()).toMatchObject({ slotAt: iso(8), blockedSince: iso(8, 1) }); // forced once only
  });

  it.each([1, 3])("force claims exactly one todo (maxParallel %i), also once the hold has cleared; without it, it drains as usual", async (maxParallel) => {
    const t = rig({ ...base, todoDriven: true, maxParallel });
    t.w.queue = ["a", "b", "c", "e"];
    await t.sched.runNow("s", {}, true);
    expect(t.w.claimed).toEqual(["a"]);
    t.block(false);
    const run = await t.sched.trigger("s", "run", {}, true);
    if (run.status === "started") await run.done;
    expect(t.w.claimed).toEqual(["a", "b"]);
    await t.sched.runNow("s");
    expect(t.w.queue).toEqual([]);
  });

  it("runTodo is refused while blocked and leaves the todo queued; force runs just that one", async () => {
    const t = rig({ ...base, todoDriven: true });
    t.w.queue = ["a", "b"];
    expect(await t.sched.runTodo("s", "b")).toMatchObject({ status: "refused", blocked: { canForce: true } });
    expect(t.w.queue).toEqual(["a", "b"]);
    const r = await t.sched.runTodo("s", "b", true);
    if (r.status === "started") await r.done;
    expect(t.w.claimed).toEqual(["b"]);
  });

  it("a forced exact todo consumes the held slot, even when the process dies before the run is saved", async () => {
    const t = rig({ ...base, todoDriven: true });
    t.w.queue = ["a", "b"];
    await t.tick(d(7, 1));
    vi.mocked(t.deps.runRoutine).mockImplementationOnce(async () => {
      expect(t.held()).toMatchObject({ slotAt: iso(7) });
      expect(t.held()?.blockedSince).toBeUndefined();
      throw new Error("died");
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await t.sched.runTodo("s", "a", true);
    if (r.status === "started") await r.done;
    err.mockRestore();
    t.block(false);
    await t.restart(d(7, 5));
    expect(t.w.queue).toEqual(["b"]); // the 07:00 slot isn't replayed
    await t.tick(d(8, 1));
    expect(t.w.queue).toEqual([]);
  });

  it("a forced check runs one todo queued earlier, though the poll finds nothing new", async () => {
    const t = rig(noCron({ watch: { kind: "command", command: "x", everyMinutes: 5 }, todoDriven: true }));
    t.w.items = [{ id: "1", text: "one" }, { id: "2", text: "two" }];
    await t.tick(d(7));
    expect(t.w.queue).toHaveLength(2);
    expect(await t.sched.checkNow("s", true)).toEqual({ newItems: 0 });
    await vi.waitFor(() => expect(t.sched.isRunning("s")).toBe(false));
    expect(t.w.claimed).toHaveLength(1);
    expect(t.w.queue).toHaveLength(1);
  });

  it.each([
    ["ended, still in its grace", { enabled: false, until: iso(6, 0) }],
    ["waiting for the owner's approval", { enabled: false, needsOwnerApproval: true as const }],
  ])("force is refused everywhere on a sprout %s; a plain run by hand isn't", async (_, over) => {
    const t = rig({ ...base, todoDriven: true, ...over });
    t.w.queue = ["a", "b"];
    expect(await t.sched.startRunNow("s")).toMatchObject({ blocked: { canForce: false } });
    expect(await t.sched.startRunNow("s", {}, true)).toMatchObject({ started: false });
    expect(await t.sched.trigger("s", "run", {}, true)).toMatchObject({ status: "refused" });
    expect(await t.sched.runTodo("s", "a", true)).toMatchObject({ status: "refused" });
    t.w.def = noCron({ ...over, enabled: true, watch: { kind: "command", command: "x" }, steps: [] });
    expect(await t.sched.checkNow("s", true)).toMatchObject({ newItems: 0, error: expect.any(String) });
    expect(t.w.claimed).toEqual([]);
    t.w.def = { ...base, todoDriven: true, ...over };
    t.block(false);
    expect(await t.sched.runNow("s")).toMatchObject({ started: true });
    expect(t.w.claimed).toEqual(["a", "b"]);
  });

  it("a held slot that can't be consumed starts nothing", async () => {
    const t = rig(base);
    await t.tick(d(7, 1));
    t.deps.heldSlots!.consume = () => { throw new Error("locked"); };
    await expect(t.sched.startRunNow("s", {}, true)).rejects.toThrow("locked");
    expect([t.runs(), t.sched.isRunning("s")]).toEqual([0, false]);
  });

  it("force never bypasses the archive or a busy sprout", async () => {
    const t = rig({ ...base, enabled: false, until: "2026-01-01" });
    expect(await t.sched.startRunNow("s", {}, true)).toMatchObject({ started: false, reason: expect.stringContaining("archived") });
    let end = (): void => {};
    const busy = rig(base, { runRoutine: () => new Promise((_, no) => { end = () => no(new Error("x")); }) });
    const first = await busy.sched.startRunNow("s", {}, true);
    expect(await busy.sched.startRunNow("s", {}, true)).toEqual({ started: false, reason: "already running" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await vi.waitFor(() => { end(); return first.started ? Promise.race([first.done, new Promise((_, no) => setTimeout(no, 20))]) : undefined; });
    err.mockRestore();
  });
});

describe("group pause (#1671)", () => {
  const free = (over: Partial<Routine> = {}): Routine => ({ ...base, requires: undefined, group: "Ops", ...over });
  const watch = (over: Partial<Routine> = {}): Routine =>
    noCron({ requires: undefined, group: "Ops", steps: [], watch: { kind: "command", command: "x", everyMinutes: 1 }, writes: [{ key: "deploy", values: ["busy"], ttlMinutes: null, on: "poll" }], ...over });
  const grouped = (def: Routine, over: Partial<RoutineSchedulerDeps> = {}) => {
    const t = rig(def, { groupHolds: (now) => listGroupHolds(file, now), ...over });
    const seen = () => listGroupHolds(file, t.w.clock).find((h) => h.pausedAt)?.version ?? 0;
    return {
      ...t,
      pause: (until: Date | null = null) => applyGroupHold(file, { action: "pause", group: "ops", version: seen(), until: until?.toISOString() ?? null }, t.w.clock),
      resume: () => applyGroupHold(file, { action: "resume", group: "ops", version: seen() }, t.w.clock),
    };
  };

  it("skips cron slots and never fires a stale one on resume, across a restart, leaving the definition alone", async () => {
    const missed = vi.fn();
    const t = grouped(free(), { onMissed: missed });
    t.pause();
    await t.tick(d(7, 1));
    await t.tick(d(8, 1));
    await t.restart(d(10, 30));
    t.w.clock = d(11, 5); // 11:00 passed with no tick before the resume
    t.resume();
    await t.tick(d(11, 6));
    await t.restart(d(11, 7));
    expect(t.runs()).toBe(0);
    expect(missed).not.toHaveBeenCalled();
    expect(t.deps.saveRoutine).not.toHaveBeenCalled();
    await t.tick(d(12, 1));
    expect(t.runs()).toBe(1);
  });

  it("a timed pause ends by itself: the slot at its end runs, the ones inside it don't", async () => {
    const t = grouped(free());
    t.pause(d(9));
    await t.tick(d(8, 59));
    expect(t.runs()).toBe(0);
    await t.tick(d(9, 1));
    await t.tick(d(9, 2));
    expect(t.runs()).toBe(1);
  });

  it.each([true, false])("drops a held slot (a tick saw the pause: %s)", async (seenByTick) => {
    const t = grouped(free({ requires: base.requires }));
    await t.tick(d(7, 1));
    expect(t.held()?.blockedSince).toBeDefined();
    t.w.clock = d(7, 5);
    t.pause();
    if (seenByTick) await t.tick(d(7, 6));
    t.w.clock = d(7, 10);
    t.resume();
    await t.tick(d(7, 11));
    expect(t.held()?.blockedSince).toBeUndefined();
    t.block(false);
    await t.tick(d(7, 12));
    expect(t.runs()).toBe(0);
  });

  it("a run by hand is refused without naming the group in its reason; force runs it once", async () => {
    const t = grouped(free({ todoDriven: true }));
    t.w.queue = ["a", "b"];
    t.pause();
    const r = await t.sched.runNow("s");
    expect(r).toMatchObject({ started: false, reason: GROUP_PAUSED_REASON, blocked: { text: "ops is paused", canForce: true } });
    expect(await t.sched.runNow("s", {}, true)).toMatchObject({ started: true });
    await t.tick(d(7, 1));
    expect(t.w.claimed).toEqual(["a"]);
  });

  it("a pause mid-drain finishes the current todo and claims no other", async () => {
    const t = grouped(noCron({ requires: undefined, group: "Ops", triggered: true, todoDriven: true }));
    t.w.queue = ["a", "b"];
    t.deps.runRoutine = vi.fn(async (r, _todo, _s, next) => {
      expect(await next!(r.name)).toMatchObject({ id: "a" });
      t.pause();
      expect(await next!(r.name)).toBeUndefined();
      const at = t.w.clock.toISOString();
      return { record: { id: "r", startedAt: at, finishedAt: at, status: "ok" as const, digest: "d", steps: [] }, digest: "d", results: [] };
    });
    await t.sched.tick();
    expect(t.w.queue).toEqual(["b"]);
    await t.tick(d(7, 1));
    expect(t.deps.runRoutine).toHaveBeenCalledTimes(1);
  });

  it("stops watch polls; one already in flight drops its items unseen and its signal writes", async () => {
    const commitSignals = vi.fn();
    const t = grouped(watch(), { commitSignals });
    t.w.items = [{ id: "i", title: "i" }];
    let paused = false;
    t.deps.pollWatch = vi.fn(async (_w, onWrites) => {
      onWrites?.([{ op: "set", key: "deploy", value: "busy" }]);
      if (!paused) { paused = true; t.pause(); }
      return t.w.items;
    });
    await t.tick(d(7, 1));
    await t.tick(d(7, 30));
    expect(await t.sched.checkNow("s")).toMatchObject({ newItems: 0, blocked: { canForce: true } });
    expect(t.deps.pollWatch).toHaveBeenCalledTimes(1);
    expect([t.w.seen.size, commitSignals.mock.calls.length, vi.mocked(t.deps.deliverDigest).mock.calls.length]).toEqual([0, 0, 0]);
    t.resume();
    await t.tick(d(7, 31));
    expect(t.w.seen).toEqual(new Set(["i"]));
    expect(commitSignals).toHaveBeenCalledTimes(1);
    expect(t.deps.deliverDigest).toHaveBeenCalledTimes(1);
  });
});
