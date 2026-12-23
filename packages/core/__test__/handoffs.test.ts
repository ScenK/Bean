// `then: start` handoffs (#1667): what a run enqueues, and the scheduler delivering it from the real outbox.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimHandoff, claimSchedulerLease, commitRunOutcome, createRoutineScheduler, dueHandoffs, firedEdges, forgetSproutCoordination, getHeldSlot, GROUP_PAUSED_REASON,
  handoffHash, handoffProblems, HOP_CAP_REASON, listHandoffs, listSignalRejections, listSignals, RATE_CAP_REASON, recoverHandoffs, runRoutine,
  settleHandoffs, upsertHeldSlot,
  type GroupHold, type HandoffEdge, type NewHandoff, type Routine, type RoutineRunResult, type RoutineSchedulerDeps, type RoutineState, type SignalEntry, type TodoItem,
} from "../src/index.js";
import { closeDb, openDb } from "../src/db.js";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const MIN = 60_000;
const at = (min: number): Date => new Date(T0 + min * MIN);
let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-handoff-"));
  file = join(dir, "bean.db");
  claimSchedulerLease(file, "me", "test", T0, 365 * 24 * 60 * MIN);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const edge = (target: string, over: Partial<HandoffEdge> = {}): HandoffEdge => ({ id: `to-${target}`, target, action: "start", ...over }) as HandoffEdge;
const sprout = (name: string, over: Partial<Routine> = {}): Routine =>
  ({ name, enabled: true, triggered: true, steps: [{ kind: "chat", instruction: "x" }], sinks: {}, ...over }) as Routine;
const step = { index: 0, kind: "chat" as const, ok: true, summary: "s" };
const okRun = (id: string, over: Partial<RoutineRunResult> = {}, record: Partial<RoutineRunResult["record"]> = {}): RoutineRunResult =>
  ({ record: { id, startedAt: at(0).toISOString(), finishedAt: at(0).toISOString(), status: "ok", digest: "d", steps: [step], ...record }, digest: "d", results: [], ...over });
const lease = (holder: string): void => { openDb(file).prepare("UPDATE leases SET holder = ? WHERE name = 'scheduler'").run(holder); };

/** Sprouts on a scheduler whose outbox is the real store. */
function rig(defs: Routine[], over: Partial<RoutineSchedulerDeps> = {}) {
  let n = 0;
  const w = {
    defs, clock: at(0), states: {} as Record<string, RoutineState>, signals: [] as SignalEntry[], pending: [] as string[], ran: [] as string[],
    results: {} as Record<string, (id: string) => RoutineRunResult>, gates: {} as Record<string, Promise<void>>,
  };
  const deps: RoutineSchedulerDeps = {
    loadRoutines: async () => w.defs, loadStates: async () => w.states, saveStates: async (s) => { w.states = s; },
    runRoutine: async (r) => {
      w.ran.push(r.name);
      await w.gates[r.name];
      const id = `run${++n}`;
      return w.results[r.name]?.(id) ?? okRun(id);
    },
    deliverDigest: async () => {}, now: () => w.clock, signals: () => w.signals,
    saveRoutine: async (r) => { w.defs = w.defs.map((d) => (d.name === r.name ? r : d)); },
    hasPendingTodos: async (r) => w.pending.includes(r),
    commitSignals: (routine, runId, s, handoffs = []) => { commitRunOutcome(file, "me", { ...s, routine, ...(runId ? { runId } : {}), handoffs }, w.clock); },
    handoffs: {
      recover: (t) => recoverHandoffs(file, "me", t), due: () => dueHandoffs(file),
      claim: (id, t) => claimHandoff(file, "me", id, t), settle: (ids, s, why, t) => settleHandoffs(file, "me", ids, s, why, t),
    },
    ...over,
  };
  const sched = createRoutineScheduler(deps);
  const tick = async (min: number): Promise<void> => { w.clock = at(min); await sched.tick(); };
  return { w, sched, tick };
}
/** Puts a handoff in the outbox as a run of `source` would. */
function put(source: Routine, target: Routine, over: Partial<NewHandoff> = {}, runId = "r0", now = at(0)): void {
  const e = source.then![0]!;
  commitRunOutcome(file, "me", {
    routine: source.name, runId, signals: [], rejected: [],
    handoffs: [{ edgeId: e.id, target: e.target, action: "start", definitionHash: handoffHash(e, target), correlationId: "c", hopCount: 1, ...over }],
  }, now);
}
const rows = () => listHandoffs(file).map((h) => [h.source, h.target, h.status, ...(h.reason !== undefined ? [h.reason] : [])]);
const settledRows = (count: number) => vi.waitFor(() => { expect(listHandoffs(file).filter((h) => h.status !== "pending" && h.status !== "starting")).toHaveLength(count); });

