// packages/core/src/routine-scheduler.ts
import { nextRun } from "./cron.js";
import { randomUUID } from "node:crypto";
import { coordinationOf, describeCoordinationErrors, type GroupHold, type HandoffEdge, type HeldCronSlot, type SignalEntry } from "./coordination-types.js";
import { judgeBatch, type RunSignals, type BoardReport } from "./signal-writes.js";
import { appendRunRecord, hasEnded, isArchived, isExpired, MEMBER_TODO_REFUSAL, memberTodoEligible, parallelSlots, untilLabel, untilTime, watchEveryMinutes } from "./routine-store.js";
import type { Routine, RoutineState, RoutineWatch, RunOnce, RunOnceOrigin, RunRecord, RunStatus } from "./routine-store.js";
import { canRunOnce, type RunOnceSkip, type RunOnceSkipReason } from "./sprout-switch.js";
import { firedEdges, HANDOFF_MAX_HOPS, handoffHash, HOP_CAP_REASON, keptHandoffs, longestChain, lostHandoffs, newHandoffs, NOTHING_QUEUED_REASON, type HandoffLineage, type HandoffRow, type NewHandoff } from "./handoffs.js";
import { evaluateGuards, groupHoldOf, groupPausedText, guardsText } from "./standing.js";
import { takesAnswers } from "./sprout-answers.js";
import { DONE_FOOTER, type RoutineRunResult } from "./routine-runner.js";
import type { TodoItem } from "./todo-store.js";
import { retryLastEligible, type RetrySeed } from "./retry-last.js";
import type { StepAttempt } from "./step-attempts.js";
import { watchDigest, watchSourceKey } from "./watch.js";
import type { WatchItem } from "./watch.js";
import { inWatchWindow } from "./watch-window.js";
import type { MissedHandoff } from "./work-store.js";

/** The seen-set for watch routines (bean.db in the app; a Map in tests). */
export interface WatchSeenDeps {
  isSeeded: (routine: string, source: string) => boolean;
  seed: (routine: string, source: string, ids: string[]) => void;
  /** Read-only: ids not seen yet. */
  unseen: (routine: string, ids: string[]) => string[];
  /** Records ids as seen; returns the ones that weren't. */
  markNew: (routine: string, ids: string[]) => string[];
}

/** The held cron slots (`held_cron_slots` in bean.db; a Map in tests). */
export interface HeldSlotDeps {
  get: (routine: string) => HeldCronSlot | undefined;
  upsert: (slot: Required<HeldCronSlot>) => void;
  consume: (routine: string, slotAt: string) => void;
  drop: (routine: string, slotAt: string) => boolean;
  delete: (routine: string) => void;
}

type EnqueueResult = "queued" | "deduped" | "capped" | "gone";

/** The handoff outbox (`handoff_events` in bean.db). Every write checks the scheduler lease itself. */
export interface HandoffDeps {
  /** Fails starts and checks that were left half-done, except `excludeIds` (still going here). False = the lease isn't ours. */
  recover: (now: Date, excludeIds?: readonly string[]) => boolean;
  due: () => HandoffRow[];
  claim: (id: string, now: Date) => "claimed" | "capped" | "gone";
  /** Reserves one check for the lead and the followers still waiting. "capped" = the lead was refused. */
  claimChecks: (leadId: string, followerIds: readonly string[], now: Date) => { status: "claimed"; ids: string[] } | { status: "capped" | "gone" };
  /** The reserved check happened: the lead is delivered, its followers deduped. */
  settleCheckSuccess: (leadId: string, leadReason: string, followerIds: readonly string[], now: Date) => void;
  /** Queues the handoff's task on its target and settles it, at once. */
  queue: (e: HandoffRow, now: Date) => EnqueueResult | Promise<EnqueueResult>;
  settle: (ids: string[], status: "held" | "delivered" | "deduped" | "refused" | "failed", reason: string | undefined, now: Date) => void;
  /** These starts only woke a queue: they carry no work any further. */
  end: (ids: string[], now: Date) => void;
}

/** Its guards or its group's pause refused it. `text` names the signals or the group, so it's for the owner only; the `reason` beside it doesn't. */
export interface GuardRefusal { text: string; canForce: boolean }
/** Key-free: a refusal's reason can reach a shared channel. */
export const RUNNING_REASON = "already running";
export const BLOCKED_REASON = "it's on hold — waiting on a signal";
export const GROUP_PAUSED_REASON = "it's on hold — its group is paused";

export interface RoutineSchedulerDeps {
  loadRoutines: () => Promise<Routine[]>;
  loadStates: () => Promise<Record<string, RoutineState>>;
  saveStates: (states: Record<string, RoutineState>) => Promise<void>;
  /** `todo` set = a maxParallel worker's run of that one (already claimed) todo. `signal` =
   * the run's Stop (`stopRuns`). `claim` = how a draining run claims each todo (admitted in the
   * sprout's lane); absent = the host claims directly. `retry` = start from a failed run's reused steps (#1499).
   * `handoffs` = the outbox ids this run stands for, whose works it goes on with (#1780). */
  runRoutine: (routine: Routine, todo?: TodoItem, signal?: AbortSignal, claim?: (routine: string) => Promise<TodoItem | undefined>, retry?: RetrySeed, handoffs?: readonly string[], works?: readonly string[]) => Promise<RoutineRunResult>;
  /** `brief` = the trigger asked for the run's brief: resolve with the chat sinks' body even when
   * the sprout has no chat sink. `origin` = the chat conversation that started this run, which
   * gets the result itself (#920). */
  deliverDigest: (routine: Routine, result: RoutineRunResult, brief?: boolean, origin?: RunOrigin) => Promise<string | void>;
  /** Sinks that won't be delivered (routine-host `sinkProblems`): the run is recorded
   * needs-attention with these lines appended, before the record is saved. Absent = none. */
  sinkProblems?: (routine: Routine) => string[] | Promise<string[]>;
  /** Drops the routine's step attempts whose run isn't in `keepRunIds` (evicted or interrupted). */
  pruneAttempts?: (routine: string, keepRunIds: string[]) => void;
  /** A run's step attempts (bean.db), oldest first — what a retry reuses. Absent = no retries. */
  stepAttempts?: (runId: string) => StepAttempt[];
  now?: () => Date;
  /** Todo-driven gate: false = skip this fire (advance lastRun, record nothing). Absent = never skip. */
  hasPendingTodos?: (routine: string) => Promise<boolean>;
  /** Atomic pending → running for maxParallel workers. Absent = every routine runs one at a time. */
  claimTodo?: (routine: string) => Promise<TodoItem | undefined>;
  /** Run now (#923): this one todo pending → running; undefined = a drain took it (or it's gone).
   * Absent = no exact-todo runs. */
  claimTodoById?: (id: string) => Promise<TodoItem | undefined>;
  /** Watch triggers (all optional — absent = watch routines never poll). */
  /** `onWrites` gets the signals a live poll's command reported; checks that must commit none omit it. */
  pollWatch?: (watch: RoutineWatch, onWrites?: (writes: BoardReport) => void) => Promise<WatchItem[]>;
  /** Commits what a run or a live poll (`runId` absent) reported and hands off, at once and only while
   * this host holds the scheduler lease. False = it doesn't, and nothing was saved. Absent = both are dropped. */
  commitSignals?: (routine: string, runId: string | undefined, signals: RunSignals, handoffs?: NewHandoff[]) => boolean;
  /** Absent = nothing is handed off. */
  handoffs?: HandoffDeps;
  /** A run's handoffs are decided (#1780): its works stop waiting for them, and say what was `missed`. Needs no lease. */
  decideHandoffs?: (runId: string, missed: MissedHandoff[]) => void;
  /** Every signal now, for the `requires` guards. Absent = guards aren't checked. */
  signals?: () => SignalEntry[];
  /** The groups' pauses as they read at `now` (`listGroupHolds`). Absent = no group is ever paused. */
  groupHolds?: (now: Date) => GroupHold[];
  /** Absent = a blocked slot isn't recorded; it just stays due. */
  heldSlots?: HeldSlotDeps;
  watchSeen?: WatchSeenDeps;
  /** Queues a todo per item and marks them seen, all or nothing. `seed` = seeds the watch from that source
   * with them instead (Queue existing). */
  queueItems?: (routine: string, items: WatchItem[], seed?: string) => Promise<void>;
  saveRoutine?: (routine: Routine) => Promise<void>;
  /** A sprout that ended (`done` / expiry): drop its pending todos. Absent = they stay queued. */
  dropPendingTodos?: (routine: string) => Promise<void>;
  /** Fired once when a watch fails ALARM_AFTER polls in a row (desktop notification only —
   * never chatops sinks). Best-effort: the panel's status line is the guarantee. */
  alarm?: (routine: Routine, error: string) => void;
  /** Automatic fires gate: false = tick() does nothing (a host standing by for the scheduler
   * lease — a manual run's follow-up tick or Check now must not fire due routines). Absent = always. */
  canSchedule?: () => boolean;
  /** Fired once at start(), after the move to the next slot landed, with every sprout that missed
   * a slot while Bean was closed (desktop: a Home post; headless: an owner DM). */
  onMissed?: (missed: MissedSprout[]) => void;
  /** Fired once at start(), after their failed records were saved, with every sprout whose run the
   * last Bean left unfinished (same path to the owner as `onMissed`). */
  onInterrupted?: (interrupted: InterruptedSprout[]) => void;
  /** One-time runs (#1760). Absent = a pending one stays pending. */
  runOnce?: {
    /** Starts it like Run now, outside its lane, and answers at admission; the result also goes to `origin`. */
    start: (name: string, origin: RunOnceOrigin) => Promise<TriggerResult>;
    /** Its time passed and it wasn't started; its pending run is already cleared. */
    skipped: (skip: RunOnceSkip) => void;
  };
}

/** A sprout that missed a slot while Bean was closed: `at` = its first missed slot (ISO). */
export interface MissedSprout { name: string; at: string }
/** A sprout cut off mid-run: `runId` = its failed record, `at` = when that run started (ISO), `chained` = it has sprouts after it (`then`). */
export interface InterruptedSprout { name: string; runId: string; at: string; chained: boolean }
/** An interrupted run's digest. Names no other sprout or signal: its destinations may be shared. */
export const INTERRUPTED_DIGEST = "Bean stopped before this run finished. Nothing was re-run.";
/** A dated pause's change (#1565): see the scheduler's `pause`. */
export type SchedulerPause = { until: Date } | { skipNext: true } | { resume: true };
/** ISO times; `notPaused` = a resume found no pause in force and changed nothing. */
export type SchedulerPauseOutcome = { pausedUntil: string; skipped?: string } | { resumed: true } | { notPaused: true };

/** `blocked` = guards keep its items from being delivered or run, though it was checked; or its group is
 * paused, and it wasn't. */
export interface WatchCheckResult { newItems: number; error?: string; blocked?: GuardRefusal }

/** What one poll did. `WatchCheckResult` is what callers outside the scheduler see of it. */
type PollOutcome =
  /** First sight of the source: `noted` items recorded as already there. */
  | { kind: "seeded"; noted: number; blocked?: GuardRefusal }
  /** `notifyBlocked` = a notify-only watch on hold left its new items unseen. */
  | { kind: "polled"; newItems: number; alreadySeen: number; queued?: boolean; notified?: boolean; notifyBlocked?: boolean; signalsCommitted?: boolean; blocked?: GuardRefusal }
  /** Its group is paused. */
  | { kind: "paused"; blocked?: GuardRefusal }
  /** The definition changed while it was checking: the results were dropped. */
  | { kind: "stale" }
  /** This host stopped, or lost the lease: the results were dropped. */
  | { kind: "lost" }
  | { kind: "busy" }
  | { kind: "error"; error: string };

const ALREADY_CHECKING = "already checking";

function checkResult(o: PollOutcome): WatchCheckResult {
  if (o.kind === "busy") return { newItems: 0, error: ALREADY_CHECKING };
  if (o.kind === "error") return { newItems: 0, error: o.error };
  return { newItems: o.kind === "polled" ? o.newItems : 0, ...("blocked" in o && o.blocked ? { blocked: o.blocked } : {}) };
}

/** What a check that handed its items off says in the outbox. Names no signal. */
function checkedReason(o: Extract<PollOutcome, { kind: "polled" }>): string {
  if (o.notified) return `${o.newItems} new, sent`;
  if (o.queued) return `${o.newItems} new, queued${o.blocked ? " · waiting: it's on hold" : ""}`;
  return o.alreadySeen > 0 ? `nothing new · ${o.alreadySeen} already seen` : "nothing new";
}

/** The chat conversation a triggered run was started from (`channel` absent = the owner's DM). */
export interface RunOrigin { transport: "discord" | "teams"; channel?: string }

