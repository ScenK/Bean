// What a finished run hands off (`Routine.then`) — the pure half of the outbox. The rows live in
// `handoff_events` (coordination-store.ts); the scheduler delivers them.
import { createHash } from "node:crypto";
import { coordinationOf, type HandoffEdge, type HandoffEvent } from "./coordination-types.js";
import type { RoutineRunResult } from "./routine-runner.js";
import type { Routine } from "./routine-store.js";

/** Handoffs one chain may make in a row. */
export const HANDOFF_MAX_HOPS = 5;
/** Starts, or tasks queued, one edge may make in any 60 minutes. */
export const HANDOFF_MAX_PER_HOUR = 20;
export const HANDOFF_HOLD_MS = 24 * 60 * 60_000;
/** The two cap refusals: `handoffProblems` finds them by these texts. */
export const HOP_CAP_REASON = `a chain stops after ${HANDOFF_MAX_HOPS} handoffs in a row`;
export const RATE_CAP_REASON = `it already fired ${HANDOFF_MAX_PER_HOUR} times within an hour`;

/** Which chain a run belongs to, and how many handoffs led to it. */
export interface HandoffLineage { correlationId: string; hopCount: number }

/** What a queued task carries, copied from the edge when its run ends: a later edit can't lose it.
 * `createdBy` = the member whose todo led to it. */
interface HandoffTask { task?: string; dedupeKey?: string; createdBy?: string }

/** A handoff to record with its run. */
export interface NewHandoff extends HandoffLineage, HandoffTask { edgeId: string; target: string; action: "start" | "queue"; definitionHash: string; sourceTodoId?: string }
/** A stored one, with what delivering it needs. */
export interface HandoffRow extends HandoffEvent, HandoffTask { correlationId: string; definitionHash: string }

/** The chain with more handoffs behind it: work from several of them counts as the longest. */
export const longestChain = (a: HandoffLineage | undefined, b: HandoffLineage | undefined): HandoffLineage | undefined =>
  !a || (b && b.hopCount > a.hopCount) ? b : a;

/** Changes when the edge, or how its target is started, does: an undelivered handoff is then stale. */
export function handoffHash(edge: HandoffEdge, target: Routine | undefined): string {
  const on = typeof edge.on === "object" ? [edge.on.route, edge.on.stepId] : "ok";
  const trigger = target && (target.watch ? "watch" : target.cron !== undefined ? "cron" : target.triggered ? "triggered" : "none");
  return createHash("sha256")
    .update(JSON.stringify([edge.target, edge.action, on, edge.includeQuiet === true, target ? [trigger, target.todoDriven === true] : null]))
    .digest("hex");
}

/** The edges `result` fires. A stopped, failed or empty run fires none. One that took a member's todo
 * starts nothing, since the target may be a sprout that member can't run; it may queue, and the task
 * stays that member's (`judgeHandoff` refuses it where a member can't queue). */
export function firedEdges(routine: Routine, result: RoutineRunResult): HandoffEdge[] {
  const { record } = result;
  if (record.id === undefined || result.stopped || record.status === "failed" || record.steps.length === 0) return [];
  return coordinationOf(routine).then.filter((e) => {
    if (result.fromMember !== undefined && e.action === "start") return false;
    if (record.quiet !== undefined && !e.includeQuiet) return false;
    const on = e.on;
    if (on === undefined || on === "ok") return record.status === "ok";
    return result.routes?.some((r) => r.stepId === on.stepId && r.route === on.route && (!r.quiet || e.includeQuiet)) ?? false;
  });
}

export function newHandoffs(source: string, edges: readonly HandoffEdge[], result: RoutineRunResult, from: HandoffLineage | undefined, all: readonly Routine[]): NewHandoff[] {
  const [todo, ...more] = result.todoIds ?? [];
  return edges.map((e) => ({
    edgeId: e.id, target: e.target, action: e.action, definitionHash: handoffHash(e, all.find((r) => r.name === e.target)),
    correlationId: from?.correlationId ?? result.record.id!, hopCount: (from?.hopCount ?? 0) + 1,
    ...(todo !== undefined && more.length === 0 ? { sourceTodoId: todo } : {}),
    ...(e.action === "queue" ? {
      task: e.task.trim(), dedupeKey: e.dedupeKey?.trim() ?? `${source}/${e.id}`,
      ...(result.fromMember !== undefined ? { createdBy: result.fromMember } : {}),
    } : {}),
  }));
}
