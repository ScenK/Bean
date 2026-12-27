// Sprout trigger bridge (#637): a bot the desktop app spawned has no scheduler (the app owns it),
// so its sprout-run card asks the app over the bot's Node IPC slot. Beside desk.ts and in the same
// shape: a request/answer pair, each side's parser rebuilding the message from known fields.
// Bot → app carries a sprout name, the action frozen on the card, the asking conversation's id and
// the tapper's id — never message text. A todo card's Run now (#923) carries the job id of the
// todo + dispatch the bot queued, never the task text. `force` (#1673) carries the owner's "run anyway". `extend` (#1236) carries a validated YYYY-MM-DD
// end date; `pause` (#1565) a validated resume day, `skip` or `resume`; `replace` (#1664) a confirmed
// sprout definition and the one it replaces; `once` (#1762) a run's set time and the pending one it replaces. App → bot carries a status, a fixed
// refusal code, a check's count, an extension's dates, or a pause's times.
import { randomUUID } from "node:crypto";
import type { Routine } from "../routine-store.js";
import type { TriggerResult, WatchCheckResult } from "../routine-scheduler.js";
import { planSproutRun, type SproutOrigin, type SproutTrigger } from "../sprout-trigger.js";
import { getDispatch } from "../dispatch-store.js";
import { listGroupHolds, listSignals } from "../coordination-store.js";
import { runHold, type RunHold } from "../standing.js";
import { listTodos } from "../todo-store.js";
import { isWatchSeeded } from "../watch-store.js";
import { watchSourceKey } from "../watch.js";
import { isoInstant, untilTime } from "../routine-store.js";
import {
  SPROUT_EXTEND_REFUSALS, SPROUT_PAUSE_REFUSALS, type SproutExtendRefusal, type SproutExtendResult, type SproutPauseRefusal,
  type SproutPauseRequest, type SproutPauseResult, type SproutRunOnceResult,
} from "../sprout-switch.js";

/** What a bot's card tap gets back: TriggerResult minus the run's `done` (which stays with the
 * scheduler host — it posts the finish reply itself). */
export type SproutTriggerAnswer = { status: "started" } | Exclude<TriggerResult, { status: "started" }>;
/** A bot's sprout action: run/check a sprout, or `todo` = Run now for the todo queued as `job`. */
export type SproutAction = "run" | "check" | "todo";
/** On the wire also `extend` (#1236): a later end date for the owner's DM — its own client, `parentSproutExtend`. */
type BridgeAction = SproutAction | "extend" | "pause" | "replace" | "once";

/** Why the app refused a bridged trigger. A fixed set: the bot words each itself. */
export const ROUTINE_TRIGGER_REFUSALS = ["missing", "changed", "off", "review", "empty", "busy", "unavailable", "standby", "invalid", "failed", "watch", "triggered", "ended", "unscheduled", "unpaused", "blocked", "unsupported"] as const;
export type RoutineTriggerRefusal = (typeof ROUTINE_TRIGGER_REFUSALS)[number];

export type RoutineTrigger = {
  type: "routine-trigger"; requestId: string; name: string; action: BridgeAction; origin: SproutOrigin;
  /** `todo` only: the dispatch id `queueTodoDispatch` returned. */
  job?: string;
  /** `extend` only: the new end, YYYY-MM-DD. */
  until?: string;
  /** `pause` only (#1565): the resume day (YYYY-MM-DD), `skip` (the next slot) or `resume`. */
  pause?: string;
  /** `replace` only (#1664): the confirmed definition, and the saved one its card was built on (absent =
   * none), both JSON. */
  draft?: string;
  prior?: string;
  /** `once` only (#1762): the run's time, and the pending one its card said it replaces. */
  at?: string;
  replaces?: string;
  /** `run` / `check` / `todo` only (#1673): the owner confirmed running it once past what holds it. */
  force?: true;
};
export type RoutineTriggerAnswer =
  | { status: "started" }
  | { status: "next" }
  | { status: "refused"; reason: RoutineTriggerRefusal }
  | { status: "checked"; newItems: number; error?: string }
  | { status: "extended"; name: string; until: string; prior?: string }
  | { status: "paused"; name: string; until: string; skipped?: string }
  | { status: "resumed"; name: string }
  | { status: "replaced" }
  | { status: "scheduled"; name: string; at: string };