describe("firedEdges", () => {
  const route = { id: "r", target: "b", action: "start", on: { route: "ship", stepId: "s1" } } as HandoffEdge;
  const r = sprout("a", {
    steps: [{ id: "s1", kind: "chat", instruction: "x", route: { paths: [{ when: "ship", goto: "end" }, { when: "stop", goto: "quiet" }] } }] as Routine["steps"],
    then: [edge("b"), route],
  });
  const ids = (res: RoutineRunResult, of = r) => firedEdges(of, res).map((e) => e.id);

  it("fires on a finished ok run only", () => {
    expect(ids(okRun("1"))).toEqual(["to-b"]);
    expect(ids(okRun("1", {}, { status: "failed" }))).toEqual([]);
    expect(ids(okRun("1", {}, { status: "needs-attention" }))).toEqual([]);
    expect(ids(okRun("1", { stopped: true }))).toEqual([]);
    expect(ids(okRun("1", { fromMember: true, routes: [{ stepId: "s1", route: "ship" }] }))).toEqual([]);
    expect(ids(okRun("1", {}, { steps: [] }))).toEqual([]);
  });

  it("skips quiet runs unless the edge includes them", () => {
    expect(ids(okRun("1", {}, { quiet: "nothing" } as never))).toEqual([]);
    expect(ids(okRun("1", {}, { quiet: "nothing" } as never), sprout("a", { then: [edge("b", { includeQuiet: true })] }))).toEqual(["to-b"]);
  });

  it("fires a route edge on that step's route", () => {
    expect(ids(okRun("1", { routes: [{ stepId: "s1", route: "ship" }] }, { status: "needs-attention" }))).toEqual(["r"]);
    expect(ids(okRun("1", { routes: [{ stepId: "s1", route: "stop" }] }))).toEqual(["to-b"]);
    expect(ids(okRun("1", { routes: [{ stepId: "s1", route: "ship", quiet: true }] }))).toEqual(["to-b"]);
  });
});

describe("the runner's part", () => {
  it("reports a route step's last round, and a member's todo", async () => {
    const answers = ["not yet\nROUTE: again", "no\nVERDICT: FAIL", "fine\nROUTE: ship"];
    const r = sprout("a", {
      todoDriven: true,
      steps: [
        { id: "judge", kind: "chat", instruction: "judge", route: { paths: [{ when: "again", goto: "check" }, { when: "ship", goto: "end" }] } },
        { id: "check", kind: "chat", instruction: "check", gate: { onFail: { goto: "judge" } } },
      ],
    });
    const todos: TodoItem[] = [{ id: "t", routine: "a", text: "x", status: "running", createdAt: "x", order: 0, createdBy: "mia" }];
    const result = await runRoutine(r, {
      chat: async (a) => ({ content: String(a.messages[0]?.content ?? "").includes("executing step") ? answers.shift()! : "digest", toolCalls: [] }),
      model: "m", delegate: async () => "", tools: [], findSkill: () => undefined, now: () => at(0),
      todos: { claim: async () => todos.shift(), setStatus: async () => {} },
    });
    expect(result.routes).toEqual([{ stepId: "judge", route: "ship" }]);
    expect(result.fromMember).toBe(true);
  });
});

