import type { AvailableModel, CliName, RoutineStep, StepRoute } from "@bean/core";
import { stepAvailabilityProblem } from "@bean/core/models";
import { stepGroups } from "@bean/core/routine-graph";

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "step";

/** Gives every id-less step a stable id (`<skill slug>-<n>`, or `<kind>-<n>`) unique within the
 * routine; steps that already have one keep it, so ids survive reorder/delete/kind changes.
 * Called only on an edit — an untouched legacy routine saves back byte-for-byte. */
export function withStepIds(steps: RoutineStep[]): RoutineStep[] {
  const used = new Set(steps.flatMap((s) => (s.id ? [s.id] : [])));
  return steps.map((s) => {
    if (s.id) return s;
    const base = slug(s.skill || s.kind);
    let n = 1;
    while (used.has(`${base}-${n}`)) n++;
    used.add(`${base}-${n}`);
    return { ...s, id: `${base}-${n}` };
  });
}

/** Inserts an exact copy of step `i` (every field, `gate`/`next` included) directly below it,
 * with a fresh id. Below keeps every edge's direction, so the copy never raises an edge problem.
 * The copy of a parallel group's member joins that group (`alongside`), so it never splits it —
 * and starts a new session, since two members can't resume one session at once. */
export function duplicateStep(steps: RoutineStep[], i: number): RoutineStep[] {
  const withIds = withStepIds(steps);
  const original = withIds[i];
  if (!original) return withIds;
  const { id: _id, ...copy } = structuredClone(original);
  const member = stepGroups(withIds).some((g) => i >= g.first && i <= g.last);
  const { continues: _continues, ...fresh } = copy;
  const placed = (member ? { ...fresh, alongside: true } : copy) as RoutineStep;
  return withStepIds([...withIds.slice(0, i + 1), placed, ...withIds.slice(i + 1)]);
}

/** After a remove or a reorder, a step keeps `alongside` only while the step above it is still
 * from its own group — so whatever ends up above a group never silently joins it, and a member
 * that becomes its group's first stops pointing up. `before` and `after` carry the same ids. */
function keepGroups(before: RoutineStep[], after: RoutineStep[]): RoutineStep[] {
  const groupOf = new Map<string, number>();
  stepGroups(before).forEach((g, n) => { for (let k = g.first; k <= g.last; k++) groupOf.set(before[k]!.id!, n); });
  return after.map((s, k) => {
    if (s.alongside !== true) return s;
    const group = groupOf.get(s.id!);
    const above = after[k - 1];
    if (group !== undefined && above && groupOf.get(above.id!) === group) return s;
    const { alongside: _alongside, ...rest } = s;
    return rest as RoutineStep;
  });
}

/** Deletes step `i` without reshaping any parallel group around it. */
export function removeStep(steps: RoutineStep[], i: number): RoutineStep[] {
  const withIds = withStepIds(steps);
  return keepGroups(withIds, withIds.filter((_, j) => j !== i));
}

/** Moves step `from` to index `to` without reshaping any parallel group around it. */
export function moveStep(steps: RoutineStep[], from: number, to: number): RoutineStep[] {
  const withIds = withStepIds(steps);
  const next = [...withIds];
  const [moved] = next.splice(from, 1);
  if (!moved) return withIds;
  next.splice(to, 0, moved);
  return keepGroups(withIds, next);
}

/** Turns step `i`'s `alongside` on (it joins the group above, or starts one with the step above)
 * or off. Edges stay as they are: one a group can't carry shows as that step's problem. */
export function setStepAlongside(steps: RoutineStep[], i: number, on: boolean): RoutineStep[] {
  return withStepIds(steps).map((s, j) => {
    if (j !== i) return s;
    const { alongside: _alongside, ...rest } = s;
    return (on ? { ...rest, alongside: true } : rest) as RoutineStep;
  });
}

/** Points step `i`'s success edge at step `target` (by its id), at `"end"`, or clears it
 * (`undefined` = run the following step). Ids are assigned first so the edge has a target. */
export function setStepNext(steps: RoutineStep[], i: number, target: number | "end" | undefined): RoutineStep[] {
  const withIds = withStepIds(steps);
  const next = target === "end" ? "end" : target === undefined ? undefined : withIds[target]?.id;
  return withIds.map((s, j) => {
    if (j !== i) return s;
    const { next: _old, ...rest } = s;
    return (next ? { ...rest, next } : rest) as RoutineStep;
  });
}

/** Points step `i`'s `continues` at step `target` (by its id), or clears it (`undefined` = a new
 * session). Ids are assigned first so the target has one. Validity is the editor's alert's job. */
