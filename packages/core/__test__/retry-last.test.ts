import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { retryLastEligible, stepsHash } from "../src/retry-last.js";
import { createRoutineScheduler, type RoutineSchedulerDeps } from "../src/routine-scheduler.js";
import { runRoutine, type DelegateStepRequest, type RoutineRunnerDeps } from "../src/routine-runner.js";
import type { Routine, RoutineStep, RunRecord } from "../src/routine-store.js";
import { listStepAttempts, recordStepAttempt, STEP_OUTPUT_CAP, type StepAttempt } from "../src/step-attempts.js";

const routine = (steps: RoutineStep[], over: Partial<Routine> = {}): Routine =>
  ({ name: "r", enabled: true, cron: "0 6 * * *", steps, sinks: {}, ...over });

const three: RoutineStep[] = [
  { kind: "delegate", id: "fetch", instruction: "fetch" },
  { kind: "chat", id: "sum", instruction: "summarize" },
  { kind: "delegate", id: "post", instruction: "post" },
];

const attempt = (stepIndex: number, over: Partial<StepAttempt> = {}): StepAttempt => ({
  runId: "run-1", routine: "r", stepIndex, round: 1, kind: three[stepIndex]?.kind ?? "delegate", ok: true,
  output: `out ${stepIndex}`, startedAt: "a", finishedAt: "b", ...over,
});

const record = (steps: RoutineStep[], over: Partial<RunRecord> = {}): RunRecord => ({
  id: "run-1", startedAt: "2026-12-16T06:00:00.000Z", finishedAt: "2026-12-16T06:05:00.000Z", status: "failed", digest: "d",
  steps: steps.map((s, i) => ({ kind: s.kind, ok: i < steps.length - 1, summary: `sum ${i}` })),
  stepsHash: stepsHash(routine(steps)), ...over,
});

const attempts = (n: number): StepAttempt[] => Array.from({ length: n }, (_, i) => attempt(i, { ok: i < n - 1 }));

describe("retryLastEligible", () => {
  it("is eligible for a 3-step simple sequence whose last step failed, seeding the earlier two", () => {
    const res = retryLastEligible(routine(three), record(three), attempts(3));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.seed.from).toBe("2026-12-16T06:00:00.000Z");
    expect(res.seed.steps.map((s) => [s.index, s.output, s.summary, s.stepId])).toEqual([[0, "out 0", "sum 0", "fetch"], [1, "out 1", "sum 1", "sum"]]);
  });

  const beforeCommand = (chars: number): [Routine, RunRecord, StepAttempt[]] => {
    const s: RoutineStep[] = [three[0]!, three[1]!, { kind: "command", command: "echo hi" }];
    return [routine(s), record(s), attempts(3).map((a) => (a.stepIndex === 1 ? { ...a, output: "x".repeat(chars) } : a))];
  };
  const ineligible: [string, () => [Routine, RunRecord, StepAttempt[]]][] = [
    ["a failed middle step", () => [routine(three), record(three, { steps: record(three).steps.map((s, i) => ({ ...s, ok: i === 0 })) }), attempts(3)]],
    ["a gate", () => { const s = three.map((x, i) => (i === 1 ? { ...x, gate: { onFail: "stop" as const } } : x)); return [routine(s), record(s), attempts(3)]; }],
    ["a route", () => { const s = three.map((x, i) => (i === 1 ? { ...x, route: { paths: [{ when: "go", goto: "post" }] } } : x)); return [routine(s), record(s), attempts(3)]; }],
    ["a jump", () => { const s = three.map((x, i) => (i === 0 ? { ...x, next: "post" } : x)); return [routine(s), record(s), attempts(3)]; }],
    ["a parallel step", () => { const s = three.map((x, i) => (i === 1 ? { ...x, alongside: true as const } : x)); return [routine(s), record(s), attempts(3)]; }],
    ["a todo-driven sprout", () => [routine(three, { todoDriven: true }), record(three), attempts(3)]],
    ["a stopped run", () => [routine(three), record(three, { stopped: true }), attempts(3)]],
    ["a last step that continues", () => { const s = three.map((x, i) => (i === 2 ? { ...x, continues: "fetch" } : x)); return [routine(s), record(s), attempts(3)]; }],
    ["a changed steps hash", () => [routine(three.map((x, i) => (i === 2 ? { ...x, instruction: "post it" } : x))), record(three), attempts(3)]],
    ["a record without a hash", () => { const { stepsHash: _, ...r } = record(three); return [routine(three), r, attempts(3)]; }],
    ["a todo run (attempts carry a todo id)", () => [routine(three), record(three), attempts(3).map((a) => ({ ...a, todoId: "t1" }))]],
    ["a missing earlier attempt", () => [routine(three), record(three), attempts(3).filter((a) => a.stepIndex !== 1)]],
    ["a command last step whose prior saved output hit the cap", () => beforeCommand(STEP_OUTPUT_CAP)],
    ["a command last step whose prior output was cut by the old 20,000 cap", () => beforeCommand(20_000)],
  ];
  it("is eligible for a command last step after a whole output longer than the old cap", () => {
    expect(retryLastEligible(...beforeCommand(30_000)).ok).toBe(true);
  });
  it.each(ineligible)("is not eligible for %s", (_, build) => {
    const res = retryLastEligible(...build());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBeTruthy();
  });
});