describe("the outbox store", () => {
  const a = sprout("a", { then: [edge("b")] });
  const b = sprout("b");

  it("commits with the run's signals or not at all, once per run and edge", () => {
    const both = {
      routine: "a", runId: "r1", signals: [{ op: "set" as const, key: "k", value: "v", ttlMinutes: null }], rejected: [],
      handoffs: [{ edgeId: "e", target: "b", action: "start" as const, definitionHash: "h", correlationId: "c", hopCount: 1 }],
    };
    expect(commitRunOutcome(file, "other", both, at(0))).toBe(false);
    expect(() => commitRunOutcome(file, "me", { ...both, handoffs: [{ ...both.handoffs[0]!, target: null as never }] }, at(0))).toThrow();
    expect([listSignals(file, { now: at(0) }), listHandoffs(file)]).toEqual([[], []]);
    commitRunOutcome(file, "me", both, at(0));
    commitRunOutcome(file, "me", both, at(1));
    expect(listSignals(file, { now: at(1) })).toHaveLength(1);
    expect(listHandoffs(file)).toMatchObject([{ source: "a", runId: "r1", status: "pending", createdAt: at(0).toISOString() }]);
  });

  it("prunes settled rows after 30 days, never waiting ones", () => {
    put(a, b, {}, "r1");
    put(a, b, {}, "r2");
    put(a, b, {}, "r3");
    const id = (run: string): string => listHandoffs(file).find((h) => h.runId === run)!.id;
    settleHandoffs(file, "me", [id("r1")], "delivered", undefined, at(0));
    settleHandoffs(file, "me", [id("r2")], "held", "x", at(0));
    commitRunOutcome(file, "me", { routine: "z", signals: [], rejected: [], handoffs: [] }, at(31 * 24 * 60));
    expect(listHandoffs(file).map((h) => h.runId).sort()).toEqual(["r2", "r3"]);
  });

  it("without the lease, claims, settles and recovery change nothing", () => {
    put(a, b);
    const { id } = dueHandoffs(file)[0]!;
    expect(claimHandoff(file, "other", id, at(0))).toBe("gone");
    settleHandoffs(file, "other", [id], "refused", "x", at(0));
    expect(recoverHandoffs(file, "other", at(0))).toBe(false);
    expect(rows()).toEqual([["a", "b", "pending"]]);
  });

  it("a deleted sprout's handoffs, held slot and rejections go; its signals stay, marked", () => {
    const c = sprout("c", { then: [edge("a")] });
    commitRunOutcome(file, "me", {
      routine: "a", runId: "r9", signals: [{ op: "set", key: "k", value: "v", ttlMinutes: null }],
      rejected: [{ op: "clear", key: "x", sourceKind: "command" }], handoffs: [],
    }, at(0));
    put(a, b, {}, "r1");
    put(c, a, {}, "r2");
    settleHandoffs(file, "me", [listHandoffs(file).find((h) => h.runId === "r2")!.id], "held", "x", at(0));
    put(sprout("c", { then: [edge("b")] }), b, {}, "r3");
    upsertHeldSlot(file, { routine: "a", cron: "* * * * *", tz: "UTC", slotAt: at(0).toISOString(), blockedSince: at(0).toISOString() });
    forgetSproutCoordination(file, "a", at(1));
    expect(rows()).toEqual([["c", "b", "pending"], ["c", "a", "refused", "a was deleted"], ["a", "b", "refused", "a was deleted"]]);
    expect(getHeldSlot(file, "a")).toBeUndefined();
    expect(listSignalRejections(file)).toEqual([]);
    expect(listSignals(file, { now: at(1), routines: ["b", "c"] })).toMatchObject([{ key: "k", sourceDeleted: true }]);
    expect(listSignals(file, { now: at(1), routines: ["a"] })[0]).not.toHaveProperty("sourceDeleted");
  });
});

