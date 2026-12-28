// Node-free: what sprouts share and how they chain (epic #1663) — the declared types, the strict
// validator for the hand-editable fields, and the read-model rows the store, UI and brain share.
import type { Routine } from "./routine-store.js";

/** A signal this sprout may set: from its command watch's polls, or from one step. `ttlMinutes`
 * null = until cleared. */
export type SignalWriteDecl =
  | { key: string; values: string[]; ttlMinutes: number | null; on: "poll" }
  | { key: string; values: string[]; ttlMinutes: number | null; on: "step"; stepId: string };

/** `blockIf`: hold while the signal is `is` (missing or expired passes). `needs`: run only while it
 * is (missing or expired blocks). All of a sprout's guards must pass. */
export interface SignalGuard { mode: "blockIf" | "needs"; key: string; is: string }

/** What to start, queue on or check (poll its watch now) when a run ends. `on` absent = "ok"; `includeQuiet` = quiet runs too.
 * `task` is the owner's literal text: never filled in from a run's output. `dedupeKey` = what a repeat
 * merges on while the first is pending; absent = this edge. */
export type HandoffEdge = { id: string; target: string; includeQuiet?: boolean; on?: "ok" | { route: string; stepId: string } }
  & ({ action: "start" } | { action: "check" } | { action: "queue"; task: string; dedupeKey?: string });

/** What a sprout's successful run asks its owner to do with the work. `sendTo` = the sprout that takes
 * the changes when the owner sends it back; `series` = only the newest unread report counts. */
export interface RoutineAsks { for: "accept" | "read" | "close" | "pass"; sendTo?: string; series?: true }

export const ASK_LABELS: Readonly<Record<RoutineAsks["for"], string>> = {
  accept: "Ask me to accept it",
  read: "Give me a report to read",
  pass: "Leave it open for the next sprout",
  close: "Close it, nothing for me to do",
};

/** One signal as stored. All times ISO. While `pinned` the owner's value holds (until `pinExpiresAt`;
 * absent = until unpinned) and automated writes land in `shadow`. */
export interface SignalEntry {
  key: string; value: string; note?: string; setBy: string; runId?: string; updatedAt: string;
  /** Absent = until cleared. */
  expiresAt?: string;
  clearedAt?: string;
  pinned?: true; pinExpiresAt?: string;
  shadow?: { value: string; note?: string; by: string; runId?: string; at: string; expiresAt?: string; cleared?: true };
  version: number;
  /** On a read that knows the saved sprouts: the one that set it is gone. */
  sourceDeleted?: true;
}

/** A write refused because the sprout doesn't declare it — or, with an empty `key`, a command's whole
 * report Bean couldn't read, `value` being the reason. */
export interface SignalRejection {
  id: string; routine: string; stepId?: string; op: "set" | "clear"; key: string; value?: string;
  sourceKind: string; count: number; lastAt: string;
}

/** A group's pause overlay; `resumedAt` = its last resume (schedules restart from there). */
export interface GroupHold { group: string; pausedAt?: string; pausedUntil?: string; resumedAt?: string; reason?: string; version: number }

/** A sprout's last blocked cron slot; without `blockedSince` it's only the consumed-slot cursor. */
export interface HeldCronSlot { routine: string; cron: string; tz: string; slotAt: string; blockedSince?: string }

export interface HandoffEvent {
  id: string; source: string; runId: string; edgeId: string; target: string; action: HandoffEdge["action"]; task?: string;
  hopCount: number; status: "pending" | "starting" | "held" | "delivered" | "deduped" | "refused" | "failed"; reason?: string;
  createdAt: string; settledAt?: string; holdExpiresAt?: string;
}

/** Why one guard doesn't pass. `why` "set" = the signal is there (a blockIf hit, or another value
 * than `needs` wants). `since` = when that began, unknown for a never-set key. */
export interface GuardBlock { guard: SignalGuard; why: "set" | "never-set" | "expired" | "cleared"; value?: string; since?: string }

export type StandingKind =
  | "archived" | "ended" | "fix" | "review" | "off" | "group" | "paused" | "blocked" | "pollError" | "empty" | "scheduled" | "triggered";

/** Where a sprout stands now, one line. `runningCount` is beside it: a running sprout can be blocked. */
export interface SproutStanding {
  kind: StandingKind; text: string; since?: string;
  /** When it lifts by itself, if it does. */
  clearsAt?: string;
  blocked?: GuardBlock[]; heldSlotAt?: string; runningCount: number;
}

