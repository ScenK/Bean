// How far a chat plan got (#1793), as saved on the chat's work. It is a record and no authority: it holds no
// instruction, approval or session, and what goes on from it is a new card the user has to start.
// Node-free: the renderer imports it by its own subpath.
import type { InteractivePlan, PlanState } from "./plan-grant.js";
import type { LiveCli } from "./live-session.js";

/** `interrupted` = it was on when the plan was cut off, so it may be partly done. */
export type PlanStepStatus = "pending" | "running" | "waiting" | "passed" | "failed" | "skipped" | "interrupted";

export interface PlanProgress {
  planId: string;
  /** `who` = the step's agent, or `command`. */
  steps: { id: string; who: LiveCli | "command" }[];
  /** One per step, like `rounds`. */
  statuses: PlanStepStatus[];
  rounds: number[];
  /** The step it is at, or was at last (0-based). */
  current: number;
  state: PlanState;
  /** Ended by waiting too long for the user. */
  expired?: true;
}

export const isPlanStateOver = (s: PlanState): boolean => s === "done" || s === "stopped" || s === "failed" || s === "interrupted";

/** Bean stopped under it. A step that only waited for approval never started. */
export function interruptedProgress(p: PlanProgress): PlanProgress {
  const at = p.state === "checkpoint" ? "pending" : "interrupted";
  return { ...p, state: "interrupted", statuses: p.statuses.map((s, i) => (i === p.current && s !== "failed" ? at : s)) };
}

export const interruptedText = (p: PlanProgress): string => `Interrupted at step ${p.current + 1} of ${p.steps.length}. Nothing is running.`;

/** "today 21:14" / "tomorrow 9:14": when a waiting plan ends. It waits at most a day. */
export function planClock(at: number, now = new Date()): string {
  const d = new Date(at);
  return `${d.toDateString() === now.toDateString() ? "today" : "tomorrow"} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** `plan` from step `from` (0-based) on. When a step left depends on an earlier one, the whole plan again, and `why`. */
export function restOfPlan(plan: InteractivePlan, from: number): { plan: InteractivePlan; why?: string } {
  const indexOf = (id: string): number => plan.steps.findIndex((s) => s.id === id);
  for (const [i, s] of plan.steps.entries()) {
    if (i < from) continue;
    const onFail = s.gate?.onFail;
    if (typeof onFail === "object" && indexOf(onFail.goto) < from) return { plan, why: `Step ${i + 1} goes back to step ${indexOf(onFail.goto) + 1} when it fails, so the plan can only run again as a whole.` };
    if (s.kind === "delegate" && s.continues !== undefined && indexOf(s.continues) < from) return { plan, why: `Step ${i + 1} continues step ${indexOf(s.continues) + 1}'s session, so the plan can only run again as a whole.` };
  }
  return { plan: { ...plan, steps: plan.steps.slice(from) } };
}