/** A triggered run's asks: `brief` = each outcome carries its run's brief; `origin` = where the
 * result goes back to, so a chat sink resolving there is skipped (#920). `lineage` = the handoff that
 * started it; `handoffs` = that one and every other the run stands for. `works` = the works a retried run
 * goes on with (#1785). */
export interface RunOpts { brief?: boolean; origin?: RunOrigin; retry?: RetrySeed; lineage?: HandoffLineage; handoffs?: readonly string[]; works?: readonly string[] }

/** One admitted run. `id` = its RunRecord id (absent when it threw before a record existed).
 * `brief` = the chat sinks' body for this run alone, capped at RUN_BRIEF_MAX — only when the
 * trigger asked for it, and never for a stopped run (it goes to no sink). */
/** `quiet` = it had nothing new to say. */
export interface RunOutcome { id?: string; status: RunStatus; quiet?: true; brief?: string }

/** Everything one trigger admitted, once all of it has finished: worst status wins
 * (failed > needs-attention > ok). `runs` 0 = every admitted worker found the queue empty.
 * `perRun` = each run on its own, in start order. */
export interface TriggerOutcome { status: RunStatus; runs: number; ok: number; needsAttention: number; failed: number; perRun: RunOutcome[] }

export type TriggerResult =
  | { status: "started"; done: Promise<TriggerOutcome> }
  /** Run now with every slot busy (#923): the todo waits at the front of the queue and runs next. */
  | { status: "next" }
  | { status: "refused"; reason: string; blocked?: GuardRefusal }
  | { status: "checked"; result: WatchCheckResult };

/** A run's brief bound: a chat-sized answer, not the full report (that stays in the record). */
export const RUN_BRIEF_MAX = 4_000;

/** A run in progress, by its start (ISO). */
interface LiveRun { since: string }

/** Folds per-run outcomes into one. */
export function triggerOutcome(perRun: RunOutcome[]): TriggerOutcome {
  const statuses = perRun.map((r) => r.status);
  const n = (st: RunStatus): number => statuses.filter((x) => x === st).length;
  const failed = n("failed");
  const needsAttention = n("needs-attention");
  return {
    status: failed > 0 ? "failed" : needsAttention > 0 ? "needs-attention" : "ok",
    runs: statuses.length, ok: n("ok"), needsAttention, failed, perRun,
  };
}

/** Appends undeliverable-sink lines to a run and raises an ok run to needs-attention. */
export function withSinkProblems(result: RoutineRunResult, problems: string[]): RoutineRunResult {
  // A quiet run delivers nothing, so an undeliverable sink changes nothing about it.
  return problems.length === 0 || result.record.quiet !== undefined ? result : withProblems(result, problems);
}

function withProblems(result: RoutineRunResult, problems: string[]): RoutineRunResult {
  const digest = `${result.digest}\n\n${problems.map((p) => `⚠ ${p}`).join("\n")}`;
  const status: RunStatus = result.record.status === "ok" ? "needs-attention" : result.record.status;
  return { ...result, digest, record: { ...result.record, digest, status } };
}

/** On a run whose signals or handoffs weren't saved. Names no sprout or signal: chats may be shared. */
export const LOST_NO_LEASE = "what this run reports or hands on to other sprouts wasn't passed along: this Bean wasn't running sprouts by itself at the time. Run it again once it is.";
export const LOST_SAVE_FAILED = "not everything this run reports or hands on to other sprouts was passed along: it couldn't be saved. Run it again.";
/** The same, on the work that wasn't handed on. */
const WORK_NO_LEASE = "this Bean wasn't running sprouts by itself at the time";
const WORK_SAVE_FAILED = "it couldn't be saved";

/** One live run's id, also its status bubble's: the sprout, plus its todo when it runs just one. */
export const routineRunId = (routine: string, todoId?: string): string => (todoId === undefined ? `routine:${routine}` : `routine:${routine}:${todoId}`);

/** What one admission's runs ended with: one outcome per run, and whether a Stop cut one short. */
export interface FillResult { runs: RunOutcome[]; stopped: boolean }

/** A run-now/retry admission: `done` (the runs' end) stays nested so a lane or an `await` of the
 * admission never waits on the run itself. */
export type SchedulerAdmission = { started: true; done: Promise<FillResult> } | { started: false; reason: string; blocked?: GuardRefusal };

/** An admission awaited to its end — what the full-await `runNow`/`retryLast` answer. */
async function finished(a: SchedulerAdmission): Promise<{ started: boolean; reason?: string; blocked?: GuardRefusal; status?: RunStatus; runs?: RunOutcome[]; stopped?: true }> {
  if (!a.started) return a;
  const ran = await a.done; // outside the lane: the run's own commit takes it
  return {
    started: true,
    ...(ran.runs.length ? { status: triggerOutcome(ran.runs).status, runs: ran.runs } : {}),
    ...(ran.stopped ? { stopped: true as const } : {}),
  };
}

/** Delivers an unstopped run and, when asked, keeps its capped brief on `run`. */
async function deliver(deps: RoutineSchedulerDeps, routine: Routine, result: RoutineRunResult, run: RunOutcome, opts: RunOpts): Promise<void> {
  const body = await deps.deliverDigest(routine, result, opts.brief ?? false, ...(opts.origin ? [opts.origin] : []));
  if (opts.brief && typeof body === "string") run.brief = body.length > RUN_BRIEF_MAX ? `${body.slice(0, RUN_BRIEF_MAX - 1)}…` : body;
}

const outcomeOf = (result: RoutineRunResult): RunOutcome =>
  ({ ...(result.record.id ? { id: result.record.id } : {}), status: result.record.status, ...(result.record.quiet !== undefined ? { quiet: true as const } : {}) });

/** A done result that doesn't end the sprout (it lost to a sibling, or a restore happened since it
 * was admitted): delivered as an ordinary run — no "keep watching?" line, no ending flag. */
function asOrdinary(result: RoutineRunResult): RoutineRunResult {
  if (!result.ending) return result;
  const line = `\n\n${DONE_FOOTER}`;
  const { ending: _, ...rest } = result;
  const { done: __, ...record } = result.record;
  return {
    ...rest, digest: result.digest.replace(line, ""), record: { ...record, digest: record.digest.replace(line, "") },
    ...(result.footer ? { footer: result.footer.replace(line, "") } : {}),
  };
}

/** How many todos a forced run may still claim past the guards. */
interface ForceBudget { left: number }

/** Why a handoff waits (`held`) or never will be delivered. */
interface Verdict { status: "held" | "refused"; reason: string }
const refused = (reason: string): Verdict => ({ status: "refused", reason });
const held = (reason: string): Verdict => ({ status: "held", reason });
const CHANGED_REASON = "the handoff or its target changed since";
const NOT_RUNNING_REASON = "Bean isn't running sprouts right now";

const TICK_MS = 30_000;
/** How late a one-time run may still start. */
export const RUN_ONCE_GRACE_MS = 10 * 60_000;
export const ALARM_AFTER = 3;

/** Due = the routine's next fire time after its schedule base has passed. The base is
 * lastRun when set, else the scheduler's start time — so a freshly saved routine waits
 * for its first real fire time instead of firing immediately, and schedules missed while
 * Bean was closed are moved to their next slot at start (never auto-run: no catch-up by design). */
