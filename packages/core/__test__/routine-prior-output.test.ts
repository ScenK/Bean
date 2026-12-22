// packages/core/__test__/routine-prior-output.test.ts
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { briefToRoutine, parseBrief, type BriefContext } from "../src/routine-brief.js";
import { runRoutine, type CommandStepRequest, type RoutineRunnerDeps } from "../src/routine-runner.js";
import { makeRoutineSteps } from "../src/routine-steps.js";
import { describeRoutineError, type Routine, type RoutineStep } from "../src/routine-store.js";
import type { TodoItem } from "../src/todo-store.js";

const routine = (steps: RoutineStep[], over: Partial<Routine> = {}): Routine =>
  ({ name: "r", enabled: true, cron: "0 6 * * *", steps, sinks: {}, ...over });

const noChat: RoutineRunnerDeps["chat"] = async () => { throw new Error("chat must not be called"); };

const deps = (over: Partial<RoutineRunnerDeps> = {}): RoutineRunnerDeps => ({
  chat: noChat, model: "m", tools: [], findSkill: () => undefined,
  delegate: async () => "delegated",
  ...over,
});

const tmp = (p: string): string => mkdtempSync(join(tmpdir(), p));
const node = JSON.stringify(process.execPath);
/** Prints the handed-over file's mode then its content. */
const READ_PRIOR = `${node} -e 'const fs=require("fs");const f=process.env.BEAN_PRIOR_OUTPUT_FILE;process.stdout.write((fs.statSync(f).mode&0o777).toString(8)+"|"+fs.readFileSync(f,"utf8"))'`;

describe("runSteps → CommandStepRequest.priorOutput", () => {
  it("is absent on the first step and the previous step's raw output after it (no chaining cap)", async () => {
    const seen: CommandStepRequest[] = [];
    const long = "x".repeat(10_000);
    const r = await runRoutine(routine([
      { kind: "command", command: "first" },
      { kind: "delegate", instruction: "go" },
      { kind: "command", command: "after-delegate" },
      { kind: "command", command: "after-command" },
    ], { finalStepDigest: true }), deps({
      delegate: async () => long,
      command: async (req) => { seen.push(req); return { exitCode: 0, output: `out of ${req.command}\n` }; },
    }));
    expect(seen[0]).not.toHaveProperty("priorOutput");
    expect(seen[1]!.priorOutput).toBe(long);
    // A command's raw output, without the runner's `(exit N)` line.
    expect(seen[2]!.priorOutput).toBe("out of after-delegate\n");
    expect(r.record.status).toBe("ok");
  });

  it("is per todo: each todo's first step gets none", async () => {
    const seen: (string | undefined)[] = [];
    const items: TodoItem[] = ["a", "b"].map((t, i) => ({ id: t, routine: "r", text: t, status: "running", createdAt: "", order: i }));
    const q = [...items];
    await runRoutine(routine([{ kind: "command", command: "one" }, { kind: "command", command: "two" }], { todoDriven: true, finalStepDigest: true }), deps({
      command: async (req) => { seen.push(req.priorOutput); return { exitCode: 0, output: `${req.env.BEAN_TODO_ID}:${req.command}` }; },
      todos: { claim: async () => q.shift(), setStatus: async () => {} },
    }));
    expect(seen).toEqual([undefined, "a:one", undefined, "b:one"]);
  });
});