describe("a seeded retry run", () => {
  it("runs only the last step, with the reused outputs in its prompt as a full run had them", async () => {
    const seen: DelegateStepRequest[] = [];
    const recorded: StepAttempt[] = [];
    let failLast = true;
    let ids = 0;
    let clock = 0;
    const deps: RoutineRunnerDeps = {
      chat: async (a) => ({ content: a.messages.some((m) => m.content === "summarize") ? "the summary" : "digest", toolCalls: [] }),
      model: "m", tools: [], findSkill: () => undefined,
      now: () => new Date(Date.UTC(2026, 11, 16, 6, 0, clock++)),
      newId: () => `run-${++ids}`,
      recordAttempt: (a) => recorded.push(a),
      delegate: async (req) => {
        seen.push(req);
        if (req.stepIndex === 0) return { output: "fetched", images: ["/tmp/chart.png"] };
        if (failLast) throw new Error("post failed");
        return "posted";
      },
    };
    const r = routine(three);
    const first = await runRoutine(r, deps);
    expect(first.record.status).toBe("failed");
    const fullPrompt = seen.at(-1)!.priorOutputs;

    const check = retryLastEligible(r, first.record, recorded);
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    expect(check.seed.steps[0]!.images).toEqual(["/tmp/chart.png"]); // carried by the attempt
    seen.length = 0;
    recorded.length = 0;
    failLast = false;
    const retry = await runRoutine(r, deps, undefined, check.seed);

    expect(seen.map((s) => s.stepIndex)).toEqual([2]);
    expect(seen[0]!.priorOutputs).toBe(fullPrompt);
    expect(recorded.map((a) => a.stepIndex)).toEqual([2]); // no attempts for reused steps
    expect(retry.record.id).toBe("run-2");
    expect(retry.record.status).toBe("ok");
    expect(retry.record.steps.map((s) => s.reusedFrom)).toEqual([first.record.startedAt, first.record.startedAt, undefined]);
    expect(retry.record.steps.slice(0, 2).map((s) => s.summary)).toEqual(first.record.steps.slice(0, 2).map((s) => s.summary));
    expect(retry.digest).toContain("🖼 /tmp/chart.png");
  });

  it("hands the retried last step a saved 30,000-char report whole", async () => {
    const db = join(mkdtempSync(join(tmpdir(), "bean-retry-")), "bean.db");
    const report = `BLOCKER first${"x".repeat(29_987)}`;
    const r = routine([three[0]!, three[2]!]);
    const priors: string[] = [];
    let fail = true;
    const deps: RoutineRunnerDeps = {
      chat: async () => ({ content: "digest", toolCalls: [] }), model: "m", tools: [], findSkill: () => undefined,
      recordAttempt: (a) => recordStepAttempt(db, a),
      delegate: async (req) => {
        if (req.stepIndex === 0) return report;
        priors.push(req.priorOutputs);
        if (fail) throw new Error("post failed");
        return "posted";
      },
    };
    const first = await runRoutine(r, deps);
    const check = retryLastEligible(r, first.record, listStepAttempts(db, first.record.id!));
    if (!check.ok) throw new Error(check.reason);
    fail = false;
    await runRoutine(r, deps, undefined, check.seed);
    const whole = `--- step 1 (delegate, ok) ---\n${report}`;
    expect(priors).toEqual([whole, whole]);
  });

  it("hands a command last step the previous step's raw output, whitespace and all", async () => {
    const priors: (string | undefined)[] = [];
    const steps: RoutineStep[] = [{ kind: "command", command: "a" }, { kind: "command", command: "b" }, { kind: "command", command: "c" }];
    const recorded: StepAttempt[] = [];
    let fail = true;
    const deps: RoutineRunnerDeps = {
      chat: async () => ({ content: "digest", toolCalls: [] }), model: "m", tools: [], findSkill: () => undefined,
      delegate: async () => "", recordAttempt: (a) => recorded.push(a),
      command: async (req) => {
        priors.push(req.priorOutput);
        return req.command === "c" ? { exitCode: fail ? 1 : 0, output: "c out" } : { exitCode: 0, output: `  ${req.command} out\nline2\n` };
      },
    };
    const first = await runRoutine(routine(steps), deps);
    const fullRun = priors.at(-1);
    const check = retryLastEligible(routine(steps), first.record, recorded);
    if (!check.ok) throw new Error(check.reason);
    priors.length = 0;
    fail = false;
    await runRoutine(routine(steps), deps, undefined, check.seed);
    expect(priors).toEqual(["  b out\nline2\n"]);
    expect(priors[0]).toBe(fullRun);
  });
});

