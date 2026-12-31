// `then: start` handoffs (#1667): what a run enqueues, and the scheduler delivering it from the real outbox.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addTodo, claimChecks, claimHandoff, claimSchedulerLease, claimTodo, endHandoffs, enqueueHandoffTodo, listTodos, MIXED_MEMBERS_REASON, retryTodo, updateTodoStatus, commitRunOutcome, createRoutineScheduler, dueHandoffs, firedEdges, forgetSproutCoordination, getHeldSlot, GROUP_PAUSED_REASON,
  handoffHash, handoffProblems, HOP_CAP_REASON, listHandoffs, listSignalRejections, listSignals, RATE_CAP_REASON, recoverHandoffs, runRoutine,
  settleCheckSuccess, settleHandoffs, upsertHeldSlot,
  type GroupHold, type HandoffEdge, type NewHandoff, type Routine, type RoutineRunResult, type RoutineSchedulerDeps, type RoutineState, type SignalEntry, type TodoItem, type WatchItem,
} from "../src/index.js";
import { closeDb, openDb } from "../src/db.js";
import { LOST_NO_LEASE, LOST_SAVE_FAILED } from "../src/routine-scheduler.js";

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
    commitSignals: (routine, runId, s, handoffs = []) => commitRunOutcome(file, "me", { ...s, routine, ...(runId ? { runId } : {}), handoffs }, w.clock),
    handoffs: {
      recover: (t, live) => recoverHandoffs(file, "me", t, live), due: () => dueHandoffs(file),
      queue: (e, t) => enqueueHandoffTodo(file, "me", e, t),
      claimChecks: (lead, rest, t) => claimChecks(file, "me", lead, rest, t),
      settleCheckSuccess: (lead, why, rest, t) => settleCheckSuccess(file, "me", lead, why, rest, t),
      end: (ids, t) => endHandoffs(file, ids, t),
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
    expect(ids(okRun("1", { members: ["mia"], routes: [{ stepId: "s1", route: "ship" }] }))).toEqual([]);
    expect(ids(okRun("1", {}, { steps: [] }))).toEqual([]);
    const checks = sprout("a", { then: [edge("b", { action: "check" })] });
    expect(ids(okRun("1"), checks)).toEqual(["to-b"]);
    expect(ids(okRun("1", { members: [] }), checks)).toEqual([]);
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

describe("handoffHash", () => {
  const watch = { kind: "feed", url: "https://x/a" } as const;
  const b = sprout("b", { triggered: undefined, watch });

  it("of a start or a queue is what it was before checks", () => {
    const sha = (json: string): string => createHash("sha256").update(json).digest("hex");
    expect(handoffHash(edge("b"), b)).toBe(sha('["b","start","ok",false,["watch",false]]'));
    expect(handoffHash(edge("b", { includeQuiet: true, on: { route: "r", stepId: "s" } }), undefined)).toBe(sha('["b","start",["r","s"],true,null]'));
    expect(handoffHash(edge("b", { action: "queue", task: "t" }), sprout("b", { todoDriven: true }))).toBe(sha('["b","queue","ok",false,["triggered",true]]'));
  });

  it("of a check changes with the target's source and notify-only mode, not its other settings", () => {
    const of = (t: Routine | undefined): string => handoffHash(edge("b", { action: "check" }), t);
    const others = [{ ...b, watch: { kind: "feed" as const, url: "https://x/b" } }, { ...b, watch: { kind: "command" as const, command: "https://x/a" } }, { ...b, steps: [] }, sprout("b"), undefined];
    expect(new Set([b, ...others].map(of)).size).toBe(6);
    expect(of({ ...b, group: "g", steps: [...b.steps, ...b.steps] })).toBe(of(b));
  });
});

describe("the runner's part", () => {
  it("reports a route step's last round, and a member's todo", async () => {
    const answers = ["not yet\nROUTE: again", "no\nVERDICT: FAIL", "fine\nROUTE: ship", "fine\nROUTE: ship"];
    const r = sprout("a", {
      todoDriven: true,
      steps: [
        { id: "judge", kind: "chat", instruction: "judge", route: { paths: [{ when: "again", goto: "check" }, { when: "ship", goto: "end" }] } },
        { id: "check", kind: "chat", instruction: "check", gate: { onFail: { goto: "judge" } } },
      ],
    });
    const base = { routine: "a", text: "x", status: "running" as const, createdAt: "x" };
    const todos: TodoItem[] = [
      { ...base, id: "t", order: 0, createdBy: "mia", correlationId: "long", hops: 3 }, { ...base, id: "u", order: 1, correlationId: "short", hops: 1 },
    ];
    const result = await runRoutine(r, {
      chat: async (a) => ({ content: String(a.messages[0]?.content ?? "").includes("executing step") ? answers.shift()! : "digest", toolCalls: [] }),
      model: "m", delegate: async () => "", tools: [], findSkill: () => undefined, now: () => at(0),
      todos: { claim: async () => todos.shift(), setStatus: async () => {} },
    });
    expect(result.routes).toEqual([{ stepId: "judge", route: "ship", todoId: "t", member: "mia" }, { stepId: "judge", route: "ship", todoId: "u" }]);
    expect(result.tasks).toEqual([{ id: "t", ok: false }, { id: "u", ok: true }]);
    expect(result.chain).toEqual({ correlationId: "long", hopCount: 3 });
    expect(result.members).toEqual(["mia"]);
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
    expect(w.states.a?.history).toMatchObject([{ status: "needs-attention", digest: `d\n\n⚠ ${LOST_SAVE_FAILED}` }]);
    expect(rows()).toEqual([]);
  });

  it.each(["start", "queue", "check"] as const)("a run by hand without the lease says its %s wasn't passed along, and nothing is delivered later", async (action) => {
    const target = action === "check" ? sprout("zebra", { triggered: undefined, watch: { kind: "command", command: "x" } }) : sprout("zebra", { todoDriven: action === "queue" });
    const deliverDigest = vi.fn<RoutineSchedulerDeps["deliverDigest"]>(async () => {});
    const pollWatch = vi.fn(async () => []);
    const { w, sched, tick } = rig([sprout("a", { then: [edge("zebra", { action, ...(action === "queue" ? { task: "t" } : {}) } as Partial<HandoffEdge>)] }), target], { deliverDigest, pollWatch });
    lease("other");
    expect(await sched.runNow("a")).toMatchObject({ started: true, status: "needs-attention" });
    const digest = `d\n\n⚠ ${LOST_NO_LEASE}`;
    expect(w.states.a?.history).toMatchObject([{ status: "needs-attention", digest }]);
    expect(deliverDigest.mock.calls.map(([, r]) => [r.digest, r.record.status])).toEqual([[digest, "needs-attention"]]);
    expect(digest).not.toContain("zebra");
    lease("me");
    if (action !== "check") await tick(1); // a tick polls the watch itself
    expect([rows(), w.ran, await listTodos(file, "zebra"), pollWatch.mock.calls]).toEqual([[], ["a"], [], []]);
  });

  it("without the lease a quiet run keeps the line in its history and stays quiet; a run with nothing to hand on is unchanged", async () => {
    const { w, sched } = rig([sprout("a", { then: [edge("b", { includeQuiet: true })] }), sprout("b"), sprout("c", { then: [edge("b")] })]);
    w.results.a = w.results.c = (id) => okRun(id, {}, { quiet: "nothing" });
    lease("other");
    await sched.runNow("a");
    await sched.runNow("b");
    await sched.runNow("c"); // its edge skips quiet runs
    expect(w.states.a?.history[0]).toMatchObject({ status: "needs-attention", quiet: "nothing", digest: `d\n\n⚠ ${LOST_NO_LEASE}` });
    for (const n of ["b", "c"]) expect(w.states[n]?.history[0]).toMatchObject({ status: "ok", digest: "d" });
  });

  it("a write that throws marks the run without blaming the lease; a saved one leaves it as it was", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bad = rig([sprout("a", { then: [edge("b")] }), sprout("b")], { commitSignals: () => { throw new Error("disk full"); } });
    await bad.sched.runNow("a");
    expect(bad.w.states.a?.history).toMatchObject([{ status: "needs-attention", digest: `d\n\n⚠ ${LOST_SAVE_FAILED}` }]);
    const good = rig([sprout("a", { then: [edge("b")] }), sprout("b")]);
    await good.sched.runNow("a");
    expect(good.w.states.a?.history[0]).toEqual(okRun("run1").record);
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
        recover: (t, live) => recoverHandoffs(file, "me", t, live), due: () => dueHandoffs(file),
        queue: () => "gone", claimChecks: () => ({ status: "gone" }), settleCheckSuccess: () => {},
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

describe("then: queue (#1672)", () => {
  const queue = (target: string, over: object = {}): HandoffEdge => ({ id: "q", target, action: "queue", task: " do it ", ...over }) as HandoffEdge;
  const chat = [{ kind: "chat", instruction: "x" }] as Routine["steps"];
  const taker = (over: Partial<Routine> = {}): Routine => sprout("b", { todoDriven: true, ...over });
  /** The real queue behind the scheduler; a run takes one todo and carries its chain on, as the runner does. */
  const queueRig = (defs: Routine[]) => {
    const t = rig(defs, { hasPendingTodos: async (r) => (await listTodos(file, r)).some((x) => x.status === "pending"), claimTodo: (r) => claimTodo(file, r) });
    return t;
  };
  const texts = async (name = "b") => (await listTodos(file, name)).map((x) => [x.text, x.status]);
  const waiting = (): string[][] => rows().map((r) => r.slice(2));

  it("queues the trimmed task with its origin, and a triggered target drains it promptly", async () => {
    const { w, sched } = queueRig([sprout("a", { then: [queue("b")] }), taker()]);
    await sched.runNow("a");
    await vi.waitFor(() => { expect(w.ran).toEqual(["a", "b"]); });
    expect(rows()).toEqual([["a", "b", "delivered"]]);
    expect(await listTodos(file, "b")).toMatchObject([{ text: "do it", status: "pending", source: "a", dedupeKey: "a/q", hops: 1, correlationId: "run1" }]);
    expect(openDb(file).prepare("SELECT h.task, t.id FROM handoff_events h JOIN todos t ON t.id = h.target_todo_id").all()).toMatchObject([{ task: "do it" }]);
  });

  it("merges into a pending twin on the longer chain; behind a running one it queues", async () => {
    const [a, b] = [sprout("a", { then: [queue("b")] }), taker({ enabled: true, triggered: undefined, cron: "0 0 1 1 *" })];
    const { w, tick } = queueRig([a, b]);
    const over = { action: "queue" as const, task: "do it", dedupeKey: "k" };
    put(a, b, over, "r1");
    put(a, b, { ...over, hopCount: 4, correlationId: "long" }, "r2");
    await tick(0);
    expect(waiting()).toEqual([["deduped", "the same task was already waiting"], ["delivered"]]);
    expect(await listTodos(file, "b")).toMatchObject([{ hops: 4, correlationId: "long" }]);
    expect((await claimTodo(file, "b"))?.hops).toBe(4);
    put(a, b, over, "r3");
    await tick(1);
    expect(await texts()).toEqual([["do it", "running"], ["do it", "pending"]]);
    expect(w.ran).toEqual([]); // on a schedule: it waits for the slot
  });

  it("never merges across authors, and finished todos block nothing", async () => {
    const [a, b] = [sprout("a", { then: [queue("b")] }), taker({ steps: chat })];
    const over = { action: "queue" as const, task: "t", dedupeKey: "k" };
    [{}, { createdBy: "mia" }, { createdBy: "leo" }].forEach((x, i) => put(a, b, { ...over, ...x }, `r${i}`));
    for (const e of dueHandoffs(file)) expect(enqueueHandoffTodo(file, "me", e, at(0))).toBe("queued");
    expect((await listTodos(file, "b")).map((x) => x.createdBy)).toEqual([undefined, "mia", "leo"]);
    await updateTodoStatus(file, (await listTodos(file, "b"))[0]!.id, "done");
    put(a, b, over, "r9");
    expect(enqueueHandoffTodo(file, "me", dueHandoffs(file)[0]!, at(0))).toBe("queued");
  });

  it("a member's run queues as that member, and never onto delegate or command steps", async () => {
    const privileged = sprout("c", { todoDriven: true, steps: [{ kind: "command", command: "true" }] });
    const { w, sched } = queueRig([sprout("a", { then: [queue("b"), queue("c", { id: "q2" }), edge("d")] }), taker({ steps: chat }), privileged, sprout("d")]);
    w.results.a = (id) => okRun(id, { members: ["mia"] });
    await sched.runNow("a");
    await settledRows(2);
    expect(await listTodos(file, "b")).toMatchObject([{ createdBy: "mia" }]);
    expect(await texts("c")).toEqual([]);
    expect(rows().find((r) => r[1] === "c")).toEqual(["a", "c", "refused", "c runs delegate or command steps — only the owner can queue on it"]);
    expect(w.ran).not.toContain("d");
  });

  it("each route's task belongs to whoever took that route; several members' is refused, visibly", async () => {
    const steps = [{ id: "s", kind: "chat", instruction: "x", route: { paths: ["left", "right", "mine", "both"].map((when) => ({ when, goto: "end" })) } }] as Routine["steps"];
    const on = (route: string): HandoffEdge => queue("b", { id: route, on: { stepId: "s", route } });
    const { w, sched } = queueRig([sprout("a", { steps, then: [...["left", "right", "mine", "both"].map(on), queue("b", { id: "any" })] }), taker({ steps: chat })]);
    const took = (route: string, member?: string) => ({ stepId: "s", route, ...(member ? { member } : {}) });
    w.results.a = (id) => okRun(id, { members: ["alice", "bob"], routes: [took("left", "alice"), took("right", "bob"), took("mine"), took("both", "alice"), took("both", "bob")] });
    await sched.runNow("a");
    await settledRows(5);
    const by = Object.fromEntries((await listTodos(file, "b")).map((x) => [x.dedupeKey, x.createdBy]));
    expect(by).toEqual({ "a/left": "alice", "a/right": "bob", "a/mine": undefined });
    const refused = listHandoffs(file).filter((h) => h.status === "refused");
    expect(refused.map((h) => [h.edgeId, h.reason]).sort()).toEqual([["any", MIXED_MEMBERS_REASON], ["both", MIXED_MEMBERS_REASON]]);
    expect(refused[0]!.settledAt).toBeDefined();
  });

  it("queues while the target is on hold, keeps the task of an edge edited since, and refuses what takes none", async () => {
    const a = sprout("a", { then: [queue("b")] });
    const over = { action: "queue" as const, task: "old words", dedupeKey: "k" };
    const held = taker({ requires: [{ mode: "needs", key: "never", is: "x" }] });
    put(a, held, over, "r1");
    const t = queueRig([sprout("a", { then: [queue("b", { task: "new words", includeQuiet: true })] }), held]);
    await t.tick(0);
    expect(await texts()).toEqual([["old words", "pending"]]);
    expect(t.w.ran).toEqual([]);
    for (const [i, [target, why]] of ([[sprout("b"), "b doesn't take tasks"], [taker({ enabled: false }), "b is off"], [undefined, "b doesn't exist"]] as const).entries()) {
      t.w.defs = [a, ...(target ? [target] : [])];
      put(a, held, over, `x${i}`);
      await t.tick(0);
      expect(rows()[0]).toEqual(["a", "b", "refused", why]);
    }
  });

  it("a loop of queued tasks stops at the hop cap", async () => {
    const t = rig([sprout("a", { todoDriven: true, then: [queue("b")] }), taker({ then: [queue("a")] })], {
      hasPendingTodos: async (r) => (await listTodos(file, r)).some((x) => x.status === "pending"), claimTodo: (r) => claimTodo(file, r),
      runRoutine: async (r, _todo, _signal, claim) => {
        const todo = await claim!(r.name);
        if (!todo) return okRun("none", {}, { steps: [] });
        await updateTodoStatus(file, todo.id, "done");
        return okRun(todo.id, todo.correlationId ? { chain: { correlationId: todo.correlationId, hopCount: todo.hops! } } : {});
      },
    });
    await addTodo(file, "a", "go");
    await t.sched.runNow("a");
    // A task that lands as its target frees its slot waits for the next tick.
    await vi.waitFor(async () => { await t.sched.tick(); expect(rows()[0]?.[3]).toBe(HOP_CAP_REASON); });
    expect(listHandoffs(file).map((h) => h.hopCount)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(new Set(listHandoffs(file).map((h) => h.correlationId)).size).toBe(1);
  });

  it("the hourly cap counts new tasks, not merged ones; without the lease nothing changes", async () => {
    const [a, b] = [sprout("a", { then: [queue("b")] }), taker()];
    const over = { action: "queue" as const, task: "t", dedupeKey: "k" };
    const send = async (run: string) => { put(a, b, over, run); return enqueueHandoffTodo(file, "me", dueHandoffs(file)[0]!, at(0)); };
    for (let i = 0; i < 20; i++) {
      expect(await send(`r${i}`)).toBe("queued");
      expect(await send(`again${i}`)).toBe("deduped");
      await claimTodo(file, "b");
    }
    expect(await send("over")).toBe("capped");
    expect(rows()[0]![3]).toBe(RATE_CAP_REASON);
    put(a, b, over, "lost");
    expect(enqueueHandoffTodo(file, "other", dueHandoffs(file)[0]!, at(0))).toBe("gone");
    expect(rows()[0]![2]).toBe("pending");
  });

  it("the todo and the settled handoff land together or not at all", async () => {
    put(sprout("a", { then: [queue("b")] }), taker(), { action: "queue", task: "t", dedupeKey: "k" });
    openDb(file).exec("CREATE TRIGGER boom BEFORE UPDATE ON handoff_events BEGIN SELECT RAISE(ABORT, 'disk'); END");
    expect(() => enqueueHandoffTodo(file, "me", dueHandoffs(file)[0]!, at(0))).toThrow("disk");
    expect([await texts(), waiting()]).toEqual([[], [["pending"]]]);
  });

  it("a retry keeps the author and key, and refuses beside a pending twin", async () => {
    const [a, b] = [sprout("a", { then: [queue("b")] }), taker({ steps: chat })];
    const send = (run: string) => { put(a, b, { action: "queue", task: "t", dedupeKey: "k", createdBy: "mia" }, run); enqueueHandoffTodo(file, "me", dueHandoffs(file)[0]!, at(0)); };
    send("r1");
    const first = (await claimTodo(file, "b"))!;
    await updateTodoStatus(file, first.id, "failed", "boom");
    send("r2");
    await expect(retryTodo(file, first.id)).rejects.toThrow("already waiting in the queue");
    expect((await listTodos(file, "b"))[0]).toMatchObject({ status: "failed", resultSummary: "boom" });
    await claimTodo(file, "b");
    await retryTodo(file, first.id);
    expect((await listTodos(file, "b"))[0]).toMatchObject({ status: "pending", createdBy: "mia", dedupeKey: "k" });
  });
});

describe("then: check claims (#1738)", () => {
  /** Puts one handoff per run id; returns its id. */
  const add = (run: string, over: Partial<NewHandoff> = {}, source = "a", now = at(0)): string => {
    put(sprout(source, { then: [edge(over.target ?? "w")] }), sprout("w"), { action: "check", ...over }, run, now);
    return listHandoffs(file).find((h) => h.runId === run)!.id;
  };
  const of = (id: string) => {
    const { status, reason, claimed_at, settled_at } = openDb(file).prepare("SELECT * FROM handoff_events WHERE id = ?").get(id) as Record<string, string | null>;
    return [status, reason, claimed_at, settled_at];
  };
  const t = (min: number): string => at(min).toISOString();

  it("claims the lead and the waiting checks of its target, charging only the lead", () => {
    const [lead, pending, held] = [add("r1"), add("r2", {}, "c"), add("r3")];
    claimChecks(file, "me", held, [], at(1));
    settleHandoffs(file, "me", [held], "held", "busy", at(1));
    const [start, other, done] = [add("r4", { action: "start" }), add("r5", { target: "x" }), add("r6")];
    settleHandoffs(file, "me", [done], "refused", "no", at(1));
    expect(claimChecks(file, "me", lead, [held, start, lead, other, done, "nope", pending, held], at(2))).toEqual({ status: "claimed", ids: [lead, held, pending] });
    expect(of(lead)).toEqual(["starting", null, t(2), null]);
    for (const id of [held, pending]) expect(of(id)).toEqual(["starting", null, null, null]);
    for (const id of [start, other]) expect(of(id)[0]).toBe("pending");
    expect(of(done)[0]).toBe("refused");
  });

  it("is gone without the lease, or when the lead isn't a waiting check", () => {
    const [lead, start, next] = [add("r1"), add("r2", { action: "start" }), add("r3")];
    expect(claimChecks(file, "other", lead, [next], at(0))).toEqual({ status: "gone" });
    expect(claimChecks(file, "me", start, [next], at(0))).toEqual({ status: "gone" });
    expect(claimChecks(file, "me", "nope", [next], at(0))).toEqual({ status: "gone" });
    expect(claimChecks(file, "me", lead, [], at(0)).status).toBe("claimed");
    expect(claimChecks(file, "me", lead, [next], at(0))).toEqual({ status: "gone" });
    expect(of(next)[0]).toBe("pending");
  });

  it("the hourly cap counts each check once, not its followers or one that went back to held", () => {
    for (let i = 0; i < 19; i++) {
      const [lead, follower] = [add(`l${i}`), add(`f${i}`)];
      expect(claimChecks(file, "me", lead, [follower], at(0)).status).toBe("claimed");
      settleCheckSuccess(file, "me", lead, undefined, [follower], at(0));
    }
    const [back, last, over, waiting] = [add("back"), add("last"), add("over"), add("waiting")];
    claimChecks(file, "me", back, [], at(1));
    settleHandoffs(file, "me", [back], "held", "busy", at(1));
    expect(claimChecks(file, "me", last, [], at(1)).status).toBe("claimed");
    expect(claimChecks(file, "me", over, [waiting, back], at(2))).toEqual({ status: "capped" });
    expect(of(over).slice(0, 2)).toEqual(["refused", RATE_CAP_REASON]);
    expect(of(waiting)).toEqual(["pending", null, null, null]);
    expect(of(back).slice(0, 2)).toEqual(["held", "busy"]);
    expect(claimChecks(file, "me", waiting, [back], at(62)).status).toBe("claimed");
  });

  it("settles the lead and followers together, only what was claimed, under the lease", () => {
    const [lead, follower, late] = [add("r1"), add("r2"), add("r3")];
    claimChecks(file, "me", lead, [follower], at(0));
    settleCheckSuccess(file, "other", lead, "2 new", [follower], at(1));
    expect([of(lead)[0], of(follower)[0]]).toEqual(["starting", "starting"]);
    openDb(file).exec("CREATE TEMP TRIGGER boom BEFORE UPDATE ON handoff_events WHEN NEW.status = 'deduped' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    expect(() => settleCheckSuccess(file, "me", lead, "2 new", [follower], at(1))).toThrow("boom");
    expect([of(lead)[0], of(follower)[0]]).toEqual(["starting", "starting"]);
    openDb(file).exec("DROP TRIGGER boom");
    settleCheckSuccess(file, "me", lead, "2 new", [follower, late], at(1));
    expect(of(lead)).toEqual(["delivered", "2 new", t(0), t(1)]);
    expect(of(follower)).toEqual(["deduped", "another handoff checked it at the same time", null, t(1)]);
    expect(of(late)[0]).toBe("pending");
    settleCheckSuccess(file, "me", lead, "again", [follower], at(2));
    expect(of(lead)).toEqual(["delivered", "2 new", t(0), t(1)]);
  });

  it("recovery after a restart fails what was in the middle, but not the excluded", () => {
    const [lead, follower, start, live] = [add("r1"), add("r2"), add("r3", { action: "start" }), add("r4")];
    claimChecks(file, "me", lead, [follower], at(0));
    claimHandoff(file, "me", start, at(0));
    claimChecks(file, "me", live, [], at(0));
    closeDb(file);
    expect(recoverHandoffs(file, "me", at(1), [live])).toBe(true);
    for (const id of [lead, follower]) expect(of(id).slice(0, 2)).toEqual(["failed", "interrupted while checking · its next timed check still runs"]);
    expect(of(start).slice(0, 2)).toEqual(["failed", "interrupted while starting — not re-run automatically"]);
    expect(of(live)[0]).toBe("starting");
    recoverHandoffs(file, "me", at(2));
    expect(of(live)[0]).toBe("failed");
  });
});

describe("then: check (#1739)", () => {
  const src = { kind: "command", command: "list", everyMinutes: 60 } as const;
  const watcher = (over: Partial<Routine> = {}): Routine => sprout("w", { triggered: undefined, watch: src, todoDriven: true, ...over });
  const notifier = (over: Partial<Routine> = {}): Routine => watcher({ steps: [], todoDriven: undefined, ...over });
  const from = (name = "a", over: Partial<Routine> = {}): Routine => sprout(name, { then: [edge("w", { action: "check" })], ...over });
  const lowSignal = { key: "quota", value: "low", setBy: "x", updatedAt: at(0).toISOString(), version: 1 } as SignalEntry;
  const okSignal = { ...lowSignal, value: "ok", version: 2 };
  const needsOk: Partial<Routine> = { requires: [{ mode: "needs", key: "quota", is: "ok" }] };
  const STALE = "the handoff or its target changed since";

  /** `rig` with a watchable source. `gate` holds the next fetches open; `seeded` = the source was seen before. */
  function watched(defs: Routine[], opts: { seeded?: string[] | false; over?: Partial<RoutineSchedulerDeps> } = {}) {
    const s = {
      items: [] as string[], polls: 0, gate: undefined as Promise<void> | undefined, error: undefined as string | undefined,
      writes: undefined as Parameters<NonNullable<Parameters<NonNullable<RoutineSchedulerDeps["pollWatch"]>>[1]>>[0] | undefined,
      seen: new Set(opts.seeded === false ? [] : opts.seeded ?? []), seeded: opts.seeded !== false, todos: [] as string[], digests: [] as string[], alarms: 0,
    };
    const t = rig(defs, {
      pollWatch: async (_w, onWrites) => {
        s.polls++;
        const items = s.items.map((id): WatchItem => ({ id, title: id }));
        await s.gate;
        if (s.error) throw new Error(s.error);
        if (s.writes) onWrites?.(s.writes);
        return items;
      },
      watchSeen: {
        isSeeded: () => s.seeded, seed: (_r, _s, ids) => { s.seeded = true; ids.forEach((i) => s.seen.add(i)); },
        unseen: (_r, ids) => ids.filter((i) => !s.seen.has(i)),
        markNew: (_r, ids) => ids.filter((i) => !s.seen.has(i) && s.seen.add(i)),
      },
      queueItems: async (r, items) => { for (const i of items) { s.todos.push(i.text); s.seen.add(i.id); t.w.pending.push(r); } },
      deliverDigest: async (r, res) => { if (r.name === "w") s.digests.push(res.digest); },
      alarm: () => { s.alarms++; },
      ...opts.over,
    });
    t.w.results.w = (id) => { t.w.pending = t.w.pending.filter((n) => n !== "w"); return okRun(id); };
    // Its timer isn't due: only a handoff makes it poll.
    t.w.states.w = { history: [], lastPoll: at(0).toISOString() };
    const hold = (): (() => void) => { let open = (): void => {}; s.gate = new Promise((r) => { open = () => { s.gate = undefined; r(); }; }); return open; };
    const polling = (n = 1) => vi.waitFor(() => { expect(s.polls).toBe(n); });
    return { ...t, s, hold, polling };
  }
  const check = (over: Partial<NewHandoff> = {}, run = "r0", target = watcher(), source = "a", now = at(0)): void => put(from(source), target, { action: "check", ...over }, run, now);
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

  it("polls at once when the source ends, and drains what's new on a chain of its own", async () => {
    const w0 = watcher({ then: [edge("c")] });
    const { w, s, sched } = watched([from(), w0, sprout("c")], { seeded: ["old"] });
    s.items = ["old", "new"];
    await sched.runNow("a");
    await vi.waitFor(() => { expect(w.ran).toEqual(["a", "w", "c"]); });
    await vi.waitFor(() => { expect(rows()).toEqual([["w", "c", "delivered"], ["a", "w", "delivered", "1 new, queued"]]); });
    expect(listHandoffs(file).map((h) => [h.source, h.hopCount, h.correlationId])).toEqual([["w", 1, "run2"], ["a", 1, "run1"]]);
    expect(w.defs.find((r) => r.name === "w")?.watch?.everyMinutes).toBe(60);
    expect(s.todos).toHaveLength(1);
  });

  it("a notify-only watch sends its digest", async () => {
    const { w, s, sched } = watched([from(), notifier()]);
    s.items = ["x", "y"];
    await sched.runNow("a");
    await settledRows(1);
    expect(rows()).toEqual([["a", "w", "delivered", "2 new, sent"]]);
    expect([s.digests.length, w.ran]).toEqual([1, ["a"]]);
  });

  it("the timer and a check never hand off the same item twice, and an empty check runs nothing", async () => {
    const { w, s, sched, tick } = watched([from(), watcher()]);
    await sched.runNow("a");
    await settledRows(1);
    expect(rows()).toEqual([["a", "w", "delivered", "nothing new"]]);
    s.items = ["x"];
    await tick(61); // the timer first
    await vi.waitFor(() => { expect(w.ran).toEqual(["a", "w"]); });
    await sched.runNow("a");
    await settledRows(2);
    expect(rows()[0]).toEqual(["a", "w", "delivered", "nothing new · 1 already seen"]);
    s.items = ["x", "y"];
    await sched.runNow("a"); // the check first
    await vi.waitFor(() => { expect(w.ran.filter((n) => n === "w")).toHaveLength(2); });
    await tick(200);
    expect(s.todos).toHaveLength(2);
  });

  it("seeds a source it never saw, without firing", async () => {
    const { w, s, sched } = watched([from(), watcher()], { seeded: false });
    s.items = ["x", "y"];
    await sched.runNow("a");
    await settledRows(1);
    expect(rows()).toEqual([["a", "w", "delivered", "first check of this source · noted 2 as already there"]]);
    expect([w.ran, s.todos, [...s.seen]]).toEqual([["a"], [], ["x", "y"]]);
  });

  it("checks a target that's running", async () => {
    const { w, s, sched, tick } = watched([from(), watcher()]);
    let done = (): void => {};
    w.gates.w = new Promise((r) => { done = r; });
    void sched.runNow("w");
    await vi.waitFor(() => { expect(w.ran).toEqual(["w"]); });
    s.items = ["x"];
    check();
    await tick(1);
    await settledRows(1);
    expect(rows()).toEqual([["a", "w", "delivered", "1 new, queued"]]);
    expect(w.ran).toEqual(["w"]);
    done();
  });

  it.each(["a check", "checkNow", "enableWatch"])("checks that come while %s is polling wait, then share one", async (by) => {
    const { w, s, sched, tick, hold, polling } = watched([from("a"), from("b"), from("c"), from("d"), watcher()]);
    const open = hold();
    if (by === "a check") { check({}, "first", watcher(), "d"); await tick(1); }
    const other = by === "checkNow" ? sched.checkNow("w") : by === "enableWatch" ? sched.enableWatch("w", false, null) : undefined;
    await polling();
    for (const n of ["a", "b", "c"]) check({ hopCount: n === "b" ? 3 : 1 }, `r-${n}`, watcher(), n);
    await tick(1);
    await tick(1);
    const waiting = listHandoffs(file).filter((h) => h.source !== "d");
    expect(waiting.map((h) => [h.status, h.reason])).toEqual(Array(3).fill(["held", "already checking"]));
    expect((await sched.checkNow("w")).error).toBe("already checking"); // still reserved
    expect(s.polls).toBe(1);
    open();
    await other;
    await vi.waitFor(() => { expect(listHandoffs(file).filter((h) => h.status === "deduped").map((h) => h.source).sort()).toEqual(["a", "c"]); });
    expect(listHandoffs(file).find((h) => h.source === "b")?.status).toBe("delivered");
    await flush();
    expect([s.polls, w.ran]).toEqual([2, []]);
  });

  it("a slow check blocks neither other sprouts' handoffs nor ticks, and recovery leaves it alone", async () => {
    const x = watcher({ name: "x", watch: { ...src, command: "x" } });
    const { w, s, tick, hold, polling } = watched([
      from("a"), sprout("p", { then: [edge("q")] }), sprout("q"), sprout("m", { then: [edge("n", { action: "queue", task: "t" })] }), sprout("n", { todoDriven: true }),
      sprout("y", { then: [edge("x", { action: "check" })] }), watcher(), x,
    ]);
    w.states.x = w.states.w!;
    const open = hold();
    check();
    await tick(1);
    await polling();
    s.gate = undefined; // later fetches are quick
    put(w.defs[1]!, w.defs[2]!, {}, "r1");
    put(w.defs[3]!, w.defs[4]!, { action: "queue", task: "t", dedupeKey: "k" }, "r2");
    put(w.defs[5]!, x, { action: "check" }, "r3");
    await tick(2);
    await vi.waitFor(() => { expect(rows().slice(0, 3).map((r) => r[2])).toEqual(["delivered", "delivered", "delivered"]); });
    expect(w.ran).toContain("q");
    await tick(3);
    expect(rows()[3]).toEqual(["a", "w", "starting"]);
    open();
    await vi.waitFor(() => { expect(rows()[3]).toEqual(["a", "w", "delivered", "nothing new"]); });
  });

  it("goes to one target as queue, then check, then start", async () => {
    const order: string[] = [];
    const target = watcher();
    const a = sprout("a", { then: [edge("w", { id: "s" }), edge("w", { id: "c", action: "check" }), edge("w", { id: "q", action: "queue", task: "t" })] });
    const { tick } = watched([a, target], { over: {
      runRoutine: async (r) => { order.push(`run ${r.name}`); return okRun("z"); },
      hasPendingTodos: async (r) => (await listTodos(file, r)).some((t) => t.status === "pending"),
      pollWatch: async () => { order.push(`poll with ${(await listTodos(file, "w")).length} queued`); return []; },
    } });
    const [s1, c1, q1] = a.then!;
    commitRunOutcome(file, "me", { routine: "a", runId: "r0", signals: [], rejected: [], handoffs: [s1!, c1!, q1!].map((e): NewHandoff => ({
      edgeId: e.id, target: "w", action: e.action, definitionHash: handoffHash(e, target), correlationId: "c", hopCount: 1, ...(e.action === "queue" ? { task: "t", dedupeKey: "k" } : {}),
    })) }, at(0));
    await tick(1);
    await vi.waitFor(() => { expect(order.slice(0, 2)).toEqual(["poll with 1 queued", "run w"]); });
  });

  it("releases the watch even when settling throws; the next pass fails the row", async () => {
    let boom = true;
    const { s, sched, tick } = watched([from(), watcher()], { over: {
      handoffs: {
        recover: (t, live) => recoverHandoffs(file, "me", t, live), due: () => dueHandoffs(file), queue: () => "gone", claim: () => "gone",
        claimChecks: (lead, rest, t) => claimChecks(file, "me", lead, rest, t),
        settleCheckSuccess: () => { if (boom) throw new Error("locked"); },
        settle: (ids, st, why, t) => settleHandoffs(file, "me", ids, st, why, t),
      },
    } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    check();
    await tick(1);
    await vi.waitFor(() => { expect(s.polls).toBe(1); });
    await flush();
    expect(await sched.checkNow("w")).toEqual({ newItems: 0 });
    boom = false;
    await tick(2);
    expect(rows()).toEqual([["a", "w", "failed", "interrupted while checking · its next timed check still runs"]]);
  });

  describe("when the target changes mid-poll", () => {
    const edits: [string, (r: Routine) => Routine | undefined, string][] = [
      ["switched off", (r) => ({ ...r, enabled: false }), "w is off"],
      ["broken", (r) => ({ ...r, then: "nope" as never }), "w needs fixing"],
      ["made notify-only", (r) => ({ ...r, steps: [] }), STALE],
      ["deleted", () => undefined, "w doesn't exist"],
      ["given another source", (r) => ({ ...r, watch: { ...src, command: "other" } }), STALE],
    ];
    for (const failing of [false, true]) {
      it.each(edits)(`${failing ? "and the fetch fails" : "drops what it found"}: %s`, async (_n, change, followerReason) => {
        const { w, s, tick, hold, polling } = watched([from("a"), from("b"), watcher()]);
        s.items = ["x"];
        const open = hold();
        check({ hopCount: 2 });
        check({}, "r1", watcher(), "b");
        await tick(1);
        await polling();
        w.defs = w.defs.flatMap((r) => (r.name === "w" ? change(r) ?? [] : [r]));
        if (failing) s.error = "old source is down";
        open();
        await settledRows(2);
        await vi.waitFor(() => { expect(rows()).toEqual([["b", "w", "refused", followerReason], ["a", "w", "refused", STALE]]); });
        expect([s.polls, s.seen.size, s.todos, s.digests, w.states.w]).toEqual([1, 0, [], [], { history: [], lastPoll: at(0).toISOString() }]);
      });
    }

    it("checks again for a follower that's still good", async () => {
      const { w, s, tick, hold, polling } = watched([from("a"), from("b"), watcher()]);
      const open = hold();
      check({ hopCount: 2 });
      check({}, "r1", watcher(), "b");
      await tick(1);
      await polling();
      w.defs = w.defs.map((r) => (r.name === "w" ? { ...r, until: at(9999).toISOString() } : r));
      open();
      await vi.waitFor(() => { expect(rows()).toEqual([["b", "w", "delivered", "nothing new"], ["a", "w", "refused", STALE]]); });
      expect(s.polls).toBe(2);
    });
  });

  it("a group paused mid-poll drops it and holds the batch, without spinning", async () => {
    let holds: GroupHold[] = [];
    const target = watcher({ group: "g" });
    const { s, tick, hold, polling } = watched([from("a"), from("b"), target], { over: { groupHolds: () => holds } });
    s.items = ["x"];
    const open = hold();
    check({ hopCount: 2 }, "r0", target);
    check({}, "r1", target, "b");
    await tick(1);
    await polling();
    holds = [{ group: "g", version: 1, pausedAt: at(1).toISOString() }];
    open();
    await settledRows(2);
    await tick(2);
    await flush();
    expect(rows()).toEqual([["b", "w", "held", GROUP_PAUSED_REASON], ["a", "w", "held", GROUP_PAUSED_REASON]]);
    expect([s.polls, s.seen.size]).toEqual([1, 0]);
    holds = [];
    await tick(3);
    await vi.waitFor(() => { expect(rows().map((r) => r[2])).toEqual(["deduped", "delivered"]); });
  });

  it.each(["stop", "lease"])("a %s mid-poll drops it and settles nothing", async (how) => {
    let holder = true;
    const { w, s, sched, tick, hold, polling } = watched([from(), watcher()], { over: { canSchedule: () => holder } });
    s.items = ["x"];
    const open = hold();
    check();
    await tick(1);
    await polling();
    if (how === "stop") sched.stop();
    else holder = false;
    open();
    await flush();
    expect(rows()).toEqual([["a", "w", "starting"]]);
    expect([s.seen.size, s.todos, w.states.w?.lastPoll]).toEqual([0, [], at(0).toISOString()]);
    recoverHandoffs(file, "me", at(2)); // the next holder
    expect(rows()[0]![2]).toBe("failed");
  });

  it("a hold that starts mid-poll keeps a notify-only watch's items unseen, but the poll counts", async () => {
    const target = notifier({ ...needsOk, writes: [{ key: "quota", values: ["ok", "low"], ttlMinutes: null, on: "poll" }] });
    const { w, s, tick, hold, polling } = watched([from(), target]);
    w.signals = [okSignal];
    s.items = ["x"];
    s.writes = [{ op: "set", key: "quota", value: "low" }] as never;
    const open = hold();
    check({}, "r0", target);
    await tick(5);
    await polling();
    w.signals = [lowSignal];
    open();
    await settledRows(1);
    await flush();
    expect(rows()).toEqual([["a", "w", "held", "it's on hold — waiting on a signal"]]);
    expect([s.polls, s.seen.size, s.digests, w.states.w?.lastPoll]).toEqual([1, 0, [], at(5).toISOString()]);
    expect(listSignals(file).map((x) => [x.key, x.value])).toEqual([["quota", "low"]]);
    w.signals = [okSignal];
    await tick(6);
    await vi.waitFor(() => { expect(rows()).toEqual([["a", "w", "delivered", "1 new, sent"]]); });
  });

  it("a todo-driven watch on hold is still checked: its queue waits", async () => {
    const target = watcher(needsOk);
    const { w, s, tick } = watched([from(), target]);
    w.signals = [lowSignal];
    s.items = ["x"];
    check({}, "r0", target);
    await tick(1);
    await settledRows(1);
    await flush();
    expect(rows()).toEqual([["a", "w", "delivered", "1 new, queued · waiting: it's on hold"]]);
    expect([w.ran, w.pending]).toEqual([[], ["w"]]);
  });

  it("a signal the poll saved starts what waited on it at once", async () => {
    const target = watcher({ writes: [{ key: "quota", values: ["ok"], ttlMinutes: null, on: "poll" }] });
    const { w, s, tick } = watched([from(), target, sprout("g", { ...needsOk, todoDriven: true })], { over: { signals: () => listSignals(file) } });
    w.pending = ["g"];
    w.results.g = (id) => { w.pending = []; return okRun(id); };
    s.writes = [{ op: "set", key: "quota", value: "ok" }] as never;
    check({}, "r0", target);
    await tick(1);
    await vi.waitFor(() => { expect(w.ran).toEqual(["g"]); });
  });

  it("a failed check fails the batch without the error's text, and counts toward the alarm", async () => {
    const { w, s, tick } = watched([from("a"), from("b"), watcher()]);
    s.error = "token sk-123 rejected";
    for (let i = 0; i < 3; i++) {
      check({}, `a${i}`);
      check({}, `b${i}`, watcher(), "b");
      await tick(1);
      await settledRows(2 * (i + 1));
    }
    expect(new Set(rows().map((r) => r.slice(2).join(": ")))).toEqual(new Set(["failed: couldn't check its source · open w for the error"]));
    expect([w.states.w?.pollError, s.alarms, s.polls]).toEqual([s.error, 1, 3]);
  });

  it("caps hops, and the hour by checks made; a capped lead leaves the next one to go", async () => {
    const { s, tick } = watched([from("a"), from("b"), watcher()]);
    check({ hopCount: 6 }, "far");
    await tick(0);
    expect(rows()).toEqual([["a", "w", "refused", HOP_CAP_REASON]]);
    for (let i = 0; i < 20; i++) {
      check({ hopCount: 2 }, `lead${i}`);
      check({}, `follower${i}`);
      await tick(1);
      await settledRows(2 * i + 3);
    }
    expect(s.polls).toBe(20);
    check({ hopCount: 2 }, "over");
    check({}, "rb", watcher(), "b");
    await tick(1);
    await settledRows(43);
    expect(rows().slice(0, 2)).toEqual([["b", "w", "delivered", "nothing new"], ["a", "w", "refused", RATE_CAP_REASON]]);
  });

  it("waits for the target's hours, for 24 h at most", async () => {
    vi.stubEnv("TZ", "UTC");
    const target = watcher({ watch: { ...src, window: { from: "01:00", to: "02:00" } as never } });
    const { s, tick } = watched([from(), target]);
    check({}, "r0", target);
    await tick(1);
    await flush();
    expect(rows()).toEqual([["a", "w", "held", "outside w's hours"]]);
    await tick(24 * 60 + 1);
    expect(rows()).toEqual([["a", "w", "refused", "held too long"]]);
    expect(s.polls).toBe(0);
    vi.unstubAllEnvs();
  });

  it("refuses a target with no watch, one that's off, and an edge changed since", async () => {
    const refusal = async (a: Routine, target: Routine, run: string): Promise<string | undefined> => {
      check({}, run);
      await watched([a, target]).tick(1);
      return rows()[0]![3];
    };
    expect(await refusal(from(), sprout("w"), "1")).toBe("w has no watch");
    expect(await refusal(from(), watcher({ enabled: false }), "2")).toBe("w is off");
    expect(await refusal(from("a", { then: [edge("w", { action: "start" })] }), watcher(), "3")).toBe(STALE);
    expect(await refusal(from("a", { then: [] }), watcher(), "4")).toBe("this handoff was removed");
  });
});

describe("Bean killed mid-chain (#1699)", () => {
  const chain = (): Routine[] => [sprout("a", { then: [edge("b")] }), sprout("b")];
  const never = new Promise<void>(() => {});
  /** The next Bean, on what the killed one left on disk. */
  const restart = async (states: Record<string, RoutineState>) => {
    const onInterrupted = vi.fn();
    const next = rig(chain(), { onInterrupted });
    next.w.states = states;
    next.w.clock = at(5);
    next.sched.start();
    await next.tick(5);
    await next.tick(6);
    next.sched.stop();
    return { ran: next.w.ran, states: next.w.states, onInterrupted };
  };

  it("in the target: its run shows as failed, and the delivered handoff doesn't start it again", async () => {
    const { w, sched } = rig(chain());
    w.gates.b = never;
    await sched.runNow("a");
    await vi.waitFor(() => { expect(w.ran).toEqual(["a", "b"]); });
    await settledRows(1);
    const next = await restart(w.states);
    expect(next.ran).toEqual([]);
    expect(next.states.b?.history.map((h) => h.status)).toEqual(["failed"]);
    expect(next.states.a?.history.map((h) => h.status)).toEqual(["ok"]);
    expect(next.onInterrupted).toHaveBeenCalledExactlyOnceWith([{ name: "b", runId: expect.any(String), at: at(0).toISOString(), chained: false }]);
    expect(rows()).toEqual([["a", "b", "delivered"]]);
  });

  it("in the source: nothing after it starts", async () => {
    const { w, sched } = rig(chain());
    w.gates.a = never;
    void sched.runNow("a");
    await vi.waitFor(() => { expect(w.ran).toEqual(["a"]); });
    const next = await restart(w.states);
    expect(next.ran).toEqual([]);
    expect(next.onInterrupted).toHaveBeenCalledExactlyOnceWith([{ name: "a", runId: expect.any(String), at: at(0).toISOString(), chained: true }]);
    expect(rows()).toEqual([]);
  });
});