export type RoutineTriggerResult = { type: "routine-trigger-result"; requestId: string } & RoutineTriggerAnswer;

// Transport ceilings: past these a message is malformed and dropped.
const MAX_ID = 200;
const MAX_ERROR = 500;
const MAX_DEFINITION = 256 * 1024;

const fields = (v: unknown, type: string): Record<string, unknown> | undefined => {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  return o.type === type ? o : undefined;
};
const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ID;
const day = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && untilTime(v) !== undefined;
// A prior end may be a date or the done ending's ISO date-time.
const end = (v: unknown): v is string => id(v) && untilTime(v) !== undefined;
const iso = (v: unknown): v is string => id(v) && !Number.isNaN(Date.parse(v));
const instant = (v: unknown): v is string => isoInstant(v) !== undefined;
const definition = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_DEFINITION;
const pauseArg = (v: unknown): v is string => v === "skip" || v === "resume" || day(v);

/** Bot → app, validated in the app. */
export function parseRoutineTrigger(v: unknown): RoutineTrigger | undefined {
  const o = fields(v, "routine-trigger");
  if (!o || !id(o.requestId) || !id(o.name) || !["run", "check", "todo", "extend", "pause", "replace", "once"].includes(o.action as string)) return undefined;
  if (o.action === "todo" ? !id(o.job) : o.job !== undefined) return undefined;
  if (o.action === "extend" ? !day(o.until) : o.until !== undefined) return undefined;
  if (o.action === "pause" ? !pauseArg(o.pause) : o.pause !== undefined) return undefined;
  if (o.action === "replace" ? !definition(o.draft) || (o.prior !== undefined && !definition(o.prior)) : o.draft !== undefined || o.prior !== undefined) return undefined;
  if (o.action === "once" ? !instant(o.at) || (o.replaces !== undefined && !instant(o.replaces)) : o.at !== undefined || o.replaces !== undefined) return undefined;
  if (o.force !== undefined && (o.force !== true || !["run", "check", "todo"].includes(o.action as string))) return undefined;
  if (typeof o.origin !== "object" || o.origin === null) return undefined;
  const { channel, actor } = o.origin as Record<string, unknown>;
  if ((channel !== undefined && !id(channel)) || (actor !== undefined && !id(actor))) return undefined;
  return {
    type: "routine-trigger", requestId: o.requestId, name: o.name, action: o.action as BridgeAction,
    origin: { ...(channel !== undefined ? { channel } : {}), ...(actor !== undefined ? { actor } : {}) },
    ...(typeof o.job === "string" ? { job: o.job } : {}),
    ...(typeof o.until === "string" ? { until: o.until } : {}),
    ...(typeof o.pause === "string" ? { pause: o.pause } : {}),
    ...(typeof o.draft === "string" ? { draft: o.draft } : {}),
    ...(typeof o.prior === "string" ? { prior: o.prior } : {}),
    ...(typeof o.at === "string" ? { at: o.at } : {}),
    ...(typeof o.replaces === "string" ? { replaces: o.replaces } : {}),
    ...(o.force === true ? { force: true as const } : {}),
  };
}

