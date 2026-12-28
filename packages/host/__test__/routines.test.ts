import { expect, it, test, vi } from "vitest";
import { buildRoutineHandlers } from "../src/index.js";
import { createRoutineScheduler, type Routine, type RoutineState } from "@bean/core";

const routine: Routine = {
  name: "r", enabled: true, cron: "0 6 * * *",
  steps: [{ kind: "chat", instruction: "x" }], sinks: {},
};

test("routine handlers merge in-memory running state into the state view", async () => {
  const h = buildRoutineHandlers({
    loadRoutines: async () => [routine],
    saveRoutine: vi.fn(async () => {}),
    deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({ r: { lastRun: "2026-07-12T06:30:00.000Z", history: [] } }),
    isRunning: (name) => name === "r",
    runningCount: () => 1,
    runNow: async () => ({ started: true }),
  });
  const state = await h.state();
  expect(state.r).toMatchObject({ lastRun: "2026-07-12T06:30:00.000Z", running: true, runningCount: 1 });
  expect(state.r?.queue).toBeUndefined(); // not todo-driven
});

test("routine state carries the core's ended/archived view; a live sprout has none (#983)", async () => {
  const h = buildRoutineHandlers({
    loadRoutines: async () => [routine, { ...routine, name: "old", enabled: false, until: "2020-01-02" }],
    saveRoutine: vi.fn(async () => {}), deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0,
    runNow: async () => ({ started: true }),
  });
  const state = await h.state();
  expect(state.old?.ended).toEqual({ archived: true, text: "Nothing by Jan 2" });
  expect(state.r?.ended).toBeUndefined();
});

test("routine state carries the host's sink problems, so the panel lists the sprout under Needs fixing (#1221)", async () => {
  const h = buildRoutineHandlers({
    loadRoutines: async () => [routine, { ...routine, name: "legacy" }],
    saveRoutine: vi.fn(async () => {}), deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0,
    runNow: async () => ({ started: true }),
    sinkProblems: async (r) => (r.name === "legacy" ? ["the Home sink is retired"] : []),
  });
  const state = await h.state();
  expect(state.legacy?.sinkProblems).toEqual(["the Home sink is retired"]);
  expect(state.r).not.toHaveProperty("sinkProblems");
});

test("routine state carries coordination problems, handoffs a cap stopped included (#1667)", async () => {
  const h = buildRoutineHandlers({
    loadRoutines: async () => [routine, { ...routine, name: "a", then: [{ id: "e", target: "gone", action: "start" }] }],
    saveRoutine: vi.fn(async () => {}), deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0,
    runNow: async () => ({ started: true }),
    handoffProblems: () => [{ routine: "a", severity: "warning", text: "stopped" }],
  });
  const state = await h.state();
  expect(state.a?.coordinationProblems).toEqual([
    { severity: "warning", text: "hands off to gone, which doesn't exist" }, { severity: "warning", text: "stopped" },
  ]);
  expect(state.r).not.toHaveProperty("coordinationProblems");
});

test("routine state fills the queue for every todo-driven sprout, cron included", async () => {
  const queueCounts = vi.fn(async () => ({ pending: 2, running: 3 }));
  const h = buildRoutineHandlers({
    loadRoutines: async () => [{ ...routine, todoDriven: true, maxParallel: 3 }],
    saveRoutine: vi.fn(async () => {}), deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => true, runningCount: () => 3, queueCounts,
    runNow: async () => ({ started: true }),
  });
  const state = await h.state();
  expect(state.r).toMatchObject({ running: true, runningCount: 3, queue: { pending: 2, running: 3 } });
  expect(queueCounts).toHaveBeenCalledWith("r");
});

