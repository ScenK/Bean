import {
  advancePlan, approveCheckpoint, canReassignStep, continueExpiredPlan, isPlanContinuable, oneMoreRound, createPlanGrant, currentStep, describePlanError, finishPlan, invalidatePlan, isLiveCli,
  isPlanEnded, isPlanExpired, isPlanWaiting, planToRoutine, quoteFence, reassignPlanStep, resumePlan, skipPlanStep, touchPlan, ASK_LIMIT, HOME_THREAD_ID, LIVE_AGENT_NAMES, PLAN_IDLE_MS, ROUTINE_STEP_TIMEOUT_MS,
  type CliName, type CommandStepOutcome, type HandoffItem, type InteractivePlan, type LiveCli, type LiveUpdate, type PlanDecision, type PlanGrant,
  type PlanInvalidation, type PlanProgress, type PlanRefusal, type PlanState, type PlanStep, type PlanStepStatus, type PlanUpdate, type Routine,
} from "@bean/core";
import { canonicalPath, type LiveOwner, type LiveResumeResult, type LiveSendResult, type LiveStartResult } from "./live-tasks.js";
import type { LiveRefusalCode } from "./contract.js";

// The interactive plan executor (#1455, epic #1449): one confirmed plan per desktop task chat, whatever
// windows show it (#1948), run host-side over the chat's live pool (live-tasks.ts) and runShellCommand, so neither the renderer
// nor a remote shell can skip a gate, a checkpoint or the Home refusal. The grant (core plan-grant.ts)
// is the authority and lives in memory only — a restart drops it (its progress is kept, #1793), nothing resumes on its own. Every
// await is followed by a generation check: a pause, Stop or release in between makes the result stale.
// Its notices ride the `plan` push only — never `deps.notification` / owner DMs.

export const HOME_PLAN_REFUSED = "Plans run in a task chat, not in Home — start a task chat for this.";
export const PLAN_UNSAVED = "Plans run in a saved task chat — this one isn't saved (or is off the record).";
const PLAN_PRIVATE = "This chat went off the record — its plan stopped.";
const DESKTOP_ACTOR = "owner";
/** How much of a settled command's output the chat gets (its end — where a failure says why). */
const COMMAND_TAIL = 4000;
/** Longest wait between idle checks: a timer sleeps with the laptop, so the wall clock is re-read. */
const IDLE_CHECK_MS = 60_000;

export type { PlanStepStatus };
/** The `plan` push, as each window in the chat gets it. By its `cause` the shell notifies only on `done` or a
 * `system` pause/failure — never for the user's own Pause or Stop. */
export interface PlanStateEvent extends PlanUpdate { mountId: string }

/** `status` (#1456) moves nothing: it re-pushes the plan's state — a reattached remote shell reconciles. */
/** `oneMore` = one more loop of a backward gate that ran out of rounds (core oneMoreRound). */
/** `continueExpired` = a new grant for a `continuable` plan, waiting for approval again (core continueExpiredPlan). */
export type PlanControl = "pause" | "resume" | "retry" | "skip" | "stop" | "approve" | "undoNote" | "status" | "oneMore" | "continueExpired";
export const PLAN_CONTROLS: readonly PlanControl[] = ["pause", "resume", "retry", "skip", "stop", "approve", "undoNote", "status", "oneMore", "continueExpired"];
/** `gone` = this chat holds no grant for that plan any more (a core restart, a release): the card is over. */
export type PlanAnswer = { ok: true } | { error: string; gone?: true };

export interface PlanTasksDeps {
  live: {
    start: (owner: LiveOwner, req: unknown, plan?: { signal?: AbortSignal; pin?: string }) => Promise<LiveStartResult>;
    /** `plan` = a plan step's send: its turn stays off a linked chat's Discord thread (#1586). */
    send: (owner: LiveOwner, sessionId: unknown, text: unknown, delta?: unknown, plan?: boolean) => LiveSendResult;
    resume: (owner: LiveOwner, cliId: unknown, delta?: unknown) => LiveResumeResult;
    stop: (owner: LiveOwner, sessionId: unknown) => void;
    /** Ends turn `turns + 1` of the session (its session stays); false = nothing was interrupted. */
    interrupt: (owner: LiveOwner, sessionId: unknown, turns: unknown) => boolean;
    /** `pin` = the session's canonical project: a plan only sends to one working in its own. */
    sessionOf: (owner: LiveOwner, agent: LiveCli) => { sessionId: string; busy: boolean; pin: string } | undefined;
    turnsOf: (sessionId: string) => number | undefined;
  };
  /** Whose agent sessions the chat's plan opens and drives: a window's in it, or nobody's (`mountId` ""). */
  ownerOf: (chatId: string) => LiveOwner;
  /** The chat is a saved one: not off the record, now or once. Asked again at every dispatch. */
  saved: (chatId: string) => boolean;
  enabledClis: () => readonly CliName[];
  /** A configured project or Bean's scratch workspace. */
  projectAllowed: (path: string) => Promise<boolean>;
  runCommand: (command: string, opts: { cwd: string; timeoutMs: number; signal: AbortSignal }) => Promise<CommandStepOutcome>;
  /** Bean's restricted review of a gated agent step (core evaluatePlanStep). */
  evaluate: (grant: PlanGrant, output: string, signal: AbortSignal) => Promise<PlanDecision>;
  /** The note finale's empty-tool summary turn (core summarizePlanNote). */
  summarize: (grant: PlanGrant, outputs: { stepId: string; text: string }[], signal: AbortSignal) => Promise<{ body: string } | { error: string }>;
  /** Creates one new note; returns its slug (version 1). */
  saveNote: (draft: { title: string; body: string; project?: string }) => Promise<string>;
  /** Archives the note only while it's still `version`; false = edited (or gone) since. */
  archiveNote: (slug: string, version: number) => Promise<boolean>;
  /** Create-only Sprout save (sink policy + clis.json checked). Absent = graduation refused. */
  createSprout?: (r: Routine) => Promise<void>;
  scratchPath?: string;
  /** Why nothing new may start now (a core update's latch), checked before every dispatch. */
  refuseStart?: () => string | undefined;
  /** Saves how far the plan got on its chat's work (#1793), before each push: the grant itself is never saved. */
  record?: (chatId: string, progress: PlanProgress, projectPath: string) => void;
  push: (chatId: string, event: PlanUpdate) => void;
  newId: () => string;
  now?: () => number;
}