describe("commandStep adapter → BEAN_PRIOR_OUTPUT_FILE", () => {
  const steps = (): ReturnType<typeof makeRoutineSteps> => makeRoutineSteps({ dir: tmp("bean-prior-dir-"), path: process.env.PATH ?? "", selectCli: () => ({ cli: "claude" }) });

  it("no priorOutput = no variable", async () => {
    const res = await steps().commandStep({ command: 'echo "[$BEAN_PRIOR_OUTPUT_FILE]"', env: {} });
    expect(res.output).toBe("[]\n");
  });

  it("writes a 0600 file with the output and removes it after a success or a non-zero exit", async () => {
    const { commandStep } = steps();
    const ok = await commandStep({ command: `${READ_PRIOR}; echo; echo "$BEAN_PRIOR_OUTPUT_FILE"`, env: {}, priorOutput: "verdict.json body" });
    const [read, file] = ok.output.trim().split("\n");
    expect(read).toBe("600|verdict.json body");
    expect(existsSync(file!)).toBe(false);
    const bad = await commandStep({ command: 'echo "$BEAN_PRIOR_OUTPUT_FILE"; exit 4', env: {}, priorOutput: "x" });
    expect(bad.exitCode).toBe(4);
    expect(existsSync(bad.output.trim())).toBe(false);
  });

  it("removes it on a timeout and on a Stop", async () => {
    const { commandStep } = steps();
    const marker = join(tmp("bean-prior-mark-"), "path");
    const cmd = `echo "$BEAN_PRIOR_OUTPUT_FILE" > ${JSON.stringify(marker)}; sleep 30`;
    await expect(commandStep({ command: cmd, env: {}, priorOutput: "x", timeoutMinutes: 0.005 })).rejects.toThrow(/timed out/);
    const timedOut = readFileSync(marker, "utf8").trim();
    expect(timedOut).toMatch(/bean-prior-/);
    expect(existsSync(timedOut)).toBe(false);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 300);
    await expect(commandStep({ command: cmd, env: {}, priorOutput: "y", signal: ctl.signal })).rejects.toThrow();
    const stopped = readFileSync(marker, "utf8").trim();
    expect(stopped).not.toBe(timedOut);
    expect(existsSync(stopped)).toBe(false);
  });

  it("is an absolute path under a relative TMPDIR", async () => {
    const { commandStep } = steps();
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = relative(process.cwd(), tmp("bean-prior-rel-"));
    try {
      const res = await commandStep({ command: 'echo "$BEAN_PRIOR_OUTPUT_FILE"', env: {}, priorOutput: "x" });
      expect(res.output.trim()).toMatch(/^\/.*bean-prior-[0-9a-f-]+$/);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
    }
  });

  it("hands a 30,000-character output to the next command whole", async () => {
    const { commandStep } = steps();
    const r = await runRoutine(routine([
      { kind: "command", command: "head -c 30000 /dev/zero | tr '\\0' a" },
      { kind: "command", command: 'wc -c < "$BEAN_PRIOR_OUTPUT_FILE"' },
    ], { finalStepDigest: true }), deps({ command: (req) => commandStep(req) }));
    expect(Number(r.digest.trim())).toBe(30_000);
  });

  it("an output cut at the command: the next command's file has no marker, a later agent's header says so", async () => {
    const { commandStep } = steps();
    let prior = "";
    const r = await runRoutine(routine([
      { kind: "command", command: "head -c 50000 /dev/zero | tr '\\0' a; echo END" },
      { kind: "command", command: `tr -d a < "$BEAN_PRIOR_OUTPUT_FILE"; wc -c < "$BEAN_PRIOR_OUTPUT_FILE"` },
      { kind: "delegate", instruction: "read" },
    ]), deps({ command: (req) => commandStep(req), delegate: async (req) => { prior = req.priorOutputs; return "ok"; } }));
    expect(r.results[1]!.output).toMatch(/^END\n\s*32000\n\(exit 0\)$/);
    expect(prior).toMatch(/^--- step 1 \(command, ok, last 32,\d{3} of 50,\d{3} chars, start was cut\) ---\na/);
    expect(prior).toContain("--- step 2 (command, ok) ---");
  });
});

