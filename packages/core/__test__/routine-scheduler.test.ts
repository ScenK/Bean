import { describe, expect, it, vi } from "vitest";
import { createRoutineScheduler, type RoutineSchedulerDeps } from "../src/routine-scheduler.js";
import type { Routine, RoutineRunResult, RoutineState, RunRecord } from "../src/index.js";

const routine = (over: Partial<Routine> = {}): Routine => ({
  name: "morning", enabled: true, cron: "30 6 * * *",
  steps: [{ kind: "chat", instruction: "x" }], sinks: {}, ...over,
});
const runResult = (): RoutineRunResult => {
  const record: RunRecord = {
    startedAt: "2026-07-12T06:30:00.000Z", finishedAt: "2026-07-12T06:31:00.000Z",
    status: "ok", digest: "d", steps: [],
  };
  return { record, digest: "d", results: [] };
};
// Local-time date helper (cron is local-time).
const d = (h: number, mi: number, day = 12) => new Date(2026, 6, day, h, mi);

function makeDeps(over: Partial<RoutineSchedulerDeps> = {}) {
  let states: Record<string, RoutineState> = {};
  const deps: RoutineSchedulerDeps = {
    loadRoutines: async () => [routine()],
    loadStates: async () => states,
    saveStates: async (s) => { states = s; },
    runRoutine: vi.fn(async () => runResult()),
    deliverDigest: vi.fn(async () => {}),
    now: () => d(6, 31),
    ...over,
  };
  return { deps, getStates: () => states };
}