describe("delivery", () => {
  it("starts the target after the run, with the chain carried on", async () => {
    const { w, sched } = rig([sprout("a", { then: [edge("b")] }), sprout("b", { then: [edge("c")] }), sprout("c")]);
    await sched.runNow("a");
    await settledRows(2);
    await vi.waitFor(() => { expect(w.ran).toEqual(["a", "b", "c"]); });
    expect(rows()).toEqual([["b", "c", "delivered"], ["a", "b", "delivered"]]);
    expect(listHandoffs(file).map((h) => [h.correlationId, h.hopCount])).toEqual([["run1", 2], ["run1", 1]]);
  });

  it("an A↔B loop never deadlocks and stops at the hop cap", async () => {
    const { w, sched } = rig([sprout("a", { then: [edge("b")] }), sprout("b", { then: [edge("a")] })]);
    await sched.runNow("a");
    await settledRows(6);
    expect(w.ran).toEqual(["a", "b", "a", "b", "a", "b"]);
    expect(listHandoffs(file)[0]).toMatchObject({ hopCount: 6, status: "refused", reason: HOP_CAP_REASON });
    expect(handoffProblems(file, at(1))).toEqual([{ routine: "b", severity: "warning", text: `its handoff to a was stopped: ${HOP_CAP_REASON}` }]);
    expect(handoffProblems(file, at(25 * 60))).toEqual([]);
  });

  it("commits before the history record, and a run that ended its sprout still hands off", async () => {
    let first: unknown;
    const { w, sched } = rig([sprout("a", { then: [edge("b")] }), sprout("b")], {
      saveStates: async (s) => { if (s.a?.history.length) first ??= rows()[0]; w.states = s; },
    });
    w.results.a = (id) => okRun(id, { ending: "done" }, { done: true });
    await sched.runNow("a");
    await settledRows(1);
    expect(first).toEqual(["a", "b", "pending"]);
    expect(w.defs[0]!.enabled).toBe(false);
    expect(rows()).toEqual([["a", "b", "delivered"]]);
  });

  it("keeps the run's record when the handoff can't be built", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = false;
    const { w, sched } = rig([sprout("a", { then: [edge("b")] }), sprout("b")], { loadRoutines: async () => { if (fail) { fail = false; throw new Error("disk"); } return w.defs; } });
    w.results.a = (id) => { fail = true; return okRun(id); };
    await sched.runNow("a");
    expect(w.states.a?.history).toHaveLength(1);
    expect(rows()).toEqual([]);
  });

  it("starts a target once for handoffs that come together, on the longest chain", async () => {
    const [a, c, b] = [sprout("a", { then: [edge("b")] }), sprout("c", { then: [edge("b")] }), sprout("b", { then: [edge("z")] })];
    put(a, b, { hopCount: 1 }, "r1");
    put(c, b, { hopCount: 3, correlationId: "long" }, "r2");
    const { w, tick } = rig([a, c, b, sprout("z")]);
    await Promise.all([tick(0), tick(0)]);
    await settledRows(3);
    expect(w.ran).toEqual(["b", "z"]);
    expect(rows().slice(1)).toEqual([["c", "b", "delivered"], ["a", "b", "deduped", expect.any(String)]]);
    expect(listHandoffs(file)[0]).toMatchObject({ source: "b", hopCount: 4, correlationId: "long" });
  });

  it.each<[string, Partial<Routine> | undefined, string]>([
    ["missing", undefined, "b doesn't exist"],
    ["off", { enabled: false }, "b is off"],
    ["ended", { until: at(-60).toISOString() }, "b ended"],
    ["archived", { enabled: false, until: at(-60 * 24 * 30).toISOString() }, "b is archived"],
    ["unapproved", { needsOwnerApproval: true }, "b needs your approval first"],
    ["broken", { group: "" }, "b needs fixing"],
    ["with an empty queue", { todoDriven: true }, "nothing queued"],
  ])("refuses a target that is %s", async (_n, over, reason) => {
    const a = sprout("a", { then: [edge("b")] });
    const b = over && sprout("b", over);
    put(a, b ?? sprout("b"), b ? {} : { definitionHash: handoffHash(edge("b"), undefined) });
    const { w, tick } = rig([a, ...(b ? [b] : [])]);
    await tick(0);
    expect(rows()).toEqual([["a", "b", "refused", reason]]);
    expect(w.ran).toEqual([]);
  });

  it("refuses one whose edge is gone or changed", async () => {
    const a = sprout("a", { then: [edge("b")] });
    put(a, sprout("b"), {}, "r1");
    await rig([sprout("a"), sprout("b")]).tick(0);
    put(a, sprout("b"), {}, "r2");
    await rig([sprout("a", { then: [edge("b", { includeQuiet: true })] }), sprout("b")]).tick(0);
    expect(rows().map((r) => r[3])).toEqual(["the handoff or its target changed since", "this handoff was removed"]);
  });

  it("holds while the target is blocked, delivers once it isn't, and gives up after 24 h", async () => {
    const a = sprout("a", { then: [edge("b")] });
    const b = sprout("b", { requires: [{ mode: "blockIf", key: "k", is: "busy" }] });
    const { w, tick } = rig([a, b]);
    w.signals = [{ key: "k", value: "busy", setBy: "x", updatedAt: at(0).toISOString(), version: 1 }];
    put(a, b, {}, "r1");
    await tick(1);
    await tick(2);
    expect(listHandoffs(file)[0]).toMatchObject({ status: "held", holdExpiresAt: at(24 * 60).toISOString() });
    w.signals = [];
    await tick(3);
    expect(rows()[0]![2]).toBe("delivered");
    w.signals = [{ key: "k", value: "busy", setBy: "x", updatedAt: at(0).toISOString(), version: 1 }];
    put(a, b, {}, "r2", at(3));
    await tick(4);
    w.signals = [];
    await tick(3 + 24 * 60);
    expect(rows()[0]).toEqual(["a", "b", "refused", "held too long"]);
    expect(w.ran).toEqual(["b"]);
  });

  it("holds while the target's group is paused, and starts it after the resume (#1671)", async () => {
    const a = sprout("a", { then: [edge("b")] });
    const b = sprout("b", { group: "Ops" });
    const hold = { group: "ops", pausedAt: at(0).toISOString(), version: 1 };
    let holds: GroupHold[] = [hold];
    const t = rig([a, b], { groupHolds: () => holds });
    put(a, b);
    await t.tick(1);
    expect(listHandoffs(file)).toMatchObject([{ status: "held", reason: GROUP_PAUSED_REASON, holdExpiresAt: at(24 * 60).toISOString() }]);
    holds = [{ group: "ops", resumedAt: at(2).toISOString(), version: 2 }];
    await t.tick(3);
    expect(t.w.ran).toEqual(["b"]);
  });

  it("holds while the target runs or is outside its hours", async () => {
    const a = sprout("a", { then: [edge("b")] });
    const b = sprout("b");
    let open = (): void => {};
    const { w, sched, tick } = rig([a, b]);
    w.gates.b = new Promise((r) => { open = r; });
    const run = await sched.startRunNow("b");
    put(a, b);
    await tick(1);
    expect(rows()).toEqual([["a", "b", "held", "already running"]]);
    open();
    if (run.started) await run.done;
    await vi.waitFor(() => { expect(rows()).toEqual([["a", "b", "delivered"]]); }); // the freed slot wakes it
    expect(w.ran).toEqual(["b", "b"]);

    const { triggered: _, ...rest } = b;
    const hour = at(5).getHours();
    const watch = { ...rest, todoDriven: true, watch: { kind: "command", run: "x", everyMinutes: 60, window: { from: `${String((hour + 2) % 24).padStart(2, "0")}:00`, to: `${String((hour + 3) % 24).padStart(2, "0")}:00` } } } as unknown as Routine;
    const other = rig([a, watch]);
    other.w.pending = ["b"];
    other.w.gates.b = new Promise(() => {}); // the tick drains it on its own; only the handoff is judged here
    put(a, watch, {}, "r2");
    await Promise.race([other.tick(5), vi.waitFor(() => { expect(rows()[0]).toEqual(["a", "b", "held", "outside b's hours"]); })]);
  });

  it("the 21st start of an edge within an hour is refused; held tries don't count", async () => {
    const a = sprout("a", { then: [edge("b")] });
    const b = sprout("b");
    put(a, b, {}, "held");
    const held = dueHandoffs(file)[0]!.id;
    for (let i = 0; i < 25; i++) {
      expect(claimHandoff(file, "me", held, at(0))).toBe("claimed");
      settleHandoffs(file, "me", [held], "held", "busy", at(0));
    }
    settleHandoffs(file, "me", [held], "refused", "x", at(0));
    const { w, sched, tick } = rig([a, b]);
    for (let i = 0; i < 21; i++) {
      put(a, b, {}, `r${i}`, at(i));
      await tick(i);
      await vi.waitFor(() => { expect(sched.isRunning("b")).toBe(false); });
    }
    expect(w.ran).toHaveLength(20);
    expect(rows()[0]).toEqual(["a", "b", "refused", RATE_CAP_REASON]);
    expect(handoffProblems(file, at(21))).toMatchObject([{ routine: "a" }]);
    put(a, b, {}, "later", at(61));
    await tick(61);
    expect(rows()[0]![2]).toBe("delivered");
  });

  it("a new holder fails starts left half-done, and replays pending and held ones", async () => {
    const a = sprout("a", { then: [edge("b"), edge("c"), edge("d")] });
    const targets = [sprout("b"), sprout("c"), sprout("d")];
    targets.forEach((t, i) => put({ ...a, then: [a.then![i]!] }, t, {}, "r1"));
    const id = (t: string): string => listHandoffs(file).find((h) => h.target === t)!.id;
    claimHandoff(file, "me", id("b"), at(0));
    settleHandoffs(file, "me", [id("c")], "held", "busy", at(0));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { w, sched } = rig([a, ...targets]);
    sched.start();
    await settledRows(3);
    sched.stop();
    expect(rows().reverse()).toEqual([
      ["a", "b", "failed", "interrupted while starting — not re-run automatically"], ["a", "c", "delivered"], ["a", "d", "delivered"],
    ]);
    expect(w.ran.sort()).toEqual(["c", "d"]);
  });

  it("a lease lost mid-start starts nothing; getting it back fails the row instead of leaving it", async () => {
    const a = sprout("a", { then: [edge("b")] });
    put(a, sprout("b"));
    let held = true;
    const { w, tick } = rig([a, sprout("b")], {
      canSchedule: () => held,
      handoffs: {
        recover: (t) => recoverHandoffs(file, "me", t), due: () => dueHandoffs(file),
        claim: (id, t) => { const out = claimHandoff(file, "me", id, t); if (held) { held = false; lease("other"); } return out; },
        settle: (ids, s, why, t) => settleHandoffs(file, "me", ids, s, why, t),
      },
    });
    await tick(0);
    expect(w.ran).toEqual([]);
    expect(rows()).toEqual([["a", "b", "starting"]]);
    held = true;
    lease("me");
    await tick(1);
    expect(rows()[0]![2]).toBe("failed");
    expect(w.ran).toEqual([]);
  });
});
