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

  it("drops the digest flag on a notify-only watch — no step to report from (#1397)", () => {
    const routine = briefToRoutine({ ...handoff(), trigger: "watch", notifyOnly: true }, { kind: "feed", url: "https://example.invalid/feed.xml" });
    expect(routine.steps).toEqual([]);
    expect(routine).not.toHaveProperty("finalStepDigest");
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
      { kind: "delegate", id: "sum", freshContext: true, instruction: "Summarise" },
    ] }), ctx()).steps);
    const r = parseBuildResult(build([
      { kind: "delegate", id: "review", cli: "opencode", model: "o-1", instruction: "Review the PR" },
      { kind: "delegate", id: "sum", instruction: "Summarise the review" },
    ]), brief).routine!;
    expect(r.steps).toEqual([
      { kind: "delegate", id: "review", cli: "claude", instruction: "Review the PR", mode: "plan", freshContext: true },
      { kind: "delegate", id: "sum", instruction: "Summarise the review", freshContext: true },
    ]);
    expect(r.finalStepDigest).toBe(true);
  });

  it("command watch: a restriction the build can't place fails visibly instead of saving", () => {
    const brief = watch([{ kind: "delegate", id: "impl", instruction: "Fix" }, { kind: "delegate", id: "review", mode: "plan", cli: "claude", instruction: "Review" }]);
    const lost = /dropped or duplicated step 2's read-only setting — build it again/;
    // id gone (reordered: a position guess would restrict the fixer and free the reviewer), duplicated, or turned into chat
    expect(() => parseBuildResult(build([{ kind: "delegate", instruction: "Review" }, { kind: "delegate", instruction: "Fix" }]), brief)).toThrow(lost);
    expect(() => parseBuildResult(build([{ kind: "delegate", id: "review", instruction: "a" }, { kind: "delegate", id: "review", instruction: "b" }]), brief)).toThrow(lost);
    expect(() => parseBuildResult(build([{ kind: "delegate", id: "impl", instruction: "Fix" }, { kind: "chat", id: "review", instruction: "Review" }]), brief)).toThrow(lost);
    // A restricted brief step without an id can't be matched at all.
    expect(() => parseBuildResult(build([{ kind: "delegate", instruction: "Review" }]), watch([{ kind: "delegate", mode: "plan", cli: "claude", instruction: "Review" }]))).toThrow(/step 1's read-only/);
    // An ordinary brief keeps the agent's steps untouched.
    const plain = parseBuildResult(build([{ kind: "delegate", cli: "opencode", instruction: "x" }]), watch([{ kind: "delegate", instruction: "x" }]));
    expect(plain.routine!.steps).toEqual([{ kind: "delegate", cli: "opencode", instruction: "x" }]);
  });

  it("schedule: a refine reply that drops the restrictions gets them back", () => {
    const first = draft();
    const rename = parseBrief(reply({ name: "renamed", steps: [{ kind: "delegate", id: "review", instruction: "Review" }, { kind: "command", command: 'publish "$BEAN_PRIOR_OUTPUT_FILE"' }] }), ctx(), first);
    const saved = briefToRoutine(rename);
    expect(saved).toMatchObject({ name: "renamed", finalStepDigest: true, steps: [{ id: "review", cli: "claude", mode: "plan", freshContext: true }, { kind: "command" }] });
    expect(describeRoutineError(saved)).toBeNull();
    // An unsupported agent on the kept step is re-pinned, and a now-invalid continues dropped.
    const repinned = parseBrief(reply({ steps: [{ kind: "command", command: "x" }, { kind: "delegate", id: "review", cli: "opencode", continues: "x", instruction: "Review" }] }), ctx(), first);
    expect(repinned.steps[1]).toEqual({ kind: "delegate", id: "review", cli: "claude", instruction: "Review", mode: "plan", freshContext: true });
  });

  it("refine: a restricted step it can't match by id fails visibly instead of saving unrestricted", () => {
    const first = draft();
    const drop = /would drop step 1's read-only and fresh-context setting — turn it off on that step first/;
    // renamed id, ids gone (a guessed position could restrict the wrong step), step removed
    expect(() => parseBrief(reply({ steps: [{ kind: "delegate", id: "check", instruction: "Review" }, { kind: "command", command: "p" }] }), ctx(), first)).toThrow(drop);
    expect(() => parseBrief(reply({ steps: [{ kind: "command", command: "p" }, { kind: "delegate", instruction: "Review" }] }), ctx(), first)).toThrow(drop);
    expect(() => parseBrief(reply({ steps: [{ kind: "command", command: "p" }] }), ctx(), first)).toThrow(drop);
    // a duplicated id is ambiguous, not resolved by keeping the first copy
    expect(() => parseBrief(reply({ steps: [{ kind: "delegate", id: "review", instruction: "a" }, { kind: "delegate", id: "review", instruction: "b" }] }), ctx(), first)).toThrow(drop);
    // A conflicting command step from an earlier draft keeps asking through a refine too.
    const conflict = parseBrief(reply({ steps: [{ kind: "command", id: "c", command: "x", mode: "plan" }] }), ctx());
    expect(() => parseBrief(reply({ steps: [] }), ctx(), conflict)).toThrow(/drop step 1's read-only/);
    const kept = parseBrief(reply({ steps: [{ kind: "command", id: "c", command: "x" }] }), ctx(), conflict);
    expect(kept.missing.map((m) => m.field)).toEqual(["steps.0.kind"]);
    expect(describeRoutineError(briefToRoutine(kept))).toMatch(/only a delegate step can run read-only/);
  });

  it("refine that turns a restricted step into a command asks and can't be saved", () => {
    const changed = parseBrief(reply({ steps: [{ kind: "command", id: "review", command: "review.sh" }, { kind: "command", command: "publish" }] }), ctx(), draft());
    expect(changed.missing).toEqual([{ field: "steps.0.kind", question: expect.stringMatching(/command step, which can't run read-only/) }]);
    expect(describeRoutineError(briefToRoutine(changed))).toMatch(/only a delegate step can run read-only/);
  });

  it("a drafted command or chat step asking for a restriction is refused visibly", () => {
    const brief = parseBrief(reply({ steps: [{ kind: "command", command: "x", mode: "plan" }, { kind: "chat", instruction: "y", freshContext: true }] }), ctx());
    expect(brief.missing.map((m) => m.field)).toEqual(["steps.0.kind", "steps.1.kind"]);
    expect(describeRoutineError(briefToRoutine(brief))).toMatch(/step 1: only a delegate step can run read-only/);
  });

  it("the chat delivery preference is its own option and survives a refine", () => {
    expect(system()).toMatch(/chatopsVerbatim: true only when.*short brief there, even with finalStepDigest/);
    const first = parseBrief(reply({ steps: [{ kind: "chat", instruction: "x" }], sinks: { chatops: [{ transport: "discord", channel: "1" }], chatopsVerbatim: true } }), ctx());
    const refined = parseBrief(reply({ steps: [{ kind: "chat", instruction: "x" }], sinks: { chatops: [{ transport: "discord", channel: "1" }] } }), ctx(), first);
    expect(refined.sinks.chatopsVerbatim).toBe(true);
    expect(refined).not.toHaveProperty("finalStepDigest");
    // An explicit false, or a new destination, is the user's call.
    const off = parseBrief(reply({ steps: [{ kind: "chat", instruction: "x" }], sinks: { chatops: [{ transport: "discord", channel: "1" }], chatopsVerbatim: false } }), ctx(), first);
    expect(off.sinks).not.toHaveProperty("chatopsVerbatim");
    const moved = parseBrief(reply({ steps: [{ kind: "chat", instruction: "x" }], sinks: { chatops: [{ transport: "discord", channel: "2" }] } }), ctx(), first);
    expect(moved.sinks).not.toHaveProperty("chatopsVerbatim");
  });

  it("command watch: refine drops the restriction, the build still saves it", () => {
    const first = watch(parseBrief(reply({ steps: [{ kind: "delegate", id: "review", mode: "plan", instruction: "Review" }] }), ctx()).steps);
    const refined = parseBrief(JSON.stringify({ ...first, everyMinutes: 10, steps: [{ kind: "delegate", id: "review", instruction: "Review" }], finalStepDigest: undefined }), ctx(), first);
    expect(refined).toMatchObject({ trigger: "watch", finalStepDigest: true, steps: [{ mode: "plan", cli: "claude" }] });
    const r = parseBuildResult(build([{ kind: "delegate", id: "review", instruction: "Review the PR" }]), refined).routine!;
    expect(r).toMatchObject({ finalStepDigest: true, steps: [{ id: "review", cli: "claude", mode: "plan" }] });
    expect(describeRoutineError(r)).toBeNull();
  });

  it("command watch: a brief still holding a restricted command step can't be built", () => {
    const brief = watch([{ kind: "command", id: "c", command: "x", mode: "plan" } as unknown as RoutineStep]);
    expect(() => parseBuildResult(build([{ kind: "command", id: "c", command: "x" }]), brief)).toThrow(/step 1 is a command step, which can't be read-only/);
    expect(() => parseBuildResult('```json\n{"routine":{"watch":{"kind":"command","command":"c"}}}\n```', brief)).toThrow(/invalid.*only a delegate step can run read-only/);
  });

  it("command watch: the build can't move a pinned read-only step to the other agent", () => {
    const brief = watch([{ kind: "delegate", id: "review", cli: "codex", model: "gpt-c", mode: "plan", instruction: "Review" }]);
    const r = parseBuildResult(build([{ kind: "delegate", id: "review", cli: "claude", model: "opus", instruction: "Review" }]), brief).routine!;
    expect(r.steps[0]).toEqual({ kind: "delegate", id: "review", cli: "codex", model: "gpt-c", instruction: "Review", mode: "plan" });
  });
});