/** App → bot, validated in the bot. */
export function parseRoutineTriggerResult(v: unknown): RoutineTriggerResult | undefined {
  const o = fields(v, "routine-trigger-result");
  if (!o || !id(o.requestId)) return undefined;
  const base = { type: "routine-trigger-result" as const, requestId: o.requestId };
  if (o.status === "started" || o.status === "next" || o.status === "replaced") return { ...base, status: o.status };
  if (o.status === "refused" && (ROUTINE_TRIGGER_REFUSALS as readonly unknown[]).includes(o.reason)) {
    return { ...base, status: "refused", reason: o.reason as RoutineTriggerRefusal };
  }
  if (o.status === "checked" && Number.isSafeInteger(o.newItems) && (o.newItems as number) >= 0) {
    if (o.error === undefined) return { ...base, status: "checked", newItems: o.newItems as number };
    if (typeof o.error === "string" && o.error.length <= MAX_ERROR) return { ...base, status: "checked", newItems: o.newItems as number, error: o.error };
  }
  if (o.status === "extended" && id(o.name) && day(o.until) && (o.prior === undefined || end(o.prior))) {
    return { ...base, status: "extended", name: o.name, until: o.until, ...(typeof o.prior === "string" ? { prior: o.prior } : {}) };
  }
  if (o.status === "paused" && id(o.name) && iso(o.until) && (o.skipped === undefined || iso(o.skipped))) {
    return { ...base, status: "paused", name: o.name, until: o.until, ...(typeof o.skipped === "string" ? { skipped: o.skipped } : {}) };
  }
  if (o.status === "resumed" && id(o.name)) return { ...base, status: "resumed", name: o.name };
  if (o.status === "scheduled" && id(o.name) && instant(o.at)) return { ...base, status: "scheduled", name: o.name, at: o.at };
  return undefined;
}

export interface SproutRunFacts { pending: number; seeded: boolean; held?: RunHold }

/** A sprout's pending todos, whether its watch is seeded and what holds it — planSproutRun's facts, read
 * straight from bean.db (any process on this ~/.bean can, scheduler host or not). */
export async function sproutRunFacts(dbPath: string, r: Routine, now = new Date()): Promise<SproutRunFacts> {
  const held = runHold(r, listSignals(dbPath, { now }), listGroupHolds(dbPath, now), now);
  return {
    ...(held ? { held } : {}),
    pending: (await listTodos(dbPath, r.name)).filter((t) => t.status === "pending").length,
    seeded: r.watch ? isWatchSeeded(dbPath, r.name, watchSourceKey(r.watch)) : true,
  };
}

/** App side: answers a bot's trigger. The card was planned in the bot, so the name is re-resolved
 * here (renamed or deleted = `missing`) and the frozen action re-planned: a sprout whose plan
 * changed since the card (now paused, emptied, or run ↔ check) is refused, never run as
 * something the owner didn't confirm. `trigger` is the scheduler's, dispatch record included.
 * `held` = this host holds the scheduler lease: a standby host refuses a run (`standby`), since
 * the holder's start would close its dispatch as interrupted. */
