// One-time runs (#1760): the tick starts a pending one at its time, or clears it and says why.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HomePosted } from "../src/home-posts.js";
import {
  createRoutineScheduler, deliverOwnerNotice, listPendingHomePosts, loadRoutineStates, parseRunOnceRequest, runOnceSkipText,
  type Routine, type RoutineRunResult, type RoutineSchedulerDeps, type RoutineState, type RunOnceSkip,
} from "../src/index.js";

const d = (h: number, mi = 0, day = 12): Date => new Date(2026, 6, day, h, mi);
const iso = (h: number, mi = 0, day = 12): string => d(h, mi, day).toISOString();
const base: Routine = { name: "s", enabled: true, cron: "0 6 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {} };
const result = (): RoutineRunResult =>
  ({ digest: "d", results: [], record: { id: "r", startedAt: iso(22), finishedAt: iso(22), status: "ok", digest: "d", steps: [] } });

/** A run is pending for 22:00 and it's 22:00, unless told otherwise. */
function rig(def: Partial<Routine> = {}, over: Partial<RoutineSchedulerDeps> = {}, state: Partial<RoutineState> = {}) {
  const w = {
    def: { ...base, ...def } as Routine, clock: d(22), holds: true,
    states: { s: { lastRun: iso(6), history: [], runOnce: { at: iso(22), origin: { surface: "desktop" } }, ...state } } as Record<string, RoutineState>,
  };
  const skipped: RunOnceSkip[] = [];
  const start = vi.fn((name: string) => make.trigger(name, "run"));
  const deps: RoutineSchedulerDeps = {
    loadRoutines: async () => [w.def], loadStates: async () => w.states, saveStates: async (s) => { w.states = s; },
    runRoutine: vi.fn(async () => result()), deliverDigest: vi.fn(async () => {}), now: () => w.clock, canSchedule: () => w.holds,
    runOnce: { start, skipped: (s) => { skipped.push(s); } }, ...over,
  };
  const make = createRoutineScheduler(deps);
  return { w, deps, sched: make, start, skipped, runs: deps.runRoutine as ReturnType<typeof vi.fn> };
}

describe("a pending one-time run (#1760)", () => {
  it.each([
    ["enabled", {}, {}],
    ["on-demand", { enabled: false }, {}],
    ["paused", {}, { pausedUntil: iso(0, 0, 20) }],
    ["started by another sprout", { cron: undefined, triggered: true as const }, {}],
  ])("starts once at its time: %s; schedule, switch and pause stay", async (_n, def, state) => {
    const t = rig(def, {}, state);
    const before = JSON.stringify(t.w.def);
    t.w.clock = d(21, 59);
    await t.sched.tick();
    expect(t.runs).not.toHaveBeenCalled();
    t.w.clock = d(22);
    await t.sched.tick();
    await vi.waitFor(() => expect(t.w.states.s!.history).toHaveLength(1));
    await t.sched.tick();
    expect(t.runs).toHaveBeenCalledTimes(1);
    expect(t.skipped).toEqual([]);
    expect(t.w.states.s!.runOnce).toBeUndefined();
    expect(t.w.states.s!.pausedUntil).toBe((state as RoutineState).pausedUntil);
    expect(JSON.stringify(t.w.def)).toBe(before);
    t.w.clock = d(6, 0, 13); // the next regular slot
    await t.sched.tick();
    expect(t.runs).toHaveBeenCalledTimes(_n === "enabled" ? 2 : 1);
  });

  it("is saved as cleared before it starts, and a restart after that save doesn't start it again", async () => {
    let atStart: unknown = "unset";
    const t = rig({}, { runOnce: { start: async () => { atStart = t.w.states.s!.runOnce; return new Promise(() => {}); }, skipped: () => {} } });
    void t.sched.tick(); // the "crash": never gets past the start
    await vi.waitFor(() => expect(atStart).toBeUndefined());
    const next = createRoutineScheduler(t.deps);
    await next.tick();
    expect(t.runs).not.toHaveBeenCalled();
  });

  it("a failed save starts nothing, says nothing and is tried again on the next tick", async () => {
    let fail = true;
    const t = rig({}, { saveStates: async (s) => { if (fail) throw new Error("disk full"); t.w.states = s; } });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await t.sched.tick();
    err.mockRestore();
    expect(t.start).not.toHaveBeenCalled();
    expect(t.skipped).toEqual([]);
    expect(t.w.states.s!.runOnce).toBeDefined();
    fail = false;
    await t.sched.tick();
    await vi.waitFor(() => expect(t.runs).toHaveBeenCalledTimes(1));
  });

  it("covers a regular slot due in the same tick: one run, no notice", async () => {
    const t = rig({ cron: "0 22 * * *" });
    await t.sched.tick();
    await vi.waitFor(() => expect(t.w.states.s!.history).toHaveLength(1));
    await t.sched.tick();
    expect(t.start).toHaveBeenCalledTimes(1);
    expect(t.runs).toHaveBeenCalledTimes(1);
    expect(t.skipped).toEqual([]);
  });

  it("one failed save with a regular slot due in the same tick: neither starts, then the next tick starts one run", async () => {
    let fails = 1;
    const t = rig({ cron: "0 22 * * *" }, { saveStates: async (s) => { if (fails-- > 0) throw new Error("disk full"); t.w.states = s; } });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await t.sched.tick();
    err.mockRestore();
    expect(t.runs).not.toHaveBeenCalled();
    expect(t.w.states.s!.runOnce).toBeDefined();
    expect(t.sched.isRunning("s")).toBe(false);
    await t.sched.tick();
    await vi.waitFor(() => expect(t.w.states.s!.history).toHaveLength(1));
    await t.sched.tick();
    expect(t.runs).toHaveBeenCalledTimes(1);
    expect(t.skipped).toEqual([]);
  });

  it("doesn't hold up the tick until the run ends", async () => {
    const t = rig({}, { runRoutine: vi.fn(() => new Promise<RoutineRunResult>(() => {})) });
    await t.sched.tick();
    expect(t.sched.isRunning("s")).toBe(true);
  });

  const signal = { key: "deploy", value: "busy", setBy: "w", updatedAt: iso(6), version: 1 };
  it.each<[string, string, Partial<Routine>, Partial<RoutineSchedulerDeps>]>([
    ["held by a signal", "held", { requires: [{ mode: "blockIf", key: "deploy", is: "busy" }] }, { signals: () => [signal] }],
    ["its group paused", "held", { group: "Nightly" }, { groupHolds: () => [{ group: "Nightly", pausedAt: iso(6), version: 1 }] }],
    ["now a watch", "changed", { cron: undefined, watch: { kind: "command", command: "x" }, enabled: false }, {}],
    ["now todo-driven", "changed", { todoDriven: true }, {}],
    ["now without steps", "changed", { steps: [] }, {}],
    ["archived", "archived", { enabled: false, until: "2025-01-01" }, {}],
    ["refused by the host", "failed", {}, { runOnce: undefined }],
  ])("%s: cleared, not started, one notice", async (_n, reason, def, over) => {
    const t = rig(def, "runOnce" in over ? {} : over);
    if (reason === "failed") t.start.mockResolvedValue({ status: "refused", reason: "updating" });
    await t.sched.tick();
    await t.sched.tick();
    expect(t.runs).not.toHaveBeenCalled();
    expect(t.w.states.s!.runOnce).toBeUndefined();
    expect(t.skipped).toEqual([{ name: "s", at: iso(22), reason }]);
    expect(runOnceSkipText(t.skipped[0]!, d(22))).not.toMatch(/deploy|busy|Nightly/);
  });

  it("already running: cleared with one notice", async () => {
    let end!: (r: RoutineRunResult) => void;
    const t = rig({}, { runRoutine: vi.fn(() => new Promise<RoutineRunResult>((res) => { end = res; })) });
    const live = await t.sched.startRunNow("s");
    await t.sched.tick();
    expect(t.skipped).toEqual([{ name: "s", at: iso(22), reason: "running" }]);
    expect(t.w.states.s!.runOnce).toBeUndefined();
    await vi.waitFor(() => expect(t.runs).toHaveBeenCalledTimes(1));
    end(result());
    if (live.started) await live.done;
  });

  it("9 minutes late starts; more than 10 is skipped", async () => {
    const ok = rig();
    ok.w.clock = d(22, 9);
    await ok.sched.tick();
    await vi.waitFor(() => expect(ok.runs).toHaveBeenCalledTimes(1));
    const late = rig();
    late.w.clock = d(22, 11);
    await late.sched.tick();
    expect(late.runs).not.toHaveBeenCalled();
    expect(late.skipped).toEqual([{ name: "s", at: iso(22), reason: "late" }]);
  });

  it("late and archived: says archived, since Run now would be refused", async () => {
    const t = rig({ enabled: false, until: "2025-01-01" });
    t.w.clock = d(23);
    await t.sched.tick();
    expect(t.skipped).toEqual([{ name: "s", at: iso(22), reason: "archived" }]);
  });

  it("a host without the lease neither starts nor clears it, also when the lease goes mid-tick", async () => {
    const t = rig();
    t.w.holds = false;
    await t.sched.tick();
    const mid = rig({}, { loadStates: async () => { mid.w.holds = false; return mid.w.states; } });
    await mid.sched.tick();
    for (const x of [t, mid]) {
      expect(x.start).not.toHaveBeenCalled();
      expect(x.skipped).toEqual([]);
      expect(x.w.states.s!.runOnce).toBeDefined();
    }
  });
});

it("a pending run survives the state file; a malformed one is dropped", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "bean-once-")), ".state.json");
  const good = { at: iso(22), origin: { surface: "teams", actor: "u" } };
  const bad = [{ at: "soon", origin: { surface: "desktop" } }, { at: iso(22) }, { at: "2026-07-12T22:00:00", origin: { surface: "desktop" } },
    { at: "2026-02-30T22:00:00Z", origin: { surface: "desktop" } }, { at: iso(22), origin: { surface: "sms" } }, "x", null];
  await writeFile(file, JSON.stringify({ good: { history: [], runOnce: good }, ...Object.fromEntries(bad.map((runOnce, i) => [`b${i}`, { history: [], runOnce }])) }));
  const states = await loadRoutineStates(file);
  expect(states.good?.runOnce).toEqual(good);
  bad.forEach((_, i) => expect(states[`b${i}`]).not.toHaveProperty("runOnce"));
});

