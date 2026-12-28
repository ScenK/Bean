import { describe, expect, test } from "vitest";
import { attemptSessions, attentionOf, executedPath, findRun, sessionSummary, splitSteps, stepAttempt, stepFullOutput, stepLabel, stepText } from "../src/renderer/components/routines/runs.js";
import type { RoutineStep, RunRecord } from "@bean/core";
import { stepFlow } from "@bean/core/routine-graph";

const record = (startedAt: string, finishedAt: string, ok: boolean[]) => ({
  startedAt,
  finishedAt,
  status: ok.every(Boolean) ? ("ok" as const) : ("failed" as const),
  digest: "digest",
  steps: ok.map((o, i) => ({ kind: "chat" as const, ok: o, summary: `step ${i + 1}` })),
});

const nightly = record("2026-09-21T22:04:00Z", "2026-09-22T07:15:00Z", [true, false, true]);

describe("a sprout's runs", () => {
  test("a link finds its run by its id in any sprout, or by its sprout and start; nothing else will do", () => {
    const weekly = { ...record(nightly.startedAt, nightly.finishedAt, [true]), id: "w1" };
    const states = { nightly: { history: [nightly] }, weekly: { history: [weekly] } };
    expect(findRun(states, { runId: "w1" })).toEqual({ routine: "weekly", run: weekly });
    expect(findRun(states, { routine: "nightly", startedAt: nightly.startedAt })).toEqual({ routine: "nightly", run: nightly });
    expect(findRun(states, { runId: "gone" })).toBeUndefined();
    expect(findRun(states, { routine: "nightly", startedAt: "2026-09-21T22:05:00Z" })).toBeUndefined();
  });

  test("only failed steps need you; passing steps collapse into resolved", () => {
    const { needs, resolved } = splitSteps(nightly);
    expect(needs.map((s) => s.index)).toEqual([1]);
    expect(resolved.map((s) => s.index)).toEqual([0, 2]);
  });

  test("a step needs you only if its latest attempt failed in a run that isn't ok", () => {
    const run = (status: "ok" | "failed", steps: RunRecord["steps"]) =>
      ({ status, steps });
    const retried: RunRecord["steps"] = [
      { kind: "chat", id: "lint", round: 1, ok: false, summary: "boom" },
      { kind: "chat", id: "check", round: 1, ok: true, verdict: "FAIL", summary: "" },
      { kind: "chat", id: "lint", round: 2, ok: true, summary: "fine" },
      { kind: "chat", id: "check", round: 2, ok: true, verdict: "PASS", summary: "" },
    ];
    expect(splitSteps(run("ok", retried)).needs).toEqual([]);
    expect(splitSteps(run("ok", retried)).resolved).toHaveLength(4);
    expect(splitSteps(run("failed", retried)).needs).toEqual([]);
    expect(splitSteps(run("failed", retried.slice(0, 2))).needs.map((s) => s.id)).toEqual(["lint"]);
  });

  test("a todo-labelled step names its todo instead of claiming a step number", () => {
    // A todo-driven run records one pass of every step per todo, so array position is not the
    // routine's step number — the runner's `[todo: ...] ` prefix is what disambiguates.
    const { needs } = splitSteps({
      status: "failed",
      steps: [
        { kind: "chat", ok: true, summary: "[todo: ship the docs] wrote the page" },
        { kind: "chat", ok: false, summary: "[todo: rotate the token] no write access" },
      ],
    });
    expect(needs[0]!.todo).toBe("rotate the token");
    expect(needs[0]!.summary).toBe("no write access");
    expect(stepLabel(needs[0]!)).toBe("todo");
  });

  test("a todo prefix truncated by the summary cap is still a todo, never a step number", () => {
    const long = `[todo: ${"x".repeat(400)}`.slice(0, 200); // no closing "]" survives the cap
    const { needs } = splitSteps({
      status: "failed",
      steps: [{ kind: "chat", ok: false, summary: long }],
    });
    expect(needs[0]!.todo).toBe("");
    expect(stepLabel(needs[0]!)).toBe("todo");
  });

  test("an unlabelled step keeps its position-based step number", () => {
    expect(stepLabel(splitSteps(nightly).needs[0]!)).toBe("step 2");
  });
});