export async function answerRoutineTrigger(req: RoutineTrigger, deps: {
  load: () => Promise<Routine[]>;
  facts: (r: Routine) => Promise<{ pending: number; seeded: boolean }>;
  trigger: SproutTrigger;
  held: () => boolean;
  /** A later end date (#1236): the host's `routines.extend`. Absent = refused as unavailable. */
  extend?: (name: string, until: string) => Promise<SproutExtendResult>;
  /** A dated pause / skip / resume (#1565): the host's `routines.pause`. Absent = refused as unavailable. */
  pause?: (name: string, req: SproutPauseRequest) => Promise<SproutPauseResult>;
  /** A run at a set time (#1762), its result going to the tapper's own DM: the host's `routines.runOnce`. Absent = refused as unavailable. */
  runOnce?: (name: string, req: { at: string; replaces?: string }, actor: string | undefined) => Promise<SproutRunOnceResult>;
  /** A confirmed replacement (#1664), saved in the sprout's lane only while its saved definition is
   * still `prior`: the host's `routines.replace`. Absent = refused as unavailable. */
  replace?: (draft: unknown, prior: string | undefined) => Promise<"saved" | "changed">;
} & TodoRunDeps): Promise<RoutineTriggerAnswer> {
  if (req.action === "todo") return answerTodoRun(req.job ?? "", deps, req.force);
  if (req.action === "extend") {
    if (!deps.held()) return { status: "refused", reason: "standby" };
    if (!deps.extend || req.until === undefined) return { status: "refused", reason: "unavailable" };
    // Only the fixed code crosses back — the host's own detail stays here.
    const r = await deps.extend(req.name, req.until);
    return r.status === "extended" ? r : { status: "refused", reason: r.reason };
  }
  if (req.action === "pause") {
    if (!deps.held()) return { status: "refused", reason: "standby" };
    if (!deps.pause || req.pause === undefined) return { status: "refused", reason: "unavailable" };
    const r = await deps.pause(req.name, req.pause === "skip" ? { skipNext: true } : req.pause === "resume" ? { resume: true } : { resumeOn: req.pause });
    return r.status === "refused" ? { status: "refused", reason: r.reason } : r;
  }
  if (req.action === "once") {
    if (!deps.held()) return { status: "refused", reason: "standby" };
    if (!deps.runOnce || req.at === undefined) return { status: "refused", reason: "unavailable" };
    const r = await deps.runOnce(req.name, { at: req.at, ...(req.replaces !== undefined ? { replaces: req.replaces } : {}) }, req.origin.actor);
    if (r.status === "scheduled") return r;
    return { status: "refused", reason: r.status === "refused" ? r.reason : "failed" };
  }
  if (req.action === "replace") {
    if (!deps.held()) return { status: "refused", reason: "standby" };
    if (!deps.replace || req.draft === undefined) return { status: "refused", reason: "unavailable" };
    try {
      const draft: unknown = JSON.parse(req.draft);
      if ((draft as { name?: unknown } | null)?.name !== req.name) return { status: "refused", reason: "invalid" };
      return await deps.replace(draft, req.prior) === "saved" ? { status: "replaced" } : { status: "refused", reason: "changed" };
    } catch (err) {
      console.error(`bean: replacing sprout "${req.name}" failed`, err);
      return { status: "refused", reason: "failed" };
    }
  }
  const routine = (await deps.load()).find((r) => r.name === req.name);
  if (!routine) return { status: "refused", reason: "missing" };
  const { pending, seeded } = await deps.facts(routine);
  const out = planSproutRun(routine, pending, seeded);
  if ("blocked" in out) return { status: "refused", reason: out.blocked };
  if (out.plan.action !== req.action) return { status: "refused", reason: "changed" };
  if (req.action === "run" && !deps.held()) return { status: "refused", reason: "standby" };
  const t = await deps.trigger(routine.name, req.action, req.origin, ...(req.force ? [true] : []));
  // Fixed text only: the scheduler's own names the signals, which are the owner's.
  if (t.status === "refused" ? t.blocked : t.status === "checked" && t.result.blocked && t.result.newItems === 0) return { status: "refused", reason: "blocked" };
  if (t.status === "checked") return { status: "checked", newItems: t.result.newItems, ...(t.result.error ? { error: t.result.error.slice(0, MAX_ERROR) } : {}) };
  // Past the checks above, the scheduler only refuses for its own reasons — a full run slot (or
  // a worker taking the last todo in between), so "busy" covers it.
  return t.status === "started" ? { status: "started" } : { status: "refused", reason: "busy" };
}

export interface TodoRunDeps {
  /** bean.db, where the job's dispatch row names its todo. */
  file: string;
  held: () => boolean;
  /** The scheduler's exact-todo Run now (`scheduler.runTodo`). */
  runTodo: (name: string, todoId: string, force?: boolean) => Promise<TriggerResult>;
}

/** Scheduler host: Run now for a todo queued with its dispatch (`queueTodoDispatch`, #923). The job
 * id names both, so no task text crosses. A todo no longer pending was taken by a drain already
 * (`started`); a standby host leaves it queued (`standby`). */
export async function answerTodoRun(job: string, deps: TodoRunDeps, force?: boolean): Promise<RoutineTriggerAnswer> {
  const d = getDispatch(deps.file, job);
  if (!d?.todoId) return { status: "refused", reason: "missing" };
  if (d.status !== undefined) return { status: "started" };
  if (!deps.held()) return { status: "refused", reason: "standby" };
  const t = await deps.runTodo(d.routine, d.todoId, ...(force ? [true] : []));
  if (t.status === "refused" && t.blocked) return { status: "refused", reason: "blocked" };
  // Otherwise the scheduler refuses only a sprout that no longer takes tasks (deleted, or edited).
  return t.status === "started" || t.status === "next" ? { status: t.status } : { status: "refused", reason: "changed" };
}

const UNREACHABLE = "Bean's desktop app isn't reachable";

