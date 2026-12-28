import { canRunOnce, coordinationCatalogProblems, describeCoordinationErrors, endedView, extendUntilProblem, findLiveSprout, hasEnded, ownerApproved, parsePauseRequest, parseRunOnceRequest, resumeOnProblem, runOnceEndProblem, sproutStanding } from "@bean/core";
import type {
  CoordinationProblem, GroupHold, GuardRefusal, HeldCronSlot, SignalEntry, SignalRejection, SproutStanding,
  SchedulerPause, SchedulerPauseOutcome, SproutExtendResult, SproutPauseResult, SproutRunOnceResult, RunOnce, RunOnceOrigin, BuildStage, Routine, RoutineAsks, RoutineBrief, RoutineSave, RoutineState, RoutineWatch, RunRecord, StepKind, WatchCheckResult, WatchItem,
} from "@bean/core";
import { boundStanding } from "./coordination.js";

/** One in-flight (or failed) build, as the Routines list and the 2b screen show it. A successful
 * build leaves no entry: the saved-disabled routine itself is the "needs review" row. */
export interface RoutineBuildView {
  name: string;
  brief: RoutineBrief;
  status: "building" | "failed";
  stage: BuildStage;
  detail?: string;
  startedAt: string;
  error?: string;
  exitCode?: number;
}

export interface RoutineStateView {
  lastRun?: string; missed?: boolean; history: RunRecord[]; running: boolean;
  /** Live runs (taken slots); `running` also covers a tick still deciding. */
  runningCount: number;
  /** Todo-driven routines only. */
  queue?: { pending: number; running: number };
  /** Watch routines only. */
  lastPoll?: string; pollError?: string; pollFailures?: number;
  /** false = never enabled since its source was set — the list shows "needs review". */
  seeded?: boolean;
  /** Ended (off, past its `until`), in core time (#983): `archived` = the panel's Archived section. */
  ended?: { archived: boolean; text: string };
  /** In-force dated pause (#1565), ISO: no run before it. */
  pausedUntil?: string;
  /** The pending one-time run's time (#1760), ISO. */
  runOnce?: { at: string };
  /** The id of the newest run when its last step alone can be retried (#1499, `retryLastEligible`). */
  retryLast?: string;
  /** Sinks that won't deliver (#1221: a retired owner-DM or Home sink, a DM or unknown destination,
   * notify with no desktop), after any coordination errors that stop its automatic runs — listed under Needs fixing. Absent = none. */
  sinkProblems?: string[];
  /** What's wrong with how it's wired to other sprouts, handoffs a cap stopped included. Names signals:
   * owner only. Absent = nothing. */
  coordinationProblems?: Omit<CoordinationProblem, "routine">[];
  /** Where it stands now, at most 1 KiB. Names signals: owner only. Absent = an older core. */
  standing?: SproutStanding;
  /** Signal writes refused because it doesn't declare them, not yet dismissed. Absent = none. */
  rejectedWrites?: number;
  /** Not a sprout: a file in the sprouts folder that doesn't load, and why. Its key starts with "/",
   * which no sprout name can. */
  unreadable?: { file: string; error: string };
}

/** One executed step of a run, for the Dashboard's full-output view. `resume` is Bean's own
 * resume command for a delegate session (never model-written). */
export interface StepAttemptView {
  stepIndex: number; stepId?: string; round: number; kind: StepKind; cli?: string;
  /** The todo this attempt ran for — what the Dashboard's Retry re-queues. */
  todoId?: string;
  ok: boolean; verdict?: string; output: string; resume?: string;
  /** `output` was cut to its tail to fit a remote frame (#1534). */
  truncated?: true;
}

/** A run-now/retry answer: on admission, never the run's end (#1534) — the panels poll `routinesState`. */
export type Admission = { started: true } | { started: false; reason: string; blocked?: GuardRefusal };

/** Who a chatops sink with no channel reaches (counts only — the app can't look up names). */
export interface SinkRecipients { discord?: number; teams?: number }
export interface BriefDraft { brief: RoutineBrief; tools: string[] }

