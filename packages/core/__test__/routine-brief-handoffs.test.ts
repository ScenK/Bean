// packages/core/__test__/routine-brief-handoffs.test.ts — #1396: the Sprout Builder drafts
// read-only / fresh-context steps, command handoffs and the final-step digest.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  briefMessages, briefToRoutine, describeRoutineError, parseBrief, parseBuildResult,
  type BriefContext, type RoutineBrief, type RoutineStep,
} from "../src/index.js";
import { runRoutine } from "../src/routine-runner.js";
import { makeRoutineSteps } from "../src/routine-steps.js";

const ctx = (clis: BriefContext["clis"] = ["claude", "codex"]): BriefContext => ({ tools: [], projects: [], skills: [], clis });
const reply = (over: Record<string, unknown>): string =>
  JSON.stringify({ name: "check-change", trigger: "schedule", cron: "0 8 * * *", sinks: { note: true }, ...over });
const system = (): string => String(briefMessages("x", ctx())[0]!.content);

describe("briefMessages teaches the four capabilities", () => {
  it("names each option, its rule and a generic example", () => {
    const s = system();
    expect(s).toContain('"mode"?: "plan"');
    expect(s).toContain('"freshContext"?: true');
    expect(s).toContain('"finalStepDigest"?: true');
    expect(s).toMatch(/Read-only.*Only claude and codex/);
    expect(s).toMatch(/Fresh context.*never give it "continues"/);
    expect(s).toMatch(/"mode": "plan", "freshContext": true/); // the example sets both
    expect(s).toContain('\\"$BEAN_PRIOR_OUTPUT_FILE\\"'); // quoted, as a path
    expect(s).toMatch(/never run, source, eval or splice/);
    expect(s).toMatch(/finalStepDigest.*doesn't pick where the report goes/);
    expect(s).toMatch(/Keep each existing step's .*"mode" and "freshContext" exactly/);
  });
});

describe("parseBrief: a read-only review in a fresh context", () => {
  it("pins a supported CLI, keeps both flags and drops a resume of an earlier session", () => {
    const brief = parseBrief(reply({
      steps: [
        { kind: "delegate", id: "fix", cli: "claude", instruction: "Fix the bug" },
        { kind: "delegate", id: "review", cli: "opencode", model: "gpt-x", mode: "plan", freshContext: true, continues: "fix", instruction: "Review the diff" },
      ],
    }), ctx(["opencode", "codex"]));
    const review = brief.steps[1]!;
    expect(review).toMatchObject({ kind: "delegate", cli: "codex", mode: "plan", freshContext: true });
    expect(review).not.toHaveProperty("continues");
    expect(review).not.toHaveProperty("model"); // opencode's model doesn't follow it to codex
    expect(brief.missing).toEqual([]);
    expect(describeRoutineError(briefToRoutine(brief))).toBeNull();
  });

  it("each option can be asked for alone", () => {
    const [ro, fresh] = parseBrief(reply({
      steps: [
        { kind: "delegate", mode: "plan", instruction: "Audit, change nothing" },
        { kind: "delegate", freshContext: true, instruction: "Second opinion" },
      ],
    }), ctx()).steps;
    expect(ro).toEqual({ kind: "delegate", cli: "claude", mode: "plan", instruction: "Audit, change nothing" });
    expect(fresh).toEqual({ kind: "delegate", freshContext: true, instruction: "Second opinion" });
  });

  it("an ordinary request keeps today's defaults", () => {
    const brief = parseBrief(reply({ steps: [{ kind: "delegate", instruction: "Fix it" }, { kind: "command", command: "pnpm test" }] }), ctx());
    expect(brief.steps).toEqual([{ kind: "delegate", instruction: "Fix it" }, { kind: "command", command: "pnpm test" }]);
    expect(brief).not.toHaveProperty("finalStepDigest");
  });

  it("read-only with no supported agent stays read-only, asks, and can't be saved", () => {
    const brief = parseBrief(reply({ steps: [{ kind: "delegate", cli: "opencode", mode: "plan", instruction: "Review" }] }), ctx(["opencode"]));
    expect(brief.steps[0]).toEqual({ kind: "delegate", mode: "plan", instruction: "Review" });
    expect(brief.missing).toEqual([{ field: "steps.0.cli", question: expect.stringMatching(/read-only.*Claude Code or Codex/) }]);
    expect(describeRoutineError(briefToRoutine(brief))).toMatch(/read-only.*pinned to claude or codex/);
  });
});

describe("handoff + final report", () => {
  const handoff = (): RoutineBrief => parseBrief(reply({
    steps: [
      { kind: "delegate", id: "verify", mode: "plan", freshContext: true, instruction: "Check each criterion; print the table" },
      { kind: "command", command: 'cat "$BEAN_PRIOR_OUTPUT_FILE"' },
    ],
    finalStepDigest: true,
  }), ctx());

  it("keeps the command handoff verbatim and the digest flag apart from the chat delivery", () => {
    const routine = briefToRoutine(handoff());
    expect(routine.steps[1]).toEqual({ kind: "command", command: 'cat "$BEAN_PRIOR_OUTPUT_FILE"' });
    expect(routine).toMatchObject({ finalStepDigest: true, sinks: { note: true } });
    expect(routine.sinks).not.toHaveProperty("chatopsVerbatim");
    expect(describeRoutineError(routine)).toBeNull();
  });

  it("runs end to end: the previous output is read as data, never as shell code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bean-handoff-"));
    const marker = join(dir, "pwned");
    const { commandStep } = makeRoutineSteps({ dir, path: process.env.PATH ?? "", selectCli: () => ({ cli: "claude" }) });
    const verdict = `| AC | ok |\n$(touch ${marker}) \`touch ${marker}\``;
    const r = await runRoutine(briefToRoutine(handoff()), {
      chat: async () => { throw new Error("no model rewrite"); }, model: "m", tools: [], findSkill: () => undefined,
      delegate: async (req) => { expect(req.mode).toBe("plan"); return verdict; },
      command: (req) => commandStep(req),
    });
    expect(r.digest).toBe(verdict);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("draft → refine → saved definition", () => {
  const draft = (): RoutineBrief => parseBrief(reply({
    steps: [{ kind: "delegate", id: "review", mode: "plan", freshContext: true, instruction: "Review" }, { kind: "command", command: 'publish "$BEAN_PRIOR_OUTPUT_FILE"' }],
    finalStepDigest: true,
  }), ctx());

  it("schedule: the refine prompt carries the restrictions, and a refined reply keeps them", () => {
    const first = draft();
    const msgs = briefMessages("run it at 9 instead", ctx(), first);
    expect(String(msgs[1]!.content)).toContain('"mode":"plan","freshContext":true');
    expect(String(msgs[1]!.content)).toContain('"finalStepDigest":true');
    const refined = parseBrief(reply({ ...first, cron: "0 9 * * *" }), ctx());
    const saved = briefToRoutine(refined);
    expect(saved).toMatchObject({ cron: "0 9 * * *", finalStepDigest: true, steps: [{ cli: "claude", mode: "plan", freshContext: true }, { kind: "command" }] });
    expect(describeRoutineError(saved)).toBeNull();
  });

  const watch = (steps: RoutineStep[]): RoutineBrief => ({
    name: "review-queue", trigger: "watch", source: "PRs", sourceKind: "command", everyMinutes: 5, notifyOnly: false,
    steps, sinks: { note: true }, finalStepDigest: true, missing: [],
  });
  const build = (steps: unknown[]): string =>
    "```json\n" + JSON.stringify({ routine: { watch: { kind: "command", command: "gh pr list" }, steps } }) + "\n```";

  it("command watch: a build that drops a selected restriction gets it back", () => {
    const brief = watch(parseBrief(reply({ steps: [
      { kind: "delegate", id: "review", mode: "plan", freshContext: true, instruction: "Review" },
      { kind: "delegate", freshContext: true, instruction: "Summarise" },
    ] }), ctx()).steps);
    const r = parseBuildResult(build([
      { kind: "delegate", id: "review", cli: "opencode", model: "o-1", instruction: "Review the PR" },
      { kind: "delegate", instruction: "Summarise the review" },
    ]), brief).routine!;
    expect(r.steps).toEqual([
      { kind: "delegate", id: "review", cli: "claude", instruction: "Review the PR", mode: "plan", freshContext: true },
      { kind: "delegate", instruction: "Summarise the review", freshContext: true },
    ]);
    expect(r.finalStepDigest).toBe(true);
  });

  it("command watch: a restriction the build can't place fails visibly instead of saving", () => {
    const brief = watch([{ kind: "delegate", mode: "plan", cli: "claude", instruction: "Review" }]);
    expect(() => parseBuildResult(build([{ kind: "chat", instruction: "a" }, { kind: "delegate", instruction: "b" }]), brief))
      .toThrow(/dropped step 1's read-only setting/);
    expect(() => parseBuildResult(build([{ kind: "chat", instruction: "Review" }]), brief)).toThrow(/dropped step 1/);
    // An ordinary brief keeps the agent's steps untouched.
    const plain = parseBuildResult(build([{ kind: "delegate", cli: "opencode", instruction: "x" }]), watch([{ kind: "delegate", instruction: "x" }]));
    expect(plain.routine!.steps).toEqual([{ kind: "delegate", cli: "opencode", instruction: "x" }]);
  });
});
