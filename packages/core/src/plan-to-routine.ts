// Graduation (#1454): a completed chat plan becomes a Sprout that does the same thing unattended. Pure —
// the host's local create-only handler (#1455/#1456) saves the result; `chatRoutineProblem` keeps
// refusing command steps from ordinary chat drafts.
import { describePlanError, type InteractivePlan } from "./plan-grant.js";
import type { Routine, RoutineStep } from "./routine-store.js";

/** The placeholder a schedule-pending sprout carries until the owner picks a real one. */
export const PENDING_CRON = "0 9 * * 1-5";
export const NOTE_FINALE_STEP_ID = "note-finale";

/** The plan as a Sprout definition:
 * - every delegate and command step pins the plan's project (no scratch fallback);
 * - an ungated command gets an explicit `gate: { onFail: "stop" }` — interactive runs stop on a failing
 *   command, Sprouts would otherwise carry on;
 * - a delegate step on an agent an earlier step already used `continues` that agent's first step (the
 *   live pool keeps one session per agent; the lane resumes its newest session);
 * - a note finale becomes a last `chat` step whose output is the digest (`finalStepDigest`), saved by the
 *   note sink (no `save_note` instruction — the sink writes it);
 * - `checkpoint` is dropped (an unattended Sprout has no one to ask — the Save dialog discloses it);
 * - disabled + `schedulePending` on a placeholder cron: on demand until a schedule is set in the editor.
 * Throws on an invalid plan (the caller graduates only a completed, validated grant). */
export function planToRoutine(plan: InteractivePlan, opts: { name: string; description?: string }): Routine {
  const err = describePlanError(plan);
  if (err) throw new Error(`invalid plan: ${err}`);
  const project = plan.projectPath;
  const firstOn = new Map<string, string>();
  const steps: RoutineStep[] = plan.steps.map((s): RoutineStep => {
    const gate = s.gate ? { gate: s.gate } : {};
    if (s.kind === "command") {
      return {
        kind: "command", id: s.id, command: s.command, project, gate: s.gate ?? { onFail: "stop" },
        ...(s.timeoutMinutes !== undefined ? { timeoutMinutes: s.timeoutMinutes } : {}),
      };
    }
    const continues = s.continues ?? firstOn.get(s.cli);
    if (!firstOn.has(s.cli)) firstOn.set(s.cli, s.id);
    return { kind: "delegate", id: s.id, cli: s.cli, instruction: s.instruction, project, ...gate, ...(continues ? { continues } : {}) };
  });
  if (plan.noteFinale) {
    let id = NOTE_FINALE_STEP_ID;
    for (let n = 2; steps.some((s) => s.id === id); n++) id = `${NOTE_FINALE_STEP_ID}-${n}`;
    steps.push({
      kind: "chat", id,
      instruction: `Write the note "${plan.noteFinale.title.replace(/"/g, "'")}": a concise Markdown summary of what this run found and ` +
        "changed, from the earlier steps' outputs. Reply with the note body only.",
    });
  }
  return {
    name: opts.name,
    ...(opts.description ? { description: opts.description } : {}),
    enabled: false,
    cron: PENDING_CRON,
    schedulePending: true,
    feedBrain: false,
    ...(plan.noteFinale ? { finalStepDigest: true as const } : {}),
    steps,
    sinks: { notify: true, ...(plan.noteFinale ? { note: true } : {}) },
  };
}
