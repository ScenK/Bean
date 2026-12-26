import type { HandoffEdge, Routine, RoutineStep, SignalEntry, SignalGuard, SignalWriteDecl } from "@bean/core";
import { coordinationOf, handoffLoop } from "@bean/core/coordination-types";
import { nextRun } from "@bean/core/cron";
import { guardsText } from "@bean/core/standing";
import { inWatchWindow, nextWindowStart } from "@bean/core/watch-window";
import type { RoutineStateView } from "@bean/host";
import type { Support } from "../../shared/capabilities.js";
import { datedLabel, hereSuffix, pausedText, wallClock, whenLabel, zoneTail, type ScheduleZone } from "./core-zone.js";
import { agoText, everyMinutes, intervalText, needsReview } from "./watch-status.js";
import { withStepIds } from "./step-ids.js";

// Wording and draft edits for what sprouts share (#1669): signals, guards and handoffs. Pure, so it's
// unit-tested; Coordination.tsx only renders it.

const handingOff = (name: string, routines: readonly Routine[], check: boolean): Routine[] =>
  routines.filter((r) => coordinationOf(r).then.some((e) => e.target === name && (e.action === "check") === check));

/** Which sprouts start `name`, or queue a task on it. */
export const startersOf = (name: string, routines: readonly Routine[]): string[] => handingOff(name, routines, false).map((r) => r.name);

/** Which sprouts make `name` check its watch; that starts nothing by itself. */
export const checkersOf = (name: string, routines: readonly Routine[]): string[] => handingOff(name, routines, true).map((r) => r.name);

/** "Also checked after A, B (off)", for a watch's When. Undefined = nothing checks it. */
export function checkedAfterText(name: string, routines: readonly Routine[]): string | undefined {
  const from = handingOff(name, routines, true);
  return from.length > 0 ? `Also checked after ${from.map((r) => `${r.name}${r.enabled ? "" : " (off)"}`).join(", ")}` : undefined;
}

/** A sprout that starts after another one, when no saved sprout hands off to it. */
export const isOrphan = (r: Routine, routines: readonly Routine[]): boolean => r.triggered === true && startersOf(r.name, routines).length === 0;

export const NOTHING_STARTS = "Nothing starts this yet";

/** The rail row's extra line: only a hold, a paused group or a sprout nothing starts has one. */
export function standingLine(r: Routine, state: RoutineStateView | undefined, orphan: boolean, zone: ScheduleZone): string | undefined {
  const s = state?.standing;
  if (s?.blocked?.length) {
    const cause = guardsText(s.blocked);
    if ((state?.runningCount ?? 0) > 0) return `Running · then blocked by ${cause}`;
    return `${s.heldSlotAt ? `${wallClock(new Date(s.heldSlotAt), zone.timeZone).hhmm} run waiting` : "Blocked"} · ${cause}`;
  }
  if (s?.kind === "group") return (state?.runningCount ?? 0) > 0 ? `Running · then ${s.text}` : s.text;
  return orphan && !state?.ended ? NOTHING_STARTS : undefined;
}

/** Who set a signal, how long ago, and when it runs out. */
export function signalSourceText(s: SignalEntry | undefined, now: Date, zone: ScheduleZone): string {
  if (!s) return "never set";
  const by = s.setBy === "owner" ? "you" : `${s.setBy}${s.sourceDeleted ? " (deleted)" : ""}`;
  const end = s.pinned ? s.pinExpiresAt : s.expiresAt;
  const lapsed = end !== undefined && Date.parse(end) <= now.getTime();
  const expiry = s.clearedAt ? `cleared ${agoText(s.clearedAt, now)}`
    : end === undefined ? (s.pinned ? "until you unpin it" : "until cleared")
    : lapsed ? `expired ${agoText(end, now)}` : `expires ${whenLabel(new Date(end), now, zone.timeZone)}`;
  return `${s.pinned ? "pinned" : "set"} by ${by} ${agoText(s.updatedAt, now)} · ${expiry}`;
}

const list = (parts: string[], word: string): string => parts.join(` ${word} `);

/** "Holds while A = low or B = red. Also needs C = green." — "" without guards. */
export function guardsSentence(guards: readonly SignalGuard[]): string {
  const of = (mode: SignalGuard["mode"]): string[] => guards.filter((g) => g.mode === mode).map((g) => `${g.key} = ${g.is}`);
  const holds = of("blockIf");
  const needs = of("needs");
  return [
    ...(holds.length > 0 ? [`Holds while ${list(holds, "or")}.`] : []),
    ...(needs.length > 0 ? [`${holds.length > 0 ? "Also needs" : "Only runs when"} ${list(needs, "and")}.`] : []),
  ].join(" ");
}

