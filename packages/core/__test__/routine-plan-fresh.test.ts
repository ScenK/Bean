// packages/core/__test__/routine-plan-fresh.test.ts — #1386: read-only (`mode: "plan"`) and
// `freshContext` delegate sprout steps.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runRoutine, type DelegateStepRequest, type RoutineRunnerDeps } from "../src/routine-runner.js";
import { describeRoutineError, type Routine, type RoutineStep } from "../src/routine-store.js";
import { makeRoutineSteps } from "../src/routine-steps.js";
import { parseBrief, type BriefContext, type TodoItem } from "../src/index.js";

const step = (id: string, extra: Record<string, unknown> = {}): RoutineStep =>
  ({ kind: "delegate", id, cli: "claude", instruction: `[${id}] check the login page`, ...extra }) as RoutineStep;

const err = (steps: unknown[]): string | null =>
  describeRoutineError({ name: "r", enabled: true, cron: "0 6 * * *", steps, sinks: {} });

describe("mode and freshContext validation", () => {
  it("accepts plan on a delegate pinned to claude or codex, and freshContext: true", () => {
    expect(err([step("a", { mode: "plan" })])).toBeNull();
    expect(err([step("a", { mode: "plan", cli: "codex" })])).toBeNull();
    expect(err([step("a", { freshContext: true })])).toBeNull();
  });

  it("rejects other literals, an unpinned or unsupported cli, and chat/command steps", () => {
    expect(err([step("a", { mode: "write" })])).toMatch(/step 1 has an unknown mode "write"/);
    expect(err([step("a", { mode: "plan", cli: undefined })])).toMatch(/pinned to claude or codex/);
    expect(err([step("a", { mode: "plan", cli: "opencode" })])).toMatch(/pinned to claude or codex/);
    expect(err([step("a", { freshContext: false })])).toMatch(/freshContext must be true/);
    expect(err([step("a", { freshContext: "yes" })])).toMatch(/freshContext must be true/);
    expect(err([{ kind: "chat", instruction: "x", mode: "plan" }])).toMatch(/only a delegate step can run read-only/);
    expect(err([{ kind: "command", command: "ls", mode: "plan" }])).toMatch(/only a delegate step can run read-only/);
    expect(err([{ kind: "chat", instruction: "x", freshContext: true }])).toMatch(/only a delegate step can start from a fresh context/);
    expect(err([{ kind: "command", command: "ls", freshContext: true }])).toMatch(/only a delegate step can start from a fresh context/);
  });

  it("continues: no fresh continuer, no crossing the read-only boundary, no continuing codex plan", () => {
    expect(err([step("a"), step("b", { continues: "a", freshContext: true })])).toMatch(/step 2 starts from a fresh context/);
    expect(err([step("a"), step("b", { continues: "a", mode: "plan" })])).toMatch(/step 2: step 1 is not read-only.*read-only boundary/);
    expect(err([step("a", { mode: "plan" }), step("b", { continues: "a" })])).toMatch(/step 2: step 1 is read-only.*read-only boundary/);
    expect(err([step("a", { mode: "plan", cli: "codex" }), step("b", { continues: "a", mode: "plan", cli: "codex" })]))
      .toMatch(/read-only codex step's session can't be continued/);
    expect(err([step("a", { mode: "plan" }), step("b", { continues: "a", mode: "plan" })])).toBeNull();
    // A fresh step can still be continued: only its own session start is isolated.
    expect(err([step("a", { freshContext: true }), step("b", { continues: "a" })])).toBeNull();
  });
});

describe("parseBrief keeps mode and freshContext", () => {
  const ctx: BriefContext = { tools: [], projects: [], skills: [], clis: ["claude", "codex"] };
  const brief = (steps: unknown[]) => parseBrief(JSON.stringify({ name: "x", trigger: "schedule", cron: "0 8 * * *", steps, sinks: { note: true } }), ctx);

  it("a refined read-only, isolated step stays one; bad values are dropped", () => {
    expect(brief([step("a", { mode: "plan", freshContext: true })]).steps[0]).toMatchObject({ mode: "plan", freshContext: true, cli: "claude" });
    const bad = brief([step("a", { mode: "write", freshContext: "yes" })]).steps[0];
    expect(bad).not.toHaveProperty("mode");
    expect(bad).not.toHaveProperty("freshContext");
    // A fresh continuer loses its continues (rejected), never the step or its isolation.
    const fresh = brief([step("a"), step("b", { continues: "a", freshContext: true })]).steps[1];
    expect(fresh).toMatchObject({ freshContext: true });
    expect(fresh).not.toHaveProperty("continues");
  });
});