describe("gated runs", () => {
  const steps = [
    { kind: "command" as const, id: "test", round: 1, verdict: "FAIL", ok: true, summary: "1 failing" },
    { kind: "delegate" as const, id: "implement", round: 2, cli: "codex" as const, ok: true, summary: "fixed" },
    { kind: "command" as const, id: "test", round: 2, verdict: "FAIL", ok: true, summary: "still failing" },
  ];

  test("executedPath marks an ok-but-FAIL gate as ✗ and tags repeated rounds", () => {
    expect(executedPath({ steps })).toBe("test ✗ → implement r2 ✓ → test r2 ✗");
  });

  test("executedPath marks a route's pick, per run, including a run that ended at the decider", () => {
    const triage = (chose: string) => ({ kind: "chat" as const, id: "triage", round: 1, verdict: chose, chose, ok: true, summary: "" });
    const step = (id: string) => ({ kind: "delegate" as const, id, round: 1, ok: true, summary: "" });
    expect(executedPath({ steps: [triage("bug"), step("fix"), step("report")] })).toBe("triage ✓ ⑂bug → fix ✓ → report ✓");
    expect(executedPath({ steps: [triage("feature"), step("build"), step("report")] })).toBe("triage ✓ ⑂feature → build ✓ → report ✓");
    expect(executedPath({ steps: [triage("spam")] })).toBe("triage ✓ ⑂spam");
    // A free-text VERDICT on a non-route step is not a decision.
    expect(executedPath({ steps: [{ kind: "chat" as const, verdict: "LGTM", ok: true, summary: "" }] })).toBe("chat ✓");
  });

  test("attentionOf names the gate that stopped the run and its verdict; ok runs have none", () => {
    expect(attentionOf({ status: "needs-attention", steps })).toMatchObject({ at: "test r2", verdict: "FAIL", step: { summary: "still failing" } });
    expect(attentionOf({ status: "ok", steps })).toBeUndefined();
    // A later todo pass that succeeded doesn't hide where the gate stopped.
    const passed = { kind: "chat" as const, id: "pr", round: 1, ok: true, summary: "opened" };
    expect(attentionOf({ status: "needs-attention", steps: [...steps, passed] })?.at).toBe("test r2");
  });

  test("a route that matched no label (NO MATCH) is where the run stopped, but no NEEDS YOU card", () => {
    const triage = { kind: "chat" as const, id: "triage", round: 1, verdict: "NO MATCH", ok: true, summary: "hmm" };
    const run = { startedAt: "2026-10-01T10:00:00Z", finishedAt: "2026-10-01T10:05:00Z", status: "needs-attention" as const, digest: "", steps: [triage] };
    expect(attentionOf(run)).toMatchObject({ at: "triage", verdict: "NO MATCH", step: { id: "triage", summary: "hmm" } });
    expect(executedPath(run)).toBe("triage ✗");
    expect(splitSteps(run).needs).toEqual([]);
    // No stopping step at all (e.g. an undeliverable sink) keeps the fallback.
    expect(attentionOf({ ...run, steps: [{ ...triage, verdict: "bug", chose: "bug" }] })).toEqual({ at: "an unknown step" });
  });
});