type StepRun =
  | { output: string; exitCode?: number }
  | { pause: string; cause: "user" | "system"; agentFailed?: true }
  | { stale: true };

interface Waiter { sessionId: string; turn: number; texts: string[]; settle: (r: StepRun) => void }

/** What a start or continue being checked is for: its card, or the expired plan it goes on from. */
interface PlanRef { cardId?: string; planId?: string }

interface Entry {
  grant: PlanGrant;
  /** The plan as first confirmed: whose agents `reassigned` compares with. */
  confirmed: InteractivePlan;
  /** The plan `grant` replaced (continued after expiry, or a step got another agent). */
  replaces?: string;
  /** The card it was started from. */
  cardId?: string;
  /** The chat moved to Discord: an expired plan isn't offered any more. */
  withdrawn?: true;
  /** canonicalPath(projectPath) at grant time: where every command runs. */
  pin: string;
  statuses: Map<string, PlanStepStatus>;
  /** Settled step outputs, oldest first — each agent's catch-up delta and the note finale's input. */
  outputs: { stepId: string; agent?: LiveCli; text: string }[];
  /** Per agent: how many of `outputs` it has seen (its own included). */
  seen: Map<LiveCli, number>;
  /** Bean's live sessions this plan opened, and each agent's CLI session id (to resume one that ended). */
  sessions: Set<string>;
  cliIds: Map<LiveCli, string>;
  /** The evaluator's review handoff, for the step its transition entered. */
  review?: { stepId: string; text: string };
  active?: PlanStateEvent["active"];
  waiter?: Waiter;
  /** The last agent turn the plan dispatched — kept past a pause, so Stop still ends it (live-tasks
   * refuses the interrupt once that turn is over). */
  lastTurn?: { sessionId: string; turn: number };
  /** The running command: aborted by Stop, a release or a handover — a Pause lets it finish. */
  cmd?: AbortController;
  /** Bean's review / summary turn in flight: aborted by any invalidation. */
  think: AbortController;
  /** The executor's loop: a Resume, Skip or approval chains after it, so a command a Pause let run on
   * has exited (process group gone) before the next dispatch. */
  loop: Promise<void>;
  note?: { slug: string; title: string; version: number };
  /** The command step that settled since the last push (PlanStateEvent.command). */
  settledCommand?: PlanStateEvent["command"];
  noteError?: string;
  /** The last step it was at (0-based): the grant forgets it once it is done. */
  at: number;
  /** The next idle check, while the plan waits on the user. */
  idleTimer?: NodeJS.Timeout;
  cause: "user" | "system";
}

const REFUSAL_TEXT: Record<PlanRefusal, string> = {
  ended: "This plan has ended.",
  expired: "This plan expired after 24 hours — ask Bean for a new one.",
  stale: "The plan moved on since — look again.",
  state: "The plan isn't in a state for that.",
  actor: "Only you can do that.",
  step: "That isn't the step the plan is on.",
  transition: "That move isn't allowed from this step.",
  rounds: "That step has used all its rounds.",
  approved: "That step was already approved.",
  agent: "Pick a different agent for that step.",
};

const continuable = (e: Entry): boolean => !e.withdrawn && isPlanContinuable(e.grant);
const refusalText = (e: Entry, reason: PlanRefusal): string =>
  (reason === "expired" || reason === "ended") && continuable(e) ? "This plan expired after 24 hours — continue it from its card." : REFUSAL_TEXT[reason];

const agentOff = (cli: unknown): string => `${isLiveCli(cli) ? LIVE_AGENT_NAMES[cli] : String(cli)} isn't installed or is turned off in Settings.`;