test("routine handlers save delegates (validation is core saveRoutine's job); delete and runNow pass through", async () => {
  const saveRoutine = vi.fn(async () => {});
  const runNow = vi.fn(async () => ({ started: true }) as const);
  const h = buildRoutineHandlers({
    loadRoutines: async () => [], saveRoutine, deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0, runNow,
  });
  await h.save(routine);
  expect(saveRoutine).toHaveBeenCalledWith(routine);
  // The owner's save approves a chatops admin's draft (#1254).
  await h.save({ ...routine, needsOwnerApproval: true });
  expect(saveRoutine).toHaveBeenLastCalledWith(routine);
  // A rejection from the real (core) saveRoutine — e.g. an invalid-cron error — propagates
  // unchanged, so the renderer sees the specific reason rather than a generic message.
  saveRoutine.mockRejectedValueOnce(new Error(`cron schedule "bad" is not a valid 5-field cron expression`));
  await expect(h.save({ ...routine, cron: "bad" })).rejects.toThrow("is not a valid 5-field cron expression");
  await h.runNow("r");
  expect(runNow).toHaveBeenCalledWith("r");
});

test("routine stop reaches stopRuns only for a running sprout's name", () => {
  const stopRuns = vi.fn();
  const h = buildRoutineHandlers({
    loadRoutines: async () => [], saveRoutine: vi.fn(async () => {}), deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: (name) => name === "r", runningCount: () => 1,
    runNow: vi.fn(async () => ({ started: true })), stopRuns,
  });
  for (const bad of [undefined, 42, { name: "r" }, ["r"], "idle"]) h.stop(bad);
  expect(stopRuns).not.toHaveBeenCalled();
  for (const bad of [null, 42, { id: "routine:r" }, ["routine:r"]]) h.stop("r", bad); // never "every run"
  expect(stopRuns).not.toHaveBeenCalled();
  h.stop("r");
  expect(stopRuns).toHaveBeenLastCalledWith("r", undefined);
  h.stop("r", "routine:r:t1");
  expect(stopRuns).toHaveBeenLastCalledWith("r", "routine:r:t1");
});

it("buildRoutineHandlers.remove cascades to onRoutineDeleted", async () => {
  const deleted: string[] = [];
  const h = buildRoutineHandlers({
    loadRoutines: async () => [],
    saveRoutine: async () => {},
    deleteRoutine: async () => {},
    loadStates: async () => ({}),
    isRunning: () => false,
    runningCount: () => 0,
    runNow: async () => ({ started: true }),
    onRoutineDeleted: async (name) => { deleted.push(name); },
  });
  await h.remove("nightly");
  expect(deleted).toEqual(["nightly"]);
});

test("save refuses turning on a sprout whose end has passed; an already-on one still saves (#980)", async () => {
  const saveRoutine = vi.fn(async () => {});
  const rebase = vi.fn(async () => {});
  const ended: Routine = { ...routine, enabled: false, until: "2020-01-01" };
  const h = (prior: Routine) => buildRoutineHandlers({
    loadRoutines: async () => [prior], saveRoutine, deleteRoutine: vi.fn(async () => {}), rebase,
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0, runNow: async () => ({ started: true }),
  });
  await expect(h(ended).save({ ...ended, enabled: true })).rejects.toThrow(/later end date/);
  expect(saveRoutine).not.toHaveBeenCalled();
  await h(ended).save({ ...ended, enabled: true, until: "2999-01-01" });
  expect(rebase).toHaveBeenCalledWith(ended.name); // restored: its schedule restarts from now
  await h({ ...ended, enabled: true }).save({ ...ended, enabled: true, description: "edited" });
  expect(saveRoutine).toHaveBeenCalledTimes(2);
  expect(rebase).toHaveBeenCalledTimes(1);
  // #983: a later end saved while still off would let the next Enable skip the restore (no reseed).
  const { until: _u, ...cleared } = ended;
  await expect(h(ended).save(cleared)).rejects.toThrow(/Restore it/);
  await expect(h(ended).save({ ...ended, until: "2999-01-01" })).rejects.toThrow(/Restore it/);
  await h(ended).save({ ...ended, description: "still ended" }); // other edits while off still save
  expect(saveRoutine).toHaveBeenCalledTimes(3);
});