/** `error` stops automatic runs and refuses saves; `warning` is only shown. No step number: these
 * never mix with `SproutProblem`, which sorts by step. */
export interface CoordinationProblem { routine: string; severity: "error" | "warning"; text: string }

export const SIGNAL_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SIGNAL_TOKEN_RE = /^[A-Za-z0-9._-]{1,40}$/;
const MAX_VALUES = 20;
export const MAX_TTL_MINUTES = 525_600;
const MAX_ENTRIES = 32;
export const HANDOFF_TASK_MAX = 512;
const DEDUPE_KEY_MAX = 128;
const isLine = (v: unknown, max: number): boolean => typeof v === "string" && v.trim() !== "" && [...v.trim()].length <= max && !/\p{Cc}/u.test(v);
export const GROUP_NAME_MAX = 60;
/** What's wrong with a group's name, or undefined. */
export function groupProblem(v: unknown): string | undefined {
  const g = typeof v === "string" ? v.trim().normalize("NFC") : "";
  return !g || [...g].length > GROUP_NAME_MAX || /\p{Cc}/u.test(g) ? `group must be 1 to ${GROUP_NAME_MAX} characters on one line` : undefined;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const matches = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);
const extra = (o: Obj, allowed: string[]): string | undefined => {
  const k = Object.keys(o).find((x) => !allowed.includes(x) && o[x] !== undefined);
  return k === undefined ? undefined : `has an unknown field ${JSON.stringify(k.slice(0, 40))}`;
};
const KEY_RULE = "needs a signal key: lowercase letters, digits, \".\", \"_\" or \"-\", up to 64";
const TOKEN_RULE = "letters, digits, \".\", \"_\" or \"-\", up to 40";

/** `r`'s coordination fields with only their well-formed entries, and every error in the rest. The
 * fields are hand-editable and load as written, so nothing else may read them raw. Error texts
 * carry no signal key or value: they reach shared channels. */
