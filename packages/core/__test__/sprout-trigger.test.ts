import { describe, expect, it, vi } from "vitest";
import { planSproutRun, sproutCheckText, sproutFinishText, sproutTriggerAction, homeDestination } from "../src/sprout-trigger.js";
import { createRoutineScheduler, RUN_BRIEF_MAX, triggerOutcome, type RoutineSchedulerDeps } from "../src/routine-scheduler.js";
import type { Routine, RoutineRunResult, RoutineState, RunStatus, TodoItem } from "../src/index.js";

const steps = [{ kind: "chat" as const, instruction: "x" }];
const watch = { kind: "command" as const, command: "x", everyMinutes: 5 };
const schedule: Routine = { name: "s", enabled: true, cron: "30 6 * * *", steps, sinks: {} };
const todoSprout: Routine = { ...schedule, name: "q", todoDriven: true };
const queueWatch: Routine = { name: "w", enabled: true, watch, todoDriven: true, steps, sinks: {} };
const notifyWatch: Routine = { name: "n", enabled: true, watch, steps: [], sinks: {} };

describe("sproutTriggerAction", () => {
  it.each<[string, Routine, number, "run" | "check"]>([
    ["schedule", schedule, 0, "run"],
    ["todo-driven schedule, pending", todoSprout, 2, "run"],
    ["todo-driven schedule, empty", todoSprout, 0, "run"],
    ["watch with steps, pending", queueWatch, 1, "run"],
    ["watch with steps, empty", queueWatch, 0, "check"],
    ["notify-only watch", notifyWatch, 0, "check"],
    ["notify-only watch, stray pending", notifyWatch, 3, "check"],
  ])("%s → %s", (_label, r, pending, want) => {
    expect(sproutTriggerAction(r, pending)).toBe(want);
  });
});

describe("planSproutRun", () => {
  it("schedule sprout runs; a paused one says it runs once", () => {
    expect(planSproutRun(schedule, 0, true)).toEqual({ plan: {
      routine: "s", action: "run", actionLine: "Runs its steps once now", resultsTo: "this chat", paused: false, queuesNew: false,
    } });
    const paused = planSproutRun({ ...schedule, enabled: false, sinks: { chatops: [{ transport: "discord" }, { transport: "discord", channel: "c" }], notify: true } }, 0, true);
    expect(paused).toMatchObject({ plan: { paused: true, resultsTo: "this chat, Discord, a desktop notification" } });
    expect(planSproutRun({ ...schedule, feedBrain: true, sinks: { note: true } }, 0, true))
      .toMatchObject({ plan: { resultsTo: "this chat, a note, your chat with Bean (Seeds & check-ins)" } });
  });
  it("names Home as the chat with Bean plus its enabled DM copies (#1069)", () => {
    const home = { ...schedule, feedBrain: true };
    expect(planSproutRun(home, 0, true, homeDestination("Mr. Bean", { discord: true, teams: false })))
      .toMatchObject({ plan: { resultsTo: "this chat, your chat with Mr. Bean and your Discord DM (Seeds & check-ins)" } });
    expect(homeDestination("Bean", { discord: true, teams: true })).toBe("your chat with Bean and your Discord and Teams DMs");
    expect(homeDestination("Bean", { discord: false, teams: false })).toBe("your chat with Bean");
  });
  it("todo sprout works through its queue; an empty one is blocked", () => {
    expect(planSproutRun(todoSprout, 3, true)).toMatchObject({ plan: { action: "run", actionLine: "Works through 3 queued todos" } });
    expect(planSproutRun(todoSprout, 0, true)).toEqual({ blocked: "empty" });
  });
  it("watch checks its source; paused or never-reviewed watches are blocked", () => {
    const feed: Routine = { ...queueWatch, watch: { kind: "feed", url: "https://x.test/rss", window: { from: "20:00", to: "06:00" } } };
    expect(planSproutRun(feed, 0, true)).toMatchObject({ plan: {
      action: "check", actionLine: "Checks https://x.test/rss now, even outside its window", queuesNew: true,
    } });
    // A check's result doesn't come back to the chat, so its card doesn't say it does.
    expect(planSproutRun(notifyWatch, 0, true)).toMatchObject({ plan: { action: "check", actionLine: "Checks its command now", queuesNew: false, resultsTo: "Dashboard only" } });
    expect(planSproutRun(queueWatch, 2, true)).toMatchObject({ plan: { action: "run", actionLine: "Works through 2 queued todos" } });
    expect(planSproutRun({ ...queueWatch, enabled: false }, 0, true)).toEqual({ blocked: "off" });
    expect(planSproutRun({ ...queueWatch, enabled: false }, 0, false)).toEqual({ blocked: "review" });
  });
  it("words a chat run's finish reply", () => {
    expect(sproutFinishText("pr-digest", "ok")).toBe("pr-digest finished ✓");
    expect(sproutFinishText("pr-digest", "needs-attention")).toBe("pr-digest needs attention ⚠");
    expect(sproutFinishText("pr-digest", "failed")).toBe("pr-digest failed ✗ · see Dashboard");
  });
  it("words a check result", () => {
    expect(sproutCheckText({ newItems: 3 }, true)).toBe("3 new — queued");
    expect(sproutCheckText({ newItems: 1 }, false)).toBe("1 new — sent");
    expect(sproutCheckText({ newItems: 0 }, true)).toBe("nothing new");
    expect(sproutCheckText({ newItems: 0, error: "enable the sprout first" }, true)).toBe("enable the sprout first");
  });
});