describe("makeRoutineSteps forwards mode", () => {
  it("a plan step spawns claude with the read-only argv", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bean-steps-"));
    let argv: string[] = [];
    const { delegateStep } = makeRoutineSteps({
      dir, path: process.env.PATH ?? "",
      selectCli: () => ({ cli: "claude" }),
      spawnFn: (_cmd, args, cwd) => {
        argv = args;
        return spawn(process.execPath, ["-e", ""], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      },
    });
    await delegateStep({ instruction: "look", priorOutputs: "", mode: "plan" }).catch(() => {});
    expect(argv.join(" ")).toContain("--permission-mode plan");
    expect(argv.join(" ")).toContain("--tools Read,Glob,Grep");
    await delegateStep({ instruction: "look", priorOutputs: "" }).catch(() => {});
    expect(argv.join(" ")).not.toContain("--permission-mode plan");
  });
});

describe("freshContext at run time", () => {
  function fake() {
    const calls: DelegateStepRequest[] = [];
    let n = 0;
    const answers: Record<string, string[]> = { verify: ["bad\nVERDICT: FAIL", "good\nVERDICT: PASS"] };
    const delegate: RoutineRunnerDeps["delegate"] = async (req) => {
      calls.push(req);
      const id = /^\[(\w[\w-]*)\]/.exec(req.instruction)?.[1] ?? "?";
      const list = answers[id] ?? ["tester narrative"];
      return { output: list.length > 1 ? list.shift()! : list[0]!, cli: "claude", sessionId: `s${++n}` };
    };
    return { delegate, calls };
  }
  const deps = (delegate: RoutineRunnerDeps["delegate"], over: Partial<RoutineRunnerDeps> = {}): RoutineRunnerDeps => ({
    chat: async () => ({ content: "digest", toolCalls: [] }), model: "m", delegate, tools: [],
    findSkill: () => undefined, now: () => new Date("2026-12-13T06:00:00Z"),
    memories: async () => [{ id: "m1", text: "the login page uses SSO", createdAt: "x" }],
    seeds: async () => [],
    ...over,
  });
  const of = (calls: DelegateStepRequest[], id: string) => calls.filter((c) => c.instruction.startsWith(`[${id}]`));

  it("a gated fresh step gets no prior outputs, memories, seeds, feedback or resume — on round 2 too", async () => {
    const f = fake();
    // test → fix → verify (fresh, plan, gated: FAIL loops back to fix) → done.
    const r: Routine = {
      name: "r", enabled: true, cron: "0 6 * * *", feedBrain: true, sinks: {},
      steps: [
        step("test"),
        step("fix"),
        step("verify", { freshContext: true, mode: "plan", gate: { onFail: { goto: "fix", maxRounds: 3 } } }),
        step("after"),
      ],
    };
    // verify FAILs once → fix round 2 → verify round 2 PASS.
    const res = await runRoutine(r, deps(f.delegate));
    expect(res.record.status).toBe("ok");
    const verify = of(f.calls, "verify");
    expect(verify).toHaveLength(2);
    for (const c of verify) {
      expect(c.priorOutputs).toBe("");
      expect(c.memories).toBeUndefined();
      expect(c.resume).toBeUndefined();
      expect(c.mode).toBe("plan");
      expect(c.instruction).toContain("VERDICT: PASS");
      expect(c.instruction).not.toContain("failed. Its report follows");
    }
    // The non-fresh steps still get context; fix round 2 gets verify's feedback.
    const fix = of(f.calls, "fix");
    expect(fix[0]!.priorOutputs).toContain("tester narrative");
    expect(fix[0]!.memories).toContain("SSO");
    expect(fix[1]!.instruction).toContain(`The check at step "verify" failed`);
    // verify's session (s3) is never handed on; fix round 2 resumes its own round 1.
    expect(fix[1]!.resume).toEqual({ cli: "claude", sessionId: "s2" });
  });

  it("a todo run keeps the Queued task block; a plain run's answers skip the fresh step", async () => {
    const f = fake();
    const todo = { id: "t1", routine: "r", text: "epic 42", status: "running", createdAt: "" } as TodoItem;
    await runRoutine({ name: "r", enabled: true, cron: "0 6 * * *", todoDriven: true, sinks: {}, steps: [step("a"), step("v", { freshContext: true })] },
      deps(f.delegate, { todos: { claim: async () => undefined, setStatus: async () => {} } }), todo);
    expect(of(f.calls, "v")[0]!.instruction).toContain("Queued task");
    expect(of(f.calls, "v")[0]!.instruction).toContain("epic 42");

    const g = fake();
    const ans = { id: "a1", routine: "r", text: "use staging", status: "running", createdAt: "" } as TodoItem;
    await runRoutine({ name: "r", enabled: true, cron: "0 6 * * *", sinks: {}, steps: [step("v", { freshContext: true }), step("b")] },
      deps(g.delegate, { todos: { claim: async () => undefined, setStatus: async () => {}, claimAnswers: async () => [ans] } }));
    expect(of(g.calls, "v")[0]!.instruction).not.toContain("use staging");
    expect(of(g.calls, "b")[0]!.instruction).toContain("use staging");
  });
});