export function coordinationOf(r: Routine): { writes: SignalWriteDecl[]; requires: SignalGuard[]; then: HandoffEdge[]; errors: string[] } {
  const o = r as unknown as Obj;
  const errors: string[] = [];
  const steps = Array.isArray(o.steps) ? (o.steps as unknown[]).filter(isObj) : [];
  const step = (id: unknown): Obj | undefined => (typeof id === "string" ? steps.find((s) => s.id === id) : undefined);

  if (o.triggered !== undefined) {
    if (o.triggered !== true) errors.push("triggered must be true when set");
    else {
      if (o.cron !== undefined || o.watch !== undefined) errors.push("a sprout that starts after another one can't also have a schedule or a watch");
      if (steps.length === 0) errors.push("a sprout that starts after another one needs at least one step");
      if (o.schedulePending !== undefined) errors.push("a sprout that starts after another one has no schedule to pick");
    }
  }
  const badGroup = o.group === undefined ? undefined : groupProblem(o.group);
  if (badGroup) errors.push(badGroup);

  /** The entries of `field` that `check` finds nothing wrong with. */
  const list = <T>(field: string, check: (e: Obj) => string | undefined): T[] => {
    const v = o[field];
    if (v === undefined) return [];
    if (!Array.isArray(v)) { errors.push(`${field} must be a list`); return []; }
    if (v.length > MAX_ENTRIES) { errors.push(`${field} can have at most ${MAX_ENTRIES} entries`); return []; }
    return v.flatMap((e: unknown, i) => {
      const error = isObj(e) ? check(e) : "is malformed";
      if (error === undefined) return [e as T];
      errors.push(`${field} ${i + 1} ${error}`);
      return [];
    });
  };

  const writes = list<SignalWriteDecl>("writes", (e) => {
    if (!matches(e.key, SIGNAL_KEY_RE)) return KEY_RULE;
    const values = e.values;
    if (!Array.isArray(values) || values.length < 1 || values.length > MAX_VALUES || new Set(values).size !== values.length
      || !values.every((x) => matches(x, SIGNAL_TOKEN_RE))) return `needs 1 to ${MAX_VALUES} different values (${TOKEN_RULE})`;
    if (e.ttlMinutes !== null && !(Number.isInteger(e.ttlMinutes) && (e.ttlMinutes as number) >= 1 && (e.ttlMinutes as number) <= MAX_TTL_MINUTES)) {
      return `needs ttlMinutes: a whole number from 1 to ${MAX_TTL_MINUTES}, or null for until cleared`;
    }
    if (e.on === "poll") {
      return extra(e, ["key", "values", "ttlMinutes", "on"])
        ?? (isObj(o.watch) && o.watch.kind === "command" ? undefined : "is set on poll, but this sprout has no command watch");
    }
    if (e.on !== "step") return 'needs on: "poll" or "step"';
    return extra(e, ["key", "values", "ttlMinutes", "on", "stepId"]) ?? missingStep(e.stepId);
  });
  const requires = list<SignalGuard>("requires", (e) => {
    if (e.mode !== "blockIf" && e.mode !== "needs") return 'needs mode: "blockIf" or "needs"';
    if (!matches(e.key, SIGNAL_KEY_RE)) return KEY_RULE;
    if (!matches(e.is, SIGNAL_TOKEN_RE)) return `needs is: one value (${TOKEN_RULE})`;
    return extra(e, ["mode", "key", "is"]);
  });
  const ids = new Set<string>();
  const then = list<HandoffEdge>("then", (e) => {
    if (!matches(e.id, SIGNAL_TOKEN_RE)) return `needs an id (${TOKEN_RULE})`;
    if (ids.has(e.id)) return "reuses another handoff's id";
    ids.add(e.id);
    if (typeof e.target !== "string" || !e.target.trim()) return "needs a target sprout";
    // Names share a file on a case-insensitive volume.
    if (e.target.toLowerCase() === String(o.name).toLowerCase()) return "can't hand off to its own sprout";
    if (e.includeQuiet !== undefined && typeof e.includeQuiet !== "boolean") return "includeQuiet must be true or false";
    if (e.on !== undefined && e.on !== "ok") {
      if (!isObj(e.on)) return 'needs on: "ok" or a step\'s route';
      const on = e.on;
      const bad = extra(on, ["route", "stepId"]) ?? missingStep(on.stepId);
      if (bad) return bad;
      const route = step(on.stepId)?.route;
      const paths = isObj(route) && Array.isArray(route.paths) ? (route.paths as unknown[]) : [];
      if (typeof on.route !== "string" || !paths.some((p) => isObj(p) && p.when === on.route)) return `needs a route label that step "${String(on.stepId)}" declares`;
    }
    if (e.action === "queue") {
      if (!isLine(e.task, HANDOFF_TASK_MAX)) return `needs a task: 1 to ${HANDOFF_TASK_MAX} characters on one line`;
      if (e.dedupeKey !== undefined && !isLine(e.dedupeKey, DEDUPE_KEY_MAX)) return `needs its dedupe key to be 1 to ${DEDUPE_KEY_MAX} characters on one line`;
      return extra(e, ["id", "target", "includeQuiet", "on", "action", "task", "dedupeKey"]);
    }
    if (e.action !== "start" && e.action !== "check") return 'needs action: "start", "queue" or "check"';
    return extra(e, ["id", "target", "includeQuiet", "on", "action"]);
  });
  return { writes, requires, then, errors };

  function missingStep(id: unknown): string | undefined {
    if (typeof id !== "string") return "needs a stepId";
    return step(id) ? undefined : `names step ${JSON.stringify(id.slice(0, 80))}, which doesn't exist`;
  }
}

/** Everything wrong with `r`'s coordination fields; `[]` = fine. Any entry stops its automatic runs. */
export const describeCoordinationErrors = (r: Routine): string[] => coordinationOf(r).errors;

/** `r.asks` when well-formed, or what's wrong with it. It loads as written, so nothing else may read it
 * raw. A broken one stops no run: it counts as nothing declared. */
export function asksOf(r: Routine): { asks?: RoutineAsks; error?: string } {
  const v: unknown = r.asks;
  if (v === undefined || v === null) return {};
  if (!isObj(v)) return { error: "asks is malformed" };
  const error = typeof v.for !== "string" || !Object.hasOwn(ASK_LABELS, v.for) ? 'needs for: "accept", "read", "close" or "pass"'
    : v.sendTo !== undefined && (typeof v.sendTo !== "string" || !v.sendTo.trim()) ? "needs sendTo to be a sprout's name"
      : v.series !== undefined && v.series !== true ? "needs series to be true when set"
        : v.series && v.for !== "read" ? 'can have series only with for: "read"'
          : extra(v, ["for", "sendTo", "series"]);
  return error ? { error: `asks ${error}` } : { asks: v as unknown as RoutineAsks };
}