const todo = (id: string): TodoItem => ({ id, routine: "q", text: id, status: "pending", createdAt: "x", order: 0 });
const result = (status: RunStatus, id?: string): RoutineRunResult => {
  const record = { ...(id ? { id } : {}), startedAt: "a", finishedAt: "b", status, digest: status, steps: [] };
  return { record, digest: status, results: [] };
};

function setup(routines: Routine[], over: Partial<RoutineSchedulerDeps> = {}) {
  let states: Record<string, RoutineState> = {};
  const deps: RoutineSchedulerDeps = {
    loadRoutines: async () => routines,
    loadStates: async () => states,
    saveStates: async (s) => { states = s; },
    runRoutine: vi.fn(async () => result("ok")),
    deliverDigest: vi.fn(async () => {}),
    ...over,
  };
  return createRoutineScheduler(deps);
}

describe("scheduler trigger", () => {
  it("answers started while the run is still going; done resolves with the outcome", async () => {
    let finish!: (r: RoutineRunResult) => void;
    const runRoutine = vi.fn(() => new Promise<RoutineRunResult>((res) => { finish = res; }));
    const sched = setup([schedule], { runRoutine });
    const t = await sched.trigger("s", "run");
    expect(t.status).toBe("started");
    if (t.status !== "started") return;
    await vi.waitFor(() => expect(runRoutine).toHaveBeenCalled());
    let settled = false;
    void t.done.then(() => { settled = true; });
    await new Promise((res) => setTimeout(res, 5));
    expect(settled).toBe(false);
    expect(sched.isRunning("s")).toBe(true);
    finish(result("needs-attention"));
    expect(await t.done).toEqual({ status: "needs-attention", runs: 1, ok: 0, needsAttention: 1, failed: 0, perRun: [{ status: "needs-attention" }] });
  });

  it("aggregates parallel workers, counting a worker that claims nothing as no run", async () => {
    const queue = [todo("1"), todo("2")];
    const status: Record<string, RunStatus> = { "1": "ok", "2": "needs-attention" };
    const sched = setup([{ ...todoSprout, maxParallel: 3 }], {
      hasPendingTodos: async () => queue.length > 0,
      claimTodo: async () => queue.shift(),
      runRoutine: vi.fn(async (_r: Routine, t?: TodoItem) => result(status[t?.id ?? ""] ?? "ok")),
    });
    const t = await sched.trigger("q", "run");
    if (t.status !== "started") throw new Error(`not started: ${JSON.stringify(t)}`);
    expect(await t.done).toMatchObject({ status: "needs-attention", runs: 2, ok: 1, needsAttention: 1, failed: 0 });
  });

  it("failed beats needs-attention, and a throwing run counts as failed", async () => {
    const queue = [todo("1"), todo("2"), todo("3")];
    const sched = setup([{ ...todoSprout, maxParallel: 2 }], {
      hasPendingTodos: async () => queue.length > 0,
      claimTodo: async () => queue.shift(),
      runRoutine: vi.fn(async (_r: Routine, t?: TodoItem) => {
        if (t?.id === "2") throw new Error("boom");
        return result(t?.id === "3" ? "needs-attention" : "ok");
      }),
    });
    const t = await sched.trigger("q", "run");
    if (t.status !== "started") throw new Error("not started");
    expect(await t.done).toMatchObject({ status: "failed", runs: 3, ok: 1, needsAttention: 1, failed: 1 });
  });

  it("refuses with runNow's reasons, plus an empty queue", async () => {
    let finish!: () => void;
    const held = vi.fn(() => new Promise<RoutineRunResult>((res) => { finish = () => res(result("ok")); }));
    const queue = [todo("1"), todo("2")];
    const sched = setup([schedule, notifyWatch, { ...todoSprout, maxParallel: 2 }], {
      runRoutine: held,
      hasPendingTodos: async () => queue.length > 0,
      claimTodo: async () => queue[0],
    });
    expect(await sched.trigger("nope", "run")).toEqual({ status: "refused", reason: 'no sprout named "nope"' });
    expect(await sched.trigger("nope", "check")).toEqual({ status: "refused", reason: 'no sprout named "nope"' });
    expect(await sched.trigger("n", "run")).toEqual({ status: "refused", reason: "a notify-only watch has no steps to run — use Check now" });
    expect((await sched.trigger("s", "run")).status).toBe("started");
    expect(await sched.trigger("s", "run")).toEqual({ status: "refused", reason: "already running" });
    expect(await sched.runNow("s")).toEqual({ started: false, reason: "already running" });
    expect((await sched.trigger("q", "run")).status).toBe("started");
    expect(await sched.trigger("q", "run")).toEqual({ status: "refused", reason: "2/2 running" });
    queue.length = 0;
    expect(await sched.trigger("q", "run")).toEqual({ status: "refused", reason: "queue's empty now" });
    finish();
    sched.stop();
  });

  it("check polls the watch and returns its result", async () => {
    const sched = setup([notifyWatch, schedule], {
      pollWatch: vi.fn(async () => []),
      watchSeen: { isSeeded: () => true, seed: () => {}, unseen: () => [], markNew: () => [] },
    });
    expect(await sched.trigger("n", "check")).toEqual({ status: "checked", result: { newItems: 0 } });
    expect(await sched.trigger("s", "check")).toEqual({ status: "checked", result: { newItems: 0, error: 'no watch sprout named "s"' } });
  });

  it("with brief asked, each parallel run carries its own id and capped brief", async () => {
    const queue = [todo("1"), todo("2"), todo("3")];
    const deliverDigest = vi.fn(async (_r: Routine, res: RoutineRunResult, brief?: boolean) =>
      brief ? (res.record.id === "run-3" ? "x".repeat(RUN_BRIEF_MAX + 50) : `brief of ${res.record.id}`) : undefined);
    const sched = setup([{ ...todoSprout, maxParallel: 3 }], {
      hasPendingTodos: async () => queue.length > 0,
      claimTodo: async () => queue.shift(),
      runRoutine: vi.fn(async (_r: Routine, t?: TodoItem) => result(t?.id === "2" ? "needs-attention" : "ok", `run-${t?.id}`)),
      deliverDigest,
    });
    const t = await sched.trigger("q", "run", { brief: true });
    if (t.status !== "started") throw new Error("not started");
    const perRun = [...(await t.done).perRun].sort((a, b) => (a.id ?? "").localeCompare(b.id ?? ""));
    expect(perRun.slice(0, 2)).toEqual([
      { id: "run-1", status: "ok", brief: "brief of run-1" },
      { id: "run-2", status: "needs-attention", brief: "brief of run-2" },
    ]);
    expect(perRun[2]?.brief).toHaveLength(RUN_BRIEF_MAX);
    expect(perRun[2]?.brief?.endsWith("…")).toBe(true);
    expect(deliverDigest.mock.calls.every((c) => c[2] === true)).toBe(true);
  });

  it("no brief unless asked, and a stopped run never has one", async () => {
    const deliverDigest = vi.fn(async () => "body");
    let stop = false;
    const sched = setup([schedule], {
      runRoutine: vi.fn(async () => (stop ? { ...result("failed", "r2"), stopped: true as const } : result("ok", "r1"))),
      deliverDigest,
    });
    expect(await sched.runNow("s")).toEqual({ started: true, status: "ok", runs: [{ id: "r1", status: "ok" }] });
    expect(deliverDigest).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), false);
    // A chat origin rides along to the digest, so the sink there is skipped (#920).
    const t = await sched.trigger("s", "run", { brief: true, origin: { transport: "teams", channel: "c1" } });
    if (t.status === "started") await t.done;
    expect(deliverDigest).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), true, { transport: "teams", channel: "c1" });
    deliverDigest.mockClear();
    stop = true;
    expect(await sched.runNow("s", { brief: true })).toEqual({ started: true, status: "failed", runs: [{ id: "r2", status: "failed" }], stopped: true });
    expect(deliverDigest).not.toHaveBeenCalled();
  });

  it("an empty fold is ok with no runs", () => {
    expect(triggerOutcome([])).toEqual({ status: "ok", runs: 0, ok: 0, needsAttention: 0, failed: 0, perRun: [] });
  });
});
