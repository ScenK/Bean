import { describe, expect, it, vi } from "vitest";
import { createRoutineScheduler, ALARM_AFTER, type RoutineSchedulerDeps, type WatchSeenDeps } from "../src/routine-scheduler.js";
import type { Routine, RoutineRunResult, RoutineState, WatchItem } from "../src/index.js";

const notify = (over: Partial<Routine> = {}): Routine => ({
  name: "yt", enabled: true, watch: { kind: "feed", url: "https://f", everyMinutes: 15 }, steps: [], sinks: {}, ...over,
});
const queue = (over: Partial<Routine> = {}): Routine => ({
  name: "prs", enabled: true, todoDriven: true, watch: { kind: "command", command: "gh …", everyMinutes: 5 },
  steps: [{ kind: "delegate", skill: "code-review", instruction: "review" }], sinks: {}, ...over,
});

function fakeSeen(): WatchSeenDeps {
  const sources = new Map<string, string>();
  const seen = new Map<string, Set<string>>();
  return {
    isSeeded: (r, source) => {
      if (sources.get(r) === source) return true;
      sources.delete(r); seen.delete(r);
      return false;
    },
    seed: (r, source, ids) => { sources.set(r, source); seen.set(r, new Set(ids)); },
    unseen: (r, ids) => ids.filter((id) => !(seen.get(r) ?? new Set<string>()).has(id)),
    markNew: (r, ids) => {
      const set = seen.get(r) ?? new Set<string>();
      const fresh = ids.filter((id) => !set.has(id));
      for (const id of ids) set.add(id);
      seen.set(r, set);
      return fresh;
    },
  };
}

function setup(routines: Routine[], over: Partial<RoutineSchedulerDeps> = {}) {
  let states: Record<string, RoutineState> = {};
  let items: WatchItem[] = [];
  let pollError: Error | undefined;
  let clock = new Date(2026, 8, 28, 9, 0);
  const pending: string[] = [];
  const watchSeen = fakeSeen();
  const deps: RoutineSchedulerDeps = {
    loadRoutines: async () => routines,
    loadStates: async () => states,
    saveStates: async (s) => { states = s; },
    runRoutine: vi.fn(async (): Promise<RoutineRunResult> => {
      pending.length = 0;
      const record = { startedAt: clock.toISOString(), finishedAt: clock.toISOString(), status: "ok" as const, digest: "ran", steps: [] };
      return { record, digest: "ran", results: [] };
    }),
    deliverDigest: vi.fn(async () => {}),
    now: () => clock,
    hasPendingTodos: async () => pending.length > 0,
    pollWatch: vi.fn(async () => { if (pollError) throw pollError; return items; }),
    watchSeen,
    queueItems: vi.fn(async (r: string, queued: WatchItem[], seed?: string) => {
      pending.push(...queued.map((i) => i.text));
      const ids = queued.map((i) => i.id);
      if (seed === undefined) watchSeen.markNew(r, ids);
      else watchSeen.seed(r, seed, ids);
    }),
    saveRoutine: vi.fn(async () => {}),
    alarm: vi.fn(),
    ...over,
  };
  return {
    deps,
    sched: createRoutineScheduler(deps),
    states: () => states,
    setItems: (next: WatchItem[]) => { items = next; },
    fail: (err?: Error) => { pollError = err; },
    advance: (mins: number) => { clock = new Date(clock.getTime() + mins * 60_000); },
    pending,
  };
}