describe("scheduler retryLast", () => {
  const r = routine(three);
  const failed = record(three);
  const setup = (history: RunRecord[]) => {
    const runRoutineFn = vi.fn(async () => ({ record: { ...failed, id: "run-2", status: "ok" as const }, digest: "d", results: [] }));
    const sched = createRoutineScheduler({
      loadRoutines: async () => [r], loadStates: async () => ({ r: { history } }), saveStates: async () => {},
      runRoutine: runRoutineFn, deliverDigest: async () => {}, stepAttempts: () => attempts(3),
    });
    return { sched, runRoutineFn };
  };

  it("starts a seeded run of the newest failed run", async () => {
    const { sched, runRoutineFn } = setup([failed]);
    expect(await sched.retryLast("r", "run-1")).toMatchObject({ started: true, status: "ok" });
    const call = runRoutineFn.mock.calls[0] as unknown as Parameters<RoutineSchedulerDeps["runRoutine"]>;
    expect(call[4]?.steps.map((s) => s.index)).toEqual([0, 1]);
  });

  it("refuses a sprout with no history, even one named like an Object member", async () => {
    const sched = createRoutineScheduler({
      loadRoutines: async () => [{ ...r, name: "constructor" }], loadStates: async () => ({}), saveStates: async () => {},
      runRoutine: vi.fn(), deliverDigest: async () => {}, stepAttempts: () => [],
    });
    expect(await sched.retryLast("constructor", "run-1")).toMatchObject({ started: false });
  });

  it("refuses an ineligible or older run with a reason and starts nothing", async () => {
    for (const [history, runId] of [[[{ ...failed, stopped: true as const }], "run-1"], [[{ ...failed, id: "run-9" }, failed], "run-1"]] as const) {
      const { sched, runRoutineFn } = setup([...history]);
      const res = await sched.retryLast("r", runId);
      expect(res.started).toBe(false);
      expect(res.reason).toBeTruthy();
      expect(runRoutineFn).not.toHaveBeenCalled();
    }
  });
});
