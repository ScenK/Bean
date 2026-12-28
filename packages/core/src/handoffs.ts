// What a finished run hands off (`Routine.then`) — the pure half of the outbox. The rows live in
// `handoff_events` (coordination-store.ts); the scheduler delivers them.
import { createHash } from "node:crypto";
import { coordinationOf, type HandoffEdge, type HandoffEvent } from "./coordination-types.js";
import type { RoutineRunResult } from "./routine-runner.js";
import type { Routine } from "./routine-store.js";
import { watchSourceKey } from "./watch.js";
import type { MissedHandoff } from "./work-store.js";

/** Handoffs one chain may make in a row. */
export const HANDOFF_MAX_HOPS = 5;
/** Starts, or tasks queued, one edge may make in any 60 minutes. */
export const HANDOFF_MAX_PER_HOUR = 20;
export const HANDOFF_HOLD_MS = 24 * 60 * 60_000;
/** The two cap refusals: `handoffProblems` finds them by these texts. */
export const HOP_CAP_REASON = `a chain stops after ${HANDOFF_MAX_HOPS} handoffs in a row`;
export const RATE_CAP_REASON = `it already fired ${HANDOFF_MAX_PER_HOUR} times within an hour`;

/** A start that only had to wake a queue found it empty: nothing was lost. */
export const NOTHING_QUEUED_REASON = "nothing queued";
export const notHanded = (target: string, reason: string): string => `Couldn't hand this to ${target}: ${reason}`;

export const MIXED_MEMBERS_REASON = "tasks from several people led to it, so it can't be queued as one of them";

/** Which chain a run belongs to, and how many handoffs led to it. */
export interface HandoffLineage { correlationId: string; hopCount: number }

/** What a queued task carries, copied from the edge when its run ends: a later edit can't lose it.
 * `createdBy` = the member whose todo led to it. */
interface HandoffTask { task?: string; dedupeKey?: string; createdBy?: string }

/** A handoff to record with its run. */
export interface NewHandoff extends HandoffLineage, HandoffTask { edgeId: string; target: string; action: HandoffEdge["action"]; definitionHash: string; sourceTodoId?: string;
  /** The tasks that led to it, whose works it carries; absent = the run took none. */
  todoIds?: string[];
  /** Recorded as refused, with this reason. */
  refused?: string;
}
/** A stored one, with what delivering it needs. */
export interface HandoffRow extends HandoffEvent, HandoffTask { correlationId: string; definitionHash: string }

/** The chain with more handoffs behind it: work from several of them counts as the longest. */
export const longestChain = (a: HandoffLineage | undefined, b: HandoffLineage | undefined): HandoffLineage | undefined =>
  !a || (b && b.hopCount > a.hopCount) ? b : a;

/** Changes when the edge, or how its target is started, does: an undelivered handoff is then stale. */
export function handoffHash(edge: HandoffEdge, target: Routine | undefined): string {
  const on = typeof edge.on === "object" ? [edge.on.route, edge.on.stepId] : "ok";
  const trigger = target && (target.watch ? "watch" : target.cron !== undefined ? "cron" : target.triggered ? "triggered" : "none");
  // Only for a check: rows already waiting carry hashes of the others without it.
  const checked = edge.action === "check" ? [target?.watch ? watchSourceKey(target.watch) : null, target ? target.steps.length === 0 : null] : [];
  return createHash("sha256")
    .update(JSON.stringify([edge.target, edge.action, on, edge.includeQuiet === true, target ? [trigger, target.todoDriven === true] : null, ...checked]))
    .digest("hex");
}

/** The edges `result` fires. A stopped, failed or empty run fires none. One that took a member's todo
 * starts and checks nothing, since the target may be a sprout that member can't run; it may queue, and the task
 * stays that member's (`judgeHandoff` refuses it where a member can't queue). */