it("parseRunOnceRequest takes one form, a future instant at most a year out, and normalizes it", () => {
  const now = new Date("2026-07-12T10:00:00.000Z");
  expect(parseRunOnceRequest({ at: "2026-07-12T22:00:00-06:00" }, now)).toEqual({ at: "2026-07-13T04:00:00.000Z" });
  expect(parseRunOnceRequest({ at: "2026-07-12T22:00Z", replaces: "2026-07-12T21:00:00Z" }, now))
    .toEqual({ at: "2026-07-12T22:00:00.000Z", replaces: "2026-07-12T21:00:00.000Z" });
  expect(parseRunOnceRequest({ cancel: "2026-07-12T09:00:00Z" }, now)).toEqual({ cancel: "2026-07-12T09:00:00.000Z" });
  for (const bad of [
    { at: now.toISOString() }, { at: "2026-07-12T09:00:00Z" }, { at: "2027-07-13T10:00:00Z" }, { at: "tonight" }, { at: "2026-07-12T22:00:00" },
    { at: "2027-02-30T10:00:00Z" }, { at: "2026-07-12T22:00:00Z", cancel: "2026-07-12T22:00:00Z" }, { at: "2026-07-12T22:00:00Z", replaces: "x" }, { cancel: "x" }, {}, null,
  ]) expect(parseRunOnceRequest(bad, now), JSON.stringify(bad)).toHaveProperty("problem");
});