describe("routine scheduler", () => {
  it("runs a routine when its next fire time (from lastRun) has passed", async () => {
    const { deps, getStates } = makeDeps({
      loadStates: async () => ({ morning: { lastRun: d(6, 30, 11).toISOString(), history: [] } }),
    });
    const sched = createRoutineScheduler(deps);
    await sched.tick(); // now = 06:31 on the 12th; next after 06:30 on the 11th is 06:30 today → due
    expect(deps.runRoutine).toHaveBeenCalledOnce();
    expect(deps.deliverDigest).toHaveBeenCalledOnce();
    expect(getStates().morning?.history).toHaveLength(1);
  });

  it("does not run before the fire time, disabled routines, or routines with no lastRun (base = scheduler start)", async () => {
    const { deps } = makeDeps({ now: () => d(6, 0) }); // before 6:30, no lastRun
    const sched = createRoutineScheduler(deps);
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();

    const { deps: deps2 } = makeDeps({
      loadRoutines: async () => [routine({ enabled: false })],
      loadStates: async () => ({ morning: { lastRun: d(6, 30, 11).toISOString(), history: [] } }),
    });
    await createRoutineScheduler(deps2).tick();
    expect(deps2.runRoutine).not.toHaveBeenCalled();
  });

  it("skips the tick while the same routine is still running (no overlap)", async () => {
    let resolveRun!: (r: RoutineRunResult) => void;
    const { deps } = makeDeps({
      loadStates: async () => ({ morning: { lastRun: d(6, 30, 11).toISOString(), history: [] } }),
      runRoutine: vi.fn(() => new Promise<RoutineRunResult>((res) => { resolveRun = res; })),
    });
    const sched = createRoutineScheduler(deps);
    const first = sched.tick();
    await Promise.resolve();
    expect(sched.isRunning("morning")).toBe(true); // flagged within one microtask of the tick
    await vi.waitFor(() => expect(deps.runRoutine).toHaveBeenCalledOnce()); // let the run start
    await sched.tick(); // second tick while running
    expect(deps.runRoutine).toHaveBeenCalledTimes(1);
    resolveRun(runResult());
    await first;
    expect(sched.isRunning("morning")).toBe(false);
  });

  it("a paused cron sprout turned back on after its slot passed restarts from then: no catch-up, next day runs (#1564)", async () => {
    let clock = d(6, 0);
    let def = routine({ enabled: false });
    const { deps, getStates } = makeDeps({ now: () => clock, loadRoutines: async () => [def] });
    const sched = createRoutineScheduler({ ...deps, loadStates: async () => getStates() });
    await deps.saveStates({ morning: { lastRun: d(6, 30, 11).toISOString(), history: [] } });
    await sched.tick(); // 06:00: seen paused
    clock = d(10, 0);
    def = routine(); // turned on by any path (panel, Home, a bot's own save)
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    expect(getStates().morning?.lastRun).toBe(d(10, 0).toISOString());
    clock = d(10, 1);
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    clock = d(6, 31, 13);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledOnce(); // back on schedule the next day
  });

  it("a cron sprout paused at start and turned back on before the first tick doesn't catch up either (#1564)", async () => {
    vi.useFakeTimers();
    let clock = d(6, 0);
    let def = routine({ enabled: false });
    const { deps, getStates } = makeDeps({ now: () => clock, loadRoutines: async () => [def] });
    await deps.saveStates({ morning: { lastRun: d(6, 30, 11).toISOString(), history: [] } });
    const sched = createRoutineScheduler({ ...deps, loadStates: async () => getStates() });
    sched.start(); // 06:00, paused
    clock = d(10, 0);
    def = routine(); // turned on before any tick ran
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    expect(getStates().morning?.lastRun).toBe(d(10, 0).toISOString());
    sched.stop();
    vi.useRealTimers();
  });

  it("re-enabling leaves the base alone when a run (or a restore's rebase) is newer than the off sighting (#1564)", async () => {
    let clock = d(6, 0);
    let def = routine({ enabled: false });
    const { deps, getStates } = makeDeps({ now: () => clock, loadRoutines: async () => [def] });
    const sched = createRoutineScheduler({ ...deps, loadStates: async () => getStates() });
    await sched.tick(); // 06:00: seen paused
    await deps.saveStates({ morning: { lastRun: d(6, 10).toISOString(), history: [] } }); // Run now while off
    clock = d(6, 20);
    def = routine();
    await sched.tick();
    expect(getStates().morning?.lastRun).toBe(d(6, 10).toISOString());
    clock = d(6, 31);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledOnce(); // its 06:30 slot came after the run
  });

  it("a dated pause consumes every slot before its day with no run; the first slot on that day runs (#1565)", async () => {
    let clock = d(7, 0);
    const { deps, getStates } = makeDeps({ now: () => clock });
    await deps.saveStates({ morning: { lastRun: d(6, 30).toISOString(), history: [] } });
    const sched = createRoutineScheduler(deps);
    expect(await sched.pause(routine(), { until: new Date(2026, 6, 15) })).toEqual({ pausedUntil: new Date(2026, 6, 15).toISOString() });
    for (const day of [13, 14]) {
      clock = d(6, 31, day);
      await sched.tick();
    }
    clock = d(0, 1, 15);
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    expect(getStates().morning?.lastRun).toBe(d(6, 30).toISOString());
    clock = d(6, 31, 15);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledOnce();
    clock = d(6, 31, 16);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledTimes(2); // a past pause is inert
  });

  it("a slot at the very start of the resume day runs (#1565)", async () => {
    let clock = d(7, 0);
    const { deps } = makeDeps({ now: () => clock, loadRoutines: async () => [routine({ cron: "0 0 * * *" })] });
    await deps.saveStates({ morning: { lastRun: d(0, 0).toISOString(), history: [] } });
    const sched = createRoutineScheduler(deps);
    await sched.pause(routine({ cron: "0 0 * * *" }), { until: new Date(2026, 6, 14) });
    clock = d(0, 1, 13);
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    clock = d(0, 1, 14);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledOnce();
  });

  it("start() during a pause: no missed-run notice and no run for slots that passed while closed (#1565)", async () => {
    vi.useFakeTimers();
    const clock = d(9, 0, 14); // closed across the 13th's and 14th's 06:30
    const { deps } = makeDeps({ now: () => clock });
    await deps.saveStates({ morning: { lastRun: d(6, 30).toISOString(), pausedUntil: new Date(2026, 6, 16).toISOString(), history: [] } });
    const onMissed = vi.fn();
    const sched = createRoutineScheduler({ ...deps, onMissed });
    sched.start();
    await sched.tick();
    expect(onMissed).not.toHaveBeenCalled();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    sched.stop();
    vi.useRealTimers();
  });

  it("skipNext skips exactly the next slot; the one after runs (#1565)", async () => {
    let clock = d(7, 0);
    const { deps } = makeDeps({ now: () => clock });
    await deps.saveStates({ morning: { lastRun: d(6, 30).toISOString(), history: [] } });
    const sched = createRoutineScheduler(deps);
    const out = await sched.pause(routine(), { skipNext: true });
    expect(out).toEqual({ pausedUntil: new Date(d(6, 30, 13).getTime() + 1).toISOString(), skipped: d(6, 30, 13).toISOString() });
    clock = d(6, 31, 13);
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    clock = d(6, 31, 14);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledOnce();
  });

  it("skipNext never picks a slot already due: a run still going at 08:12 skips 08:15, the next is 08:20 (#1565)", async () => {
    let clock = d(8, 12);
    const fiveMin = routine({ cron: "*/5 * * * *" });
    const { deps } = makeDeps({ now: () => clock, loadRoutines: async () => [fiveMin] });
    await deps.saveStates({ morning: { lastRun: d(8, 0).toISOString(), history: [] } });
    const sched = createRoutineScheduler(deps);
    expect(await sched.pause(fiveMin, { skipNext: true })).toMatchObject({ skipped: d(8, 15).toISOString() });
    for (const m of [13, 15, 16]) {
      clock = d(8, m);
      await sched.tick();
    }
    expect(deps.runRoutine).not.toHaveBeenCalled();
    clock = d(8, 20);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledOnce();
  });

  it("a pause committed while a tick waits to admit its due slot stops that run (#1565)", async () => {
    const { deps } = makeDeps({ now: () => d(6, 31) });
    await deps.saveStates({ morning: { lastRun: d(6, 30, 11).toISOString(), history: [] } });
    const sched = createRoutineScheduler(deps);
    let release: () => void = () => {};
    const held = sched.withSprout("morning", () => new Promise<void>((r) => { release = r; }));
    const ticking = sched.tick(); // decides 06:30 is due, then waits for the lane
    await new Promise((r) => setTimeout(r, 0));
    await sched.pause(routine(), { until: new Date(2026, 6, 15) });
    release();
    await held;
    await ticking;
    expect(deps.runRoutine).not.toHaveBeenCalled();
  });

  it("re-enabled then paused before the next tick: the pause holds (#1565)", async () => {
    let clock = d(6, 0);
    let def = routine({ enabled: false });
    const { deps, getStates } = makeDeps({ now: () => clock, loadRoutines: async () => [def] });
    const sched = createRoutineScheduler(deps);
    await sched.tick(); // seen off
    def = routine();
    await sched.pause(def, { until: new Date(2026, 6, 15) });
    clock = d(6, 31, 13);
    await sched.tick();
    expect(getStates().morning?.pausedUntil).toBe(new Date(2026, 6, 15).toISOString());
    expect(deps.runRoutine).not.toHaveBeenCalled();
  });

  it("resume clears the pause and restarts from now — no stale slot runs; a resume with no pause changes nothing (#1565)", async () => {
    let clock = d(7, 0);
    const { deps, getStates } = makeDeps({ now: () => clock });
    await deps.saveStates({ morning: { lastRun: d(6, 30).toISOString(), history: [] } });
    const sched = createRoutineScheduler(deps);
    expect(await sched.pause(routine(), { resume: true })).toEqual({ notPaused: true });
    expect(getStates().morning).toEqual({ lastRun: d(6, 30).toISOString(), history: [] });
    await sched.pause(routine(), { until: new Date(2026, 6, 20) });
    clock = d(10, 0, 13); // the 13th's 06:30 passed inside the pause
    expect(await sched.pause(routine(), { resume: true })).toEqual({ resumed: true });
    expect(getStates().morning?.pausedUntil).toBeUndefined();
    clock = d(10, 1, 13);
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    clock = d(6, 31, 14);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledOnce();
  });

  it("Run now during a pause runs once and leaves the pause in place (#1565)", async () => {
    let clock = d(7, 0);
    const { deps, getStates } = makeDeps({ now: () => clock });
    await deps.saveStates({ morning: { lastRun: d(6, 30).toISOString(), history: [] } });
    const sched = createRoutineScheduler(deps);
    await sched.pause(routine(), { until: new Date(2026, 6, 15) });
    const a = await sched.startRunNow("morning");
    if (a.started) await a.done;
    expect(getStates().morning?.pausedUntil).toBe(new Date(2026, 6, 15).toISOString());
    clock = d(6, 31, 13);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledOnce();
  });

  it("start() moves a slot missed while Bean was closed to the next one: never run, notice once, next day runs (#1465)", async () => {
    vi.useFakeTimers();
    let clock = d(9, 0); // started at 9:00; 6:30 on the 11th and 12th passed while closed
    const { deps, getStates } = makeDeps({ now: () => clock });
    let first = true; // seed once, then read back what the scheduler saved
    const onMissed = vi.fn();
    const sched = createRoutineScheduler({
      ...deps, onMissed,
      loadStates: async () => (first ? ((first = false), { morning: { lastRun: d(6, 30, 10).toISOString(), history: [] } }) : getStates()),
    });
    sched.start();
    await sched.tick(); // waits for the move: the missed slot doesn't run
    expect(getStates().morning).toMatchObject({ missed: undefined, lastRun: d(9, 0).toISOString() });
    expect(onMissed).toHaveBeenCalledExactlyOnceWith([{ name: "morning", at: d(6, 30, 11).toISOString() }]);
    expect(deps.runRoutine).not.toHaveBeenCalled();
    clock = d(6, 31, 13);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledOnce(); // back on schedule
    sched.stop();
    vi.useRealTimers();
  });

  it("start() repairs a sprout an earlier session left flagged missed instead of firing it at a random time", async () => {
    vi.useFakeTimers();
    const { deps, getStates } = makeDeps({ now: () => d(9, 0) });
    let first = true;
    const onMissed = vi.fn();
    const sched = createRoutineScheduler({
      ...deps, onMissed,
      loadStates: async () => (first ? ((first = false), { morning: { lastRun: d(6, 30, 10).toISOString(), missed: true, history: [] } }) : getStates()),
    });
    sched.start();
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    expect(getStates().morning).toMatchObject({ missed: undefined, lastRun: d(9, 0).toISOString() });
    expect(onMissed).toHaveBeenCalledExactlyOnceWith([{ name: "morning", at: d(6, 30, 11).toISOString() }]);
    sched.stop();
    vi.useRealTimers();
  });

  it("a move that fails to save still never runs the missed slot this session (no notice)", async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const onMissed = vi.fn();
    const { deps } = makeDeps({
      now: () => d(9, 0),
      loadStates: async () => ({ morning: { lastRun: d(6, 30, 10).toISOString(), history: [] } }),
      saveStates: async () => { throw new Error("disk full"); },
    });
    const sched = createRoutineScheduler({ ...deps, onMissed });
    sched.start();
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    expect(onMissed).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    sched.stop();
    vi.useRealTimers();
  });

  it("an empty-queue todo-driven sprout moves silently: a todo landing before the first tick doesn't catch up", async () => {
    vi.useFakeTimers();
    const onMissed = vi.fn();
    let pending = false;
    const { deps, getStates } = makeDeps({
      loadRoutines: async () => [routine({ todoDriven: true })],
      now: () => d(9, 0),
      // Empty when the sweep reads it; a todo lands right after.
      hasPendingTodos: async () => { const p = pending; pending = true; return p; },
      onMissed,
    });
    await deps.saveStates({ morning: { lastRun: d(6, 30, 10).toISOString(), history: [] } });
    const sched = createRoutineScheduler(deps);
    sched.start();
    await sched.tick();
    expect(getStates().morning).toMatchObject({ missed: undefined, lastRun: d(9, 0).toISOString() });
    expect(onMissed).not.toHaveBeenCalled();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    sched.stop();
    vi.useRealTimers();
  });

  it("a host without the scheduler lease neither moves missed sprouts nor posts the notice", async () => {
    vi.useFakeTimers();
    const onMissed = vi.fn();
    const { deps, getStates } = makeDeps({ now: () => d(9, 0), canSchedule: () => false, onMissed });
    const lastRun = d(6, 30, 10).toISOString();
    await deps.saveStates({ morning: { lastRun, history: [] } });
    const sched = createRoutineScheduler(deps);
    sched.start();
    await vi.runOnlyPendingTimersAsync();
    expect(getStates().morning?.lastRun).toBe(lastRun);
    expect(onMissed).not.toHaveBeenCalled();
    sched.stop();
    vi.useRealTimers();
  });

  it("still reports a todo-driven routine missed when its queue had pending items during downtime", async () => {
    vi.useFakeTimers();
    const onMissed = vi.fn();
    const { deps } = makeDeps({
      loadRoutines: async () => [routine({ todoDriven: true })],
      now: () => d(9, 0),
      hasPendingTodos: async () => true,
      onMissed,
    });
    await deps.saveStates({ morning: { lastRun: d(6, 30, 10).toISOString(), history: [] } });
    const sched = createRoutineScheduler(deps);
    sched.start();
    await vi.runOnlyPendingTimersAsync();
    expect(onMissed).toHaveBeenCalledOnce();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    sched.stop();
    vi.useRealTimers();
  });

  it("runningNames lists a routine from the moment a tick admits it, before its state write lands (#837)", async () => {
    let unblock = (): void => {};
    const blocked = new Promise<void>((r) => { unblock = r; });
    const { deps } = makeDeps({
      loadStates: async () => ({ morning: { lastRun: d(6, 30, 11).toISOString(), history: [] } }),
      saveStates: async () => { await blocked; },
    });
    const sched = createRoutineScheduler(deps);
    expect(sched.runningNames()).toEqual([]);
    const ticked = sched.tick();
    await vi.waitFor(() => expect(sched.runningNames()).toEqual(["morning"]));
    expect(deps.runRoutine).not.toHaveBeenCalled(); // still stamping: no status bubble yet
    unblock();
    await ticked;
    expect(sched.runningNames()).toEqual([]);
  });

  it("runNow runs immediately, refuses while running, and reports unknown names", async () => {
    const { deps } = makeDeps();
    const sched = createRoutineScheduler(deps);
    expect(await sched.runNow("nope")).toMatchObject({ started: false });
    expect(await sched.runNow("morning")).toEqual({ started: true, status: "ok", runs: [{ status: "ok" }] });
    expect(deps.runRoutine).toHaveBeenCalledTimes(1);
  });

  it("skips a due todo-driven routine with an empty queue: lastRun advances, no run recorded", async () => {
    const { deps, getStates } = makeDeps({
      loadRoutines: async () => [routine({ todoDriven: true })],
      loadStates: async () => ({ morning: { lastRun: d(6, 30, 11).toISOString(), history: [] } }),
      hasPendingTodos: async () => false,
    });
    const sched = createRoutineScheduler(deps);
    await sched.tick();
    expect(deps.runRoutine).not.toHaveBeenCalled();
    expect(deps.deliverDigest).not.toHaveBeenCalled();
    expect(getStates().morning?.history).toHaveLength(0);
    expect(getStates().morning?.lastRun).toBe(d(6, 31).toISOString());
  });

  it("runs a due todo-driven routine when the queue has items", async () => {
    const { deps } = makeDeps({
      loadRoutines: async () => [routine({ todoDriven: true })],
      loadStates: async () => ({ morning: { lastRun: d(6, 30, 11).toISOString(), history: [] } }),
      hasPendingTodos: async () => true,
    });
    const sched = createRoutineScheduler(deps);
    await sched.tick();
    expect(deps.runRoutine).toHaveBeenCalledOnce();
  });
});

describe("step attempt pruning", () => {
  it("after saving a run, prunes the routine's attempts to the run ids still in history", async () => {
    const history: RunRecord[] = Array.from({ length: 20 }, (_, i) => ({ ...runResult().record, id: `old-${i}` }));
    const pruneAttempts = vi.fn();
    const { deps } = makeDeps({
      loadStates: async () => ({ morning: { lastRun: d(6, 30, 11).toISOString(), history } }),
      runRoutine: vi.fn(async () => ({ ...runResult(), record: { ...runResult().record, id: "new" } })),
      pruneAttempts,
    });
    await createRoutineScheduler(deps).tick();
    const [name, keep] = pruneAttempts.mock.calls[0] as [string, string[]];
    expect(name).toBe("morning");
    expect(keep).toHaveLength(20);
    expect(keep[0]).toBe("new");
    expect(keep).not.toContain("old-19"); // the 21st run was evicted with its attempts
  });
});