export function createRoutineScheduler(deps: RoutineSchedulerDeps) {
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  // Live runs per routine: 1 for a single run, up to maxParallel for todo workers.
  const running = new Map<string, number>();
  const count = (name: string): number => running.get(name) ?? 0;
  // Routines a tick is deciding on — isRunning() reports them so the panel doesn't flicker idle
  // between "decided to run" and the run's own count.
  // Value = the deciding tick's token, so a tick only acts on / clears its own flags.
  const checking = new Map<string, symbol>();
  // Workers never prune inline (a sibling's run may be live or about to claim, its attempt rows
  // not saved yet): each save leaves the newest kept ids here, and the last worker of the sprout
  // to exit prunes with them. Saves are serialized, so the last write is the newest history.
  const pendingKeep = new Map<string, string[]>();
  let stopped = false;
  // Automatic fires only while this host holds the scheduler lease (re-checked after awaits).
  const mayFire = (): boolean => deps.canSchedule?.() ?? true;
  // Per-run Stop handles, registered at admission (before stamp/claims) and dropped when that
  // run/worker settles. `stopRuns(name)` aborts them; `stop()` (shutdown) doesn't touch them.
  // Value = the run (`routineRunId`) the handle is on now; undefined between a worker's todos.
  const stops = new Map<string, Map<AbortController, string | undefined>>();
  const admit = (name: string): AbortController => {
    const ctl = new AbortController();
    const handles = stops.get(name) ?? new Map<AbortController, string | undefined>();
    handles.set(ctl, undefined);
    stops.set(name, handles);
    return ctl;
  };
  const settleStop = (name: string, ctl: AbortController): void => {
    const handles = stops.get(name);
    handles?.delete(ctl);
    if (handles?.size === 0) stops.delete(name);
  };
  /** Runs `run` with `ctl` naming it, so a Stop for a run that already returned finds nothing. */
  const named = async (name: string, ctl: AbortController, todo: TodoItem | undefined, run: () => Promise<RoutineRunResult>): Promise<RoutineRunResult> => {
    const handles = stops.get(name);
    handles?.set(ctl, routineRunId(name, todo?.id));
    try {
      return await run();
    } finally {
      handles?.set(ctl, undefined);
    }
  };
  // Sprouts start() found missed, until their move to the next slot lands: nextRun(cron, a stale
  // lastRun) lands on a past due time, so without this a tick would run the missed slot. A move
  // that failed to save keeps them here — skipped for this session rather than caught up.
  const missedNames = new Set<string>();
  // Cron sprouts a tick saw paused → when that tick ran (#1564). Every path that turns one back on
  // (panel, Home, a bot's own save) lands in the definitions, so the next tick notices the flip and
  // restarts its schedule from there: a slot that passed while it was off is never caught up.
  const seenOff = new Map<string, Date>();
  // Ticks wait for start()'s missed sweep, so none can fire a missed sprout before its move lands.
  // Undefined once it's done, so a tick flags its candidates synchronously (isRunning) as before.
  let sweeping: Promise<void> | undefined;
  // Run-now todos that found every slot busy (#923), per routine, newest last: a freed slot runs the
  // newest, matching the queue (each Run now goes in front of the last). A drain or worker usually takes it first (it's at the queue's front), and then its
  // exact claim just loses. In memory only — after a restart the queue's front order still holds.
  const waiting = new Map<string, { id: string; force: boolean }[]>();
  // One serial lane per sprout (#980): a keyed promise chain. Only short admission (re-read the
  // definition, check it, take the slot / claim the todo) and commit (re-read, check, write the
  // ending / hand off poll results) phases run in it — never a run, a poll's fetch, fill() or
  // anything else that takes the lane, or it deadlocks. Generation = `until`: captured with the
  // admitted definition, a mismatch at commit means a restore or another ending came in between.
  const lanes = new Map<string, Promise<unknown>>();
  function withSprout<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const run = (lanes.get(name) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    lanes.set(name, tail);
    void tail.then(() => { if (lanes.get(name) === tail) lanes.delete(name); });
    return run;
  }
  const find = async (name: string): Promise<Routine | undefined> => (await deps.loadRoutines()).find((r) => r.name === name);
  /** Past its `until` (expired or ended): never fired automatically, and no poll hands off. By
   * hand it still runs until archived. */
  const ended = (r: Routine): boolean => hasEnded(r, now());
  /** Malformed coordination fields: nothing starts it automatically until they're fixed (it still
   * expires and runs by hand). */
  const broken = (r: Routine): boolean => describeCoordinationErrors(r).length > 0;
  /** What `force` never gets past, though a plain run by hand may. */
  const forceProblem = (r: Routine): string | undefined =>
    r.needsOwnerApproval ? "it needs your approval first" : ended(r) ? `it ended ${untilLabel(r.until)} — give it a later end date first` : undefined;
  const groupHold = (r: Routine): GroupHold | undefined => (r.group === undefined ? undefined : groupHoldOf(r, deps.groupHolds?.(now()) ?? [], now()));
  /** `r`'s group is paused: unlike a guard's hold, its polls stop and its slots are skipped, not held. */
  const groupBlock = (r: Routine): GuardRefusal | undefined => {
    const h = groupHold(r);
    return h?.pausedAt !== undefined ? { text: groupPausedText(h), canForce: forceProblem(r) === undefined } : undefined;
  };
  /** Why `r`'s group or its guards hold it now, or undefined. Synchronous, like refuseRun. */
  const guardBlock = (r: Routine): GuardRefusal | undefined => {
    const group = groupBlock(r);
    if (group) return group;
    const { requires } = coordinationOf(r);
    if (!deps.signals || requires.length === 0) return undefined;
    const { blocked } = evaluateGuards(requires, deps.signals(), now());
    return blocked.length > 0 ? { text: guardsText(blocked), canForce: forceProblem(r) === undefined } : undefined;
  };
  const blockReason = (r: Routine): string => (groupBlock(r) ? GROUP_PAUSED_REASON : BLOCKED_REASON);
  let timer: ReturnType<typeof setInterval> | undefined;
  const checkSinks = async (routine: Routine, result: RoutineRunResult): Promise<RoutineRunResult> =>
    withSinkProblems(result, (await deps.sinkProblems?.(routine)) ?? []);

  const zone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;
  const sameSchedule = (h: HeldCronSlot, r: Routine): boolean => h.cron === r.cron && h.tz === zone();
  /** The sprout's held-slot row, when it belongs to the schedule it has now. */
  const heldOf = (r: Routine): HeldCronSlot | undefined => {
    const h = deps.heldSlots?.get(r.name);
    return h && sameSchedule(h, r) ? h : undefined;
  };
  /** Its slot still waits: not consumed, and no run or pause (its group's too) since covers it. */
  const isWaiting = (h: HeldCronSlot | undefined, r: Routine, state: RoutineState | undefined): h is HeldCronSlot => {
    if (h?.blockedSince === undefined) return false;
    const at = Date.parse(h.slotAt);
    const group = groupHold(r);
    if (group?.pausedAt !== undefined || (group?.resumedAt !== undefined && Date.parse(group.resumedAt) > at)) return false;
    return !(state?.lastRun && Date.parse(state.lastRun) >= at) && !(state?.pausedUntil && Date.parse(state.pausedUntil) > at);
  };
  /** Any run, pause or switch-off consumes the waiting slot. */
  const consumeHeld = (name: string): void => {
    const h = deps.heldSlots?.get(name);
    if (h?.blockedSince !== undefined) deps.heldSlots!.consume(name, h.slotAt);
  };

  const scheduleBase = (r: Routine, state: RoutineState | undefined, held?: HeldCronSlot): Date => {
    const ran = state?.lastRun ? new Date(state.lastRun) : startedAt;
    const last = held && Date.parse(held.slotAt) > ran.getTime() ? new Date(held.slotAt) : ran;
    // A pause (#1565): the next slot is the first at or after pausedUntil (nextRun is strictly after
    // its base, so 1 ms back) — every slot inside it is consumed with no run, notice or catch-up.
    // The group's last resume counts the same way, so resuming many sprouts fires no stale slots.
    const resumes = [state?.pausedUntil, groupHold(r)?.resumedAt].flatMap((t) => (t ? [Date.parse(t) - 1] : []));
    return new Date(Math.max(last.getTime(), ...resumes));
  };

  /** The latest slot due by `at` (a waiting one, or any passed since), or undefined. */
  const dueSlot = (r: Routine, state: RoutineState | undefined, at: Date): Date | undefined => {
    const held = heldOf(r);
    let slot = isWaiting(held, r, state) ? new Date(held.slotAt) : undefined;
    let from = slot ?? scheduleBase(r, state, held);
    for (;;) {
      let next: Date;
      try {
        next = nextRun(r.cron ?? "", from);
      } catch {
        return slot; // unparseable cron in a hand-edited file, or no fire within a year
      }
      if (next > at) return slot;
      if (next <= from) return slot ?? next; // a fall-back's repeated hour scans backwards
      slot = from = next;
    }
  };

  /** Records `r`'s latest due slot as held (in its lane). Never a RunRecord: see
   * .memory/convention-blocks-are-state-not-runs.md. */
  const hold = (r: Routine, state: RoutineState | undefined): void => {
    const slot = r.cron !== undefined && deps.heldSlots ? dueSlot(r, state, now()) : undefined;
    if (slot) deps.heldSlots!.upsert({ routine: r.name, cron: r.cron!, tz: zone(), slotAt: slot.toISOString(), blockedSince: now().toISOString() });
  };

  /** Brings the held slot in line with a definition that changed (in its lane): off or no longer
   * scheduled consumes it; another schedule starts from now, so neither the old slot nor one the new
   * schedule would have had before the edit runs. */
  const settleHeld = async (r: Routine): Promise<void> => {
    const h = deps.heldSlots?.get(r.name);
    if (!h) return;
    if (!r.enabled || r.cron === undefined) return consumeHeld(r.name);
    if (sameSchedule(h, r)) return;
    await updateState(r.name, (s) => s?.lastRun && Date.parse(s.lastRun) >= Date.parse(h.slotAt) ? s
      : { ...(s ?? { history: [] }), lastRun: now().toISOString(), missed: undefined });
    deps.heldSlots!.delete(r.name);
  };

  // Every .state.json write goes through one chain: ticks overlap (a long run keeps one tick
  // awaiting while the next starts polling), so bare load→save pairs would drop each other's
  // fields. In-process only: the scheduler lease (scheduler-lease.ts) keeps it to one process.
  let stateChain: Promise<unknown> = Promise.resolve();
  const withStates = (fn: (all: Record<string, RoutineState>) => Record<string, RoutineState> | undefined): Promise<void> => {
    const run = stateChain.then(async () => {
      const next = fn(await deps.loadStates());
      if (next) await deps.saveStates(next);
    });
    stateChain = run.catch(() => {});
    return run;
  };
  const updateState = (name: string, fn: (s: RoutineState | undefined) => RoutineState): Promise<void> =>
    withStates((all) => ({ ...all, [name]: fn(all[name]) }));

  // This process's live runs per sprout. Their earliest start is on disk as `runningSince` while any
  // is live, so a Bean killed mid-run leaves it behind for the next start (sweepInterrupted).
  const liveRuns = new Map<string, Set<LiveRun>>();
  const liveSince = (name: string): string | undefined => [...(liveRuns.get(name) ?? [])].map((r) => r.since).sort()[0];
  /** Undefined without the lease: a standby host's run by hand mustn't read as the holder's. */
  const beginRun = (name: string): LiveRun | undefined => {
    if (!mayFire()) return undefined;
    const run = { since: now().toISOString() };
    liveRuns.set(name, (liveRuns.get(name) ?? new Set<LiveRun>()).add(run));
    return run;
  };
  const marker = (name: string): Pick<RoutineState, "runningSince"> => {
    const runningSince = liveSince(name);
    return runningSince === undefined ? {} : { runningSince };
  };
  /** Ends `run`: the state fields to save with it. Empty when it already ended or was never marked. */
  const endRun = (name: string, run: LiveRun | undefined): Pick<RoutineState, "runningSince"> =>
    run && liveRuns.get(name)?.delete(run) ? { runningSince: liveSince(name) } : {};
  /** A run that threw before its record was saved: this Bean is still up, so it wasn't interrupted. */
  const dropRun = async (name: string, run: LiveRun | undefined): Promise<void> => {
    if (!run || !liveRuns.get(name)?.has(run)) return;
    await updateState(name, (s) => ({ ...(s ?? { history: [] }), ...endRun(name, run) }))
      .catch((err: unknown) => console.error(`bean: routine "${name}" couldn't clear its running mark`, err));
  };

  /** Saves the record (which ends `run`, in the same write), then drops step attempts of runs the history just evicted (and of
   * interrupted runs) — skipped while a run of this routine is live, its rows aren't saved yet
   * (a sibling parallel run; the last finisher prunes). */
  const appendAndPrune = async (name: string, record: RunRecord, live: () => boolean = () => false, worker = false, run?: LiveRun): Promise<void> => {
    let keep: string[] = [];
    await updateState(name, (s) => {
      const next = { ...appendRunRecord(s, record), ...endRun(name, run) };
      keep = next.history.flatMap((r) => (r.id ? [r.id] : []));
      if (worker) pendingKeep.set(name, keep);
      return next;
    });
    if (worker || live()) return; // read after the save: a sibling may have started a run meanwhile
    prune(name, keep);
  };
  const prune = (name: string, keep: string[]): void => {
    try { deps.pruneAttempts?.(name, keep); } catch (err) { console.warn("bean: step attempt prune failed", err instanceof Error ? err.name : err); }
  };

  /** Before the run's record is saved. A failed write loses the signals and handoffs, never the run.
   * Undefined = there was nothing to save. */
  const commitSignals = (routine: string, runId: string | undefined, s: RunSignals = { signals: [], rejected: [] }, handoffs: NewHandoff[] = []): "saved" | "no-lease" | "failed" | undefined => {
    if (!deps.commitSignals || s.signals.length + s.rejected.length + handoffs.length === 0) return undefined;
    try {
      return deps.commitSignals(routine, runId, s, ...(handoffs.length > 0 ? [handoffs] : [])) ? "saved" : "no-lease";
    } catch (err) {
      console.error(`bean: routine "${routine}" couldn't save its signals and handoffs`, err);
      return "failed";
    }
  };
  /** The run as it's to be recorded and delivered: marked when what it reports or hands on was lost. */
  const commitRun = async (routine: Routine, result: RoutineRunResult, lineage: HandoffLineage | undefined): Promise<RoutineRunResult> => {
    const edges = deps.handoffs ? firedEdges(routine, result) : [];
    let handoffs: NewHandoff[] = [];
    let unbuilt = false;
    try {
      if (edges.length > 0) handoffs = newHandoffs(routine.name, edges, result, longestChain(lineage, result.chain), await deps.loadRoutines());
    } catch (err) {
      console.error(`bean: routine "${routine.name}" couldn't hand off`, err);
      unbuilt = true;
    }
    const saved = commitSignals(routine.name, result.record.id, result.signals, handoffs);
    if (result.record.id !== undefined) {
      const lost = saved === "no-lease" ? WORK_NO_LEASE : unbuilt || saved === "failed" ? WORK_SAVE_FAILED : undefined;
      try {
        deps.decideHandoffs?.(result.record.id, [...keptHandoffs(routine, result), ...(lost ? lostHandoffs(edges, result, lost) : [])]);
      } catch (err) {
        console.error(`bean: routine "${routine.name}" couldn't settle the handoffs of its works`, err);
      }
    }
    // Only refused writes: running it again would pass nothing along either.
    if (edges.length === 0 && !result.signals?.signals.length) return result;
    if (saved === "no-lease") return withProblems(result, [LOST_NO_LEASE]);
    return unbuilt || saved === "failed" ? withProblems(result, [LOST_SAVE_FAILED]) : result;
  };

  // Consecutive poll failures, in memory (resets on restart — the alarm is a nudge, not a log).
  const failures = new Map<string, number>();
  const polling = new Set<string>();
  // Handoff ids whose check is being made now: `starting` in the outbox, but not left behind.
  const inFlightChecks = new Set<string>();
  // Watches a check handoff found already checking: the end of that poll wakes it.
  const recheckWanted = new Set<string>();
  const wakeRecheck = (name: string): void => { if (recheckWanted.delete(name)) void wakeHandoffs(); };

  /** Stamp lastRun at start so a crash mid-run doesn't refire the same slot forever. */
  const stamp = async (name: string): Promise<void> => {
    await updateState(name, (prior) => ({ ...(prior ?? { history: [] }), lastRun: now().toISOString(), missed: undefined, ...marker(name) }));
    missedNames.delete(name); // clear in lockstep with the disk stamp above — an attempted
    // run (success or failure) counts as "handled," so a throw below can't leave tick() stuck
    // skipping this routine forever while disk already says not-missed.
  };

  /** One slot freed. After a real run a watch polls once right away (ignoring its window, like
   * checkNow), then ticks — work that arrived during the run starts without waiting. */
  const release = (routine: Routine, ran: boolean): void => {
    const left = count(routine.name) - 1;
    if (left > 0) running.set(routine.name, left);
    else running.delete(routine.name);
    void wakeHandoffs(); // this run's own, and any held because the slot was taken
    const next = waiting.get(routine.name)?.pop();
    if (waiting.get(routine.name)?.length === 0) waiting.delete(routine.name);
    if (next !== undefined && !stopped && mayFire()) void runExact(routine, next.id, next.force); // settles its own errors
    if (!ran || !routine.watch || stopped || !mayFire()) return;
    // Against the current definition: a watch disabled mid-run must not run its check again.
    void deps.loadRoutines().then(async (all) => {
      const current = all.find((r) => r.name === routine.name);
      if (!current?.enabled || !current.watch || broken(current) || stopped || !mayFire()) return;
      await poll(current, true);
      if (!stopped) await tick();
    }).catch((err: unknown) => console.error(`bean: watch "${routine.name}" post-run check failed`, err));
  };

  /** The single run (maxParallel 1, plain routines): one runRoutine call drains the queue.
   * Resolves with the run's status (a throw before a record exists counts as failed). A stopped
   * run is recorded but goes to no sink and triggers no post-run watch poll. */
  async function execute(routine: Routine, ctl: AbortController, opts: RunOpts, grace: boolean, budget?: ForceBudget): Promise<FillResult> {
    let run: RunOutcome = { status: "failed" };
    let stoppedRun = false;
    const live = beginRun(routine.name);
    try {
      await stamp(routine.name);
      const ran = await checkSinks(routine, await named(routine.name, ctl, undefined, () =>
        deps.runRoutine(routine, undefined, ctl.signal, deps.claimTodo ? laneClaim(routine, deps.claimTodo, grace, budget) : undefined, opts.retry, opts.handoffs, ...(opts.works ? [opts.works] : []))));
      stoppedRun = ran.stopped === true;
      const result = await commitRun(routine, ran, opts.lineage);
      run = outcomeOf(result);
      const save = (record: RunRecord): Promise<void> => appendAndPrune(routine.name, record, undefined, false, live);
      if (result.record.done && !stoppedRun) await settleDone(routine, result, run, opts, save);
      else {
        await save(result.record);
        if (!stoppedRun) await deliver(deps, routine, result, run, opts);
      }
    } catch (err) {
      console.error(`bean: routine "${routine.name}" run failed`, err);
    } finally {
      await dropRun(routine.name, live);
      settleStop(routine.name, ctl);
      release(routine, !stoppedRun);
    }
    return { runs: [run], stopped: stoppedRun };
  }

  /** Run now (#923): one slot, taken synchronously, runs exactly this todo — never the rest of the
   * queue, and its end starts no post-run poll or drain. A lost claim (a drain took it) frees the
   * slot with no run. Undefined = no free slot (nothing taken). */
  function runExact(routine: Routine, todoId: string, force: boolean): Promise<FillResult> | undefined {
    const claimById = deps.claimTodoById;
    if (!claimById || refuseRun(routine)) return undefined;
    running.set(routine.name, count(routine.name) + 1);
    let claimed = false;
    const once = (): Promise<TodoItem | undefined> => (claimed ? Promise.resolve(undefined) : (claimed = true, claimById(todoId)));
    return worker(routine, once, admit(routine.name), {}, false, ended(routine), force ? { left: 1 } : undefined);
  }

  /** A maxParallel worker: claim a todo, run it as its own run, repeat until nothing's pending.
   * `postRun` false = its end polls nothing (a Run-now run, #923).
   * A lost claim ends the worker with no bubble, record or digest. Resolves with one status per
   * claimed todo. */
  async function worker(routine: Routine, claim: (name: string) => Promise<TodoItem | undefined>, ctl: AbortController, opts: RunOpts, postRun: boolean, grace: boolean, budget?: ForceBudget): Promise<FillResult> {
    const runs: RunOutcome[] = [];
    let stoppedRun = false;
    // A stopped worker claims nothing more; a todo whose claim was in flight at the Stop still
    // goes to runRoutine, which fails it unrun (its signal is already aborted).
    // Each claim is admitted in the sprout's lane against the current definition: once a sibling's
    // done ended the sprout or a restore came in (either changes `until`), or it's archived, it stops.
    const admitted = laneClaim(routine, claim, grace, budget);
    const next = (): Promise<TodoItem | undefined> => (ctl.signal.aborted ? Promise.resolve(undefined) : admitted(routine.name));
    try {
      for (let todo = await next(); todo; todo = await next()) {
        const at = runs.push({ status: "failed" }) - 1; // replaced by the record's once the run returns
        const live = beginRun(routine.name);
        try {
          const ran = await checkSinks(routine, await named(routine.name, ctl, todo, async () => {
            // The todo is claimed: it runs even if the mark can't be saved.
            if (live) await updateState(routine.name, (s) => ({ ...(s ?? { history: [] }), ...marker(routine.name) }))
              .catch((err: unknown) => console.error(`bean: routine "${routine.name}" couldn't save its running mark`, err));
            return deps.runRoutine(routine, todo, ctl.signal);
          }));
          if (ran.stopped) stoppedRun = true;
          const result = await commitRun(routine, ran, opts.lineage);
          runs[at] = outcomeOf(result);
          const save = (record: RunRecord): Promise<void> => appendAndPrune(routine.name, record, undefined, true, live);
          if (result.record.done && !result.stopped) await settleDone(routine, result, runs[at]!, opts, save);
          else {
            await save(result.record);
            if (!result.stopped) await deliver(deps, routine, result, runs[at]!, opts);
          }
        } catch (err) {
          console.error(`bean: routine "${routine.name}" todo run failed`, err);
        } finally {
          await dropRun(routine.name, live);
        }
        void wakeHandoffs();
      }
    } catch (err) {
      console.error(`bean: routine "${routine.name}" claim failed`, err);
    } finally {
      const keep = count(routine.name) === 1 ? pendingKeep.get(routine.name) : undefined; // the last worker out
      if (keep) { pendingKeep.delete(routine.name); prune(routine.name, keep); }
      settleStop(routine.name, ctl);
      release(routine, postRun && runs.length > 0 && !stoppedRun);
    }
    return { runs, stopped: stoppedRun };
  }

  /** Commits a run whose route reached `done` (#980), in the sprout's lane. It ends the sprout only
   * when the definition still carries the generation (`until`) it was admitted with and this host
   * holds the lease: deliver, then pause with `until` = the run's finish and drop the queue. A
   * sibling that got there first (its ending changed `until`) or a restore since → delivered as an
   * ordinary run — recorded without `done` or the footer. A failed hand-off: the run turns
   * needs-attention, the sprout is paused with its queue kept for the owner — no automatic
   * re-delivery. `save` records the run (after the election, so only the winner's says done). */
  async function settleDone(routine: Routine, result: RoutineRunResult, run: RunOutcome, opts: RunOpts, save: (record: RunRecord) => Promise<void>): Promise<void> {
    const name = routine.name;
    const won = await withSprout(name, async () => {
      const c = await find(name);
      if (!c || c.until !== routine.until || !mayFire()) return false;
      await save(result.record);
      try {
        await deliver(deps, routine, result, run, opts);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        console.error(`bean: sprout "${name}" done delivery failed — paused`, err);
        run.status = "needs-attention";
        const key = result.record.id ?? result.record.startedAt;
        const line = `\n\n⚠ couldn't deliver this (${why.slice(0, 200)}) — paused with its queue kept`;
        await updateState(name, (s) => ({
          ...(s ?? { history: [] }),
          history: (s?.history ?? []).map((h) => ((h.id ?? h.startedAt) === key ? { ...h, status: "needs-attention" as const, digest: `${h.digest}${line}` } : h)),
        })).catch(() => {});
        await deps.saveRoutine?.({ ...c, enabled: false });
        return true;
      }
      await deps.saveRoutine?.({ ...c, enabled: false, until: result.record.finishedAt });
      await deps.dropPendingTodos?.(name);
      return true;
    });
    if (won) return;
    const ordinary = asOrdinary(result);
    await save(ordinary.record);
    await deliver(deps, routine, ordinary, run, opts);
  }

  /** A drain's claim, admitted in the sprout's lane against the current definition: it stops once
   * a sibling's done ended the sprout or a restore came in (either changes `until`), once it's
   * archived, and once its deadline passes — unless `grace`: the sprout had already ended when the
   * run was admitted (read synchronously at admission, before any await — only a run by hand gets
   * that, the tick never admits an ended sprout). Guards hold every claim, unless a forced run's
   * `budget` pays for it: shared by that run's workers, and once spent they stop. */
  function laneClaim(routine: Routine, claim: (name: string) => Promise<TodoItem | undefined>, grace: boolean, budget?: ForceBudget): (name: string) => Promise<TodoItem | undefined> {
    return (name) => withSprout(name, async () => {
      const c = await find(name);
      // Paused since admission (#1234): no further todos; a run by hand on a paused sprout keeps draining.
      const paused = routine.enabled && c?.enabled === false;
      // Broken since admission: the same, unless it was started by hand while broken.
      if (!c || paused || (!broken(routine) && broken(c)) || isArchived(c, now()) || c.until !== routine.until || (!grace && ended(c))) return undefined;
      if (budget ? budget.left <= 0 || forceProblem(c) : guardBlock(c)) return undefined;
      const todo = await claim(name);
      if (todo && budget) {
        budget.left--;
        try {
          consumeHeld(name); // an exact forced todo is the waiting slot's run too (fill already did it for the rest)
        } catch (err) {
          console.error(`bean: routine "${name}" couldn't consume its held slot`, err); // the todo is claimed: it must run
        }
      }
      return todo;
    });
  }

  /** Starts runs into the routine's free slots (maxParallel − live). The slots are taken
   * synchronously, before any await, so concurrent fills never overcommit. Resolves when the
   * started runs end, with one outcome per run they made. Each run/worker's Stop handle is
   * registered here, with its slot. `forced` = the owner confirmed one run past its guards: a
   * todo-driven sprout takes one todo, also when the hold has cleared by now. A waiting cron slot is consumed first (this run is it); if that can't be
   * saved it throws synchronously, so the caller's admission fails with nothing started. */
  function fill(routine: Routine, opts: RunOpts = {}, forced = false): Promise<FillResult> {
    consumeHeld(routine.name);
    return startRuns(routine, opts, forced);
  }
  async function startRuns(routine: Routine, opts: RunOpts, forced: boolean): Promise<FillResult> {
    const slots = deps.claimTodo ? parallelSlots(routine) : 1;
    const free = slots - count(routine.name);
    if (free <= 0) return { runs: [], stopped: false };
    const budget: ForceBudget | undefined = forced ? { left: 1 } : undefined;
    running.set(routine.name, count(routine.name) + free);
    const grace = ended(routine); // at admission, before any await (see laneClaim)
    if (slots === 1 || !deps.claimTodo) return execute(routine, admit(routine.name), opts, grace, budget);
    const claim = deps.claimTodo;
    const ctls = Array.from({ length: free }, () => admit(routine.name));
    await stamp(routine.name).catch((err: unknown) => console.error(`bean: routine "${routine.name}" stamp failed`, err));
    const all = await Promise.all(ctls.map((ctl) => worker(routine, claim, ctl, opts, true, grace, budget)));
    return { runs: all.flatMap((r) => r.runs), stopped: all.some((r) => r.stopped) };
  }

  /** Why a run can't start now (the same reasons Run now gives), or undefined. Synchronous, so a
   * caller can fill() right after with no await in between. */
  const refuseRun = (routine: Routine): string | undefined => {
    if (isArchived(routine, now())) return "it's archived — restore it first";
    if (routine.watch && routine.steps.length === 0) return "a notify-only watch has no steps to run — use Check now";
    const slots = deps.claimTodo ? parallelSlots(routine) : 1;
    const live = count(routine.name);
    if (live >= slots) return slots > 1 ? `${live}/${slots} running` : RUNNING_REASON;
    return undefined;
  };
  /** `refuseRun`, then the guards unless `force`. */
  const refuse = (routine: Routine, force: boolean): { reason: string; blocked?: GuardRefusal } | undefined => {
    const reason = refuseRun(routine) ?? (force ? forceProblem(routine) : undefined);
    if (reason) return { reason };
    const blocked = force ? undefined : guardBlock(routine);
    return blocked && { reason: blockReason(routine), blocked };
  };
  const noSuch = (name: string): string => `no sprout named "${name}"`;

  const pollDue = (routine: Routine & { watch: RoutineWatch }, state: RoutineState | undefined, at: Date): boolean =>
    !state?.lastPoll || new Date(state.lastPoll).getTime() + watchEveryMinutes(routine.watch) * 60_000 <= at.getTime();

  /** New items on a notify-only watch: the digest is built here (no model, no runRoutine) and
   * one RunRecord is written per fire, so the History tab shows it. */
  /** The fire's run id. Undefined = `lost()` turned true before delivery started (lease gone): nothing was delivered. */
  async function fireNotify(routine: Routine, items: WatchItem[], at: string, lost: () => boolean): Promise<string | undefined> {
    const id = randomUUID();
    const digest = watchDigest(items);
    const fired = await checkSinks(routine, {
      digest, results: [], record: { id, startedAt: at, finishedAt: now().toISOString(), status: "ok", digest, steps: [] },
    });
    await appendAndPrune(routine.name, fired.record, () => count(routine.name) > 0);
    // ponytail: a lease lost during the history save leaves that one record undelivered; the new
    // holder re-offers the items (not marked seen). Delivery itself, once started, can't be recalled.
    if (lost()) return undefined;
    await deps.deliverDigest(routine, fired);
    return id;
  }

  /** One poll: seed on first sight (fires nothing), otherwise diff against the seen-set.
   * Todo-driven watches only queue — the queue is the due signal tick() drains. */
  /** `auto` = a scheduled, post-run or handed-off poll: a lease lost or a shutdown mid-poll drops its
   * results with no side effects (nothing marked seen, so the new holder's next poll re-offers them).
   * Check now isn't. `reserved` = the caller (`runCheckPoll`) already holds `polling` and releases it. */
  async function poll(routine: Routine, auto = false, force = false, reserved = false): Promise<PollOutcome> {
    const watch = routine.watch;
    const lost = (): boolean => auto && (stopped || !mayFire());
    if (!watch || !deps.pollWatch || !deps.watchSeen) return { kind: "error", error: "watch polling isn't available" };
    if (auto && groupBlock(routine)) return { kind: "paused" }; // a paused group's watches aren't checked
    if (!reserved && polling.has(routine.name)) return { kind: "busy" };
    const at = now().toISOString();
    /** Why this poll's results no longer count against `current`, or undefined. */
    const dropped = (current: Routine | undefined): PollOutcome | undefined => {
      if (lost()) return { kind: "lost" };
      // Edited while this poll was in flight: these results belong to the old source — drop
      // them rather than seeding/stamping the new one with them. Ended, or restored (`until`
      // changed) since the poll started: stale — dropped, nothing marked seen.
      if (!current?.watch || watchSourceKey(current.watch) !== watchSourceKey(watch) || ended(current) || current.until !== routine.until) return { kind: "stale" };
      // Switched off, broken, or turned to or from notify-only: nothing automatic may act on it.
      if (auto && (!current.enabled || broken(current) || (current.steps.length === 0) !== (routine.steps.length === 0))) return { kind: "stale" };
      // Paused while this poll was in flight: dropped whole — nothing seen, seeded, or written to a signal.
      const paused = force ? undefined : groupBlock(current);
      return paused && { kind: "paused", blocked: paused };
    };
    // A failed check OR a failed hand-off (todo insert, digest delivery) is one failure: it
    // shows on the status line and counts toward the alarm, and nothing gets marked seen.
    // An automatic one whose definition changed meanwhile isn't: the old source's error isn't the new one's.
    const fail = (err: unknown): Promise<PollOutcome> => withSprout(routine.name, async () => {
      const error = err instanceof Error ? err.message : String(err);
      const gone = auto ? dropped(await find(routine.name).catch(() => routine)) : undefined;
      if (gone) return gone;
      const count = (failures.get(routine.name) ?? 0) + 1;
      failures.set(routine.name, count);
      if (count === ALARM_AFTER) deps.alarm?.(routine, error);
      await updateState(routine.name, (s) => ({ ...(s ?? { history: [] }), lastPoll: at, pollError: error })).catch(() => {});
      return { kind: "error", error };
    });
    if (!reserved) polling.add(routine.name);
    try {
      let items: WatchItem[];
      let writes: BoardReport = [];
      try {
        items = await deps.pollWatch(watch, (w) => { writes = w; });
      } catch (err) {
        return await fail(err);
      }
      // The hand-off is the poll's commit, in the sprout's lane against the current definition.
      return await withSprout(routine.name, () => handOff(items, writes));
    } catch (err) {
      console.error(`bean: watch "${routine.name}" poll failed`, err);
      return await fail(err);
    } finally {
      if (!reserved) {
        polling.delete(routine.name);
        wakeRecheck(routine.name);
      }
    }

    async function handOff(items: WatchItem[], writes: BoardReport): Promise<PollOutcome> {
      const current = await find(routine.name);
      const gone = dropped(current);
      if (gone || !current || !watch || !deps.watchSeen) return gone ?? { kind: "stale" };
      const unique = [...new Map(items.map((i) => [i.id, i])).values()];
      const ids = unique.map((i) => i.id);
      const source = watchSourceKey(watch);
      const blocked = force ? undefined : guardBlock(current);
      const onHold = blocked ? { blocked } : {};
      const polled = (): Promise<void> => {
        failures.delete(routine.name);
        return updateState(routine.name, (s) => ({ ...(s ?? { history: [] }), lastPoll: at, pollError: undefined }));
      };
      if (!deps.watchSeen.isSeeded(routine.name, source)) {
        deps.watchSeen.seed(routine.name, source, ids);
        await polled();
        return { kind: "seeded", noted: ids.length, ...onHold };
      }
      const notifyOnly = routine.steps.length === 0;
      const unseen = new Set(deps.watchSeen.unseen(routine.name, ids));
      const fresh = unique.filter((i) => unseen.has(i.id));
      const signals = judgeBatch(coordinationOf(current).writes.filter((d) => d.on === "poll"), writes, { sourceKind: "watch" });
      let runId: string | undefined;
      const notifyBlocked = blocked !== undefined && notifyOnly && fresh.length > 0; // left unseen, so the first poll after the hold delivers them
      // At-least-once: an item is marked seen with its todo, or after its digest is handed off, so a
      // crash or failed insert re-offers it next poll instead of silently dropping it.
      if (notifyOnly && fresh.length > 0 && !notifyBlocked) {
        runId = await fireNotify(routine, fresh, at, lost);
        if (runId === undefined) return { kind: "lost" };
      } else if (!notifyOnly) {
        for (const item of fresh) {
          if (lost()) return { kind: "lost" }; // the rest stay unseen for the new holder
          await deps.queueItems?.(routine.name, [item]);
        }
      }
      // Refresh seen_at for everything still there, except what's held back above.
      deps.watchSeen.markNew(routine.name, notifyBlocked ? ids.filter((id) => !unseen.has(id)) : ids);
      await polled();
      // Every live poll, new items or not — last, so a poll that failed anywhere above commits none.
      const signalsCommitted = commitSignals(routine.name, runId, signals) === "saved" && signals.signals.length > 0;
      const alreadySeen = unique.length - fresh.length;
      if (notifyBlocked) return { kind: "polled", newItems: 0, alreadySeen, notifyBlocked, signalsCommitted, ...onHold };
      const handed = fresh.length === 0 ? {} : notifyOnly ? { notified: true } : { queued: true };
      return { kind: "polled", newItems: fresh.length, alreadySeen, ...handed, signalsCommitted, ...onHold };
    }
  }

  /** Starts, or skips and reports, one pending one-time run whose time has come (#1760). True = started.
   * It's saved as cleared first, so a crash can't start it twice; a failed save throws with nothing started. */
  async function startOnce(name: string, once: NonNullable<RoutineSchedulerDeps["runOnce"]>, at: Date): Promise<boolean> {
    const taken = await withSprout(name, async () => {
      const routine = await find(name);
      let run: RunOnce | undefined;
      await withStates((all) => {
        const s = all[name];
        if (!mayFire() || !s?.runOnce || Date.parse(s.runOnce.at) > at.getTime()) return undefined;
        run = s.runOnce;
        return { ...all, [name]: { ...s, runOnce: undefined } };
      });
      return run && { run, routine };
    });
    if (!taken) return false;
    const { run, routine } = taken;
    let reason: RunOnceSkipReason;
    if (routine && isArchived(routine, now())) reason = "archived"; // before late: Run now refuses it too
    else if (at.getTime() - Date.parse(run.at) > RUN_ONCE_GRACE_MS) reason = "late";
    else if (!routine || !canRunOnce(routine)) reason = "changed";
    else if (!mayFire()) reason = "failed"; // the lease went while saving: another Bean may be running it
    else {
      try {
        const t = await once.start(name, run.origin);
        if (t.status === "started") return true;
        reason = t.status !== "refused" ? "failed" : t.blocked ? "held" : t.reason === RUNNING_REASON ? "running" : "failed";
      } catch (err) {
        console.error(`bean: sprout "${name}"'s one-time run failed to start`, err);
        reason = "failed";
      }
    }
    once.skipped({ name, at: run.at, reason });
    return false;
  }

  async function tick(): Promise<void> {
    if (sweeping) await sweeping;
    if (!mayFire()) return;
    // Flag candidates right after the routines load (before the states await) so an isRunning()
    // check made while a tick is still in flight sees them.
    const routines = await deps.loadRoutines();
    const seenAt = now();
    for (const r of routines) if (!r.enabled && r.cron) seenOff.set(r.name, seenAt);
    // A running watch still polls (and may fill free slots); a running cron routine waits — its
    // own run/workers already drain the queue. Past its `until`: never polled or run again —
    // still on = expired, which ends it below once idle (#980).
    const candidates = routines.filter((r) => r.enabled && !ended(r) && !checking.has(r.name) && (count(r.name) === 0 || r.watch));
    const token = Symbol("tick");
    for (const routine of candidates) checking.set(routine.name, token);
    const unflag = (): void => { for (const r of candidates) if (checking.get(r.name) === token) checking.delete(r.name); };
    const due: Routine[] = [];
    try {
      const states = await deps.loadStates();
      const nowT = now();
      // One-time runs first, judged at the same instant as the slots below: one that starts covers a
      // slot due in this tick. One that couldn't be cleared is still pending, so its slot waits for the next tick too.
      const once = deps.runOnce;
      const slotWaits = new Set<string>();
      if (once) {
        await Promise.all(Object.entries(states).filter(([, s]) => s.runOnce && Date.parse(s.runOnce.at) <= nowT.getTime()).map(async ([name]) => {
          try {
            if (await startOnce(name, once, nowT)) slotWaits.add(name);
          } catch (err) {
            slotWaits.add(name);
            console.error(`bean: sprout "${name}"'s one-time run wasn't started; trying again on the next tick`, err);
          }
        }));
      }
      // Runs start only after every poll in this pass, so one long run can't stall other watches.
      for (const routine of candidates) {
        if (slotWaits.has(routine.name)) continue;
        try {
          await consider(routine, states[routine.name], nowT);
        } catch (err) {
          // A transient failure (e.g. a SQLite lock in hasPendingTodos) skips this routine this tick.
          console.error(`bean: routine "${routine.name}" due check failed`, err);
        }
      }
      for (const r of routines) {
        // Switched off or off its schedule by a save that didn't settle this (a bot's own write).
        if ((!r.enabled || r.cron === undefined) && deps.heldSlots?.get(r.name)?.blockedSince !== undefined) await settleCurrent(r.name);
        if (isExpired(r, now())) await expire(r).catch((err: unknown) => console.error(`bean: sprout "${r.name}" expiry failed`, err));
      }
    } catch (err) {
      unflag();
      throw err;
    }
    // Due routines start together, each admitted in its lane against its current definition (fill
    // takes its slots synchronously, right as the flag clears). One a Run now started while this
    // tick was deciding (it dropped the flag) is already handled. A lease lost mid-tick admits nothing.
    const go = mayFire() ? due.filter((r) => checking.get(r.name) === token) : [];
    for (const r of candidates) if (!go.includes(r) && checking.get(r.name) === token) checking.delete(r.name);
    let started: ({ ran: Promise<FillResult> } | undefined)[];
    try {
      // Guards are read here, after this pass's polls: those may have just changed the signals.
      started = await Promise.all(go.map((r) => withSprout(r.name, async () => {
        const c = await find(r.name);
        const state = c?.cron !== undefined && c.requires !== undefined ? (await deps.loadStates())[r.name] : undefined;
        if (checking.get(r.name) !== token) return undefined;
        checking.delete(r.name);
        if (!c?.enabled || ended(c) || broken(c) || !mayFire()) return undefined;
        if (groupBlock(c)) return undefined; // paused since this pass looked: the next one skips the slot
        if (!guardBlock(c)) return { ran: fill(c) };
        hold(c, state);
        return undefined;
      }).catch((err: unknown) => { console.error(`bean: routine "${r.name}" admission failed`, err); return undefined; })));
    } finally {
      unflag();
    }
    await wakeHandoffs(); // after the polls and the due runs
    await Promise.all(started.map((s) => s?.ran));

    async function consider(routine: Routine, state: RoutineState | undefined, nowT: Date): Promise<void> {
      if (!mayFire()) return; // earlier polls this pass may be slow
      if (routine.watch) {
        if (broken(routine)) return;
        // No cron, no missed-marking: a watch is due when its queue has work. The window gates
        // scheduled polls only (read against now(), since earlier polls this pass may be slow);
        // a skipped poll leaves lastPoll/failures alone, and draining is never gated.
        if (pollDue({ ...routine, watch: routine.watch }, state, nowT) && inWatchWindow(routine.watch.window, now())) await poll(routine, true);
        const hasWork = routine.steps.length > 0 && routine.todoDriven && deps.hasPendingTodos
          ? await deps.hasPendingTodos(routine.name) : false;
        if (hasWork) due.push(routine);
        return;
      }
      if (routine.triggered && routine.cron === undefined) {
        // No schedule of its own, but todos waiting on it are work (#1666).
        if (!broken(routine) && routine.todoDriven && deps.hasPendingTodos && await deps.hasPendingTodos(routine.name)) due.push(routine);
        return;
      }
      // A missed slot whose move didn't save is never caught up (stamp() — a Run now — clears it).
      if (missedNames.has(routine.name)) return;
      const offAt = seenOff.get(routine.name);
      if (offAt) {
        // Turned back on: restart from now, like rebase() — unless a run or a restore's rebase
        // already did since the off sighting. Dropped only once saved: a failed write retries next tick.
        await updateState(routine.name, (s) => s?.lastRun && new Date(s.lastRun) >= offAt ? s
          : { ...(s ?? { history: [] }), lastRun: nowT.toISOString(), missed: undefined, pausedUntil: undefined }); // the tick's time: a slow poll before this mustn't skip a slot
        consumeHeld(routine.name);
        seenOff.delete(routine.name);
        return;
      }
      const held = deps.heldSlots?.get(routine.name);
      if (held && !sameSchedule(held, routine)) return settleCurrent(routine.name);
      if (held?.blockedSince !== undefined && !isWaiting(held, routine, state)) consumeHeld(routine.name); // its group was paused since
      if (!dueSlot(routine, state, nowT)) return;
      if (broken(routine) || groupBlock(routine) || (routine.todoDriven && deps.hasPendingTodos && !(await deps.hasPendingTodos(routine.name)))) {
        // Broken, its group paused, or an empty queue: consume the slot without a run — otherwise this stale due time
        // refires every tick forever (same shape as the missed/no-catch-up rule).
        await updateState(routine.name, (prior) => ({ ...(prior ?? { history: [] }), lastRun: now().toISOString(), missed: undefined }));
        consumeHeld(routine.name);
        return;
      }
      due.push(routine);
    }
  }

  // One delivery pass at a time; wakes that come before the next one starts share it.
  let passes: Promise<void> = Promise.resolve();
  let nextPass: Promise<void> | undefined;
  /** Delivers what the outbox holds. Never await it in a sprout's lane: it takes the targets' lanes. */
  function wakeHandoffs(): Promise<void> {
    if (!deps.handoffs) return Promise.resolve();
    const outbox = deps.handoffs;
    if (nextPass) return nextPass;
    nextPass = passes = passes.then(() => { nextPass = undefined; return deliverHandoffs(outbox); })
      .catch((err: unknown) => console.error("bean: delivering handoffs failed", err));
    return nextPass;
  }

  async function deliverHandoffs(outbox: HandoffDeps): Promise<void> {
    if (sweeping) await sweeping;
    if (stopped || !mayFire()) return;
    // Passes never overlap, so a row still `starting` here was left by a dead holder or a lost lease —
    // unless its check is still being made: those outlive the pass that launched them.
    if (!outbox.recover(now(), [...inFlightChecks])) return;
    const byTarget = new Map<string, HandoffRow[]>();
    for (const e of outbox.due()) {
      if (e.holdExpiresAt !== undefined && Date.parse(e.holdExpiresAt) <= now().getTime()) outbox.settle([e.id], "refused", "held too long", now());
      else if (e.hopCount > HANDOFF_MAX_HOPS) outbox.settle([e.id], "refused", HOP_CAP_REASON, now());
      else byTarget.set(e.target, [...(byTarget.get(e.target) ?? []), e]);
    }
    if (byTarget.size === 0) return;
    const all = await deps.loadRoutines();
    let queued = false;
    await Promise.all([...byTarget].map(async ([target, events]) => {
      try {
        // Tasks first: a start on the same sprout then finds them.
        for (const e of events) if (e.action === "queue" && await queueOn(outbox, e)) queued = true;
        const checks = events.filter((e) => e.action === "check");
        if (checks.length > 0) await checkFrom(outbox, target, checks, all);
        const starts = events.filter((e) => e.action === "start");
        if (starts.length > 0) await startFrom(outbox, target, starts, all);
      } catch (err) {
        console.error(`bean: handing off to "${target}" failed`, err);
      }
    }));
    // Not awaited: the tick waits for a pass of its own. A sprout on a schedule still waits for its slot.
    if (queued) void tick().catch((err: unknown) => console.error("bean: running queued handoffs failed", err));
  }

  /** Queues one `then: queue` task, in the target's lane so an ending sprout can't get one after its
   * queue is dropped. True = there's a new todo. What holds the target back holds its queue, not this. */
  function queueOn(outbox: HandoffDeps, e: HandoffRow): Promise<boolean> {
    return withSprout(e.target, async () => {
      const v = await judgeHandoff(e, await deps.loadRoutines());
      if ("go" in v) return (await outbox.queue(e, now())) === "queued";
      if (e.status !== v.status || e.reason !== v.reason) outbox.settle([e.id], v.status, v.reason, now());
      return false;
    });
  }

  /** The checks of one target that may go ahead now, longest chain first; the others are settled. Synchronous. */
  function openChecks(outbox: HandoffDeps, events: HandoffRow[], all: Routine[]): { e: HandoffRow; routine: Routine }[] {
    return [...events].sort((a, b) => b.hopCount - a.hopCount).flatMap((e) => {
      const v = judgeCheck(e, all);
      if ("go" in v) return [{ e, routine: v.go }];
      if (e.status !== v.status || e.reason !== v.reason) outbox.settle([e.id], v.status, v.reason, now());
      return [];
    });
  }

  /** One check of `target` for all its waiting handoffs. Resolves once it's launched, not made: a
   * source can take a minute, and the pass delivers everyone's handoffs. */
  async function checkFrom(outbox: HandoffDeps, target: string, events: HandoffRow[], all: Routine[]): Promise<void> {
    // Judged before the lane too: a poll handing its items off may hold it, and those only wait.
    const waitingChecks = openChecks(outbox, events, all).map((o) => o.e);
    if (waitingChecks.length === 0) return;
    const claimed = await withSprout(target, async () => {
      const open = openChecks(outbox, waitingChecks, await deps.loadRoutines());
      // Nothing below awaits, so no other poll can get in between the verdicts and the reservation.
      for (let lead = open.shift(); lead; lead = open.shift()) {
        const claim = outbox.claimChecks(lead.e.id, open.map((o) => o.e.id), now());
        if (claim.status === "gone") return undefined;
        if (claim.status !== "claimed") continue; // over its hourly cap: the next one may still go
        polling.add(target);
        for (const id of claim.ids) inFlightChecks.add(id);
        return { routine: lead.routine, ids: claim.ids };
      }
      return undefined;
    });
    if (claimed) void runCheckPoll(outbox, claimed.routine, claimed.ids);
  }

  /** Makes the check `checkFrom` reserved, outside the pass and the lane, and settles its handoffs
   * (`ids`, the lead first). Never rejects. */
  async function runCheckPoll(outbox: HandoffDeps, routine: Routine, ids: string[]): Promise<void> {
    const { name } = routine;
    let out: PollOutcome | undefined;
    try {
      out = await poll(routine, true, false, true);
      settleChecks(outbox, routine, ids, out);
    } catch (err) {
      console.error(`bean: settling the handed-off check of "${name}" failed`, err); // the next pass fails the rows
    } finally {
      for (const id of ids) inFlightChecks.delete(id);
      polling.delete(name);
    }
    if (out?.kind === "polled" && (out.queued || out.signalsCommitted)) {
      void tick().catch((err: unknown) => console.error(`bean: running what the check of "${name}" found failed`, err));
    }
    wakeRecheck(name);
  }

  function settleChecks(outbox: HandoffDeps, routine: Routine, ids: string[], out: PollOutcome): void {
    const [lead, ...followers] = ids;
    if (lead === undefined) return;
    switch (out.kind) {
      case "seeded": return outbox.settleCheckSuccess(lead, `first check of this source · noted ${out.noted} as already there`, followers, now());
      case "polled":
        if (out.notifyBlocked) return outbox.settle(ids, "held", blockReason(routine), now());
        return outbox.settleCheckSuccess(lead, checkedReason(out), followers, now());
      case "paused": return outbox.settle(ids, "held", GROUP_PAUSED_REASON, now());
      case "busy": return outbox.settle(ids, "held", ALREADY_CHECKING, now());
      case "stale":
        // Each follower is judged again against the new definition; only the lead's check was spent.
        outbox.settle([lead], "refused", CHANGED_REASON, now());
        if (followers.length > 0) outbox.settle(followers, "held", "re-checking after target change", now());
        recheckWanted.add(routine.name);
        return;
      case "lost": return; // the next holder's recovery fails them
      case "error": return outbox.settle(ids, "failed", `couldn't check its source · open ${routine.name} for the error`, now()); // never the error itself: it can carry a command's output
    }
  }

  /** One start of `target` for all its waiting handoffs, on the longest chain among them. */
  async function startFrom(outbox: HandoffDeps, target: string, events: HandoffRow[], all: Routine[]): Promise<void> {
    const open: HandoffRow[] = [];
    // Judged before reserving, so one that has to wait isn't at risk of a crash mid-start on every tick.
    for (const e of [...events].sort((a, b) => b.hopCount - a.hopCount)) {
      const v = await judgeHandoff(e, all);
      if ("go" in v) open.push(e);
      else if (e.status !== v.status || e.reason !== v.reason) outbox.settle([e.id], v.status, v.reason, now());
    }
    for (let e = open.shift(); e; e = open.shift()) {
      if (outbox.claim(e.id, now()) !== "claimed") continue;
      const { id, correlationId, hopCount } = e;
      const event = e;
      let out: { ran: Promise<FillResult>; wakes: boolean } | { status: "held" | "refused"; reason: string };
      try {
        out = await withSprout(target, async () => {
          const v = await judgeHandoff(event, await deps.loadRoutines());
          if (!("go" in v)) return v;
          checking.delete(target); // an in-flight tick's due decision for it is now stale
          return { ran: fill(v.go, { lineage: { correlationId, hopCount }, handoffs: [id, ...open.map((o) => o.id)] }), wakes: v.go.todoDriven === true }; // no await since judgeHandoff's last checks
        });
      } catch (err) {
        console.error(`bean: handoff to "${target}" couldn't start it`, err);
        outbox.settle([id], "failed", "it couldn't be started", now());
        return;
      }
      const rest = open.map((o) => o.id);
      if ("ran" in out) {
        void out.ran.catch((err: unknown) => console.error(`bean: routine "${target}" run failed`, err));
        outbox.settle([id], "delivered", undefined, now());
        outbox.settle(rest, "deduped", "another handoff started it at the same time", now());
        if (out.wakes) outbox.end([id, ...rest], now());
        return;
      }
      if (out.status === "held") return outbox.settle([id, ...rest], "held", out.reason, now());
      outbox.settle([id], "refused", out.reason, now());
    }
  }

  /** The part of a handoff's verdict every action shares: its edge and target, or why it never will. The source
   * may be off: a run that ended its sprout still hands off. */
  function judgeTarget(e: HandoffRow, all: Routine[]): { edge: HandoffEdge; target: Routine } | Verdict {
    const source = all.find((r) => r.name === e.source);
    const edge = source && coordinationOf(source).then.find((x) => x.id === e.edgeId);
    if (!edge) return refused("this handoff was removed");
    const target = all.find((r) => r.name === e.target);
    if (!target) return refused(`${e.target} doesn't exist`);
    if (isArchived(target, now())) return refused(`${e.target} is archived`);
    if (ended(target)) return refused(`${e.target} ended`);
    if (target.needsOwnerApproval) return refused(`${e.target} needs your approval first`);
    if (!target.enabled) return refused(`${e.target} is off`);
    if (broken(target)) return refused(`${e.target} needs fixing`);
    return { edge, target };
  }

  /** Whether a `check` may poll its target now, has to wait, or never will. A busy target or an empty
   * queue doesn't matter: a poll only queues. Synchronous, so the caller can reserve the poll right after. */
  function judgeCheck(e: HandoffRow, all: Routine[]): { go: Routine } | Verdict {
    const found = judgeTarget(e, all);
    if ("status" in found) return found;
    const { edge, target } = found;
    if (!target.watch) return refused(`${e.target} has no watch`);
    if (edge.action !== "check" || edge.target !== e.target || handoffHash(edge, target) !== e.definitionHash) return refused(CHANGED_REASON);
    if (stopped || !mayFire()) return held(NOT_RUNNING_REASON);
    if (groupBlock(target)) return held(GROUP_PAUSED_REASON);
    if (!inWatchWindow(target.watch.window, now())) return held(`outside ${e.target}'s hours`);
    if (target.steps.length === 0 && guardBlock(target)) return held(blockReason(target));
    if (polling.has(target.name)) {
      recheckWanted.add(target.name);
      return held(ALREADY_CHECKING);
    }
    return { go: target };
  }

  /** Whether a `start` or `queue` may go to its target now, has to wait, or never will. */
  async function judgeHandoff(e: HandoffRow, all: Routine[]): Promise<{ go: Routine } | Verdict> {
    const found = judgeTarget(e, all);
    if ("status" in found) return found;
    const { edge, target } = found;
    if (target.steps.length === 0) return refused(`${e.target} has no steps to run`);
    const stale = refused(CHANGED_REASON);
    if (e.action === "queue") {
      // Not the hash: the task was copied when the run ended, so other edits don't matter.
      if (edge.action !== "queue" || edge.target !== e.target) return stale;
      if (!target.todoDriven) return refused(`${e.target} doesn't take tasks`);
      if (e.createdBy !== undefined && !memberTodoEligible(target)) return refused(`${e.target} ${MEMBER_TODO_REFUSAL}`);
      return stopped || !mayFire() ? held(NOT_RUNNING_REASON) : { go: target };
    }
    if (handoffHash(edge, target) !== e.definitionHash) return stale;
    if (target.todoDriven && deps.hasPendingTodos && !(await deps.hasPendingTodos(target.name))) return refused(NOTHING_QUEUED_REASON);
    const pausedUntil = target.cron !== undefined ? (await deps.loadStates())[target.name]?.pausedUntil : undefined;
    // Nothing below awaits: the caller takes the slot right after.
    if (stopped || !mayFire()) return held(NOT_RUNNING_REASON);
    if (pausedUntil !== undefined && Date.parse(pausedUntil) > now().getTime()) return held(`${e.target} is paused`);
    if (target.watch && !inWatchWindow(target.watch.window, now())) return held(`outside ${e.target}'s hours`);
    if (guardBlock(target)) return held(blockReason(target));
    const busy = refuseRun(target);
    return busy ? held(busy) : { go: target };
  }

  /** `settleHeld` against the saved definition, in the sprout's lane. */
  function settleCurrent(name: string): Promise<void> {
    return withSprout(name, async () => {
      const c = await find(name);
      if (c && mayFire()) await settleHeld(c);
    });
  }

  /** Expiry (#980), the lease holder's tick, in the sprout's lane: post "Nothing by <date> —
   * extend?" to its sinks, then pause it and drop its queue. Waits until the sprout is idle (a live
   * run may still reach done). Post first: a crash in between posts again (at-least-once, like the
   * outbox); a failed post leaves it on, so the next tick tries again. No pause without
   * `saveRoutine` (it'd post every tick). */
  async function expire(routine: Routine): Promise<void> {
    if (!deps.saveRoutine) return;
    const save = deps.saveRoutine;
    await withSprout(routine.name, async () => {
      const c = await find(routine.name);
      if (!c || !isExpired(c, now()) || count(c.name) > 0 || !mayFire()) return;
      const at = now().toISOString();
      const onHold = heldOf(c)?.blockedSince !== undefined || guardBlock(c) !== undefined; // no signal names: sinks may be shared
      const digest = `Nothing by ${untilLabel(c.until)}${onHold ? " (it was on hold)" : ""} — extend?`;
      await deps.deliverDigest(c, { digest, results: [], ending: "expired", record: { startedAt: at, finishedAt: at, status: "ok", digest, steps: [] } });
      await save({ ...c, enabled: false });
      deps.heldSlots?.delete(c.name);
      await deps.dropPendingTodos?.(c.name);
    });
  }

  /** Records every run the last Bean left unfinished as failed, then tells the owner and each sprout's
   * destinations. Never re-runs one, nor starts what comes after it. Its state write must be the first
   * this scheduler queues at start(), so no new run's mark can replace an old one before it's read. */
  async function sweepInterrupted(): Promise<void> {
    const cut: { name: string; record: RunRecord }[] = [];
    await withStates((all) => {
      if (!mayFire()) return undefined;
      const next = { ...all };
      for (const [name, s] of Object.entries(all)) {
        if (s.runningSince === undefined || liveSince(name) !== undefined) continue; // ours is still going
        const record: RunRecord = {
          id: randomUUID(), startedAt: s.runningSince, finishedAt: now().toISOString(), status: "failed", digest: INTERRUPTED_DIGEST, steps: [],
        };
        cut.push({ name, record });
        next[name] = { ...appendRunRecord(s, record), runningSince: undefined };
      }
      return cut.length > 0 ? next : undefined;
    });
    if (cut.length === 0 || !mayFire()) return;
    const routines = await deps.loadRoutines().catch((err: unknown): Routine[] => {
      console.error("bean: loading sprouts to report interrupted runs failed", err);
      return [];
    });
    const interrupted = cut.map(({ name, record }): InterruptedSprout => {
      const routine = routines.find((r) => r.name === name);
      return { name, runId: record.id!, at: record.startedAt, chained: routine !== undefined && coordinationOf(routine).then.length > 0 };
    });
    deps.onInterrupted?.(interrupted); // first: one push for them all (#1979), not one each
    for (const { name, record } of cut) {
      const routine = routines.find((r) => r.name === name);
      // Not awaited: a slow destination mustn't hold up the first tick.
      if (routine) {
        void deps.deliverDigest(routine, { digest: record.digest, results: [], record })
          .catch((err: unknown) => console.error(`bean: sprout "${name}" couldn't deliver its interrupted run`, err));
      }
    }
  }

  /** Moves every enabled cron sprout whose slot passed while Bean was closed (base = lastRun,
   * fire < startedAt) — or that an earlier version left flagged `missed` — to its next slot
   * (lastRun = startedAt, flag cleared). The missed slot is never run: no catch-up by design. */
  async function sweepMissed(): Promise<void> {
    const routines = await deps.loadRoutines();
    const moved: string[] = [];
    const missed: MissedSprout[] = [];
    // Paused at start counts as seen off (#1564): a resume before the first tick restarts from then too.
    for (const r of routines) if (!r.enabled && r.cron) seenOff.set(r.name, startedAt);
    const states = await deps.loadStates();
    for (const routine of routines) {
      const state = states[routine.name];
      // Ended: never fired again (tick() expires it); a restore rebases it.
      if (!routine.enabled || !routine.cron || ended(routine)) continue;
      const held = heldOf(routine);
      if (isWaiting(held, routine, state) || !state?.lastRun) continue; // on hold isn't missed: the first tick runs it or keeps holding
      let at: Date;
      try {
        at = nextRun(routine.cron, scheduleBase(routine, state, held)); // a pause (#1565) moves the base past it
      } catch { continue; } // bad cron — ignore
      if (!state.missed && at.getTime() >= startedAt.getTime()) continue;
      // Every missed slot moves (a todo landing before the first tick mustn't catch it up); only
      // the notice skips a broken sprout, one whose group is paused, or a todo-driven one whose queue was empty — it'd have skipped that fire.
      moved.push(routine.name);
      missedNames.add(routine.name);
      const idle = broken(routine) || groupBlock(routine) !== undefined || (!state.missed && routine.todoDriven && deps.hasPendingTodos
        && !(await deps.hasPendingTodos(routine.name).catch(() => true)));
      if (!idle) missed.push({ name: routine.name, at: at.toISOString() });
    }
    if (moved.length === 0) return;
    const at = startedAt.toISOString();
    let saved = false;
    await withStates((all) => {
      if (!mayFire()) return undefined; // lost the lease: the new holder sweeps
      const next = { ...all };
      for (const name of moved) next[name] = { ...(next[name] ?? { history: [] }), lastRun: at, missed: undefined };
      saved = true;
      return next;
    });
    if (!saved) return;
    for (const name of moved) missedNames.delete(name);
    if (missed.length > 0 && mayFire()) deps.onMissed?.(missed);
  }

  async function check(name: string, routine: Routine | undefined, force: boolean): Promise<WatchCheckResult> {
    if (!routine?.watch || isArchived(routine, now())) return { newItems: 0, error: `no watch sprout named "${name}"` };
    if (!routine.enabled) return { newItems: 0, error: "enable the sprout first" };
    if (ended(routine)) return { newItems: 0, error: `it ended ${untilLabel(routine.until)} — give it a later end date first` };
    const problem = force ? forceProblem(routine) : undefined;
    if (problem) return { newItems: 0, error: problem };
    const paused = force ? undefined : groupBlock(routine);
    if (paused) return { newItems: 0, blocked: paused };
    const result = checkResult(await poll(routine, false, force));
    if (routine.steps.length === 0) return result;
    const failed = (err: unknown): void => console.error(`bean: watch "${name}" post-check run failed`, err);
    if (!force) {
      if (result.newItems > 0) void tick().catch(failed);
    } else if (await deps.hasPendingTodos?.(name)) { // queued by this check or an earlier one, while it was on hold
      const run = await startRunNow(name, {}, true);
      if (!run.started) return { ...result, error: result.error ?? run.reason };
      void run.done.catch(failed);
    }
    return result;
  }

  /** Admits a run now (refused only when every slot is taken) and resolves on admission; `done` is
   * the runs' end. Nested in an object so the lane never awaits it. `force` = past its guards, once
   * ("Run anyway"); it bypasses nothing else. */
  async function startRunNow(name: string, opts: Pick<RunOpts, "brief" | "works"> = {}, force = false): Promise<SchedulerAdmission> {
    const admitted = await withSprout(name, async () => {
      const routine = await find(name);
      if (!routine) return { reason: noSuch(name) };
      const verdict = refuse(routine, force);
      if (verdict) return verdict;
      checking.delete(name); // an in-flight tick's due decision for it is now stale
      return { run: fill(routine, opts, force) }; // no await between the check above and fill's synchronous slot grab
    });
    return "run" in admitted ? { started: true, done: admitted.run } : { started: false, ...admitted };
  }

  /** Admits a run from a failed run's last step (#1499): the sprout's newest run, re-checked here
   * against the current definition and saved attempts (`retryLastEligible`). A normal run otherwise —
   * new record, usual sinks. Resolves on admission, like `startRunNow`. */
  async function startRetryLast(name: string, runId: string, force = false): Promise<SchedulerAdmission> {
    const admitted = await withSprout(name, async () => {
      const routine = await find(name);
      if (!routine) return { reason: noSuch(name) };
      const newest = (await deps.loadStates())[name]?.history?.[0];
      if (!newest?.id || newest.id !== runId) return { reason: "only the sprout's latest run can retry its last step" };
      if (!deps.stepAttempts) return { reason: "retries aren't available here" };
      const check = retryLastEligible(routine, newest, deps.stepAttempts(runId));
      if (!check.ok) return { reason: check.reason };
      const verdict = refuse(routine, force); // after the awaits: nothing may take the slot before fill
      if (verdict) return verdict;
      checking.delete(name);
      return { run: fill(routine, { retry: check.seed }, force) }; // no await between the checks above and fill's slot grab
    });
    return "run" in admitted ? { started: true, done: admitted.run } : { started: false, ...admitted };
  }

  return {
    start(): void {
      // Side by side: sweepMissed must read who's paused now, not after the other's save (#1564).
      const sweep: Promise<void> = Promise.all([
        sweepInterrupted().catch((err: unknown) => console.error("bean: recording interrupted sprout runs failed", err)),
        sweepMissed().catch((err: unknown) => console.error("bean: moving missed sprouts to their next slot failed", err)),
      ])
        .then(() => { if (sweeping === sweep) sweeping = undefined; });
      sweeping = sweep;
      void wakeHandoffs(); // what the last holder left
      timer = setInterval(() => void tick(), TICK_MS);
    },
    /** Stops the routine's live runs (a no-op when idle): each in-flight step is cancelled, its
     * todo failed, pending todos stay pending, and the next scheduled fire still runs. `run` (a
     * `routineRunId`) = only that run; one that isn't live now stops nothing. */
    stopRuns(name: string, run?: string): void {
      for (const [ctl, id] of stops.get(name) ?? []) if (run === undefined || id === run) ctl.abort();
    },
    /** Shutdown — not a run's Stop (see stopRuns). */
    stop(): void {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    tick,
    /** The sprout's serial lane (#980) for the host's own admission/commit writes (save, restore,
     * todo retry). `fn` must not await anything that takes the lane (fill, enableWatch, a run). */
    withSprout,
    /** A cron sprout restored after it ended (#980): its schedule restarts from now — the next slot
     * fires, a slot that passed while it was ended is not caught up, and a stale missed flag goes. */
    async rebase(name: string): Promise<void> {
      await updateState(name, (s) => ({ ...(s ?? { history: [] }), lastRun: now().toISOString(), missed: undefined, pausedUntil: undefined }));
      consumeHeld(name);
      missedNames.delete(name);
    },
    /** After a save, in the sprout's lane: a held slot follows the new definition at once instead of on
     * the next tick, which settles it anyway if this fails or another host holds the lease. */
    async settleHeld(routine: Routine): Promise<void> {
      if (!mayFire()) return;
      await settleHeld(routine).catch((err: unknown) => console.error(`bean: sprout "${routine.name}"'s held slot didn't settle`, err));
    },
    /** The owner drops the waiting run they saw. False = that slot isn't the one waiting any more. */
    async dropHeld(name: string, slotAt: string): Promise<boolean> {
      return withSprout(name, async () => {
        if (!deps.heldSlots?.drop(name, slotAt)) return false;
        checking.delete(name); // an in-flight tick may have decided to run it
        return true;
      });
    },
    /** A cron sprout's dated pause (#1565), state only — the host checks the definition, in its lane.
     * `until` = no run before it; `skipNext` = until just past the next slot (a pause's first slot
     * when paused), or only the waiting slot when one is held; `resume` = clear it and restart from now like rebase(), so no stale slot runs. */
    async pause(routine: Routine, req: SchedulerPause): Promise<SchedulerPauseOutcome> {
      let out = { resumed: true } as SchedulerPauseOutcome; // assigned in the callback below
      await withStates((all) => {
        const s = all[routine.name];
        const base = s ?? { history: [] };
        if ("resume" in req) {
          if (!s?.pausedUntil || Date.parse(s.pausedUntil) <= now().getTime()) { out = { notPaused: true }; return undefined; }
          return { ...all, [routine.name]: { ...base, lastRun: now().toISOString(), missed: undefined, pausedUntil: undefined } };
        }
        let pausedUntil: string;
        const held = heldOf(routine);
        if ("skipNext" in req && isWaiting(held, routine, s)) {
          deps.heldSlots!.drop(routine.name, held.slotAt);
          out = { pausedUntil: new Date(Date.parse(held.slotAt) + 1).toISOString(), skipped: held.slotAt };
          return undefined;
        }
        if ("skipNext" in req) {
          // From now at the earliest: a slot already due (a run still going, a tick not yet here) isn't "next".
          const base = scheduleBase(routine, s);
          const slot = nextRun(routine.cron ?? "", base > now() ? base : now());
          pausedUntil = new Date(slot.getTime() + 1).toISOString();
          out = { pausedUntil, skipped: slot.toISOString() };
        } else {
          pausedUntil = req.until.toISOString();
          out = { pausedUntil };
        }
        return { ...all, [routine.name]: { ...base, missed: undefined, pausedUntil } };
      });
      if ("notPaused" in out) return out;
      if ("resumed" in out) missedNames.delete(routine.name);
      consumeHeld(routine.name);
      // Like startRunNow: an in-flight tick's due decision (made before this) is stale — it mustn't
      // admit a slot the pause just covered. A pending re-enable sighting would clear the new pause.
      checking.delete(routine.name);
      seenOff.delete(routine.name);
      return out;
    },
    /** Sets (or, `next` undefined, cancels) the pending one-time run (#1760), state only — the host checks the
     * request, in its lane. `seen` = the pending time the caller saw; false = another one is pending now, nothing written. */
    async setRunOnce(name: string, next: RunOnce | undefined, seen: string | undefined): Promise<boolean> {
      let ok = false;
      await withStates((all) => {
        const pending = all[name]?.runOnce?.at;
        ok = pending === undefined || seen === undefined ? pending === seen : Date.parse(pending) === Date.parse(seen);
        return ok ? { ...all, [name]: { ...(all[name] ?? { history: [] }), runOnce: next } } : undefined;
      });
      return ok;
    },
    /** Drops a deleted sprout's pending one-time run, so a new sprout of that name doesn't inherit it. */
    async clearRunOnce(name: string): Promise<void> {
      await withStates((all) => (all[name]?.runOnce ? { ...all, [name]: { ...all[name], runOnce: undefined } } : undefined));
    },
    /** Resolves once every queued .state.json write has landed (shutdown: stop(), then await this). */
    settle: (): Promise<void> => stateChain.then(() => {}),
    isRunning: (name: string): boolean => count(name) > 0 || checking.has(name),
    /** Live runs of the routine (its taken slots) — the panel's "2/3 running". */
    runningCount: count,
    /** Routines with a taken slot — from the instant fill() admits a run, before its status bubble
     * exists (a core update's busy check, #837). */
    runningNames: (): string[] => [...running].filter(([, n]) => n > 0).map(([name]) => name),
    pollFailures: (name: string): number => failures.get(name) ?? 0,
    /** Refuses only when every slot is taken; otherwise fills the free ones and resolves once
     * they finish, with their worst status and each run's outcome (none when no run happened) and
     * whether one was stopped. `brief` = each outcome carries its run's brief. */
    startRunNow,
    startRetryLast,
    /** `startRunNow`, resolving once its runs finish: their worst status, each run's outcome (none when
     * no run happened) and whether one was stopped. `brief` = each outcome carries its run's brief. */
    async runNow(name: string, opts: { brief?: boolean } = {}, force = false): Promise<{ started: boolean; reason?: string; blocked?: GuardRefusal; status?: RunStatus; runs?: RunOutcome[]; stopped?: true }> {
      return finished(await startRunNow(name, opts, force));
    },
    /** `startRetryLast`, resolving once the run ends (as `runNow`). */
    async retryLast(name: string, runId: string, force = false): Promise<{ started: boolean; reason?: string; blocked?: GuardRefusal; status?: RunStatus; runs?: RunOutcome[]; stopped?: true }> {
      return finished(await startRetryLast(name, runId, force));
    },
    /** Poll a watch right now, ignoring its window (runNow doesn't poll). New todo-driven items
     * drain via a tick. `force` = past its guards, once: new items are delivered, or one todo runs. */
    async checkNow(name: string, force = false): Promise<WatchCheckResult> {
      return check(name, (await deps.loadRoutines()).find((r) => r.name === name), force);
    },
    /** Run or check (pick with `sproutTriggerAction`), answering as soon as the run is admitted:
     * `done` resolves when every slot this call took has finished. A run also refuses a
     * todo-driven sprout whose queue is empty (runNow would start a no-op drain). */
    async trigger(name: string, action: "run" | "check", opts: RunOpts = {}, force = false): Promise<TriggerResult> {
      if (action === "check") {
        const routine = await find(name);
        if (!routine) return { status: "refused", reason: noSuch(name) };
        return { status: "checked", result: await check(name, routine, force) };
      }
      return withSprout(name, async (): Promise<TriggerResult> => {
        const routine = await find(name);
        if (!routine) return { status: "refused", reason: noSuch(name) };
        if (isArchived(routine, now())) return { status: "refused", reason: refuseRun(routine)! };
        if (routine.todoDriven && routine.steps.length > 0 && deps.hasPendingTodos && !(await deps.hasPendingTodos(name))) {
          return { status: "refused", reason: "queue's empty now" };
        }
        const verdict = refuse(routine, force);
        if (verdict) return { status: "refused", ...verdict };
        checking.delete(name);
        return { status: "started", done: fill(routine, opts, force).then((r) => triggerOutcome(r.runs)) }; // fill takes its slots synchronously
      });
    },
    /** Run now for one queued todo (#923, `todoId` already at the queue's front): runs only it in a
     * free slot (`started`), or, every slot busy, leaves it first in line — the running drain or
     * worker takes it next, else the next freed slot runs it (`next`). Never stops a running task.
     * On hold, it's refused and stays queued, unless `force`: then this one todo runs. */
    async runTodo(name: string, todoId: string, force = false): Promise<TriggerResult> {
      return withSprout(name, async (): Promise<TriggerResult> => {
        const routine = await find(name);
        if (!routine) return { status: "refused", reason: noSuch(name) };
        // An answer on a plain sprout (#1135): a normal run, which claims every pending answer.
        // Already running = `next`: the answer waits for the run after this one.
        if (!routine.todoDriven && takesAnswers(routine)) {
          const verdict = refuse(routine, force);
          if (verdict) return isArchived(routine, now()) || verdict.blocked || (force && forceProblem(routine)) ? { status: "refused", ...verdict } : { status: "next" };
          checking.delete(name);
          return { status: "started", done: fill(routine).then((r) => triggerOutcome(r.runs)) };
        }
        if (!routine.todoDriven || routine.steps.length === 0 || !deps.claimTodoById) return { status: "refused", reason: `"${name}" doesn't take tasks` };
        // Not "next in line": an archived sprout has no slot coming for it.
        if (isArchived(routine, now())) return { status: "refused", reason: refuseRun(routine)! };
        const problem = force ? forceProblem(routine) : undefined;
        if (problem) return { status: "refused", reason: problem };
        const blocked = force ? undefined : guardBlock(routine);
        if (blocked) return { status: "refused", reason: blockReason(routine), blocked };
        const run = runExact(routine, todoId, force); // no await between the load above and the slot grab
        if (run) {
          checking.delete(name);
          return { status: "started", done: run.then((r) => triggerOutcome(r.runs)) };
        }
        waiting.set(name, [...(waiting.get(name) ?? []), { id: todoId, force }]);
        return { status: "next" };
      });
    },
    /** Enable from review: check the source again, seed from THAT check (not the build-time
     * preview), optionally queue what's already there, then save enabled. Also the restore path of
     * an ended watch (#980): `until` = its new end (`null` clears it) — refused while the end it
     * would run with has passed; items published while it was off aren't judged. The seed, the new
     * `until` and `enabled` are committed together in the lane, only after the check succeeded —
     * a failed check leaves it as it was. `expect` (a conversational extension, #1236) = the definition
     * the caller decided on: the commit refuses if it changed meanwhile (a pause, a `done` ending, an
     * expiry) or this host no longer holds the scheduler lease. */
    async enableWatch(name: string, queueExisting: boolean, until?: string | null, expect?: Routine): Promise<{ count: number; alreadyEnabled?: true }> {
      const found = await find(name);
      if (!found?.watch) throw new Error(`no watch sprout named "${name}"`);
      const [problem] = describeCoordinationErrors(found);
      if (problem) throw new Error(`"${name}" can't be turned on until it's fixed: ${problem}`);
      const watch = found.watch;
      // A plain Enable retried after its answer was lost (a dropped SSH link, #1535) is a no-op: the first
      // one already queued and seeded. A restore or an extension (`until`/`expect`) is never short-circuited.
      const plain = until === undefined && expect === undefined;
      const done = (r: Routine | undefined): boolean =>
        plain && !!r?.enabled && !!r.watch && !!deps.watchSeen?.isSeeded(name, watchSourceKey(r.watch));
      if (done(found)) return { count: 0, alreadyEnabled: true };
      if (typeof until === "string" && untilTime(until) === undefined) throw new Error("until must be a date (YYYY-MM-DD) or an ISO date-time");
      const end = until === undefined ? found.until : until ?? undefined;
      if (hasEnded({ until: end }, now())) throw new Error(`its end date has passed — pick a later one to turn "${name}" back on`);
      if (!deps.pollWatch || !deps.watchSeen || !deps.saveRoutine) throw new Error("watch polling isn't available");
      const [seen, save] = [deps.watchSeen, deps.saveRoutine];
      if (polling.has(name)) throw new Error("already checking — try again in a moment");
      polling.add(name);
      try {
        const at = now().toISOString();
        const items = [...new Map((await deps.pollWatch(watch)).map((i) => [i.id, i])).values()];
        return await withSprout(name, async (): Promise<{ count: number; alreadyEnabled?: true }> => {
          const cur = await find(name);
          // A concurrent Enable committed while this one polled.
          if (cur?.watch && watchSourceKey(cur.watch) === watchSourceKey(watch) && done(cur)) return { count: 0, alreadyEnabled: true };
          if (!cur?.watch || watchSourceKey(cur.watch) !== watchSourceKey(watch)
            || (expect && JSON.stringify(cur) !== JSON.stringify(expect))) throw new Error(`"${name}" changed while I was checking — try again`);
          if (expect && !mayFire()) throw new Error("this Bean isn't running sprouts right now — try again");
          // Queued and seeded together: a crash or failed insert leaves nothing queued and the watch
          // unseeded (still "needs review"), so the opted-in items are re-offered once, not lost or doubled.
          if (queueExisting && cur.todoDriven && cur.steps.length > 0 && deps.queueItems) await deps.queueItems(name, items, watchSourceKey(watch));
          else seen.seed(name, watchSourceKey(watch), items.map((i) => i.id));
          failures.delete(name);
          await updateState(name, (s) => ({ ...(s ?? { history: [] }), lastPoll: at, pollError: undefined }));
          // Owner-only (desktop, Home, the owner's extension): turning it on approves an admin's draft (#1254).
          const { until: _, needsOwnerApproval: _approval, ...rest } = cur;
          await save({ ...rest, ...(end !== undefined ? { until: end } : {}), enabled: true });
          return { count: items.length };
        });
      } finally {
        polling.delete(name);
        wakeRecheck(name);
      }
    },
  };
}