describe("attempt sessions", () => {
  // 1 chat · 2,4,6 continue one opencode session · 3,5 one claude session.
  const d = (id: string, cli: "opencode" | "claude", continues?: string): RoutineStep =>
    ({ kind: "delegate", id, cli, instruction: "x", ...(continues ? { continues } : {}) });
  const steps: RoutineStep[] = [
    { kind: "chat", id: "a", instruction: "x" }, d("b", "opencode"), d("c", "claude"),
    d("d", "opencode", "b"), d("e", "claude", "c"), d("f", "opencode", "d"),
  ];
  const at = (stepIndex: number, resume?: string, output = "done") =>
    ({ stepIndex, output, ...(resume ? { resume, cli: resume.split(" ")[0] } : {}) });
  const run = [at(0), at(1, "opencode -s A"), at(2, "claude --resume B"), at(3, "opencode -s A"), at(4, "claude --resume B"), at(5, "opencode -s A")];

  test("groups attempts by resume string across steps, numbered by the session's first step", () => {
    expect(attemptSessions(run, steps)).toEqual([
      { last: true },
      { session: 2, last: false, next: 3 }, { session: 3, last: false, next: 4 },
      { session: 2, last: false, next: 5 }, { session: 3, last: true }, { session: 2, last: true },
    ]);
    expect(sessionSummary(run)).toBe("2 agent sessions · ↻2 steps 2→4→6 (opencode) · ↻3 steps 3→5 (claude)");
  });

  test("a gate loop's rounds share their session", () => {
    const loop = [at(1, "claude --resume X"), at(2), at(1, "claude --resume X"), at(2)];
    expect(attemptSessions(loop).map((s) => s.session)).toEqual([2, undefined, 2, undefined]);
    expect(sessionSummary(loop)).toBe("1 agent session · ↻2 steps 2 (claude)");
  });

  test("two todos in one run are separate sessions", () => {
    const two = [at(1, "opencode -s A"), at(3, "opencode -s A"), at(1, "opencode -s C"), at(3, "opencode -s C")];
    expect(attemptSessions(two, steps)).toEqual([
      { session: 2, last: false, next: 1 }, { session: 2, last: true },
      { session: 2, last: false, next: 3 }, { session: 2, last: true },
    ]);
    expect(sessionSummary(two)).toBe("2 agent sessions · ↻2 steps 2→4 (opencode) · ↻2 steps 2→4 (opencode)");
  });

  test("a step that fell back to a new session is marked fresh", () => {
    // Step 2 failed with no session, so step 4 started its own.
    const fallback = [at(1), at(3, "opencode -s D"), at(5, "opencode -s D")];
    expect(attemptSessions(fallback, steps)).toEqual([{ last: true }, { session: 4, last: false, next: 2, fresh: true }, { session: 4, last: true }]);
    // The runner's own note says so even without the definition.
    const noted = [at(3, "opencode -s D", "(No earlier session from b to continue — started fresh.)\nok")];
    expect(attemptSessions(noted)).toEqual([{ last: true, fresh: true }]);
  });

  test("an attempt with no resume is never grouped", () => {
    expect(attemptSessions([at(1), at(3)], steps.map((s) => ({ ...s, continues: undefined }) as RoutineStep))).toEqual([{ last: true }, { last: true }]);
    expect(sessionSummary([at(1), at(3)])).toBeUndefined();
  });

  test("a definition edited after the run doesn't regroup it", () => {
    const edited = steps.map((s) => (s.kind === "delegate" ? { ...s, continues: undefined } : s)) as RoutineStep[];
    const strip = (xs: ReturnType<typeof attemptSessions>) => xs.map(({ fresh: _f, ...rest }) => rest);
    expect(strip(attemptSessions(run, edited))).toEqual(strip(attemptSessions(run, steps)));
    expect(attemptSessions(run, edited).some((s) => s.fresh)).toBe(false);
  });
});

describe("stepFullOutput", () => {
  const run = (summaries: string[]) => ({
    startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:01:00Z", status: "ok" as const, digest: "d",
    steps: summaries.map((summary, i) => ({ kind: "delegate" as const, ok: true, summary, id: `s${i}`, round: 1 })),
  });
  const attempt = (i: number, output: string, over: object = {}) => ({ stepIndex: i, stepId: `s${i}`, round: 1, kind: "delegate" as const, ok: true, output, ...over });

  test("a step cut at the record's 200 characters is flagged, and its attempt gives the whole output", () => {
    const long = `[todo: ship it] ${"x".repeat(300)}`;
    const { resolved } = splitSteps(run([long.slice(0, 200), "short"]));
    expect(resolved.map((s) => s.cut)).toEqual([true, undefined]);
    const attempts = [attempt(0, "x".repeat(300)), attempt(1, "short")];
    expect(stepFullOutput(resolved[0]!, 2, attempts)).toBe("x".repeat(300));
    expect(stepFullOutput(resolved[1]!, 2, attempts)).toBe("short");
    // Retry re-queues the todo id the matched attempt recorded.
    expect(stepAttempt(resolved[0]!, 2, [attempt(0, "x", { todoId: "t1" }), attempt(1, "short")])?.todoId).toBe("t1");
    // stepText: the whole output once loaded, else the cut marked with "…".
    expect(stepText(resolved[0]!, 2, attempts)).toBe("x".repeat(300));
    expect(stepText(resolved[0]!, 2, undefined)).toBe(`${"x".repeat(184)}…`);
    expect(stepText(resolved[1]!, 2, undefined)).toBe("short");
  });

  test("no output when the attempts aren't loaded, don't line up with the steps, or are another step", () => {
    const [step] = splitSteps(run(["a", "b"])).resolved;
    expect(stepFullOutput(step!, 2, undefined)).toBeUndefined();
    expect(stepFullOutput(step!, 2, [attempt(0, "a")])).toBeUndefined(); // a refused todo: a step with no attempt
    expect(stepFullOutput(step!, 2, [attempt(0, "a", { stepId: "other" }), attempt(1, "b")])).toBeUndefined();
    expect(stepFullOutput(step!, 2, [attempt(0, "a", { round: 2 }), attempt(1, "b")])).toBeUndefined();
  });
});