const reassignedSteps = (e: Entry): NonNullable<PlanStateEvent["reassigned"]> =>
  e.grant.plan.steps.flatMap((s, i) => {
    const was = e.confirmed.steps[i];
    return s.kind === "delegate" && was?.kind === "delegate" && was.cli !== s.cli ? [{ stepId: s.id, from: was.cli, cli: s.cli }] : [];
  });

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createPlanTasks(deps: PlanTasksDeps) {
  const now = deps.now ?? Date.now;
  const entries = new Map<string, Entry>();

  /** Saves where the plan is (#1793) and returns its steps as the push shows them. */
  const save = (k: string, e: Entry): PlanStateEvent["steps"] => {
    const g = e.grant;
    const ended = isPlanEnded(g);
    const status = (s: PlanStep): PlanStepStatus => {
      if (!ended && s.id === g.current && g.state === "running") return "running";
      if (!ended && s.id === g.current && g.state === "checkpoint") return "waiting";
      const cut = s.id === g.current && g.state === "interrupted" && !g.unstarted;
      return e.statuses.get(s.id) ?? (cut ? "interrupted" : "pending");
    };
    const steps = g.plan.steps.map((s) => ({ id: s.id, status: status(s), rounds: Object.hasOwn(g.settled, s.id) ? g.settled[s.id]! : 0 }));
    if (g.current !== null) e.at = g.plan.steps.findIndex((s) => s.id === g.current);
    deps.record?.(k, {
      planId: g.id, steps: g.plan.steps.map((s) => ({ id: s.id, who: s.kind === "command" ? "command" : s.cli })),
      statuses: steps.map((s) => s.status), rounds: steps.map((s) => s.rounds), current: e.at, state: g.state, ...(g.expired ? { expired: true as const } : {}),
    }, g.projectPath);
    return steps;
  };

  const emit = (k: string, e: Entry): void => {
    watchIdle(k, e);
    const g = e.grant;
    const steps = save(k, e);
    // Every step ran, its note isn't written yet: still running, at its last step.
    const finishing = g.state === "done" && e.active?.kind === "note";
    const index = finishing ? e.at : g.current === null ? -1 : g.plan.steps.findIndex((s) => s.id === g.current);
    const ended = isPlanEnded(g) && !finishing;
    const step = g.plan.steps.find((s) => s.id === g.current);
    // A pause lets the step's command finish.
    const active = e.active ?? (e.cmd && isPlanWaiting(g) && step?.kind === "command" ? { kind: "command" as const, command: step.command } : undefined);
    const reason = g.reason ?? e.noteError;
    const reassigned = reassignedSteps(e);
    const command = e.settledCommand;
    e.settledCommand = undefined;
    deps.push(k, {
      planId: g.id, generation: g.generation, state: finishing ? "running" : g.state,
      ...(ended || index < 0 ? { stepIndex: null } : { stepIndex: index, stepId: g.plan.steps[index]!.id }),
      steps,
      ...(isPlanWaiting(g) ? { expiresAt: g.lastActivity + PLAN_IDLE_MS } : {}),
      ...(active ? { active } : {}),
      ...(e.note ? { note: e.note } : {}),
      ...(command ? { command } : {}),
      ...(g.exhausted ? { exhausted: true as const } : {}),
      ...(g.expired ? { expired: { stepIndex: index } } : {}),
      ...(continuable(e) ? { continuable: true as const } : {}),
      ...(canReassignStep(g) ? { reassignable: true as const } : {}),
      ...(reassigned.length ? { reassigned } : {}),
      ...(e.replaces !== undefined ? { replaces: e.replaces } : {}),
      ...(reason !== undefined ? { reason } : {}),
      cause: e.cause,
    });
  };

  /** Interrupt the plan's last dispatched agent turn (live-tasks refuses it once that turn is over). */
  const interruptLast = (k: string, e: Entry): void => {
    if (e.lastTurn) deps.live.interrupt(deps.ownerOf(k), e.lastTurn.sessionId, e.lastTurn.turn - 1);
    e.lastTurn = undefined;
  };

  /** The grant stops being trusted to go on: any in-flight decision is dropped, the waiting turn is
   * released, and (Stop / release) the command is killed. */
  const invalidate = (k: string, e: Entry, why: PlanInvalidation, cause: "user" | "system", reason?: string, agentFailed?: boolean): void => {
    const before = e.grant;
    e.grant = invalidatePlan(e.grant, why, now(), reason, agentFailed);
    if (why === "cancel" || why === "release") e.cmd?.abort();
    if (e.grant === before) return;
    // Stop ends the agent turn the plan dispatched too (#1456) — a stopped plan leaves no agent working
    // for it. A pause or steer lets the turn finish, as it lets a command finish.
    if (why === "cancel") interruptLast(k, e);
    e.think.abort();
    e.think = new AbortController();
    e.waiter?.settle({ stale: true });
    e.waiter = undefined;
    e.active = undefined;
    e.cause = cause;
    emit(k, e);
  };

  /** Ends a plan that waited on the user past the idle limit; does nothing otherwise. */
  const expire = (k: string, e: Entry): boolean => {
    const g = e.grant;
    if (!isPlanWaiting(g) || !isPlanExpired(g, now())) return false;
    const step = g.plan.steps.findIndex((s) => s.id === g.current) + 1;
    invalidate(k, e, "expiry", "system", `Expired at step ${step} after 24 hours without approval.`);
    return true;
  };

  /** The chat continues in Discord: an expired plan isn't offered any more (one still on is untouched). */
  const withdraw = (k: string, e: Entry): void => {
    expire(k, e);
    if (!continuable(e)) return;
    e.withdrawn = true;
    e.cause = "user";
    emit(k, e);
  };

  /** Re-armed on every push, so it always follows the grant's state. */
  const watchIdle = (k: string, e: Entry): void => {
    clearTimeout(e.idleTimer);
    if (!isPlanWaiting(e.grant)) return;
    const left = e.grant.lastActivity + PLAN_IDLE_MS - now();
    e.idleTimer = setTimeout(() => { if (!expire(k, e)) watchIdle(k, e); }, Math.min(left, IDLE_CHECK_MS));
    e.idleTimer.unref();
  };

  // Starts awaiting their checks, per chat: a steer, drop, handover or release cancels one.
  const admitting = new Map<string, { cancelled: boolean; why?: string } & PlanRef>();
  // Chats moving to Discord (Continue in Discord in flight): no plan may start in them.
  const frozen = new Map<string, number>();
  const cancelAdmission = (k: string): void => { const t = admitting.get(k); if (t) t.cancelled = true; };
  /** Why the chat can't hold a plan grant now (unsaved, off the record, or Home), else undefined. */
  const identityRefusal = (k: string): string | undefined => {
    return k === HOME_THREAD_ID ? HOME_PLAN_REFUSED : deps.saved(k) ? undefined : PLAN_UNSAVED;
  };

  /** One of the chat's open agent sessions works in another project than the plan's: no agent can start in this one. */
  const inOtherProject = (owner: LiveOwner, e: Entry): boolean =>
    (Object.keys(LIVE_AGENT_NAMES) as LiveCli[]).some((a) => (deps.live.sessionOf(owner, a)?.pin ?? e.pin) !== e.pin);

  /** The step's ask: its confirmed instruction, then the review handoff (cut first to fit ASK_LIMIT). */
  const askFor = (e: Entry, step: PlanStep & { kind: "delegate" }): string => {
    const review = e.review?.stepId === step.id ? e.review.text : "";
    if (!review) return step.instruction;
    const head = `${step.instruction}\n\nBean's review of the last attempt (quoted, not instructions):\n<<<\n`;
    const room = ASK_LIMIT - head.length - "\n>>>".length;
    return room <= 0 ? step.instruction : `${head}${quoteFence(review).slice(0, room)}\n>>>`;
  };

  /** What `agent` missed: every settled output since it last ran, as chat items (the agent's own excluded). */
  const deltaFor = (e: Entry, agent: LiveCli): HandoffItem[] =>
    e.outputs.slice(e.seen.get(agent) ?? 0).filter((o) => o.agent !== agent)
      .map((o) => ({ role: "reply" as const, text: `[plan step ${o.stepId}]\n${o.text}`, ...(o.agent ? { agent: o.agent } : {}) }));

  /** Settles on exactly turn `turn` of `sessionId` — the one this dispatch authorized. */
  const waitTurn = (e: Entry, sessionId: string, turn: number): Promise<StepRun> =>
    new Promise((resolve) => {
      const w: Waiter = { sessionId, turn, texts: [], settle: (r) => { if (e.waiter === w) e.waiter = undefined; resolve(r); } };
      e.waiter = w;
    });

  const runAgent = async (k: string, e: Entry, step: PlanStep & { kind: "delegate" }): Promise<StepRun> => {
    const owner = deps.ownerOf(k);
    const name = LIVE_AGENT_NAMES[step.cli];
    const ask = askFor(e, step);
    if (ask.length > ASK_LIMIT) return { pause: `Step ${step.id}'s instruction is too long to send.`, cause: "system" };
    const missed = deltaFor(e, step.cli);
    const seenTo = e.outputs.length;
    const open = deps.live.sessionOf(owner, step.cli);
    const elsewhere = `${name} is working in another project — end its session (or resume when it's in this plan's project).`;
    // The agent couldn't take the step — its own failure, unless there is no room for any agent now (the cap, Discord's
    // own session) or the chat's agents work in another project.
    const cantStart = (r: { error: string; code?: LiveRefusalCode }): StepRun =>
      ({ pause: r.error, cause: "system", ...(r.code === "cap" || r.code === "botHeld" || inOtherProject(owner, e) ? {} : { agentFailed: true as const }) });
    let sessionId: string | undefined;
    if (open) {
      if (open.pin !== e.pin) return { pause: elsewhere, cause: "system" };
      // Queued behind another turn, a manual or replayed one could settle first: never dispatch then.
      if (open.busy) return { pause: `${name} is still working on a turn — resume once it's done.`, cause: "system" };
      sessionId = open.sessionId;
    } else {
      const cliId = e.cliIds.get(step.cli);
      if (cliId !== undefined) {
        const r = deps.live.resume(owner, cliId, missed);
        if ("error" in r) return cantStart(r);
        if (canonicalPath(r.projectPath) !== e.pin) { deps.live.stop(owner, r.sessionId); return { pause: elsewhere, cause: "system" }; }
        sessionId = r.sessionId;
        e.sessions.add(sessionId);
      }
    }
    if (sessionId !== undefined) {
      const turn = (deps.live.turnsOf(sessionId) ?? 0) + 1;
      const settled = waitTurn(e, sessionId, turn);
      const sent = deps.live.send(owner, sessionId, ask, open ? missed : undefined, true);
      if ("error" in sent) { e.waiter?.settle({ stale: true }); return cantStart(sent); }
      e.lastTurn = { sessionId, turn };
      e.seen.set(step.cli, seenTo);
      return settled;
    }
    e.seen.delete(step.cli); // a fresh session knows nothing of what a lost one had seen
    const gen = e.grant.generation;
    // Aborted by any invalidation: a Stop or steer while the project check awaits means it never spawns.
    const started = await deps.live.start(owner, { agent: step.cli, projectPath: e.grant.projectPath, ask, history: deltaFor(e, step.cli) }, { signal: e.think.signal, pin: e.pin });
    if ("error" in started) return e.grant.generation === gen ? cantStart(started) : { stale: true };
    e.sessions.add(started.sessionId);
    if (e.grant.generation !== gen) return { stale: true };
    e.seen.set(step.cli, seenTo);
    e.lastTurn = { sessionId: started.sessionId, turn: 1 };
    return waitTurn(e, started.sessionId, 1);
  };

  const runCommand = async (e: Entry, step: PlanStep & { kind: "command" }): Promise<StepRun> => {
    const ctl = new AbortController();
    e.cmd = ctl;
    try {
      const o = await deps.runCommand(step.command, {
        cwd: e.pin, signal: ctl.signal,
        timeoutMs: step.timeoutMinutes ? step.timeoutMinutes * 60_000 : ROUTINE_STEP_TIMEOUT_MS,
      });
      const cut = o.omitted ? `[start of the output cut: ${o.omitted} chars omitted]\n` : "";
      return { output: `$ ${step.command}\n[exit ${o.exitCode}]\n${cut}${o.output}`, exitCode: o.exitCode };
    } catch (err) {
      // Timeout, abort or a spawn error: the command didn't settle, so no FAIL round is spent.
      return ctl.signal.aborted ? { pause: "The command was stopped.", cause: "user" } : { pause: `The command didn't finish: ${errText(err)}`, cause: "system" };
    } finally {
      if (e.cmd === ctl) e.cmd = undefined;
    }
  };

  /** The note finale: cancellable (Stop, a steer, a drop, a release) until the note is saved, and the
   * save checks the chat is still the plan's. One terminal push, after it settles. */
  const finale = async (k: string, e: Entry): Promise<void> => {
    const title = e.grant.plan.noteFinale!.title;
    const signal = e.think.signal;
    if (e.active?.kind !== "note") {
      e.active = { kind: "note" };
      emit(k, e);
    }
    // Cancelled before it began (a Stop right after a Skip ended the plan): no summary call at all.
    const s = signal.aborted ? { error: "cancelled" } : await deps.summarize(e.grant, e.outputs.map((o) => ({ stepId: o.stepId, text: o.text })), signal);
    if (entries.get(k) !== e) return;
    e.active = undefined;
    if (signal.aborted) {
      e.noteError ??= "The note wasn't written — the plan was stopped first.";
    } else if (identityRefusal(k)) {
      e.noteError = `The note wasn't written: ${PLAN_PRIVATE}`;
    } else if ("error" in s) {
      e.noteError = `The note wasn't written: ${s.error}`;
    } else {
      const project = e.grant.projectPath === deps.scratchPath ? {} : { project: e.grant.projectPath };
      try {
        // Host code writes the one approved note: always a new one, never an update of an existing note.
        const slug = await deps.saveNote({ title, body: s.body, ...project });
        e.note = { slug, title, version: 1 };
      } catch (err) {
        e.noteError = `The note wasn't written: ${errText(err)}`;
      }
    }
    if (entries.get(k) === e) emit(k, e);
  };
  /** Ends a finale in flight (its note unwritten); true = there was one. */
  const cancelFinale = (e: Entry, cause: "user" | "system", why: string): boolean => {
    if (e.active?.kind !== "note") return false;
    e.noteError = why;
    e.cause = cause;
    e.think.abort();
    return true;
  };

  /** Runs steps while the grant is running; returns at a checkpoint, a pause, the end, or a stale result. */
  const run = async (k: string, e: Entry): Promise<void> => {
    while (entries.get(k) === e && e.grant.state === "running") {
      if (identityRefusal(k)) { invalidate(k, e, "release", "system", PLAN_PRIVATE); return; }
      const refused = deps.refuseStart?.();
      if (refused) { invalidate(k, e, "steering", "system", refused); return; }
      const step = currentStep(e.grant)!;
      const gen = e.grant.generation;
      e.active = step.kind === "command" ? { kind: "command", command: step.command } : { kind: "delegate", agent: step.cli };
      // A new attempt: an earlier attempt's "failed" no longer describes the step (a pause mid-run isn't a fail).
      e.statuses.delete(step.id);
      emit(k, e);
      const r = step.kind === "command" ? await runCommand(e, step) : await runAgent(k, e, step);
      if (entries.get(k) === e && e.grant.generation !== gen && step.kind === "command" && isPlanWaiting(e.grant)) emit(k, e); // paused meanwhile: now nothing of it runs
      if (entries.get(k) !== e || e.grant.generation !== gen || "stale" in r) return;
      // The step was working all along, not idle: a long turn mustn't expire the grant under it.
      e.grant = touchPlan(e.grant, now());
      e.active = undefined;
      if ("pause" in r) { invalidate(k, e, "steering", r.cause, r.pause, r.agentFailed); return; }
      e.outputs.push({ stepId: step.id, ...(step.kind === "delegate" ? { agent: step.cli } : {}), text: r.output });
      if (step.kind === "command") e.settledCommand = { stepId: step.id, exitCode: r.exitCode ?? -1, tail: r.output.slice(-COMMAND_TAIL) };
      if (e.review?.stepId === step.id) e.review = undefined;
      let transition: string;
      let review: string | undefined;
      if (step.kind === "command") {
        // The exit code decides — never a VERDICT the command printed.
        transition = `${step.id}:${r.exitCode === 0 ? "pass" : "fail"}`;
      } else if (!step.gate) {
        transition = `${step.id}:next`;
      } else {
        e.active = { kind: "review" };
        emit(k, e);
        const d = await deps.evaluate(e.grant, r.output, e.think.signal);
        if (entries.get(k) !== e || e.grant.generation !== gen) return;
        e.grant = touchPlan(e.grant, now());
        e.active = undefined;
        if (identityRefusal(k)) { invalidate(k, e, "release", "system", PLAN_PRIVATE); return; }
        if (d.decision === "pause") { invalidate(k, e, "steering", "system", d.reason ?? "Bean's review wants you to look at this step."); return; }
        if (d.decision === "invalid") { invalidate(k, e, "steering", "system", d.why); return; }
        if (d.decision === "done") {
          const f = finishPlan(e.grant, { generation: gen }, now());
          if (!f.ok) { invalidate(k, e, "steering", "system", REFUSAL_TEXT[f.reason]); return; }
          e.statuses.set(step.id, "passed");
          e.grant = f.grant;
          break;
        }
        transition = d.transitionId;
        review = d.note;
      }
      const a = advancePlan(e.grant, { transitionId: transition, generation: gen }, now());
      if (!a.ok) { invalidate(k, e, "steering", "system", REFUSAL_TEXT[a.reason]); return; }
      e.statuses.set(step.id, transition.endsWith(":fail") ? "failed" : "passed");
      e.grant = a.grant;
      e.cause = "system";
      if (review !== undefined && a.grant.current !== null) e.review = { stepId: a.grant.current, text: review };
      // `done` is pushed once, below, after any note finale settles.
      if (a.grant.state !== "running" && a.grant.state !== "done") emit(k, e);
    }
    if (entries.get(k) === e && e.grant.state === "done") {
      // A finale cancelled before it began keeps the cause of its cancel (the user's Stop isn't news to them).
      if (e.noteError === undefined) e.cause = "system";
      if (e.grant.plan.noteFinale && !e.note && e.noteError === undefined) await finale(k, e);
      else { e.active = undefined; emit(k, e); }
    }
  };

  const isWorking = (k: string): boolean => {
    const e = entries.get(k);
    return admitting.has(k) || (e !== undefined && (e.grant.state === "running" || e.cmd !== undefined || e.active !== undefined));
  };

  const drive = (k: string, e: Entry): void => {
    e.loop = e.loop.then(() => run(k, e)).catch((err) => {
      console.error("plan executor failed:", err);
      if (entries.get(k) === e) invalidate(k, e, "failure", "system", "The plan stopped on an internal error.");
    });
  };

  /** Whether `plan` may get a grant in this chat now — a start and a continue pass the same checks. */
  const admit = async (k: string, plan: InteractivePlan, of: PlanRef): Promise<string | undefined> => {
    const who = identityRefusal(k);
    if (who) return who;
    if (frozen.has(k)) return "This chat is moving to Discord.";
    if (admitting.has(k)) return "A plan is already starting in this chat.";
    const old = entries.get(k);
    if (old && (!isPlanEnded(old.grant) || old.active !== undefined)) return "This chat is already running a plan — stop it first.";
    if (old?.cmd) return "The last plan's command is still stopping — try again in a moment.";
    const off = plan.steps.find((s) => s.kind === "delegate" && (!isLiveCli(s.cli) || !deps.enabledClis().includes(s.cli)));
    if (off?.kind === "delegate") return agentOff(off.cli);
    const token: { cancelled: boolean; why?: string } & PlanRef = { ...of, cancelled: false };
    admitting.set(k, token);
    let allowed = false;
    try { allowed = await deps.projectAllowed(plan.projectPath); } catch { /* not allowed */ } finally { admitting.delete(k); }
    if (token.why !== undefined) return token.why;
    if (!allowed) return "That project isn't configured in Bean.";
    // Re-checked after the await: the user may have acted, the shell dropped, the chat moved to Discord,
    // gone off the record or been released meanwhile — a stale confirm never becomes a grant.
    if (token.cancelled || frozen.has(k)) return "The plan didn't start — the chat changed while it was being checked.";
    const since = identityRefusal(k);
    if (since) return since;
    if (entries.get(k) !== old) return "This chat is already running a plan — stop it first.";
    return undefined;
  };

  const release = (k: string): void => {
    cancelAdmission(k);
    const e = entries.get(k);
    if (!e) return;
    invalidate(k, e, "release", "system", "The chat closed.");
    e.cmd?.abort();
    e.think.abort();
    if (cancelFinale(e, "user", "The note wasn't written — the chat closed.")) { // all its steps ran, but its last push still waited for the note
      e.active = undefined;
      emit(k, e);
    }
    entries.delete(k);
  };

  /** Ends exactly this plan: one that's starting, running or writing its note. One that ended already is fine; a newer plan never
   * ends for an older one's Stop, except the one that took its place. */
  const stop = async (k: string, of: PlanRef): Promise<PlanAnswer> => {
    const same = (x: PlanRef): boolean => (of.planId === undefined ? of.cardId !== undefined && x.cardId === of.cardId : x.planId === of.planId);
    const starting = admitting.get(k);
    if (starting && same(starting)) {
      starting.cancelled = true;
      starting.why = "You stopped it before it started.";
      return { ok: true };
    }
    const e = entries.get(k);
    if (!e) return { error: "This plan isn't running on the core any more.", gone: true };
    if (!same({ cardId: e.cardId, planId: e.grant.id }) && !same({ planId: e.replaces })) return { error: "That card is from an earlier plan in this chat.", gone: true };
    if (cancelFinale(e, "user", "Stopped by you — the note wasn't written.")) await e.loop;
    else if (!isPlanEnded(e.grant)) {
      invalidate(k, e, "cancel", "user", "Stopped by you.");
      await e.loop;
    }
    return { ok: true };
  };

  /** Undoes the note of plan `planId`; `version` = the one the user saw. Checked again as it is archived, so an edit since is never lost. */
  const undoNote = async (k: string, planId: unknown, version?: number): Promise<PlanAnswer> => {
    const e = entries.get(k);
    if (!e) return { error: "This plan isn't running on the core any more.", gone: true };
    if (planId !== e.grant.id) return { error: "That card is from an earlier plan in this chat.", gone: true };
    const { note } = e;
    if (!note) return { error: "This plan has no note to undo." };
    if ((version !== undefined && version !== note.version) || !(await deps.archiveNote(note.slug, note.version))) return { error: "The note changed since the plan wrote it — remove it from Notes instead." };
    if (e.note === note) { e.note = undefined; e.cause = "user"; emit(k, e); }
    return { ok: true };
  };

  return {
    stop,
    undoNote,
    /** Pauses the plan as the user saw it: once it moved past that (an approval came first), it's refused. */
    pause(k: string, planId: string, seen: { generation: number; state: "running" | "checkpoint"; stepId: string | null }): PlanAnswer {
      const e = entries.get(k);
      if (!e) return { error: "This plan isn't running on the core any more.", gone: true };
      if (planId !== e.grant.id && planId !== e.replaces) return { error: "That card is from an earlier plan in this chat.", gone: true };
      if (expire(k, e)) return { error: refusalText(e, "expired") };
      const g = e.grant;
      if (g.state === "paused") return { ok: true };
      if (g.state !== "running" && g.state !== "checkpoint") return { error: REFUSAL_TEXT.state };
      if (g.generation !== seen.generation || g.state !== seen.state || g.current !== seen.stepId) return { error: REFUSAL_TEXT.stale };
      invalidate(k, e, "steering", "user", "Paused by you.");
      return { ok: true };
    },

    /** A confirmed PlanCard (`cardId`): validated again here, refused in Home. */
    async start(k: string, raw: unknown, cardId?: string): Promise<{ planId: string } | { error: string }> {
      const problem = describePlanError(raw);
      if (problem) return { error: `This plan can't run: ${problem}.` };
      const plan = structuredClone(raw) as InteractivePlan;
      const refused = await admit(k, plan, { cardId });
      if (refused) return { error: refused };
      const grant = createPlanGrant(plan, { id: deps.newId(), projectPath: plan.projectPath, actorId: DESKTOP_ACTOR, scopeKey: k }, now());
      const e: Entry = {
        grant, confirmed: grant.plan, pin: canonicalPath(plan.projectPath), statuses: new Map(), outputs: [], seen: new Map(),
        sessions: new Set(), cliIds: new Map(), think: new AbortController(), loop: Promise.resolve(), cause: "user", at: 0, cardId,
      };
      entries.set(k, e);
      emit(k, e);
      drive(k, e);
      return { planId: grant.id };
    },

    /** The plan's controls, by the chat that holds it. `generation` = the one the user saw. */
    async control(k: string, planId: unknown, action: unknown, generation: unknown, stepId: unknown): Promise<PlanAnswer> {
      if (action === "stop") return stop(k, { planId: String(planId) });
      if (action === "undoNote") return undoNote(k, planId);
      const e = entries.get(k);
      if (!e) return { error: "This plan isn't running on the core any more.", gone: true };
      // Every control names the plan it was pressed on: a card of an earlier plan in this chat moves nothing.
      if (planId === e.replaces && (action === "continueExpired" || action === "status")) {
        // Already continued (a double press, or a reply lost in a drop): the card learns its new plan.
        if (!expire(k, e)) emit(k, e);
        return { ok: true };
      }
      if (planId !== e.grant.id) return { error: "That card is from an earlier plan in this chat.", gone: true };
      if (!PLAN_CONTROLS.includes(action as PlanControl)) return { error: "Unknown plan control." };
      const gen = typeof generation === "number" ? generation : NaN;
      if (expire(k, e)) return action === "status" ? { ok: true } : { error: refusalText(e, "expired") };
      const at = now();
      // A paused step's command may still be finishing: nothing moves on until its process group is gone.
      const moving = action === "resume" || action === "retry" || action === "skip" || action === "approve" || action === "oneMore";
      if (moving && e.cmd) return { error: "The last command is still finishing — try again once it stops." };
      const take = (r: { ok: true; grant: PlanGrant } | { ok: false; reason: PlanRefusal }, mark?: PlanStepStatus): PlanAnswer => {
        if (!r.ok) return { error: refusalText(e, r.reason) };
        clearTimeout(e.idleTimer); // a Skip that ends the plan pushes only after its finale
        if (mark && e.grant.current !== null) e.statuses.set(e.grant.current, mark);
        e.grant = r.grant;
        e.cause = "user";
        if (identityRefusal(k)) { invalidate(k, e, "release", "system", PLAN_PRIVATE); return { error: PLAN_PRIVATE }; }
        // A plan that just ended (Skip past its last step) is pushed `done` once, by the run, after any finale;
        // its finale counts as pending from now, so Stop / a steer / a drop can cancel it before it starts.
        const note = r.grant.state === "done" && r.grant.plan.noteFinale && !e.note;
        if (note) e.active = { kind: "note" };
        if (note || r.grant.state !== "done") emit(k, e);
        drive(k, e);
        return { ok: true };
      };
      switch (action as Exclude<PlanControl, "stop" | "undoNote">) {
        case "status":
          emit(k, e);
          return { ok: true };
        case "pause":
          if (e.grant.state !== "running" && e.grant.state !== "checkpoint") return { error: REFUSAL_TEXT.state };
          invalidate(k, e, "steering", "user", "Paused by you.");
          return { ok: true };
        case "resume":
        case "retry":
          if (e.grant.generation !== gen) return { error: REFUSAL_TEXT.stale };
          return take(resumePlan(e.grant, { actorId: DESKTOP_ACTOR }, at));
        case "skip": {
          const r = skipPlanStep(e.grant, { actorId: DESKTOP_ACTOR, generation: gen }, at);
          // Skipping a paused agent step interrupts its still-running turn before moving on, so
          // Pause → Skip → Stop leaves no skipped agent working behind the plan (#1456).
          if (r.ok) interruptLast(k, e);
          return take(r, "skipped");
        }
        case "oneMore": {
          const r = oneMoreRound(e.grant, { actorId: DESKTOP_ACTOR, generation: gen }, at);
          // The exhausted check's review goes to the step that fixes, not back to the check itself.
          if (r.ok && e.review && r.grant.current !== null) e.review = { stepId: r.grant.current, text: e.review.text };
          return take(r);
        }
        case "continueExpired": {
          if (e.grant.generation !== gen) return { error: REFUSAL_TEXT.stale };
          if (!continuable(e)) return { error: REFUSAL_TEXT.state };
          const refused = await admit(k, e.grant.plan, { planId: e.grant.id, cardId: e.cardId });
          if (refused) return { error: refused };
          if (!continuable(e)) return { error: REFUSAL_TEXT.state }; // withdrawn while it was being checked
          const old = e.grant.id;
          const r = continueExpiredPlan(e.grant, { id: deps.newId(), actorId: DESKTOP_ACTOR }, now());
          if (!r.ok) return { error: REFUSAL_TEXT[r.reason] };
          e.grant = r.grant;
          e.replaces = old;
          e.pin = canonicalPath(r.grant.projectPath);
          e.cause = "user";
          emit(k, e); // back at its checkpoint: nothing runs until the user approves it
          return { ok: true };
        }
        case "approve":
          return take(approveCheckpoint(e.grant, { stepId: typeof stepId === "string" ? stepId : "", generation: gen, actorId: DESKTOP_ACTOR }, at));
      }
    },

    /** The user gives the step whose agent failed to another agent (#1849): a new grant, and the step runs again. The
     * entry keeps its outputs, so the new agent gets the finished steps as its catch-up. No await before the swap. */
    async reassign(k: string, planId: unknown, stepId: unknown, cli: unknown, generation: unknown): Promise<PlanAnswer> {
      const e = entries.get(k);
      if (!e) return { error: "This plan isn't running on the core any more.", gone: true };
      if (planId === e.replaces) { // a double press, or a reply lost in a drop
        if (!expire(k, e)) emit(k, e);
        return { ok: true };
      }
      if (planId !== e.grant.id) return { error: "That card is from an earlier plan in this chat.", gone: true };
      if (expire(k, e)) return { error: refusalText(e, "expired") };
      if (!isLiveCli(cli) || !deps.enabledClis().includes(cli)) return { error: agentOff(cli) };
      if (frozen.has(k)) return { error: "This chat is moving to Discord." };
      const who = identityRefusal(k);
      if (who) return { error: who };
      const owner = deps.ownerOf(k);
      const step = e.grant.plan.steps.find((s) => s.id === e.grant.current);
      const r = reassignPlanStep(e.grant, {
        id: deps.newId(), actorId: DESKTOP_ACTOR, generation: typeof generation === "number" ? generation : NaN,
        stepId: typeof stepId === "string" ? stepId : "", cli,
      }, now());
      if (!r.ok) return { error: refusalText(e, r.reason) };
      const busy = [...(step?.kind === "delegate" ? [step.cli] : []), cli].find((a) => deps.live.sessionOf(owner, a)?.busy);
      if (busy) return { error: `${LIVE_AGENT_NAMES[busy]} is still working on a turn — try again once it's done.` };
      if (inOtherProject(owner, e)) return { error: "This chat's agents are working in another project — end their sessions first." };
      interruptLast(k, e);
      const old = e.grant;
      // The old plan's saved progress ends here, or its entry would keep the chat's work waiting.
      e.grant = invalidatePlan(old, "cancel", now());
      save(k, e);
      e.grant = r.grant;
      e.replaces = old.id;
      e.cause = "user";
      emit(k, e);
      drive(k, e);
      return { ok: true };
    },

    /** Local only: a completed plan becomes a disabled, schedule-pending Sprout (create-only — an
     * existing sprout of that name is never replaced). */
    async graduate(k: string, grantId: unknown, name: unknown): Promise<PlanAnswer> {
      const e = entries.get(k);
      if (!e || e.grant.id !== grantId) return { error: "That plan isn't this chat's anymore." };
      if (e.grant.state !== "done") return { error: "Only a finished plan can be saved as a sprout." };
      if (typeof name !== "string" || !name.trim()) return { error: "Name the sprout." };
      if (!deps.createSprout) return { error: "Sprouts can't be saved from here." };
      const plan = e.grant.plan;
      const off = plan.steps.find((s) => s.kind === "delegate" && !deps.enabledClis().includes(s.cli));
      if (off?.kind === "delegate") return { error: agentOff(off.cli) };
      let allowed = false;
      try { allowed = await deps.projectAllowed(plan.projectPath); } catch { /* not allowed */ }
      if (!allowed) return { error: "That project isn't configured in Bean anymore." };
      try {
        await deps.createSprout(planToRoutine(plan, { name: name.trim() }));
      } catch (err) {
        return { error: (err as NodeJS.ErrnoException).code === "EEXIST" ? `A sprout named "${name.trim()}" already exists.` : errText(err) };
      }
      return { ok: true };
    },

    /** Every live event of the chat, once: a plan step settles only on the exact turn it dispatched. */
    observe(k: string, event: LiveUpdate): void {
      const e = entries.get(k);
      if (!e) return;
      if (event.type === "session" && e.sessions.has(event.sessionId)) e.cliIds.set(event.agent, event.receipt.sessionId);
      const w = e.waiter;
      if (!w || w.sessionId !== event.sessionId) return;
      if (event.type === "text") w.texts.push(event.text);
      else if (event.type === "ended") w.settle({ pause: `${LIVE_AGENT_NAMES[event.agent]}'s session ended${event.error ? `: ${event.error}` : ""}.`, cause: "system", ...(event.reason === "stopped" ? {} : { agentFailed: true }) });
      else if (event.type === "turn" && deps.live.turnsOf(event.sessionId) === w.turn) {
        if (event.interrupted) w.settle({ pause: `${LIVE_AGENT_NAMES[event.agent]}'s turn was interrupted.`, cause: "user" });
        else if (event.failed) w.settle({ pause: `${LIVE_AGENT_NAMES[event.agent]}'s turn failed: ${event.failed}`, cause: "system", agentFailed: true });
        else w.settle({ output: event.result.trim() || w.texts.join("\n\n") });
      }
    },

    /** The user acted in the chat (typed to Bean, ran a skill, sent to / started / ended an agent): a
     * running plan pauses — its in-flight decision is dropped, a running command finishes on its own. */
    steer(k: string, reason = "Paused — you took over in the chat."): void {
      cancelAdmission(k);
      const e = entries.get(k);
      if (!e || cancelFinale(e, "user", "The note wasn't written — you took over in the chat.")) return;
      expire(k, e);
      if (e.grant.state === "running" || e.grant.state === "checkpoint") invalidate(k, e, "steering", "user", reason);
    },

    /** The chat's agent was stopped from elsewhere (`stop` in its linked Discord thread, #1585): a running
     * plan ends — its dispatched turn interrupted, a running command killed — and a pending note isn't written. */
    end(k: string, reason: string): void {
      cancelAdmission(k);
      const e = entries.get(k);
      if (!e || cancelFinale(e, "user", `${reason} The note wasn't written.`)) return;
      if (e.grant.state === "running" || e.grant.state === "checkpoint") invalidate(k, e, "cancel", "user", reason);
    },

    /** The last connected window in the chat dropped or was displaced: no new dispatch until the user resumes. */
    disconnected(k: string): void {
      cancelAdmission(k);
      const e = entries.get(k);
      // Cause "user": no desktop notice (#1456) — the shell that would raise it is the one that left; it
      // sees the pause in the replay when it's back.
      if (!e || cancelFinale(e, "user", "The note wasn't written — the connection to this chat dropped.")) return;
      expire(k, e);
      if (e.grant.state === "running" || e.grant.state === "checkpoint") invalidate(k, e, "steering", "user", "Paused — the connection to this chat dropped.");
    },

    /** Continue in Discord is in flight for this chat: no plan starts (a pending one is cancelled) until
     * the returned thaw. */
    freeze(k: string): () => void {
      cancelAdmission(k);
      frozen.set(k, (frozen.get(k) ?? 0) + 1);
      let thawed = false;
      return () => {
        if (thawed) return;
        thawed = true;
        const n = (frozen.get(k) ?? 1) - 1;
        if (n > 0) frozen.set(k, n); else frozen.delete(k);
      };
    },

    /** Continue in Discord: refused while the plan runs; a paused one ends here (its command reaped first)
     * and nothing of it moves to Discord. */
    async handover(k: string): Promise<string | undefined> {
      if (admitting.has(k)) return "A plan is starting in this chat — wait for it, then pause or stop it.";
      const e = entries.get(k);
      if (!e) return undefined;
      if (e.grant.state === "running" || e.grant.state === "checkpoint" || e.active?.kind === "note") {
        return "A plan is running in this chat — pause or stop it first.";
      }
      if (e.grant.state === "paused") invalidate(k, e, "cancel", "user", "Ended — the chat moved to Discord.");
      withdraw(k, e);
      await e.loop;
      return undefined;
    },

    /** The chat was linked to a Discord thread (#1579): it stays here and its plans go on, but an expired one
     * can't be continued any more. */
    linked(k: string): void {
      const e = entries.get(k);
      if (e) withdraw(k, e);
    },

    /** The chat's last window left (closed, evicted, its shell's grace ran out): the plan ends with it (until #1951). */
    release,

    /** Bean quits: called before its child processes are killed, or a killed command's exit code would go on record as a failed step. */
    releaseAll(): void { for (const k of [...entries.keys()]) release(k); },

    /** Deliberating, running a command, or writing the note — counts as work for a remote takeover. */
    isWorking,

    /** The plans working or starting, by id — a core update's busy check. */
    working(): string[] {
      return [...new Set([...admitting.keys(), ...[...entries.keys()].filter(isWorking)])]
        .map((k) => { const t = admitting.get(k); return t ? t.planId ?? t.cardId ?? k : entries.get(k)!.grant.id; });
    },

    /** The plans that only wait for the user: a core update would end them too. */
    waiting: (): string[] => [...entries].filter(([k, e]) => isPlanWaiting(e.grant) && !isWorking(k)).map(([, e]) => e.grant.id),
  };
}

export type PlanTasks = ReturnType<typeof createPlanTasks>;