const REFUSAL_TEXT: Record<RoutineTriggerRefusal, (name: string) => string> = {
  missing: (name) => `there's no sprout named "${name}" anymore — it was renamed or deleted`,
  changed: (name) => `${name} changed since this card — ask me again`,
  off: (name) => `${name} is off — say \`enable ${name}\` first`,
  review: (name) => `${name} needs its first review in Bean's Sprouts panel`,
  empty: (name) => `${name}'s queue is empty — queue a todo first`,
  busy: (name) => `${name} is already running`,
  unavailable: () => UNREACHABLE,
  standby: () => "sprouts are paused on this Bean — another Bean process runs them for this data directory",
  invalid: () => "that request isn't valid",
  failed: (name) => `${name} couldn't be changed just now — try again`,
  watch: (name) => `${name} is a watch sprout`,
  triggered: (name) => `${name} runs after another sprout`,
  ended: (name) => `${name} has ended`,
  unscheduled: (name) => `${name} isn't scheduled yet`,
  unpaused: (name) => `${name} isn't paused`,
  blocked: (name) => `${name} is on hold right now`,
  unsupported: (name) => `${name} can't run at a set time`,
};

/** Bot → app (#924): which sprouts have a run going now — background_work's live counts. Carries
 * nothing but its request id. App → bot: names and slot counts, or none (`running` absent) when the
 * app isn't the scheduler host. */
export type RoutineRunning = { type: "routine-running"; requestId: string };
export type RoutineRunningResult = { type: "routine-running-result"; requestId: string; running?: { name: string; runs: number }[] };
const MAX_RUNNING = 200;

export function parseRoutineRunning(v: unknown): RoutineRunning | undefined {
  const o = fields(v, "routine-running");
  return o && id(o.requestId) ? { type: "routine-running", requestId: o.requestId } : undefined;
}

export function parseRoutineRunningResult(v: unknown): RoutineRunningResult | undefined {
  const o = fields(v, "routine-running-result");
  if (!o || !id(o.requestId)) return undefined;
  const base = { type: "routine-running-result" as const, requestId: o.requestId };
  if (o.running === undefined) return base;
  if (!Array.isArray(o.running) || o.running.length > MAX_RUNNING) return undefined;
  const running: { name: string; runs: number }[] = [];
  for (const r of o.running as unknown[]) {
    const e = r as Record<string, unknown> | null;
    if (typeof e !== "object" || e === null || !id(e.name) || !Number.isSafeInteger(e.runs) || (e.runs as number) < 0) return undefined;
    running.push({ name: e.name, runs: e.runs as number });
  }
  return { ...base, running };
}

/** How long background_work waits for the app's live counts before reporting them unknown. */
export const ROUTINE_RUNNING_TIMEOUT_MS = 5_000;

/** Bot side: the app's live run counts, or undefined (standalone bot, app gone, no answer, standby). */
export function parentSproutRunning(port: ParentPort = processParentPort, timeoutMs = ROUTINE_RUNNING_TIMEOUT_MS, newId: () => string = randomUUID):
  () => Promise<{ name: string; runs: number }[] | undefined> {
  const pending = new Map<string, (r: { name: string; runs: number }[] | undefined) => void>();
  port.onMessage((raw) => {
    const r = parseRoutineRunningResult(raw);
    if (r) pending.get(r.requestId)?.(r.running);
  });
  port.onDisconnect(() => { for (const settle of [...pending.values()]) settle(undefined); });
  return () => {
    if (!port.connected()) return Promise.resolve(undefined);
    const requestId = newId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(undefined), timeoutMs);
      const settle = (r: { name: string; runs: number }[] | undefined): void => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer);
        resolve(r);
      };
      pending.set(requestId, settle);
      try {
        port.send({ type: "routine-running", requestId }, (err) => { if (err) settle(undefined); });
      } catch {
        settle(undefined);
      }
    });
  };
}

/** The bot's IPC slot to the app that spawned it (`process` in a real bot). */
export interface ParentPort {
  /** False for a standalone bot, or once the app has gone. */
  connected(): boolean;
  send(msg: RoutineTrigger | RoutineRunning, cb: (err: Error | null) => void): void;
  onMessage(cb: (raw: unknown) => void): void;
  onDisconnect(cb: () => void): void;
}