/** Watch + builder verbs. Optional so tests (and a boot without them) can omit the lot. */
export interface RoutineWatchDeps {
  isSeeded: (routine: Routine) => boolean;
  pollFailures: (name: string) => number;
  checkNow: (name: string, force?: boolean) => Promise<WatchCheckResult>;
  previewWatch: (watch: RoutineWatch) => Promise<WatchItem[]>;
  /** `expect` = commit only while the definition still equals it and this host holds the lease. */
  enableWatch: (name: string, queueExisting: boolean, until?: string | null, expect?: Routine) => Promise<{ count: number; alreadyEnabled?: true }>;
  sinkRecipients: () => Promise<SinkRecipients>;
  draftBrief: (sentence: string, previous?: RoutineBrief) => Promise<BriefDraft>;
  builds: {
    list: () => RoutineBuildView[];
    start: (brief: RoutineBrief) => Promise<void>;
    cancel: (name: string) => void;
    dismiss: (name: string) => void;
  };
}

export interface RoutineHandlerDeps {
  loadRoutines: () => Promise<Routine[]>;
  saveRoutine: (routine: Routine) => Promise<void>;
  /** The routine host's `sinkProblems`, shown on each sprout's state. Absent = none. */
  sinkProblems?: (routine: Routine) => Promise<string[]>;
  /** Handoffs a cap stopped lately (core's `handoffProblems`). Absent = none. */
  handoffProblems?: () => CoordinationProblem[];
  /** What standing reads from bean.db. Absent = no signals. */
  board?: { signals: () => Promise<SignalEntry[]>; heldSlots: () => HeldCronSlot[]; rejections: () => SignalRejection[]; groups?: () => GroupHold[] };
  /** Files that don't load as sprouts (core's `unreadableRoutineFiles`). */
  unreadable?: () => Promise<{ file: string; error: string }[]>;
  /** The scheduler's `dropHeld`. */
  dropHeld?: (name: string, slotAt: string) => Promise<boolean>;
  deleteRoutine: (name: string) => Promise<void>;
  loadStates: () => Promise<Record<string, RoutineState>>;
  isRunning: (name: string) => boolean;
  runningCount: (name: string) => number;
  queueCounts?: (name: string) => Promise<{ pending: number; running: number }>;
  /** Admits a run (the scheduler's `startRunNow`); resolves on admission. `force` = past its
   * guards, once ("Run anyway"). */
  runNow: (name: string, force?: boolean) => Promise<Admission>;
  /** Admits `runId` again from its last step (the scheduler's `startRetryLast`, which re-checks eligibility). */
  retryLast?: (name: string, runId: string, force?: boolean) => Promise<Admission>;
  /** Whether `run`'s last step can be retried now (`retryLastEligible` against its saved attempts). */
  canRetryLast?: (routine: Routine, run: RunRecord) => boolean;
  /** Stops the sprout's live runs (the scheduler's `stopRuns`), or only `run` (a bubble's id); only called for a running name. */
  stopRuns?: (name: string, run?: string) => void;
  onRoutineDeleted?: (name: string) => Promise<void>;
  /** A run's step attempts (bean.db), oldest first. */
  attempts?: (runId: string) => StepAttemptView[];
  watch?: RoutineWatchDeps;
  /** The scheduler's per-sprout lane (#980): saves serialize with its admissions and endings.
   * Absent = no lane (tests). */
  withSprout?: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  /** Restarts a restored cron sprout's schedule from now (the scheduler's `rebase`). */
  rebase?: (name: string) => Promise<void>;
  /** After a save, in the lane: a held cron slot follows the new definition (the scheduler's `settleHeld`). */
  settleHeld?: (routine: Routine) => Promise<void>;
  /** A dated pause's state change (#1565): the scheduler's `pause`, called in the sprout's lane. */
  pause?: (routine: Routine, req: SchedulerPause) => Promise<SchedulerPauseOutcome>;
  /** The pending one-time run (#1760): the scheduler's `setRunOnce` and `clearRunOnce`, called in the sprout's lane. */
  runOnce?: {
    set: (name: string, next: RunOnce | undefined, seen: string | undefined) => Promise<boolean>;
    clear: (name: string) => Promise<void>;
  };
  /** This host holds the scheduler lease: a conversational extension (#1236) commits only here. Absent = yes. */
  held?: () => boolean;
}