export const stepLabel = (steps: readonly RoutineStep[], i: number): string =>
  `step ${i + 1}${steps[i]?.skill ? ` · ${steps[i]!.skill}` : ""}`;

const FIELD: Record<string, string> = { writes: "signal", requires: "condition", then: "handoff" };

/** A coordination error in the panel's words: rows by what the panel calls them, steps by label, never a raw id. */
export function plainProblem(text: string, steps: readonly RoutineStep[]): string {
  // A core from before `check` words its refusal like this; the current one names all three.
  if (text.includes('needs action: "start" or "queue"')) return "This core can't check other sprouts yet. Update it in About.";
  return text
    .replace(/names step "(?:[^"\\]|\\.)*", which doesn't exist/, "uses a step that's gone — pick another")
    .replace(/step "([^"]*)" declares/, (_m, id: string) => `${stepLabel(steps, steps.findIndex((s) => s.id === id))} declares`)
    .replace("needs a stepId", "needs a step")
    .replace(/needs ttlMinutes: (.*), or null for until cleared/, "needs an expiry in minutes: $1")
    .replace(/^(writes|requires|then) (?=\d+ )/, (_m, f: string) => `${FIELD[f]} `);
}

/** What's wrong with row `i` of `field`, without the row's own name. */
export function rowProblem(r: Routine, field: "writes" | "requires" | "then", i: number): string | undefined {
  const prefix = `${field} ${i + 1} `;
  const e = coordinationOf(r).errors.find((x) => x.startsWith(prefix));
  return e === undefined ? undefined : plainProblem(e.slice(prefix.length), r.steps);
}

/** A hand-editable list field as rows: `undefined` = an entry too broken to edit. */
export const rowsOf = <T>(v: unknown): (Partial<T> | undefined)[] =>
  Array.isArray(v) ? v.map((e) => (typeof e === "object" && e !== null && !Array.isArray(e) ? e as Partial<T> : undefined)) : [];

/** `r` with row `i` of a coordination list replaced (`undefined` = removed). An emptied list goes away. */
export function setRow<F extends "writes" | "requires" | "then">(r: Routine, field: F, i: number, row: unknown): Routine {
  const now = Array.isArray(r[field]) ? [...(r[field] as unknown[])] : [];
  if (row === undefined) now.splice(i, 1);
  else now[i] = row;
  return { ...r, [field]: now.length > 0 ? now : undefined };
}
export const addRow = (r: Routine, field: "writes" | "requires" | "then", row: SignalGuard | HandoffEdge | SignalWriteDecl): Routine =>
  setRow(r, field, Array.isArray(r[field]) ? r[field]!.length : 0, row);

/** A new handoff to `target`, with an id no other one here has. */
export function newEdge(r: Routine, target: string, action: HandoffEdge["action"] = "start"): HandoffEdge {
  const used = new Set(rowsOf<HandoffEdge>(r.then).map((e) => e?.id));
  let n = 1;
  while (used.has(`then-${n}`)) n++;
  const base = { id: `then-${n}`, target };
  return action === "queue" ? { ...base, action, task: "" } : { ...base, action };
}

/** The declared values of `key`, over every sprout. Empty = nothing sets it. */
export const valuesOf = (key: string, routines: readonly Routine[]): string[] =>
  [...new Set(routines.flatMap((r) => coordinationOf(r).writes.filter((w) => w.key === key).flatMap((w) => w.values)))];
export const declaredKeys = (routines: readonly Routine[]): string[] =>
  [...new Set(routines.flatMap((r) => coordinationOf(r).writes.map((w) => w.key)))].sort();
/** The other sprouts that set `key`. */
export const otherWriters = (name: string, key: string, routines: readonly Routine[]): string[] =>
  routines.filter((r) => r.name !== name && coordinationOf(r).writes.some((w) => w.key === key)).map((r) => r.name);

/** The saved sprouts with the open draft in its place. */
export const withDraft = (routines: readonly Routine[], draft: Routine, selected: string | undefined): Routine[] =>
  [...routines.filter((r) => r.name !== (selected ?? draft.name)), draft];

