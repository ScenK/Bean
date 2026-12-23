// What a finished run hands off (`Routine.then`) — the pure half of the outbox. The rows live in
// `handoff_events` (coordination-store.ts); the scheduler delivers them.
import { createHash } from "node:crypto";
import { coordinationOf, type HandoffEdge, type HandoffEvent } from "./coordination-types.js";
import type { RoutineRunResult } from "./routine-runner.js";
import type { Routine } from "./routine-store.js";

/** Handoffs one chain may make in a row. */
export const HANDOFF_MAX_HOPS = 5;
/** Starts one edge may make in any 60 minutes. */
export const HANDOFF_MAX_PER_HOUR = 20;
export const HANDOFF_HOLD_MS = 24 * 60 * 60_000;
/** The two cap refusals: `handoffProblems` finds them by these texts. */
export const HOP_CAP_REASON = `a chain stops after ${HANDOFF_MAX_HOPS} handoffs in a row`;
export const RATE_CAP_REASON = `it already started ${HANDOFF_MAX_PER_HOUR} times within an hour`;

/** Which chain a run belongs to, and how many handoffs led to it. */
export interface HandoffLineage { correlationId: string; hopCount: number }

/** A handoff to record with its run. */
export interface NewHandoff extends HandoffLineage { edgeId: string; target: string; action: "start"; definitionHash: string; sourceTodoId?: string }
/** A stored one, with what delivering it needs. */
export interface HandoffRow extends HandoffEvent { correlationId: string; definitionHash: string }

/** Changes when the edge, or how its target is started, does: an undelivered handoff is then stale. */
export function handoffHash(edge: HandoffEdge, target: Routine | undefined): string {
  const on = typeof edge.on === "object" ? [edge.on.route, edge.on.stepId] : "ok";
  const trigger = target && (target.watch ? "watch" : target.cron !== undefined ? "cron" : target.triggered ? "triggered" : "none");
  return createHash("sha256")
    .update(JSON.stringify([edge.target, edge.action, on, edge.includeQuiet === true, target ? [trigger, target.todoDriven === true] : null]))
    .digest("hex");
}

/** The edges `result` fires. A stopped, failed or empty run fires none, nor does one that took a
 * member's todo: it would start a sprout that member may not run. */
export function firedEdges(routine: Routine, result: RoutineRunResult): HandoffEdge[] {
  const { record } = result;
  if (record.id === undefined || result.stopped || result.fromMember || record.status === "failed" || record.steps.length === 0) return [];
  return coordinationOf(routine).then.filter((e) => {
    if (record.quiet !== undefined && !e.includeQuiet) return false;
    const on = e.on;
    if (on === undefined || on === "ok") return record.status === "ok";
    return result.routes?.some((r) => r.stepId === on.stepId && r.route === on.route && (!r.quiet || e.includeQuiet)) ?? false;
  });
}

export function newHandoffs(edges: readonly HandoffEdge[], result: RoutineRunResult, from: HandoffLineage | undefined, all: readonly Routine[]): NewHandoff[] {
  const [todo, ...more] = result.todoIds ?? [];
  return edges.flatMap((e) => (e.action !== "start" ? [] : [{
    edgeId: e.id, target: e.target, action: e.action, definitionHash: handoffHash(e, all.find((r) => r.name === e.target)),
    correlationId: from?.correlationId ?? result.record.id!, hopCount: (from?.hopCount ?? 0) + 1,
    ...(todo !== undefined && more.length === 0 ? { sourceTodoId: todo } : {}),
  }]));
}