it("runOnceSkipText says when and why; another day carries its date; a changed sprout gets no Run now", () => {
  const skip = (reason: RunOnceSkip["reason"]): string => runOnceSkipText({ name: "X", at: iso(22), reason }, d(22, 1));
  expect(skip("running")).toBe("I didn't run **X** at 10:00 PM because it was already running. Use **Run now** in the Sprouts window to start it.");
  expect(skip("changed")).toBe("I didn't run **X** at 10:00 PM because it changed and can't be started this way any more.");
  expect(skip("archived")).toBe("I didn't run **X** at 10:00 PM because it has ended and is archived.");
  expect(runOnceSkipText({ name: "X", at: iso(22), reason: "late" }, d(8, 0, 13))).toContain("on Jul 12 at 10:00 PM because I was closed or asleep at that time.");
});

it("deliverOwnerNotice: one Home post in Bean's words and a copy per reachable owner DM", async () => {
  const dbFile = join(await mkdtemp(join(tmpdir(), "bean-once-")), "bean.db");
  const queued: object[] = [];
  const deps = (file: string, homePosted: (p: HomePosted) => void = () => {}) => ({ reach: async () => ({ discord: 1, teams: 1 }), enqueue: async (m: object) => { queued.push(m); }, home: { dbFile: file, name: () => "Bean", homePosted } });
  const recount = vi.fn();
  await deliverOwnerNotice("hi", deps(dbFile, recount));
  const posts = listPendingHomePosts(dbFile);
  expect(posts).toEqual([expect.objectContaining({ sprout: "Bean", body: "hi", kind: "reminder" })]);
  expect(recount).toHaveBeenCalledExactlyOnceWith({ postId: posts[0]!.id, kind: "reminder", title: "Bean", preview: "hi" });
  expect(queued).toEqual(["discord", "teams"].map((transport) => ({ transport, body: "hi", context: true, mainTurnKey: `post:${posts[0]!.id}`, kind: "reminder" })));
  queued.length = 0;
  expect((await deliverOwnerNotice("hi", deps(tmpdir()))).some((o) => o.name === "home" && !o.ok)).toBe(true); // a directory: the insert throws
  expect(queued).toEqual([{ transport: "discord", body: "hi" }, { transport: "teams", body: "hi" }]);
});