export const DEFAULT_TTL = 1440;

/** A poll-set signal that runs out before the next check can refresh it. */
export const shortTtlNote = (r: Routine, w: Partial<SignalWriteDecl>): string | undefined =>
  w.on === "poll" && r.watch && typeof w.ttlMinutes === "number" && w.ttlMinutes > 0 && w.ttlMinutes <= everyMinutes(r)
    ? `Runs out before the next check (every ${intervalText(everyMinutes(r))}).` : undefined;

/** A refused write offered as a declared one: into the row that already sets that signal from there, else a new one. */
export function prefillWrite(r: Routine, w: { key: string; value: string; sourceKind: "poll" | "step"; stepId?: string }): { draft: Routine; row: number } {
  const rows = rowsOf<SignalWriteDecl & { stepId?: string }>(r.writes);
  const at = rows.findIndex((x) => x?.key === w.key && x.on === w.sourceKind && (w.sourceKind === "poll" || x.stepId === w.stepId));
  if (at >= 0) {
    const values = Array.isArray(rows[at]!.values) ? rows[at]!.values! : [];
    return { draft: values.includes(w.value) ? r : setRow(r, "writes", at, { ...rows[at], values: [...values, w.value] }), row: at };
  }
  const base = { key: w.key, values: [w.value], ttlMinutes: DEFAULT_TTL };
  return { draft: addRow(r, "writes", w.sourceKind === "poll" ? { ...base, on: "poll" } : { ...base, on: "step", stepId: w.stepId ?? "" }), row: rows.length };
}

/** `r` with write row `i` bound to step `step`, which gets an id if it has none. */
export function bindWrite(r: Routine, i: number, step: number | "poll"): Routine {
  const { key = "", values = [], ttlMinutes = DEFAULT_TTL } = rowsOf<SignalWriteDecl>(r.writes)[i] ?? {};
  if (step === "poll") return setRow(r, "writes", i, { key, values, ttlMinutes, on: "poll" });
  const steps = withStepIds(r.steps);
  return setRow({ ...r, steps }, "writes", i, { key, values, ttlMinutes, on: "step", stepId: steps[step]?.id ?? "" });
}

export interface HandoffPreview {
  text: string; bad?: true;
  /** Not wrong, but worth saying outside the editor too. */
  warn?: true;
  /** What a click can do about the target: turn it on, make it start after others, open it, or check its watch instead. */
  fix?: "on" | "switch" | "open" | "check";
}

/** What a handoff to `target` would do now, in the scheduler's order (`judgeHandoff`). */
export function handoffPreview(target: string, routines: readonly Routine[], states: Record<string, RoutineStateView>, handoffCheck: Support = "unknown"): HandoffPreview {
  const t = routines.find((r) => r.name === target);
  const s = states[target];
  const bad = (text: string): HandoffPreview => ({ text, bad: true });
  if (!t) return bad("That sprout doesn't exist, so nothing starts.");
  const check = t.watch && handoffCheck === "yes" ? { fix: "check" as const } : {};
  if (s?.ended) return bad(`${s.ended.text} — it won't start.`);
  if (t.needsOwnerApproval) return bad("Needs your approval first — open it to review.");
  if (t.steps.length === 0) return { ...bad("It only notifies — there are no steps to start."), ...check };
  if (needsReview(t, s)) return { ...bad("Needs review first — open it to turn it on."), fix: "open" };
  if (coordinationOf(t).errors.length > 0) return bad("Needs fixing — it won't start.");
  // Switching a watch would delete it.
  if (!t.enabled) return { text: "Off — won't start from other sprouts", bad: true, fix: t.watch ? "open" : t.triggered ? "on" : "switch" };
  if (t.todoDriven && s?.queue?.pending === 0) return { text: "Nothing is queued on it now, so there'd be nothing to run.", ...check };
  if (s?.pausedUntil) return { text: "Paused now — the start waits up to 24 hours." };
  if (s?.standing?.kind === "group") return { text: "Its group is paused — the start waits up to 24 hours." };
  if (s?.standing?.blocked?.length) return { text: `On hold now (${guardsText(s.standing.blocked)}) — the start waits up to 24 hours.` };
  if ((s?.runningCount ?? 0) >= (t.maxParallel ?? 1)) return { text: "Running now — the start waits for it, up to 24 hours." };
  return { text: "Starts right after this one." };
}

