import { expect, test, vi } from "vitest";
import { createRoutineScheduler, type Routine, type RoutineState, type SchedulerPause } from "@bean/core";
import { buildRoutineHandlers, type RoutineHandlerDeps } from "../src/index.js";

// Day keys relative to the real clock: pause validates against `new Date()`.
const day = (offset: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const midnight = (offset: number): string => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).toISOString();
};
const cron = (extra: Partial<Routine> = {}): Routine =>
  ({ name: "brief", enabled: true, cron: "0 8 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {}, ...extra }) as Routine;

function setup(list: Routine[], extra: Partial<RoutineHandlerDeps> = {}) {
  let inLane = false;
  const pause = vi.fn(async (_r: Routine, req: SchedulerPause) => {
    expect(inLane).toBe(true);
    return "until" in req ? { pausedUntil: req.until.toISOString() } : "skipNext" in req ? { pausedUntil: "2030-01-01T08:00:00.001Z", skipped: "2030-01-01T08:00:00.000Z" } : { resumed: true as const };
  });
  const saveRoutine = vi.fn(async () => {});
  const h = buildRoutineHandlers({
    loadRoutines: async () => list, saveRoutine, deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0, runNow: async () => ({ started: true }),
    withSprout: async (_n, fn) => { inLane = true; try { return await fn(); } finally { inLane = false; } },
    pause, held: () => true, ...extra,
  });
  return { h, pause, saveRoutine };
}

test("pause until a day, skip next and resume go to the scheduler in the lane; the definition is never saved (#1565)", async () => {
  const s = setup([cron()]);
  expect(await s.h.pause("Brief", { resumeOn: day(3) })).toEqual({ status: "paused", name: "brief", until: midnight(3) });
  expect(await s.h.pause("brief", { skipNext: true })).toEqual({ status: "paused", name: "brief", until: "2030-01-01T08:00:00.001Z", skipped: "2030-01-01T08:00:00.000Z" });
  expect(await s.h.pause("brief", { resume: true })).toEqual({ status: "resumed", name: "brief" });
  expect(s.pause).toHaveBeenCalledTimes(3);
  expect(s.saveRoutine).not.toHaveBeenCalled();
});

test("the lane is the canonical name's, whatever spelling the owner used (#1565)", async () => {
  const lanes: string[] = [];
  const s = setup([cron()], { withSprout: async (n, fn) => { lanes.push(n); return fn(); } });
  await s.h.pause("BRIEF", { skipNext: true });
  expect(lanes).toEqual(["brief"]);
});

test("watch, off/on-demand, ended and schedule-pending sprouts are refused with a plain reason and change nothing (#1565)", async () => {
  const cases: [Routine, string][] = [
    [cron({ cron: undefined, watch: { kind: "command", command: "echo" } } as Partial<Routine>), "watch"],
    [cron({ cron: undefined, triggered: true }), "triggered"],
    [cron({ enabled: false }), "off"],
    [cron({ enabled: false, until: day(-2) }), "ended"],
    [cron({ until: day(-1) }), "ended"],
    [cron({ enabled: false, schedulePending: true }), "unscheduled"],
  ];
  for (const [r, reason] of cases) {
    const s = setup([r]);
    expect(await s.h.pause("brief", { skipNext: true })).toEqual({ status: "refused", reason });
    expect(s.pause).not.toHaveBeenCalled();
  }
  expect(await setup([]).h.pause("brief", { skipNext: true })).toEqual({ status: "refused", reason: "missing" });
});

test("a bad resume day, a malformed request and a standby host change nothing (#1565)", async () => {
  const s = setup([cron()]);
  for (const resumeOn of [day(0), day(-1), day(400), "Monday", "2026-02-30"]) {
    expect(await s.h.pause("brief", { resumeOn })).toMatchObject({ status: "refused", reason: "invalid" });
  }
  for (const opts of [{}, { skipNext: true, resume: true }, { skipNext: false }, null]) {
    expect(await s.h.pause("brief", opts)).toMatchObject({ status: "refused", reason: "invalid" });
  }
  const standby = setup([cron()], { held: () => false });
  expect(await standby.h.pause("brief", { resumeOn: day(3) })).toEqual({ status: "refused", reason: "standby" });
  expect(s.pause).not.toHaveBeenCalled();
  expect(standby.pause).not.toHaveBeenCalled();
});

test("with the real scheduler: routinesState carries an in-force pause, resume clears it, a second resume is refused (#1565)", async () => {
  let states: Record<string, RoutineState> = {};
  const list = [cron()];
  const sched = createRoutineScheduler({
    loadRoutines: async () => list, loadStates: async () => states, saveStates: async (s) => { states = s; },
    runRoutine: vi.fn(), deliverDigest: vi.fn(),
  });
  const h = buildRoutineHandlers({
    loadRoutines: async () => list, saveRoutine: vi.fn(), deleteRoutine: vi.fn(),
    loadStates: async () => states, isRunning: () => false, runningCount: () => 0, runNow: async () => ({ started: true }),
    withSprout: sched.withSprout, pause: (r, req) => sched.pause(r, req), held: () => true,
  });
  await h.pause("brief", { resumeOn: day(3) });
  expect((await h.state()).brief?.pausedUntil).toBe(midnight(3));
  expect(await h.pause("brief", { resume: true })).toEqual({ status: "resumed", name: "brief" });
  expect((await h.state()).brief?.pausedUntil).toBeUndefined();
  expect(await h.pause("brief", { resume: true })).toEqual({ status: "refused", reason: "unpaused" });
});

test("a confirmed replacement saves only while the saved definition is still the card's, checked in the lane (#1664)", async () => {
  const list = [cron()];
  const s = setup(list);
  const prior = JSON.stringify(list[0]);
  expect(await s.h.replace(cron({ cron: "0 9 * * *" }), prior)).toBe("saved");
  expect(s.saveRoutine).toHaveBeenCalledTimes(1);
  list[0] = cron({ group: "Nightly" });
  expect(await s.h.replace(cron({ cron: "0 9 * * *" }), prior)).toBe("changed");
  expect(await s.h.replace(cron(), undefined)).toBe("changed"); // created since a card for a new sprout
  expect(s.saveRoutine).toHaveBeenCalledTimes(1);
});

test("coordination errors list a sprout under Needs fixing (#1664)", async () => {
  const state = await setup([cron({ group: 5 } as unknown as Partial<Routine>)]).h.state();
  expect(state.brief?.sinkProblems).toEqual([expect.stringMatching(/^group must be/)]);
});