export function setStepContinues(steps: RoutineStep[], i: number, target: number | undefined): RoutineStep[] {
  const withIds = withStepIds(steps);
  const continues = target === undefined ? undefined : withIds[target]?.id;
  return withIds.map((s, j) => {
    if (j !== i) return s;
    const { continues: _old, ...rest } = s;
    return (continues ? { ...rest, continues } : rest) as RoutineStep;
  });
}

/** The run-report choice (`Routine.finalStepDigest`), shared by the manual editor and the Builder brief. */
export const FINAL_STEP_HINT = {
  digest: "a lone step's output as it is; several steps are summed up",
  final: "per task, the last step or group that ran supplies the report, word for word — the Discord/Teams brief stays its own choice",
} as const;

/** The harness a read-only (`mode: "plan"`) step runs on: its own when that's claude or codex,
 * else claude if enabled, else codex — opencode and agy are refused (safety-plan-delegate-read-only). */
export function readOnlyCli(cli: CliName | undefined, clis: readonly CliName[]): CliName {
  return cli === "claude" || cli === "codex" ? cli : clis.includes("claude") ? "claude" : "codex";
}

/** Step `step` as a `kind` step. `id` and the gate/next/route/alongside edges ride along so a kind
 * change never re-keys or re-wires it; `cli`, `continues`, `mode` and `freshContext` are delegate-only; the text carries
 * over as instruction ⇄ command. Picking the kind it already is changes nothing. */
const lockOf = (step: RoutineStep): { mode?: "plan"; freshContext?: true } => {
  const s = step as { mode?: unknown; freshContext?: unknown };
  return { ...(s.mode === "plan" ? { mode: "plan" as const } : {}), ...(s.freshContext === true ? { freshContext: true as const } : {}) };
};

export function switchStepKind(step: RoutineStep, kind: RoutineStep["kind"]): RoutineStep {
  if (kind === step.kind) return step;
  const edges = { ...(step.gate ? { gate: step.gate } : {}), ...(step.next ? { next: step.next } : {}), ...(step.route ? { route: step.route } : {}), ...(step.alongside ? { alongside: step.alongside } : {}) };
  const text = step.kind === "command" ? step.command : step.instruction;
  return kind === "delegate"
    // A read-only / fresh-context ask on a command or chat step (the builder flags it) moves with it.
    ? { kind: "delegate", id: step.id, ...(step.skill ? { skill: step.skill } : {}), model: step.model, instruction: text, ...edges, ...lockOf(step) }
    : kind === "chat"
      ? { kind: "chat", id: step.id, skill: step.skill || undefined, model: step.model, instruction: text, ...edges }
      : { kind: "command", id: step.id, command: text, ...(step.kind !== "chat" && step.project ? { project: step.project } : {}), ...edges };
}

/** Moves the builder's `steps.<i>…` questions with their step (matched by id) across an
 * insert/remove/reorder. A question is dropped once its step is gone or its step changed
 * (editing a step answers it); non-step fields pass through. */
export function remapStepMissing<M extends { field: string }>(missing: M[], before: RoutineStep[], after: RoutineStep[]): M[] {
  const index = new Map<string, number>();
  after.forEach((s, i) => { if (s.id && !index.has(s.id)) index.set(s.id, i); });
  return missing.flatMap((m) => {
    const match = /^steps\.(\d+)(\..*)?$/.exec(m.field);
    if (!match) return [m];
    const old = before[Number(match[1])];
    const to = old?.id === undefined ? undefined : index.get(old.id);
    if (to === undefined || JSON.stringify(after[to]) !== JSON.stringify(old)) return [];
    return [{ ...m, field: `steps.${to}${match[2] ?? ""}` }];
  });
}

/** Enable-time check: one line per delegate step whose pinned harness/model can't run here, or
 * any step whose skill is switched off (`disabledSkills`), so an unattended 03:00 run isn't the
 * first to find out. */
export function stepProblemsText(
  steps: RoutineStep[], clis: CliName[], models: AvailableModel[], disabledSkills: ReadonlySet<string> = new Set(),
): string {
  return steps.flatMap((s, i) => {
    const problem = (s.kind === "delegate" ? stepAvailabilityProblem(s, clis, models) : undefined)
      ?? (s.skill && disabledSkills.has(s.skill) ? `skill ${s.skill} is switched off` : undefined);
    return problem ? [`step ${i + 1}: ${problem}`] : [];
  }).join("; ");
}

/** Sets step `i`'s route (or clears it), dropping its gate and `next` — a route replaces both.
 * Ids are assigned first so path targets picked by index have an id to point at. */
export function setStepRoute(steps: RoutineStep[], i: number, route: StepRoute | undefined): RoutineStep[] {
  return withStepIds(steps).map((s, j) => {
    if (j !== i) return s;
    const { route: _route, ...rest } = s;
    if (!route) return rest as RoutineStep;
    const { gate: _gate, next: _next, ...plain } = rest;
    return { ...plain, route } as RoutineStep;
  });
}
