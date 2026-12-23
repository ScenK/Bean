// packages/core/src/retry-last.ts
import { createHash } from "node:crypto";
import { coordinationOf } from "./coordination-types.js";
import type { CliName } from "./launcher.js";
import { usesGates, type Routine, type RunRecord, type StepKind } from "./routine-store.js";
import { STEP_OUTPUT_CAP, type StepAttempt } from "./step-attempts.js";

/** A stable fingerprint of a routine's steps and the signals they may write (`RunRecord.stepsHash`): a
 * retry reuses earlier results only while both are exactly the ones that produced them. */
export const stepsHash = (routine: Routine): string => {
  const writes = coordinationOf(routine).writes.filter((w) => w.on === "step");
  return createHash("sha256").update(JSON.stringify(writes.length > 0 ? [routine.steps, writes] : routine.steps)).digest("hex");
};

/** An earlier step's committed result, rebuilt from its saved attempt and the run's record. */
export interface ReusedStep {
  index: number; kind: StepKind; output: string; summary: string;
  stepId?: string; cli?: CliName; verdict?: string; images?: string[];
}

/** What a retry run starts from: the reused steps and the prior run's `startedAt` (`reusedFrom`). */
export interface RetrySeed { from: string; steps: ReusedStep[] }

/** Whether `run` (of `routine`) can be retried from its last step, and the seed to do it with.
 * Only a plain sequence whose last step alone failed, unchanged since, with every earlier step's
 * ok attempt saved: anything else could feed the last step results a full run wouldn't. */
export function retryLastEligible(
  routine: Routine, run: RunRecord, attempts: StepAttempt[],
): { ok: true; seed: RetrySeed } | { ok: false; reason: string } {
  const no = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
  const steps = routine.steps;
  const n = steps.length;
  const last = steps[n - 1];
  if (!last || n < 2) return no("only a sprout with two or more steps can retry its last step");
  if (usesGates(steps)) return no("only a simple sequence can retry its last step — this one has checks, routes, jumps or parallel steps");
  if (routine.todoDriven) return no("a sprout that works through tasks can't retry its last step");
  if (last.continues !== undefined) return no("its last step continues an earlier step's session");
  if (run.stopped) return no("that run was stopped");
  if (!run.id || !run.stepsHash) return no("that run is too old to retry from its last step");
  if (run.stepsHash !== stepsHash(routine)) return no("the sprout's steps changed since that run");
  if (run.status !== "failed" || run.steps.length !== n || run.steps[n - 1]!.ok
    || run.steps.slice(0, -1).some((s) => !s.ok)) return no("only a run whose last step alone failed can retry it");
  const reused: ReusedStep[] = [];
  for (let i = 0; i < n - 1; i++) {
    const a = attempts.find((x) => x.stepIndex === i && x.ok);
    if (!a) return no(`step ${i + 1}'s saved result is gone`);
    // A todo run's step had the task folded in; a plain retry can't give it back.
    if (a.todoId !== undefined) return no("that run worked on a queued task");
    const step = steps[i]!;
    reused.push({
      index: i, kind: step.kind, output: a.output, summary: run.steps[i]!.summary,
      ...(step.id ? { stepId: step.id } : {}), ...(a.cli ? { cli: a.cli as CliName } : {}),
      ...(a.verdict ? { verdict: a.verdict } : {}), ...(a.images?.length ? { images: a.images } : {}),
    });
  }
  // A command step reads the previous step's whole output, and the saved one may have been cut.
  // Exactly 20,000 = cut by the cap before #1571 (attempts saved by older versions).
  const saved = reused[n - 2]!.output.length;
  if (last.kind === "command" && (saved >= STEP_OUTPUT_CAP || saved === 20_000)) {
    return no("the step before it said too much to hand over again");
  }
  return { ok: true, seed: { from: run.startedAt, steps: reused } };
}