export function firedEdges(routine: Routine, result: RoutineRunResult): HandoffEdge[] {
  const { record } = result;
  if (record.id === undefined || result.stopped || record.status === "failed" || record.steps.length === 0) return [];
  return coordinationOf(routine).then.filter((e) => {
    if (result.members !== undefined && (e.action === "start" || e.action === "check")) return false;
    if (record.quiet !== undefined && !e.includeQuiet) return false;
    const on = e.on;
    if (on === undefined || on === "ok") return record.status === "ok";
    return matchingRoutes(e, on, result).length > 0;
  });
}

const matchingRoutes = (e: HandoffEdge, on: { route: string; stepId: string }, result: RoutineRunResult): NonNullable<RoutineRunResult["routes"]> =>
  (result.routes ?? []).filter((r) => r.stepId === on.stepId && r.route === on.route && (!r.quiet || e.includeQuiet));

/** The tasks `e` hands on: those that took its route, or that went well and had something new. Undefined = the run took none. */
function tasksOf(e: HandoffEdge, result: RoutineRunResult): string[] | undefined {
  if (!result.tasks) return undefined;
  return [...new Set(typeof e.on === "object" ? matchingRoutes(e, e.on, result).flatMap((r) => r.todoId ?? [])
    : result.tasks.filter((t) => t.ok && (!t.quiet || e.includeQuiet)).map((t) => t.id))];
}

const missedOn = (e: HandoffEdge, result: RoutineRunResult, problem: string): MissedHandoff => {
  const todoIds = tasksOf(e, result);
  return { ...(todoIds ? { todoIds } : {}), problem };
};
/** Edges that fired, but whose handoff couldn't be saved. */
export const lostHandoffs = (edges: readonly HandoffEdge[], result: RoutineRunResult, reason: string): MissedHandoff[] =>
  edges.map((e) => missedOn(e, result, notHanded(e.target, reason)));

/** What a run that didn't end well kept from being handed on: the edges it would have fired otherwise. */
export function keptHandoffs(routine: Routine, result: RoutineRunResult): MissedHandoff[] {
  const fired = new Set(firedEdges(routine, result).map((e) => e.id));
  const { stopped, ...rest } = result;
  const why = stopped ? "the run was stopped" : result.tasks?.some((t) => !t.ok) ? "another task in the same run failed" : "the run needed attention";
  return firedEdges(routine, { ...rest, record: { ...result.record, status: "ok" } }).filter((e) => !fired.has(e.id))
    .map((e) => missedOn(e, result, `Not handed to ${e.target}: ${why}`));
}

/** Whose todos led to `e`: those that took its route, or the whole run's. One member's makes the task theirs,
 * the owner's beside it included; several members' has no one author, so it's refused. */
function authorOf(e: HandoffEdge, result: RoutineRunResult): { createdBy?: string; refused?: string } {
  const members = typeof e.on === "object" ? new Set(matchingRoutes(e, e.on, result).flatMap((r) => r.member ?? [])) : new Set(result.members);
  const [createdBy] = members;
  return members.size > 1 ? { refused: MIXED_MEMBERS_REASON } : createdBy !== undefined ? { createdBy } : {};
}

export function newHandoffs(source: string, edges: readonly HandoffEdge[], result: RoutineRunResult, from: HandoffLineage | undefined, all: readonly Routine[]): NewHandoff[] {
  const [todo, ...more] = result.todoIds ?? [];
  return edges.map((e) => ({
    ...(result.tasks ? { todoIds: tasksOf(e, result)! } : {}),
    edgeId: e.id, target: e.target, action: e.action, definitionHash: handoffHash(e, all.find((r) => r.name === e.target)),
    correlationId: from?.correlationId ?? result.record.id!, hopCount: (from?.hopCount ?? 0) + 1,
    ...(todo !== undefined && more.length === 0 ? { sourceTodoId: todo } : {}),
    ...(e.action === "queue" ? {
      task: e.task.trim(), dedupeKey: e.dedupeKey?.trim() ?? `${source}/${e.id}`,
      ...authorOf(e, result),
    } : {}),
  }));
}