/** Every sprout's own errors, plus what only shows across sprouts, as warnings: several writers of
 * one signal, a guard on a signal nobody sets, a handoff loop or one to a missing sprout, and a sprout
 * nothing starts. A task queued on or changes sent to a sprout that takes none, a check of one without a watch,
 * and a broken `asks` are errors, though they stop no run. */
export function coordinationCatalogProblems(routines: readonly Routine[]): CoordinationProblem[] {
  const all = routines.map((r) => ({ r, c: coordinationOf(r) }));
  const targets = targetsOf(all);
  // A check polls a watch; it never starts a `triggered` sprout.
  const started = new Set(all.flatMap(({ c }) => c.then.filter((e) => e.action !== "check").map((e) => e.target)));
  const writers = new Map<string, Set<string>>();
  for (const { r, c } of all) for (const w of c.writes) writers.set(w.key, (writers.get(w.key) ?? new Set()).add(r.name));
  return all.flatMap(({ r, c }) => {
    const warnings: string[] = [];
    for (const key of new Set(c.writes.map((w) => w.key))) {
      const others = [...writers.get(key)!].filter((n) => n !== r.name);
      if (others.length > 0) warnings.push(`${key} is also set by ${others.join(", ")} — the last one wins`);
    }
    for (const key of new Set(c.requires.map((g) => g.key))) if (!writers.has(key)) warnings.push(`no sprout sets ${key}`);
    for (const t of targets.get(r.name)!) if (!targets.has(t)) warnings.push(`hands off to ${t}, which doesn't exist`);
    const loop = loopFrom(r.name, targets);
    if (loop) warnings.push(`hands off in a loop: ${loop.join(" → ")}`);
    const { asks, error: badAsks } = asksOf(r);
    const sendTo = asks?.sendTo === undefined ? undefined : routines.find((x) => x.name === asks.sendTo);
    if (asks?.sendTo !== undefined && !sendTo) warnings.push(`sends changes to ${asks.sendTo}, which doesn't exist`);
    if (r.triggered === true && !started.has(r.name)) warnings.push("nothing starts this yet");
    const wrongTargets = (action: HandoffEdge["action"], wrong: (t: Routine) => boolean): string[] =>
      [...new Set(c.then.filter((e) => e.action === action).map((e) => e.target))].filter((t) => all.some((x) => x.r.name === t && wrong(x.r)));
    const errors = [
      ...wrongTargets("queue", (t) => t.todoDriven !== true).map((t) => `queues tasks on ${t}, which doesn't take tasks`),
      ...wrongTargets("check", (t) => !t.watch).map((t) => `checks ${t}, which has no watch`),
      ...(sendTo && sendTo.todoDriven !== true ? [`sends changes to ${sendTo.name}, which doesn't take tasks`] : []),
      ...(badAsks ? [badAsks] : []),
    ];
    return [
      ...[...c.errors, ...errors].map((text) => ({ routine: r.name, severity: "error" as const, text })),
      ...warnings.map((text) => ({ routine: r.name, severity: "warning" as const, text })),
    ];
  });
}

const targetsOf = (all: readonly { r: Routine; c: { then: HandoffEdge[] } }[]): Map<string, string[]> =>
  new Map(all.map(({ r, c }) => [r.name, [...new Set(c.then.map((e) => e.target))]]));

/** The loop `name` hands off in, as sprout names from it back to it, or undefined. */
export const handoffLoop = (name: string, routines: readonly Routine[]): string[] | undefined =>
  loopFrom(name, targetsOf(routines.map((r) => ({ r, c: coordinationOf(r) }))));

/** The shortest handoff path from `name` back to itself, or undefined. */
function loopFrom(name: string, targets: ReadonlyMap<string, string[]>): string[] | undefined {
  const seen = new Set<string>();
  const queue: string[][] = [[name]];
  for (let path = queue.shift(); path; path = queue.shift()) {
    for (const next of targets.get(path.at(-1)!) ?? []) {
      if (next === name) return [...path, name];
      if (!seen.has(next)) { seen.add(next); queue.push([...path, next]); }
    }
  }
  return undefined;
}