const HOLD_MS = 24 * 60 * 60_000; // mirrors the outbox's hold limit

/** What a check of `target`'s watch would do now, in the scheduler's order (`judgeCheck`). */
export function checkPreview(target: string, routines: readonly Routine[], states: Record<string, RoutineStateView>, now: Date, zone: ScheduleZone): HandoffPreview {
  const t = routines.find((r) => r.name === target);
  const s = states[target];
  const open = (text: string): HandoffPreview => ({ text, bad: true, fix: "open" });
  if (!t) return { text: "That sprout doesn't exist, so nothing is checked.", bad: true };
  if (s?.ended) return open(`${s.ended.archived ? "Archived" : "Ended"} · ${s.ended.text.replace(/^Paused — /, "")} — it won't be checked.`);
  if (t.needsOwnerApproval) return open("Needs your approval first.");
  if (needsReview(t, s)) return open("Needs review first.");
  if (coordinationOf(t).errors.length > 0) return open("Needs fixing — it won't be checked.");
  if (!t.enabled) return open("Off — it won't be checked.");
  if (!t.watch) return open("It has no watch, so there's nothing to check.");
  const standing = s?.standing;
  if (standing?.kind === "group") {
    if (!standing.clearsAt) return { text: "Its group is paused — the check waits up to 24 hours." };
    const until = new Date(standing.clearsAt);
    const left = until.getTime() - now.getTime();
    if (left > HOLD_MS) {
      const day = until.toLocaleDateString("en-US", { timeZone: zone.timeZone, weekday: "short", month: "short", day: "numeric" });
      return { text: `Its group is paused until ${day}${zoneTail(zone)} — too long to wait, so this check is dropped.`, bad: true };
    }
    if (left > 0) return { text: `Its group is paused — waits until ${whenLabel(until, now, zone.timeZone)}${zoneTail(zone)}${hereSuffix(until, zone)}.` };
  }
  if (!inWatchWindow(t.watch.window, now, zone.timeZone)) {
    const at = nextWindowStart(t.watch.window, now, zone.timeZone);
    return { text: `Waits until ${whenLabel(at, now, zone.timeZone)}${zoneTail(zone)}${hereSuffix(at, zone)}, when its watch hours start.` };
  }
  const hold = standing?.blocked?.length ? guardsText(standing.blocked) : undefined;
  if (hold && t.steps.length === 0) return { text: `On hold now (${hold}) — the check waits up to 24 hours.` };
  if (s?.seeded === false) return { text: "Its first check only notes what's already there — nothing counts as new.", warn: true };
  if (s?.pollError) return { text: "Its last check failed — this one may too.", fix: "open" };
  if (hold) return { text: `Checks right away; new items wait until it's off hold (${hold}).` };
  return { text: `Checks ${target} right after this one.` };
}

/** What a task queued on `target` would do: refused, or when it runs (`todoRunHint` for the core's clock). */
export function queuePreview(target: string, routines: readonly Routine[], states: Record<string, RoutineStateView>, now: Date, zone: ScheduleZone): HandoffPreview {
  const t = routines.find((r) => r.name === target);
  const s = states[target];
  const bad = (text: string): HandoffPreview => ({ text, bad: true });
  if (!t) return bad("That sprout doesn't exist, so nothing is queued.");
  if (s?.ended) return bad(`${s.ended.text} — it takes no more tasks.`);
  if (t.needsOwnerApproval) return bad("Needs your approval first — open it to review.");
  if (!t.todoDriven) return bad("It doesn't take tasks — nothing is queued.");
  if (needsReview(t, s)) return bad("Needs review first — open it to turn it on.");
  if (coordinationOf(t).errors.length > 0) return bad("Needs fixing — it won't take tasks.");
  // A watch is turned on from its own page: that checks the source first.
  if (!t.enabled) return { text: "Off — won't take tasks from other sprouts", bad: true, ...(t.watch ? {} : { fix: "on" as const }) };
  const queues = `Queues in ${target} — `;
  const hold = s?.standing?.kind === "group" ? "once its group is resumed"
    : s?.standing?.blocked?.length ? `once it's off hold (${guardsText(s.standing.blocked)})` : undefined;
  // A scheduled run already waiting on the hold takes the task; otherwise a schedule's next slot does.
  if (t.cron === undefined || s?.standing?.heldSlotAt) return { text: `${queues}runs ${hold ?? "when queued"}.` };
  if (s?.pausedUntil) return { text: `${queues}${pausedText(s.pausedUntil, now, zone).replace(/^./, (c) => c.toLowerCase())}.` };
  try {
    // As the scheduler does: a timed group pause's slots are skipped, one right at its end runs (`nextRun` is strictly after its base).
    const resumes = s?.standing?.kind === "group" && s.standing.clearsAt ? Date.parse(s.standing.clearsAt) - 1 : 0;
    const next = nextRun(t.cron, new Date(Math.max(now.getTime(), resumes)), zone.timeZone);
    return { text: `${queues}next runs ${datedLabel(next, now, zone.timeZone)}${zoneTail(zone)}${hereSuffix(next, zone)}${hold ? `, ${hold}` : ""}.` };
  } catch {
    return bad("Its schedule never comes up, so the task would wait.");
  }
}