test("turning an ended watch back on with a later until goes through enableWatch (re-seeded from now), outside the lane", async () => {
  const saveRoutine = vi.fn(async () => {});
  let inLane = false;
  const enableWatch = vi.fn(async () => { expect(inLane).toBe(false); return { count: 0 }; });
  const withSprout = async <T,>(_n: string, fn: () => Promise<T>): Promise<T> => { inLane = true; try { return await fn(); } finally { inLane = false; } };
  const ended: Routine = { name: "w", enabled: false, until: "2020-01-01", watch: { kind: "feed", url: "https://f" }, todoDriven: true, steps: [{ kind: "chat", instruction: "x" }], sinks: {} };
  const h = buildRoutineHandlers({
    loadRoutines: async () => [ended], saveRoutine, deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0, runNow: async () => ({ started: true }),
    watch: { enableWatch } as never, withSprout,
  });
  await h.save({ ...ended, enabled: true, until: "2999-01-01" });
  // Still ended until enableWatch's check succeeds and commits the new end with `enabled`.
  expect(saveRoutine).toHaveBeenCalledWith({ ...ended, enabled: false });
  expect(enableWatch).toHaveBeenCalledWith("w", false, "2999-01-01");
  const { until: _, ...open } = ended;
  await h.save({ ...open, enabled: true });
  expect(enableWatch).toHaveBeenLastCalledWith("w", false, null); // the end date cleared
});

test("a plain Enable keeps the scheduler's alreadyEnabled answer (#1535); a restore always passes its `until`", async () => {
  const enableWatch = vi.fn(async () => ({ count: 0, alreadyEnabled: true as const }));
  const h = buildRoutineHandlers({
    loadRoutines: async () => [], saveRoutine: vi.fn(async () => {}), deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0, runNow: async () => ({ started: true }),
    watch: { enableWatch } as never,
  });
  expect(await h.enableWatch("w", true)).toEqual({ count: 0, alreadyEnabled: true });
  expect(enableWatch).toHaveBeenCalledWith("w", true); // no until/expect: the scheduler may short-circuit it
});

test("routine state flags a newest failed run whose last step can be retried; retryLast passes its refusal through (#1499)", async () => {
  const failed = { id: "run-1", startedAt: "a", finishedAt: "b", status: "failed" as const, digest: "d", steps: [] };
  const retryLast = vi.fn(async () => ({ started: false, reason: "that run was stopped" }));
  const canRetryLast = vi.fn((r: Routine) => r.name === "r");
  const h = buildRoutineHandlers({
    loadRoutines: async () => [routine, { ...routine, name: "other" }, { ...routine, name: "fine" }, { ...routine, name: "constructor" }],
    saveRoutine: vi.fn(async () => {}), deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({ r: { history: [failed] }, other: { history: [failed] }, fine: { history: [{ ...failed, status: "ok" as const }] } }),
    isRunning: () => false, runningCount: () => 0, runNow: async () => ({ started: true }),
    retryLast, canRetryLast,
  });
  const state = await h.state();
  expect(state.r?.retryLast).toBe("run-1");
  expect(state.other).not.toHaveProperty("retryLast");
  expect(state.fine).not.toHaveProperty("retryLast");
  expect(canRetryLast).toHaveBeenCalledTimes(2); // never for an ok newest run
  expect(await h.retryLast("r", "run-1")).toEqual({ started: false, reason: "that run was stopped" });
  expect(await h.retryLast("r", 7)).toMatchObject({ started: false });
  expect(retryLast).toHaveBeenCalledOnce();
});