describe("Routine.finalStepDigest", () => {
  const cmd = (outputs: Record<string, { exitCode: number; output: string }>): RoutineRunnerDeps["command"] =>
    async (req) => outputs[req.command] ?? { exitCode: 0, output: "" };

  it("multi-step: the final step's cleaned output, verbatim, with no model call", async () => {
    const r = await runRoutine(routine([
      { kind: "delegate", instruction: "verify" },
      { kind: "command", command: "publish" },
    ], { finalStepDigest: true }), deps({
      command: cmd({ publish: { exitCode: 0, output: "| AC | Evidence-ID |\n|---|---|\n| 1 | ev-123 |\n" } }),
    }));
    expect(r.digest).toBe("| AC | Evidence-ID |\n|---|---|\n| 1 | ev-123 |");
    expect(r.record.digest).toBe(r.digest);
  });

  it("needs-attention keeps its line above the final step's output", async () => {
    const r = await runRoutine(routine([
      { kind: "delegate", id: "verify", instruction: "verify" },
      { kind: "command", id: "check", command: "check", gate: { onFail: "stop" } },
    ], { finalStepDigest: true }), deps({ command: cmd({ check: { exitCode: 1, output: "AC 2 missing evidence" } }) }));
    expect(r.record.status).toBe("needs-attention");
    expect(r.digest).toMatch(/^Needs attention: stopped at check — .*\n\nAC 2 missing evidence\n\(exit 1\)$/s);
  });

  it("a drain gets one section per todo", async () => {
    const items: TodoItem[] = ["a", "b"].map((t, i) => ({ id: t, routine: "r", text: t, status: "running", createdAt: "", order: i }));
    const q = [...items];
    const r = await runRoutine(routine([{ kind: "delegate", instruction: "go" }, { kind: "command", command: "report" }], { todoDriven: true, finalStepDigest: true }), deps({
      command: async (req) => ({ exitCode: 0, output: `report ${req.env.BEAN_TODO_ID}` }),
      todos: { claim: async () => q.shift(), setStatus: async () => {} },
    }));
    expect(r.digest).toBe("## Task: a\n\nreport a\n\n## Task: b\n\nreport b");
  });

  it("an empty final output stays empty, and an inner fence survives (no model, no second unfence)", async () => {
    const empty = await runRoutine(routine([{ kind: "delegate", instruction: "evidence" }, { kind: "command", command: "publish" }], { finalStepDigest: true }),
      deps({ command: cmd({}) }));
    expect(empty.digest).toBe("");
    const fenced = await runRoutine(routine([{ kind: "delegate", instruction: "go" }, { kind: "command", command: "publish" }], { finalStepDigest: true }),
      deps({ command: cmd({ publish: { exitCode: 0, output: "```markdown\n```json\n{\"ac\":1}\n```\n```" } }) }));
    expect(fenced.digest).toBe("```json\n{\"ac\":1}\n```");
  });

  it("two todos with the same text each keep their report", async () => {
    const q: TodoItem[] = ["a", "b"].map((id, i) => ({ id, routine: "r", text: "same", status: "running", createdAt: "", order: i }));
    const r = await runRoutine(routine([{ kind: "delegate", instruction: "go" }, { kind: "command", command: "report" }], { todoDriven: true, finalStepDigest: true }), deps({
      command: async (req) => ({ exitCode: 0, output: `report ${req.env.BEAN_TODO_ID}` }),
      todos: { claim: async () => q.shift(), setStatus: async () => {} },
    }));
    expect(r.digest).toBe("## Task: same\n\nreport a\n\n## Task: same\n\nreport b");
  });

  it("absent: multi-step runs still compose the digest", async () => {
    let calls = 0;
    const r = await runRoutine(routine([{ kind: "delegate", instruction: "go" }, { kind: "command", command: "publish" }]), deps({
      chat: async () => { calls++; return { content: "composed", toolCalls: [] }; },
      command: cmd({ publish: { exitCode: 0, output: "table" } }),
    }));
    expect(calls).toBe(1);
    expect(r.digest).toBe("composed");
  });

  it("validates as literal true and survives a brief round trip", () => {
    expect(describeRoutineError(routine([{ kind: "command", command: "x" }], { finalStepDigest: true }))).toBeNull();
    expect(describeRoutineError(routine([{ kind: "command", command: "x" }], { finalStepDigest: false as unknown as true }))).toMatch(/finalStepDigest/);
    const ctx: BriefContext = { tools: [], projects: [], skills: [], clis: [] };
    const brief = parseBrief(JSON.stringify({ name: "x", trigger: "schedule", cron: "0 6 * * *", steps: [{ kind: "command", command: "x" }], finalStepDigest: true }), ctx);
    expect(brief.finalStepDigest).toBe(true);
    expect(briefToRoutine(brief).finalStepDigest).toBe(true);
    expect(parseBrief(JSON.stringify({ name: "x", trigger: "schedule", steps: [], finalStepDigest: "yes" }), ctx)).not.toHaveProperty("finalStepDigest");
  });
});