export function buildRoutineHandlers(deps: RoutineHandlerDeps) {
  const watch = (): RoutineWatchDeps => {
    if (!deps.watch) throw new Error("watch sprouts aren't available");
    return deps.watch;
  };
  const save = async (saved: RoutineSave, card?: { prior: string | undefined }): Promise<"saved" | "changed"> => {
    // Every caller is the owner (Sprouts panel, Home, desktop drafts): their save approves a
    // chatops admin's draft (#1254).
    const { asks: sent, ...rest } = saved;
    const approved = ownerApproved(rest);
    const lane = deps.withSprout ?? (<T>(_: string, fn: () => Promise<T>) => fn());
    // Turning an ended sprout (off, past its `until`) back on (#980): its end must be later (or
    // cleared), or it would only expire again on the next tick. An ended watch restores through
    // enableWatch, which re-seeds from now (items published while it was off aren't judged) and
    // commits the new end with `enabled` only once that check succeeded — until then it stays ended.
    const outcome = await lane(approved.name, async (): Promise<"saved" | "changed" | "restore-watch"> => {
      const now = new Date();
      const prior = (await deps.loadRoutines()).find((r) => r.name === approved.name);
      if (card && (prior === undefined ? undefined : JSON.stringify(prior)) !== card.prior) return "changed";
      // Not sent = a shell from before `asks`: it must not drop what it doesn't know.
      const asks: RoutineAsks | null | undefined = sent === undefined ? prior?.asks : sent;
      const routine: Routine = { ...approved, ...(asks !== undefined && asks !== null ? { asks } : {}) };
      const priorEnded = prior !== undefined && !prior.enabled && hasEnded(prior, now);
      // A later end only comes back with the switch (#983): saved while still off, the next Enable
      // would skip the restore below and a watch would keep its old seen-set.
      if (priorEnded && !routine.enabled && !hasEnded(routine, now)) {
        throw new Error(`"${routine.name}" ended — Restore it to give it a later end date`);
      }
      if (routine.enabled) {
        if (prior && priorEnded) {
          if (hasEnded(routine, now)) throw new Error(`"${routine.name}" ended — give it a later end date to turn it back on`);
          if (routine.watch && deps.watch) {
            const { until: _, ...rest } = routine;
            await deps.saveRoutine({ ...rest, ...(prior.until !== undefined ? { until: prior.until } : {}), enabled: false });
            return "restore-watch";
          }
          // A cron sprout: its schedule restarts from now — no catch-up of a slot passed while ended.
          await deps.saveRoutine(routine);
          await deps.rebase?.(routine.name);
          return "saved";
        }
      }
      await deps.saveRoutine(routine);
      await deps.settleHeld?.(routine);
      return "saved";
    });
    // Outside the lane: enableWatch takes it for its own commit.
    if (outcome !== "restore-watch") return outcome;
    await watch().enableWatch(approved.name, false, approved.until ?? null);
    return "saved";
  };
  return {
    list: (): Promise<Routine[]> => deps.loadRoutines(),
    save: async (saved: RoutineSave): Promise<void> => { await save(saved); },
    /** A confirmed chat draft (#1664): saved like `save`, but only while the sprout's saved definition
     * is still `prior` (its JSON; absent = no such sprout), checked in the lane. */
    replace: (routine: Routine, prior: string | undefined): Promise<"saved" | "changed"> => save(routine, { prior }),
    /** A conversational new end date (#1236) — Home and, over the sprout bridge, the owner's DMs.
     * Active and unexpired: only `until` changes. A paused or expired watch (still on past its end
     * too) re-seeds through enableWatch, its commit revalidated against the definition decided here.
     * A paused or expired cron turns back on with its schedule restarted from now (no catch-up). */
    extend: async (name: string, until: string): Promise<SproutExtendResult> => {
      const invalid = extendUntilProblem(until, new Date());
      if (invalid) return { status: "refused", reason: "invalid", detail: invalid };
      const standby: SproutExtendResult = { status: "refused", reason: "standby" };
      if (deps.held && !deps.held()) return standby;
      const lane = deps.withSprout ?? (<T>(_: string, fn: () => Promise<T>) => fn());
      try {
        const step = await lane(name, async (): Promise<SproutExtendResult | { watch: Routine; done: SproutExtendResult }> => {
          const now = new Date();
          const cur = findLiveSprout(await deps.loadRoutines(), name, now);
          if (!cur) return { status: "refused", reason: "missing" };
          if (deps.held && !deps.held()) return standby;
          const done: SproutExtendResult = { status: "extended", name: cur.name, until, ...(cur.until !== undefined ? { prior: cur.until } : {}) };
          if (cur.enabled && !hasEnded(cur, now)) {
            await deps.saveRoutine({ ...ownerApproved(cur), until });
            return done;
          }
          if (cur.watch && deps.watch) return { watch: cur, done };
          await deps.saveRoutine({ ...ownerApproved(cur), enabled: true, until });
          await deps.rebase?.(cur.name);
          return done;
        });
        if (!("watch" in step)) return step;
        // Outside the lane: enableWatch polls first, then takes the lane for its own commit.
        await deps.watch!.enableWatch(step.watch.name, false, until, step.watch);
        return step.done;
      } catch (err) {
        return { status: "refused", reason: "failed", detail: err instanceof Error ? err.message : String(err) };
      }
    },
    /** A dated pause / skip-next / resume (#1565) — Home, the shell, and over the sprout bridge the owner's
     * DMs. Cron sprouts that are on only; the definition never changes (the pause is runtime state). */
    pause: async (name: unknown, opts: unknown): Promise<SproutPauseResult> => {
      const req = parsePauseRequest(opts);
      if (typeof name !== "string" || !name || !req) return { status: "refused", reason: "invalid", detail: "pass a sprout name and one of resumeOn, skipNext or resume" };
      if ("resumeOn" in req) {
        const invalid = resumeOnProblem(req.resumeOn, new Date());
        if (invalid) return { status: "refused", reason: "invalid", detail: invalid };
      }
      const standby: SproutPauseResult = { status: "refused", reason: "standby" };
      if (deps.held && !deps.held()) return standby;
      if (!deps.pause) return { status: "refused", reason: "unavailable" };
      const pause = deps.pause;
      const lane = deps.withSprout ?? (<T>(_: string, fn: () => Promise<T>) => fn());
      try {
        // The lane is per canonical name: resolve the owner's spelling first, then re-check inside.
        const canonical = findLiveSprout(await deps.loadRoutines(), name, new Date())?.name ?? name;
        return await lane(canonical, async (): Promise<SproutPauseResult> => {
          const now = new Date();
          const cur = findLiveSprout(await deps.loadRoutines(), canonical, now);
          if (!cur) return { status: "refused", reason: "missing" };
          if (deps.held && !deps.held()) return standby;
          if (cur.watch) return { status: "refused", reason: "watch" };
          if (cur.triggered && !cur.cron) return { status: "refused", reason: "triggered" };
          if (hasEnded(cur, now)) return { status: "refused", reason: "ended" };
          if (cur.schedulePending) return { status: "refused", reason: "unscheduled" };
          if (!cur.enabled || !cur.cron) return { status: "refused", reason: "off" };
          const [y, m, d] = "resumeOn" in req ? req.resumeOn.split("-").map(Number) : [];
          const out = await pause(cur, "resumeOn" in req ? { until: new Date(y!, m! - 1, d!) } : req);
          if ("notPaused" in out) return { status: "refused", reason: "unpaused" };
          if ("resumed" in out) return { status: "resumed", name: cur.name };
          return { status: "paused", name: cur.name, until: out.pausedUntil, ...(out.skipped !== undefined ? { skipped: out.skipped } : {}) };
        });
      } catch (err) {
        return { status: "refused", reason: "failed", detail: err instanceof Error ? err.message : String(err) };
      }
    },
    /** Sets or cancels a sprout's one pending one-time run (#1760). Runtime state only: its schedule, switch
     * and pause stay as they are. `origin` = where the result also goes — the host's word, never the shell's. */
    runOnce: async (name: unknown, request: unknown, origin: RunOnceOrigin): Promise<SproutRunOnceResult> => {
      if (typeof name !== "string" || !name) return { status: "refused", reason: "invalid", detail: "pass a sprout name" };
      const req = parseRunOnceRequest(request, new Date());
      if ("problem" in req) return { status: "refused", reason: "invalid", detail: req.problem };
      const standby: SproutRunOnceResult = { status: "refused", reason: "standby" };
      if (deps.held && !deps.held()) return standby;
      if (!deps.runOnce) return { status: "refused", reason: "unavailable" };
      const { set } = deps.runOnce;
      const lane = deps.withSprout ?? (<T>(_: string, fn: () => Promise<T>) => fn());
      try {
        const canonical = findLiveSprout(await deps.loadRoutines(), name, new Date())?.name ?? name;
        return await lane(canonical, async (): Promise<SproutRunOnceResult> => {
          const all = await deps.loadRoutines();
          // An archived sprout's pending run can still be cancelled.
          const cur = "cancel" in req ? all.find((r) => r.name === canonical) : findLiveSprout(all, canonical, new Date());
          if (!cur) return { status: "refused", reason: "missing" };
          if (deps.held && !deps.held()) return standby;
          if ("cancel" in req) {
            return await set(cur.name, undefined, req.cancel) ? { status: "cancelled", name: cur.name, at: req.cancel } : { status: "refused", reason: "changed" };
          }
          if (!canRunOnce(cur)) return { status: "refused", reason: "unsupported" };
          const endProblem = runOnceEndProblem(cur, req.at, new Date());
          if (endProblem) return { status: "refused", reason: "invalid", detail: endProblem };
          return await set(cur.name, { at: req.at, origin }, req.replaces) ? { status: "scheduled", name: cur.name, at: req.at } : { status: "refused", reason: "changed" };
        });
      } catch (err) {
        return { status: "refused", reason: "failed", detail: err instanceof Error ? err.message : String(err) };
      }
    },
    remove: async (name: string): Promise<void> => {
      // In the lane, so no admission in flight writes the sprout's rows back.
      const lane = deps.withSprout ?? (<T>(_: string, fn: () => Promise<T>) => fn());
      await lane(name, async () => {
        // Only the lease holder writes the state its pending run is in; left behind, a new sprout of that name would inherit it.
        if (deps.held && !deps.held() && (await deps.loadStates())[name]?.runOnce) {
          throw new Error(`"${name}" has a one-time run pending, and another Bean process runs the sprouts for this data directory — delete it there`);
        }
        await deps.deleteRoutine(name);
        await deps.runOnce?.clear(name);
        await deps.onRoutineDeleted?.(name);
      });
    },
    state: async (): Promise<Record<string, RoutineStateView>> => {
      const [routines, states, signals, unreadable] = await Promise.all([
        deps.loadRoutines(), deps.loadStates(), deps.board?.signals() ?? [], deps.unreadable?.() ?? [],
      ]);
      const heldSlots = deps.board?.heldSlots() ?? [];
      const rejections = deps.board?.rejections() ?? [];
      const groupHolds = deps.board?.groups?.() ?? [];
      const out: Record<string, RoutineStateView> = {};
      const now = new Date();
      const wiring = [...coordinationCatalogProblems(routines), ...(deps.handoffProblems?.() ?? [])];
      for (const r of routines) {
        const coordinationProblems = wiring.flatMap(({ routine, ...p }) => (routine === r.name ? [p] : []));
        const s = states[r.name];
        const ended = endedView(r, s, now);
        const errors = describeCoordinationErrors(r);
        const rejectedWrites = rejections.filter((x) => x.routine === r.name).length;
        const sinkProblems = [...errors, ...((await deps.sinkProblems?.(r)) ?? [])];
        const newest = s?.history?.[0];
        // Only a failed newest run is worth the attempts read.
        const retryLast = newest?.id && newest.status === "failed" && deps.canRetryLast?.(r, newest) ? newest.id : undefined;
        const view: RoutineStateView = {
          ...(retryLast ? { retryLast } : {}),
          ...(ended ? { ended } : {}),
          ...(s?.pausedUntil && Date.parse(s.pausedUntil) > now.getTime() ? { pausedUntil: s.pausedUntil } : {}),
          ...(s?.runOnce ? { runOnce: { at: s.runOnce.at } } : {}),
          ...(sinkProblems.length > 0 ? { sinkProblems } : {}),
          ...(coordinationProblems.length > 0 ? { coordinationProblems } : {}),
          ...(rejectedWrites > 0 ? { rejectedWrites } : {}),
          lastRun: s?.lastRun, missed: s?.missed, history: s?.history ?? [],
          running: deps.isRunning(r.name), runningCount: deps.runningCount(r.name),
          ...(r.todoDriven && deps.queueCounts ? { queue: await deps.queueCounts(r.name) } : {}),
        };
        if (r.watch && deps.watch) {
          Object.assign(view, {
            lastPoll: s?.lastPoll, pollError: s?.pollError, pollFailures: deps.watch.pollFailures(r.name),
            seeded: deps.watch.isSeeded(r),
          });
        }
        view.standing = boundStanding(sproutStanding(r, { ...s, runningCount: view.runningCount, seeded: view.seeded, queue: view.queue },
          signals, groupHolds, heldSlots.find((h) => h.routine === r.name), errors, now));
        out[r.name] = view;
      }
      for (const u of unreadable) {
        out[`/${u.file}`] = { history: [], running: false, runningCount: 0, unreadable: { file: u.file, error: u.error.slice(0, 300) } };
      }
      return out;
    },
    runNow: (name: string, force?: unknown): Promise<Admission> => (force === true ? deps.runNow(name, true) : deps.runNow(name)),
    retryLast: async (name: unknown, runId: unknown, force?: unknown): Promise<Admission> => {
      if (typeof name !== "string" || typeof runId !== "string" || !runId) return { started: false, reason: "no such run" };
      return deps.retryLast ? deps.retryLast(name, runId, ...(force === true ? [true] : [])) : { started: false, reason: "retries aren't available here" };
    },
    /** Drops the waiting cron run the owner saw. False = that slot isn't waiting any more. */
    dropHeld: async (name: string, slotAt: string): Promise<boolean> => (await deps.dropHeld?.(name, slotAt)) ?? false,
    /** A renderer payload: anything but a running sprout's name is ignored, and so is a malformed
     * `run` — it never falls back to stopping every run. */
    stop: (name: unknown, run?: unknown): void => {
      if (run !== undefined && typeof run !== "string") return;
      if (typeof name === "string" && deps.isRunning(name)) deps.stopRuns?.(name, run);
    },
    attempts: (runId: string): StepAttemptView[] => (typeof runId === "string" && runId ? deps.attempts?.(runId) ?? [] : []),
    checkNow: (name: string, force?: unknown): Promise<WatchCheckResult> => (force === true ? watch().checkNow(name, true) : watch().checkNow(name)),
    previewWatch: (w: RoutineWatch): Promise<WatchItem[]> => watch().previewWatch(w),
    enableWatch: (name: string, queueExisting: boolean): Promise<{ count: number; alreadyEnabled?: true }> => watch().enableWatch(name, queueExisting === true),
    sinkRecipients: (): Promise<SinkRecipients> => watch().sinkRecipients(),
    draftBrief: (sentence: string, previous?: RoutineBrief): Promise<BriefDraft> => {
      if (typeof sentence !== "string" || !sentence.trim()) throw new Error("describe the sprout first");
      return watch().draftBrief(sentence.trim().slice(0, 2000), previous);
    },
    build: (brief: RoutineBrief): Promise<void> => watch().builds.start(brief),
    builds: (): RoutineBuildView[] => deps.watch?.builds.list() ?? [],
    cancelBuild: (name: string): void => watch().builds.cancel(name),
    dismissBuild: (name: string): void => watch().builds.dismiss(name),
  };
}