export const processParentPort: ParentPort = {
  connected: () => Boolean(process.send && process.connected),
  // The callback form: a closed channel must not surface as a process 'error' that kills the bot.
  send: (m, cb) => { process.send?.(m, undefined, {}, cb); },
  onMessage: (cb) => { process.on("message", cb); },
  onDisconnect: (cb) => { process.on("disconnect", cb); },
};

/** How long a bot waits for the app's answer — admission, or a check's poll (fetch/command,
 * each capped well under this). Only a wedged app ever hits it. */
export const ROUTINE_TRIGGER_TIMEOUT_MS = 120_000;

type Ask = (msg: Omit<RoutineTrigger, "type" | "requestId">) => Promise<RoutineTriggerAnswer | string>;

/** One request/answer over the parent port. A reply settles only a request this bot issued and is
 * still waiting on; the app going away (or never answering) settles every waiting one with a fixed
 * line. No automatic resend — a lost answer may still have been acted on. */
function parentAsk(port: ParentPort, timeoutMs: number, newId: () => string): Ask {
  const pending = new Map<string, (a: RoutineTriggerAnswer | string) => void>();
  port.onMessage((raw) => {
    const r = parseRoutineTriggerResult(raw);
    if (r) pending.get(r.requestId)?.(r);
  });
  port.onDisconnect(() => {
    for (const settle of [...pending.values()]) settle(UNREACHABLE);
  });
  return (msg) => {
    if (!port.connected()) return Promise.resolve(UNREACHABLE);
    const requestId = newId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle("Bean's desktop app didn't answer"), timeoutMs);
      const settle = (a: RoutineTriggerAnswer | string): void => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer);
        resolve(a);
      };
      pending.set(requestId, settle);
      try {
        port.send({ type: "routine-trigger", requestId, ...msg }, (err) => { if (err) settle(UNREACHABLE); });
      } catch {
        settle(UNREACHABLE);
      }
    });
  };
}

/** Bot side: `routines.sprouts.trigger` for an app-spawned bot. */
export function parentSproutTrigger(port: ParentPort = processParentPort, timeoutMs = ROUTINE_TRIGGER_TIMEOUT_MS, newId: () => string = randomUUID): SproutTriggerClient {
  const ask = parentAsk(port, timeoutMs, newId);
  return async (name, action, origin, job, force) => {
    const a = await ask({ name, action, origin, ...(job !== undefined ? { job } : {}), ...(force ? { force: true as const } : {}) });
    return typeof a === "string" ? { status: "refused", reason: a } : answerText(name, a);
  };
}

/** Bot side (#1236): a later end date, committed by the scheduler host — never a raw file write
 * here. A standalone bot, a gone app or no answer = `unavailable` (the owner sets it in Home). */
export function parentSproutExtend(port: ParentPort = processParentPort, timeoutMs = ROUTINE_TRIGGER_TIMEOUT_MS, newId: () => string = randomUUID): SproutExtendClient {
  const ask = parentAsk(port, timeoutMs, newId);
  return async (name, until, origin) => {
    const a = await ask({ name, action: "extend", origin, until });
    if (typeof a === "string") return { status: "refused", reason: "unavailable" };
    if (a.status === "extended") return { status: "extended", name: a.name, until: a.until, ...(a.prior !== undefined ? { prior: a.prior } : {}) };
    const reason = a.status === "refused" && (SPROUT_EXTEND_REFUSALS as readonly string[]).includes(a.reason) ? a.reason as SproutExtendRefusal : "failed";
    return { status: "refused", reason };
  };
}

export type SproutExtendClient = (name: string, until: string, origin: SproutOrigin) => Promise<SproutExtendResult>;