test("re-enabling a paused cron sprout after its slot passed starts no run — via the save handler or a bot's own save (#1564)", async () => {
  let clock = new Date(2026, 6, 12, 6, 0);
  let defs: Routine[] = [{ ...routine, name: "panel", enabled: false }, { ...routine, name: "bot", enabled: false }];
  let states: Record<string, RoutineState> = {
    panel: { lastRun: new Date(2026, 6, 11, 6, 0).toISOString(), history: [] },
    bot: { lastRun: new Date(2026, 6, 11, 6, 0).toISOString(), history: [] },
  };
  const runRoutine = vi.fn(async () => { throw new Error("must not run"); });
  const saveRoutine = async (r: Routine) => { defs = defs.map((d) => (d.name === r.name ? r : d)); };
  const sched = createRoutineScheduler({
    loadRoutines: async () => defs, loadStates: async () => states, saveStates: async (s) => { states = s; },
    runRoutine, deliverDigest: vi.fn(async () => {}), now: () => clock,
  });
  const h = buildRoutineHandlers({
    loadRoutines: async () => defs, saveRoutine, deleteRoutine: vi.fn(async () => {}), loadStates: async () => states,
    isRunning: () => false, runningCount: () => 0, runNow: vi.fn(), withSprout: sched.withSprout, rebase: sched.rebase,
  });
  await sched.tick(); // 06:00: both seen paused, 06:00 slot ahead
  clock = new Date(2026, 6, 12, 10, 0);
  await h.save({ ...routine, name: "panel", enabled: true }); // Sprouts panel / Home
  await saveRoutine({ ...routine, name: "bot", enabled: true }); // a bot's `enable`, outside the host
  await sched.tick();
  await sched.tick();
  expect(runRoutine).not.toHaveBeenCalled();
  expect(states.panel?.lastRun).toBe(clock.toISOString());
  expect(states.bot?.lastRun).toBe(clock.toISOString());
});

test("force reaches the scheduler only as true, and a save settles the held slot (#1666)", async () => {
  const runNow = vi.fn(async () => ({ started: false as const, reason: "on hold", blocked: { text: "k = v", canForce: true } }));
  const retryLast = vi.fn(async () => ({ started: true as const }));
  const settleHeld = vi.fn(async () => {});
  const h = buildRoutineHandlers({
    loadRoutines: async () => [], saveRoutine: vi.fn(async () => {}), deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0, runNow, retryLast, settleHeld,
  });
  expect(await h.runNow("r", "yes")).toMatchObject({ started: false, blocked: { text: "k = v" } });
  await h.runNow("r", true);
  await h.retryLast("r", "id", true);
  expect(runNow.mock.calls).toEqual([["r"], ["r", true]]);
  expect(retryLast).toHaveBeenCalledExactlyOnceWith("r", "id", true);
  const off = { name: "r", enabled: false, cron: "0 8 * * *", steps: [{ kind: "chat" as const, instruction: "x" }], sinks: {} };
  await h.save(off);
  expect(settleHeld).toHaveBeenCalledExactlyOnceWith(off);
});

test("a save without `asks` (an older shell) keeps the stored one; null clears it (#1781)", async () => {
  let stored: Routine = { ...routine, asks: { for: "accept", sendTo: "dev" } };
  const h = buildRoutineHandlers({
    loadRoutines: async () => [stored], saveRoutine: async (r) => { stored = r; }, deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0, runNow: async () => ({ started: true }),
  });
  await h.save({ ...routine, cron: "0 7 * * *" });
  expect(stored).toEqual({ ...routine, cron: "0 7 * * *", asks: { for: "accept", sendTo: "dev" } });
  await h.save({ ...routine, asks: { for: "read" } });
  expect(stored.asks).toEqual({ for: "read" });
  for (const asks of [false, ""]) { // malformed reaches the save's own check, never dropped here
    await h.save({ ...routine, asks } as unknown as Routine);
    expect(stored.asks).toBe(asks);
  }
  await h.save({ ...routine, asks: null });
  expect(stored).toEqual(routine);
});