describe("watch triggers", () => {
  it("seeds on the first poll (fires nothing), then notifies on new items with one run record", async () => {
    const t = setup([notify()]);
    t.setItems([{ id: "v1", text: "Old video", link: "https://v1" }]);
    await t.sched.tick();
    expect(t.deps.deliverDigest).not.toHaveBeenCalled();
    expect(t.states().yt?.lastPoll).toBeDefined();

    t.setItems([{ id: "v2", text: "New video", link: "https://v2" }, { id: "v1", text: "Old video" }]);
    t.advance(15);
    await t.sched.tick();
    expect(t.deps.runRoutine).not.toHaveBeenCalled(); // no LLM, no runRoutine
    expect(t.deps.deliverDigest).toHaveBeenCalledOnce();
    const [, result] = vi.mocked(t.deps.deliverDigest).mock.calls[0]!;
    expect(result.digest).toBe("New: New video\nhttps://v2");
    expect(t.states().yt?.history).toHaveLength(1);
    expect(t.states().yt?.history[0]?.steps).toEqual([]);
  });

  it("a lease lost while an automatic poll is in flight drops its results (no notify, no todos, nothing seen)", async () => {
    let held = true;
    for (const r of [notify(), queue()]) {
      held = true;
      const t = setup([r], { canSchedule: () => held });
      t.setItems([{ id: "a", text: "A" }]);
      await t.sched.tick(); // seed
      t.setItems([{ id: "a", text: "A" }, { id: "b", text: "B" }]);
      vi.mocked(t.deps.pollWatch).mockImplementationOnce(async () => { held = false; return [{ id: "a", text: "A" }, { id: "b", text: "B" }]; });
      t.advance(15);
      await t.sched.tick();
      expect(t.deps.deliverDigest).not.toHaveBeenCalled();
      expect(t.deps.queueItems).not.toHaveBeenCalled();
      expect(t.states()[r.name]?.history ?? []).toHaveLength(0);
      // The item stayed unseen: the next holder's poll still offers it.
      held = true;
      t.advance(15);
      await t.sched.tick();
      expect(r.steps.length === 0 ? t.deps.deliverDigest : t.deps.queueItems).toHaveBeenCalledOnce();
    }
  });

  it("a lease lost while a notify watch saves its history record delivers nothing and marks nothing seen", async () => {
    let held = true;
    let lose = false;
    let saved: Record<string, RoutineState> = {};
    const t = setup([notify()], {
      canSchedule: () => held,
      saveStates: async (s) => { saved = s; if (lose && s.yt?.history.length) held = false; },
      loadStates: async () => saved,
    });
    t.setItems([{ id: "a", text: "A" }]);
    await t.sched.tick(); // seed
    t.setItems([{ id: "a", text: "A" }, { id: "b", text: "B" }]);
    lose = true;
    t.advance(15);
    await t.sched.tick();
    expect(t.deps.deliverDigest).not.toHaveBeenCalled();
    held = true;
    lose = false;
    t.advance(15);
    await t.sched.tick();
    expect(t.deps.deliverDigest).toHaveBeenCalledOnce(); // b still unseen → offered again
  });

  it("respects the interval between polls", async () => {
    const t = setup([notify()]);
    await t.sched.tick();
    t.advance(5);
    await t.sched.tick();
    expect(t.deps.pollWatch).toHaveBeenCalledOnce();
    t.advance(10);
    await t.sched.tick();
    expect(t.deps.pollWatch).toHaveBeenCalledTimes(2);
  });

  it("todo-driven: new items are queued, and the queue — not the poller — makes the routine due", async () => {
    const t = setup([queue()]);
    t.setItems([{ id: "pr1", text: "PR 1" }]);
    await t.sched.tick(); // seed
    expect(t.deps.queueItems).not.toHaveBeenCalled();
    expect(t.deps.runRoutine).not.toHaveBeenCalled();

    t.setItems([{ id: "pr1", text: "PR 1" }, { id: "pr2", text: "PR 2" }]);
    t.advance(5);
    await t.sched.tick();
    expect(t.deps.queueItems).toHaveBeenCalledWith("prs", [{ id: "pr2", text: "PR 2" }]);
    expect(t.deps.runRoutine).toHaveBeenCalledOnce(); // drained in the same tick, after the polls
  });

  it("stores pollError from the first failure, alarms once after 3 in a row, resets on success", async () => {
    const t = setup([notify()]);
    t.fail(new Error("feed returned HTTP 302 → consent.youtube.com"));
    for (let i = 0; i < ALARM_AFTER + 1; i++) { await t.sched.tick(); t.advance(15); }
    expect(t.states().yt?.pollError).toMatch(/consent/);
    expect(t.sched.pollFailures("yt")).toBe(ALARM_AFTER + 1);
    expect(t.deps.alarm).toHaveBeenCalledOnce();
    t.fail(undefined);
    await t.sched.tick();
    expect(t.states().yt?.pollError).toBeUndefined();
    expect(t.sched.pollFailures("yt")).toBe(0);
  });

  it("re-seeds when the command changes", async () => {
    const routines = [queue()];
    const t = setup(routines);
    t.setItems([{ id: "a", text: "A" }]);
    await t.sched.tick();
    routines[0] = queue({ watch: { kind: "command", command: "different", everyMinutes: 5 } });
    t.setItems([{ id: "a", text: "A" }, { id: "b", text: "B" }]);
    t.advance(5);
    await t.sched.tick();
    expect(t.deps.queueItems).not.toHaveBeenCalled(); // new source = seed again, fire nothing
  });

  it("enableWatch checks again, seeds from that check, optionally queues, then saves enabled", async () => {
    const t = setup([queue({ enabled: false })]);
    t.setItems([{ id: "a", text: "A" }, { id: "b", text: "B" }]);
    expect(await t.sched.enableWatch("prs", true)).toEqual({ count: 2 });
    expect(t.pending).toEqual(["A", "B"]);
    expect(t.deps.saveRoutine).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
    expect(t.deps.watchSeen!.markNew("prs", ["a", "b", "c"])).toEqual(["c"]);
  });

  describe("enableWatch is idempotent for a plain Enable (#1535)", () => {
    const saving = (routines: Routine[]) => ({
      saveRoutine: vi.fn(async (r: Routine) => { routines[routines.findIndex((x) => x.name === r.name)] = r; }),
    });

    it("a retried Enable after its answer was lost queues nothing twice and never polls again", async () => {
      const routines = [queue({ enabled: false })];
      const t = setup(routines, saving(routines));
      t.setItems([{ id: "a", text: "A" }, { id: "b", text: "B" }]);
      expect(await t.sched.enableWatch("prs", true)).toEqual({ count: 2 });
      expect(await t.sched.enableWatch("prs", true)).toEqual({ count: 0, alreadyEnabled: true });
      expect(t.pending).toEqual(["A", "B"]);
      expect(t.deps.pollWatch).toHaveBeenCalledTimes(1);
      expect(t.deps.saveRoutine).toHaveBeenCalledTimes(1);
    });

    it("an Enable that loses the race to a concurrent commit re-checks in the lane and queues nothing", async () => {
      const routines = [queue({ enabled: false })];
      const t = setup(routines, saving(routines));
      t.deps.pollWatch = vi.fn(async () => {
        // Another host (or a restore) enabled and seeded it while this poll was out.
        routines[0] = { ...routines[0]!, enabled: true };
        t.deps.watchSeen!.seed("prs", "command:gh …", ["a"]);
        return [{ id: "a", text: "A" }];
      });
      const sched = createRoutineScheduler(t.deps);
      expect(await sched.enableWatch("prs", true)).toEqual({ count: 0, alreadyEnabled: true });
      expect(t.deps.queueItems).not.toHaveBeenCalled();
      expect(t.deps.saveRoutine).not.toHaveBeenCalled();
    });

    it("an enabled watch seeded from another source, a restore (`until`) and an extension (`expect`) still run", async () => {
      const routines = [queue()];
      const t = setup(routines, saving(routines));
      t.setItems([{ id: "a", text: "A" }]);
      t.deps.watchSeen!.seed("prs", "command:old", ["x"]);
      expect(await t.sched.enableWatch("prs", false)).toEqual({ count: 1 }); // source changed: seeds again
      expect(await t.sched.enableWatch("prs", false, "2027-01-31")).toEqual({ count: 1 });
      expect(routines[0]!.until).toBe("2027-01-31");
      expect(await t.sched.enableWatch("prs", false, "2027-02-28", routines[0])).toEqual({ count: 1 });
      expect(routines[0]!.until).toBe("2027-02-28");
      expect(t.deps.pollWatch).toHaveBeenCalledTimes(3);
    });
  });

  it("checkNow polls immediately; runNow refuses a notify-only watch", async () => {
    const t = setup([notify()]);
    await t.sched.tick(); // seed
    t.setItems([{ id: "n", text: "N" }]);
    expect(await t.sched.checkNow("yt")).toEqual({ newItems: 1 });
    expect((await t.sched.runNow("yt")).started).toBe(false);
  });

  it("never marks a watch routine missed", async () => {
    vi.useFakeTimers();
    const t = setup([notify()]);
    await t.deps.saveStates({ yt: { history: [], lastRun: new Date(2026, 0, 1).toISOString() } });
    t.sched.start();
    await vi.runOnlyPendingTimersAsync();
    expect(t.states().yt?.missed).toBeUndefined();
    t.sched.stop();
    vi.useRealTimers();
  });

  it("at-least-once: a failed todo insert marks nothing seen, reports the failure, and retries next poll", async () => {
    let failInsert = true;
    const t = setup([queue()], {
      queueItems: vi.fn(async () => { if (failInsert) throw new Error("database is locked"); }),
    });
    await t.sched.tick(); // seed (empty)
    t.setItems([{ id: "pr1", text: "PR 1" }]);
    t.advance(5);
    await t.sched.tick();
    expect(t.states().prs?.pollError).toMatch(/locked/);
    failInsert = false;
    t.advance(5);
    await t.sched.tick();
    expect(t.deps.queueItems).toHaveBeenCalledTimes(2); // offered again, not dropped
    expect(t.states().prs?.pollError).toBeUndefined();
  });

  it("drops a poll's results when the source was edited while it was in flight", async () => {
    const routines = [notify()];
    const t = setup(routines, {
      pollWatch: vi.fn(async () => {
        routines[0] = notify({ watch: { kind: "feed", url: "https://edited", everyMinutes: 15 } });
        return [{ id: "old", text: "Old" }];
      }),
    });
    await t.sched.tick();
    expect(t.states().yt?.lastPoll).toBeUndefined(); // nothing seeded or stamped for the new source
  });

  it("a throwing due check doesn't leave the routine stuck as running", async () => {
    let boom = true;
    const t = setup([queue()], { hasPendingTodos: async () => { if (boom) throw new Error("locked"); return false; } });
    await t.sched.tick();
    expect(t.sched.isRunning("prs")).toBe(false);
    boom = false;
    t.advance(5);
    await t.sched.tick();
    expect(t.deps.pollWatch).toHaveBeenCalledTimes(2);
  });

  it("enableWatch with queueExisting leaves the watch unseeded when a queue insert fails", async () => {
    const t = setup([queue({ enabled: false })], { queueItems: vi.fn(async () => { throw new Error("locked"); }) });
    t.setItems([{ id: "a", text: "A" }]);
    await expect(t.sched.enableWatch("prs", true)).rejects.toThrow(/locked/);
    expect(t.deps.watchSeen!.isSeeded("prs", "command:gh …")).toBe(false); // still needs review
    expect(t.deps.saveRoutine).not.toHaveBeenCalled();
  });

  describe("watch window", () => {
    // setup()'s clock starts at 09:00 local; window opens at 20:00.
    const windowed = (over: Partial<Routine> = {}) =>
      queue({ watch: { kind: "command", command: "gh …", everyMinutes: 5, window: { from: "20:00" } }, ...over });

    it("outside the window a tick doesn't poll or touch lastPoll/failures; checkNow still polls", async () => {
      const t = setup([windowed()]);
      t.fail(new Error("boom"));
      await t.sched.tick();
      expect(t.deps.pollWatch).not.toHaveBeenCalled();
      expect(t.states().prs?.lastPoll).toBeUndefined();
      expect(t.sched.pollFailures("prs")).toBe(0);
      t.fail(undefined);
      expect(await t.sched.checkNow("prs")).toEqual({ newItems: 0 }); // seeds
      expect(t.deps.pollWatch).toHaveBeenCalledOnce();
    });

    it("polls once the window opens", async () => {
      const t = setup([windowed()]);
      t.advance(11 * 60); // 20:00
      await t.sched.tick();
      expect(t.deps.pollWatch).toHaveBeenCalledOnce();
    });

    it("draining isn't gated: a hand-added todo runs outside the window", async () => {
      const t = setup([windowed()]);
      t.pending.push("by hand");
      await t.sched.tick();
      expect(t.deps.runRoutine).toHaveBeenCalledOnce();
      // The tick itself didn't poll; only the post-run poll did (it ignores the window, like checkNow).
      expect(t.deps.pollWatch).toHaveBeenCalledOnce();
    });

    it("checks the window against now() at poll time, after a slow earlier poll", async () => {
      const slow = notify({ name: "slow", watch: { kind: "feed", url: "https://s" } });
      let t!: ReturnType<typeof setup>;
      t = setup([slow, windowed()], {
        pollWatch: vi.fn(async (w) => { if (w.kind === "feed") t.advance(11 * 60); return []; }),
      });
      await t.sched.tick();
      expect(t.deps.pollWatch).toHaveBeenCalledTimes(2); // the 09:00 tick reached prs at 20:00
    });

    it("a manual check during a tick's poll returns already checking, one poll only", async () => {
      let release!: () => void;
      const t = setup([queue()], { pollWatch: vi.fn(() => new Promise<WatchItem[]>((r) => { release = () => r([]); })) });
      const tick = t.sched.tick();
      await vi.waitFor(() => expect(t.deps.pollWatch).toHaveBeenCalledOnce());
      expect(await t.sched.checkNow("prs")).toEqual({ newItems: 0, error: "already checking" });
      release();
      await tick;
      expect(t.deps.pollWatch).toHaveBeenCalledOnce();
    });
  });
});