/** When a todo-driven source hands off, and what it never does. Empty until a handoff is filled in. */
export function handoffSourceNotes(draft: Routine): string[] {
  if (draft.steps.length === 0) return rowsOf<HandoffEdge>(draft.then).length > 0 ? ["It has no steps, so it never hands off."] : [];
  const { then } = coordinationOf(draft);
  if (!draft.todoDriven || then.length === 0) return [];
  const routes = [...new Set(then.flatMap((e) => (typeof e.on === "object" ? [e.on.route] : [])))];
  const chose = `if any task chose ${list(routes, "or")} and none failed`;
  const drain = (draft.maxParallel ?? 1) > 1 ? "Hands off after each task that goes ok."
    : routes.length === 0 ? "Hands off once, after its whole queue, if every task went ok."
    : then.every((e) => typeof e.on === "object") ? `Hands off once, after its whole queue, ${chose}.`
    : `Hands off once, after its whole queue: if every task went ok, or for a choice, ${chose}.`;
  // Only a chat-only sprout takes other people's tasks (core's `memberTodoEligible`).
  return [drain, ...(draft.steps.every((s) => s.kind === "chat") ? ["Tasks other people queue don't start or check anything."] : [])];
}

/** The loop `name` hands off in and what stops it: a poll starts a new chain, so a check in it never reaches the hop cap. */
export function loopNote(name: string, routines: readonly Routine[]): string | undefined {
  const loop = handoffLoop(name, routines);
  if (!loop) return undefined;
  const checks = loop.slice(1).some((to, i) => checkersOf(to, routines).includes(loop[i]!));
  return `This hands off in a loop: ${loop.join(" → ")}. ${checks ? "It stops when a check finds nothing new, or after 20 checks in an hour." : "A chain stops after a few handoffs."}`;
}

/** An off target turned on so that only other sprouts start it. */
export function asTriggered(r: Routine): Routine {
  const { cron: _cron, watch: _watch, schedulePending: _pending, ...rest } = r;
  return { ...rest, triggered: true, enabled: true };
}

/** The delete confirmation's extra lines: who hands off to it, and who waits on what it sets. */
export function dependentsText(name: string, routines: readonly Routine[]): string {
  const others = routines.filter((r) => r.name !== name);
  const self = routines.find((r) => r.name === name);
  const keys = new Set(self ? coordinationOf(self).writes.map((w) => w.key) : []);
  const from = startersOf(name, others);
  const checkers = checkersOf(name, others);
  const readers = others.flatMap((r) => {
    const used = [...new Set(coordinationOf(r).requires.filter((g) => keys.has(g.key)).map((g) => g.key))];
    return used.length > 0 ? [`${r.name} (${used.join(", ")})`] : [];
  });
  return [
    ...(from.length > 0 ? [`Started by: ${from.join(", ")}. Those handoffs will do nothing.`] : []),
    ...(checkers.length > 0 ? [`Checked after: ${checkers.join(", ")}. Those handoffs will do nothing.`] : []),
    ...(readers.length > 0 ? [`Waiting on signals it sets: ${readers.join(", ")}.`] : []),
  ].map((l) => `\n\n${l}`).join("");
}

/** A sprout's coordination errors, for its Needs fixing row. */
export const rowFixes = (r: Routine, state: RoutineStateView | undefined): string[] =>
  [...new Set([...(state?.sinkProblems ?? []), ...(state?.coordinationProblems ?? []).filter((p) => p.severity === "error").map((p) => p.text)])]
    .map((p) => plainProblem(p, r.steps));