/** Bot side (#1565): a dated pause / skip / resume, committed by the scheduler host like `extend`. */
export function parentSproutPause(port: ParentPort = processParentPort, timeoutMs = ROUTINE_TRIGGER_TIMEOUT_MS, newId: () => string = randomUUID): SproutPauseClient {
  const ask = parentAsk(port, timeoutMs, newId);
  return async (name, req, origin) => {
    const pause = "resumeOn" in req ? req.resumeOn : "skipNext" in req ? "skip" : "resume";
    const a = await ask({ name, action: "pause", origin, pause });
    if (typeof a === "string") return { status: "refused", reason: "unavailable" };
    if (a.status === "paused") return { status: "paused", name: a.name, until: a.until, ...(a.skipped !== undefined ? { skipped: a.skipped } : {}) };
    if (a.status === "resumed") return { status: "resumed", name: a.name };
    const reason = a.status === "refused" && (SPROUT_PAUSE_REFUSALS as readonly string[]).includes(a.reason) ? a.reason as SproutPauseRefusal : "failed";
    return { status: "refused", reason };
  };
}

export type SproutPauseClient = (name: string, req: SproutPauseRequest, origin: SproutOrigin) => Promise<SproutPauseResult>;

/** Bot side (#1762): sets a run for a time, committed by the scheduler host like `pause`. No host = `unavailable`;
 * an answer lost after sending = `unknown`, since it may have been scheduled. */
export function parentSproutOnce(port: ParentPort = processParentPort, timeoutMs = ROUTINE_TRIGGER_TIMEOUT_MS, newId: () => string = randomUUID): SproutOnceClient {
  const ask = parentAsk(port, timeoutMs, newId);
  return async (name, req, origin) => {
    if (!port.connected()) return { status: "refused", reason: "unavailable" };
    const a = await ask({ name, action: "once", origin, at: req.at, ...(req.replaces !== undefined ? { replaces: req.replaces } : {}) });
    if (typeof a === "string") return { status: "unknown" };
    if (a.status === "scheduled") return { status: "scheduled", name: a.name, at: a.at };
    return { status: "refused", reason: a.status === "refused" && isOnceRefusal(a.reason) ? a.reason : "failed" };
  };
}

export type SproutOnceClient = (name: string, req: { at: string; replaces?: string }, origin: SproutOrigin) => Promise<SproutRunOnceResult | { status: "unknown" }>;
type OnceRefusal = Extract<SproutRunOnceResult, { status: "refused" }>["reason"];
const ONCE_REFUSALS: readonly string[] = ["missing", "invalid", "standby", "failed", "unavailable", "unsupported", "changed"] satisfies OnceRefusal[];
const isOnceRefusal = (v: string): v is OnceRefusal => ONCE_REFUSALS.includes(v);

/** Bot side (#1664): saves a confirmed draft through the scheduler host, in the sprout's lane. Resolves
 * with why it wasn't saved, or undefined. */
export function parentSproutReplace(port: ParentPort = processParentPort, timeoutMs = ROUTINE_TRIGGER_TIMEOUT_MS, newId: () => string = randomUUID): SproutReplaceClient {
  const ask = parentAsk(port, timeoutMs, newId);
  return async (routine, prior) => {
    const a = await ask({ name: routine.name, action: "replace", origin: {}, draft: JSON.stringify(routine), ...(prior !== undefined ? { prior } : {}) });
    if (typeof a === "string") return a;
    if (a.status === "replaced") return undefined;
    return REFUSAL_TEXT[a.status === "refused" ? a.reason : "failed"](routine.name);
  };
}

export type SproutReplaceClient = (routine: Routine, prior: string | undefined) => Promise<string | undefined>;

/** `job` = the `todo` action's queued todo + dispatch; `force` = past a hold, once. */
export type SproutTriggerClient = (name: string, action: SproutAction, origin: SproutOrigin, job?: string, force?: boolean) => Promise<SproutTriggerAnswer>;

const answerText = (name: string, a: RoutineTriggerAnswer): SproutTriggerAnswer => {
  if (a.status === "started" || a.status === "next") return { status: a.status };
  if (a.status === "refused") return { status: "refused", reason: REFUSAL_TEXT[a.reason](name) };
  if (a.status === "extended" || a.status === "paused" || a.status === "resumed" || a.status === "replaced" || a.status === "scheduled") return { status: "refused", reason: REFUSAL_TEXT.changed(name) }; // never answers run/check
  const result: WatchCheckResult = { newItems: a.newItems, ...(a.error ? { error: a.error } : {}) };
  return { status: "checked", result };
};
