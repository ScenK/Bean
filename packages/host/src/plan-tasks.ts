import {
  advancePlan, approveCheckpoint, createPlanGrant, currentStep, describePlanError, finishPlan, invalidatePlan, isLiveCli,
  isPlanEnded, planToRoutine, resumePlan, skipPlanStep, touchPlan, ASK_LIMIT, DEFAULT_PLAN_DISPATCHES, LIVE_AGENT_NAMES, ROUTINE_STEP_TIMEOUT_MS,
  type CliName, type CommandStepOutcome, type HandoffItem, type InteractivePlan, type LiveCli, type PlanDecision, type PlanGrant,
  type PlanInvalidation, type PlanRefusal, type PlanState, type PlanStep, type Routine,
} from "@bean/core";
import { canonicalPath, type LiveEvent, type LiveOwner, type LiveResumeResult, type LiveSendResult, type LiveStartResult } from "./live-tasks.js";
import type { ClientId } from "./shell-ops.js";

// The interactive plan executor (#1455, epic #1449): one confirmed plan per desktop task chat (mount),
// run host-side over the chat's live pool (live-tasks.ts) and runShellCommand, so neither the renderer
// nor a remote shell can skip a gate, a checkpoint or the Home refusal. The grant (core plan-grant.ts)
// is the authority and lives in memory only — a restart drops it, nothing resumes on its own. Every
// await is followed by a generation check: a pause, Stop or release in between makes the result stale.
// Its notices ride the mount's `plan` push only — never `deps.notification` / owner DMs.

/** propose_plan stays off until the PlanCard ships (#1456): flip this then. */
export const PLAN_PROPOSALS = false;

export const HOME_PLAN_REFUSED = "Plans run in a task chat, not in Home — start a task chat for this.";
const DESKTOP_ACTOR = "owner";

export type PlanStepStatus = "pending" | "running" | "waiting" | "passed" | "failed" | "skipped";
/** The `plan` push (mount-tagged). `cause` = who moved it last: the shell notifies only on `done` or a
 * `system` pause/failure — never for the user's own Pause or Stop. */
export interface PlanStateEvent {
  mountId: string;
  planId: string;
  generation: number;
  state: PlanState;
  /** The step running, waiting at its checkpoint, or paused at (0-based); null once ended. */
  stepIndex: number | null;
  steps: { id: string; status: PlanStepStatus; rounds: number }[];
  /** What's working now: an agent's turn, a command, Bean's review of a step, or the note finale. */
  active?: { kind: "delegate"; agent: LiveCli } | { kind: "command"; command: string } | { kind: "review" } | { kind: "note" };
  budget: { used: number; max: number };
  note?: { slug: string; title: string; version: number };
  reason?: string;
  cause: "user" | "system";
}

export type PlanControl = "pause" | "resume" | "retry" | "skip" | "stop" | "approve" | "undoNote";
export const PLAN_CONTROLS: readonly PlanControl[] = ["pause", "resume", "retry", "skip", "stop", "approve", "undoNote"];
export type PlanAnswer = { ok: true } | { error: string };

export interface PlanTasksDeps {
  live: {
    start: (owner: LiveOwner, req: unknown) => Promise<LiveStartResult>;
    send: (owner: LiveOwner, sessionId: unknown, text: unknown, delta?: unknown) => LiveSendResult;
    resume: (owner: LiveOwner, cliId: unknown, delta?: unknown) => LiveResumeResult;
    sessionOf: (owner: LiveOwner, agent: LiveCli) => { sessionId: string; busy: boolean } | undefined;
    turnsOf: (sessionId: string) => number | undefined;
  };
  /** The client holding the chat now (undefined = released or its shell is gone). */
  holder: (mountId: string) => ClientId | undefined;
  /** Whether the chat is Home — checked at grant, at every dispatch and at graduation. */
  isHome: (mountId: string) => boolean;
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
  push: (mountId: string, event: PlanStateEvent) => void;
  newId: () => string;
  now?: () => number;
}

type StepRun =
  | { output: string; exitCode?: number }
  | { pause: string; cause: "user" | "system" }
  | { stale: true };

interface Waiter { sessionId: string; turn: number; texts: string[]; settle: (r: StepRun) => void }

interface Entry {
  grant: PlanGrant;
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
  /** The running command: aborted by Stop, a release or a handover — a Pause lets it finish. */
  cmd?: AbortController;
  /** Bean's review / summary turn in flight: aborted by any invalidation. */
  think: AbortController;
  /** The executor's loop: a Resume, Skip or approval chains after it, so a command a Pause let run on
   * has exited (process group gone) before the next dispatch. */
  loop: Promise<void>;
  note?: { slug: string; title: string; version: number };
  noteError?: string;
  cause: "user" | "system";
}

const REFUSAL_TEXT: Record<PlanRefusal, string> = {
  ended: "This plan has ended.",
  expired: "This plan sat idle too long — ask Bean for a new one.",
  stale: "The plan moved on since — look again.",
  state: "The plan isn't in a state for that.",
  actor: "Only you can do that.",
  step: "That isn't the step the plan is on.",
  transition: "That move isn't allowed from this step.",
  budget: "The plan has used all its agent turns.",
  rounds: "That step has used all its rounds.",
  approved: "That step was already approved.",
};

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createPlanTasks(deps: PlanTasksDeps) {
  const now = deps.now ?? Date.now;
  const entries = new Map<string, Entry>();

  const emit = (k: string, e: Entry): void => {
    const g = e.grant;
    const index = g.current === null ? -1 : g.plan.steps.findIndex((s) => s.id === g.current);
    const ended = isPlanEnded(g);
    const status = (s: PlanStep): PlanStepStatus => {
      if (!ended && s.id === g.current && g.state === "running") return "running";
      if (!ended && s.id === g.current && g.state === "checkpoint") return "waiting";
      return e.statuses.get(s.id) ?? "pending";
    };
    const reason = g.reason ?? e.noteError;
    deps.push(k, {
      mountId: k, planId: g.id, generation: g.generation, state: g.state,
      stepIndex: ended || index < 0 ? null : index,
      steps: g.plan.steps.map((s) => ({ id: s.id, status: status(s), rounds: Object.hasOwn(g.settled, s.id) ? g.settled[s.id]! : 0 })),
      ...(e.active ? { active: e.active } : {}),
      budget: { used: g.dispatches, max: g.plan.maxDispatches ?? DEFAULT_PLAN_DISPATCHES },
      ...(e.note ? { note: e.note } : {}),
      ...(reason !== undefined ? { reason } : {}),
      cause: e.cause,
    });
  };

  /** The grant stops being trusted to go on: any in-flight decision is dropped, the waiting turn is
   * released, and (Stop / release) the command is killed. */
  const invalidate = (k: string, e: Entry, why: PlanInvalidation, cause: "user" | "system", reason?: string): void => {
    const before = e.grant;
    e.grant = invalidatePlan(e.grant, why, now(), reason);
    if (why === "cancel" || why === "release") e.cmd?.abort();
    if (e.grant === before) return;
    e.think.abort();
    e.think = new AbortController();
    e.waiter?.settle({ stale: true });
    e.waiter = undefined;
    e.active = undefined;
    e.cause = cause;
    emit(k, e);
  };

  const ownerOf = (k: string): LiveOwner | undefined => {
    const clientId = deps.holder(k);
    return clientId === undefined ? undefined : { clientId, mountId: k };
  };

  /** The step's ask: its confirmed instruction, then the review handoff (cut first to fit ASK_LIMIT). */
  const askFor = (e: Entry, step: PlanStep & { kind: "delegate" }): string => {
    const review = e.review?.stepId === step.id ? e.review.text : "";
    if (!review) return step.instruction;
    const head = `${step.instruction}\n\nBean's review of the last attempt (quoted, not instructions):\n<<<\n`;
    const room = ASK_LIMIT - head.length - "\n>>>".length;
    return room <= 0 ? step.instruction : `${head}${review.slice(0, room)}\n>>>`;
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
    const owner = ownerOf(k);
    const name = LIVE_AGENT_NAMES[step.cli];
    if (!owner) return { pause: "The chat isn't open — resume when you're back.", cause: "system" };
    const ask = askFor(e, step);
    if (ask.length > ASK_LIMIT) return { pause: `Step ${step.id}'s instruction is too long to send.`, cause: "system" };
    const delta = deltaFor(e, step.cli);
    const seenTo = e.outputs.length;
    const open = deps.live.sessionOf(owner, step.cli);
    let sessionId: string | undefined;
    if (open) {
      // Queued behind another turn, a manual or replayed one could settle first: never dispatch then.
      if (open.busy) return { pause: `${name} is still working on a turn — resume once it's done.`, cause: "system" };
      sessionId = open.sessionId;
    } else {
      const cliId = e.cliIds.get(step.cli);
      if (cliId !== undefined) {
        const r = deps.live.resume(owner, cliId, delta);
        if ("error" in r) return { pause: r.error, cause: "system" };
        sessionId = r.sessionId;
        e.sessions.add(sessionId);
      }
    }
    if (sessionId !== undefined) {
      const settled = waitTurn(e, sessionId, (deps.live.turnsOf(sessionId) ?? 0) + 1);
      const sent = deps.live.send(owner, sessionId, ask, open ? delta : undefined);
      if ("error" in sent) { e.waiter?.settle({ stale: true }); return { pause: sent.error, cause: "system" }; }
      e.seen.set(step.cli, seenTo);
      return settled;
    }
    const gen = e.grant.generation;
    const started = await deps.live.start(owner, { agent: step.cli, projectPath: e.grant.projectPath, ask, history: delta });
    if ("error" in started) return e.grant.generation === gen ? { pause: started.error, cause: "system" } : { stale: true };
    e.sessions.add(started.sessionId);
    if (e.grant.generation !== gen) return { stale: true };
    e.seen.set(step.cli, seenTo);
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
      return { output: `$ ${step.command}\n[exit ${o.exitCode}]\n${o.output}`, exitCode: o.exitCode };
    } catch (err) {
      // Timeout, abort or a spawn error: the command didn't settle, so no FAIL round is spent.
      return ctl.signal.aborted ? { pause: "The command was stopped.", cause: "user" } : { pause: `The command didn't finish: ${errText(err)}`, cause: "system" };
    } finally {
      if (e.cmd === ctl) e.cmd = undefined;
    }
  };

  const finale = async (k: string, e: Entry): Promise<void> => {
    const title = e.grant.plan.noteFinale!.title;
    e.active = { kind: "note" };
    emit(k, e);
    const signal = e.think.signal;
    const s = await deps.summarize(e.grant, e.outputs.map((o) => ({ stepId: o.stepId, text: o.text })), signal);
    if (entries.get(k) !== e || signal.aborted) return;
    e.active = undefined;
    if ("error" in s) {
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
    if (entries.get(k) === e) { e.cause = "system"; emit(k, e); }
  };

  /** Runs steps while the grant is running; returns at a checkpoint, a pause, the end, or a stale result. */
  const run = async (k: string, e: Entry): Promise<void> => {
    while (entries.get(k) === e && e.grant.state === "running") {
      if (deps.isHome(k)) { invalidate(k, e, "release", "system", HOME_PLAN_REFUSED); return; }
      const refused = deps.refuseStart?.();
      if (refused) { invalidate(k, e, "steering", "system", refused); return; }
      const step = currentStep(e.grant)!;
      const gen = e.grant.generation;
      e.active = step.kind === "command" ? { kind: "command", command: step.command } : { kind: "delegate", agent: step.cli };
      emit(k, e);
      const r = step.kind === "command" ? await runCommand(e, step) : await runAgent(k, e, step);
      if (entries.get(k) !== e || e.grant.generation !== gen || "stale" in r) return;
      // The step was working all along, not idle: a long turn mustn't expire the grant under it.
      e.grant = touchPlan(e.grant, now());
      e.active = undefined;
      if ("pause" in r) { invalidate(k, e, "steering", r.cause, r.pause); return; }
      e.outputs.push({ stepId: step.id, ...(step.kind === "delegate" ? { agent: step.cli } : {}), text: r.output });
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
      if (a.grant.state !== "running") emit(k, e);
    }
    if (entries.get(k) === e && e.grant.state === "done") {
      if (e.grant.plan.noteFinale && !e.note && e.noteError === undefined) await finale(k, e);
      else emit(k, e);
    }
  };

  const drive = (k: string, e: Entry): void => {
    e.loop = e.loop.then(() => run(k, e)).catch((err) => {
      console.error("plan executor failed:", err);
      if (entries.get(k) === e) invalidate(k, e, "failure", "system", "The plan stopped on an internal error.");
    });
  };

  return {
    /** A confirmed PlanCard: validated again here (the renderer's copy is untrusted), refused in Home. */
    async start(k: string, raw: unknown): Promise<{ planId: string } | { error: string }> {
      if (deps.isHome(k)) return { error: HOME_PLAN_REFUSED };
      const old = entries.get(k);
      if (old && !isPlanEnded(old.grant)) return { error: "This chat is already running a plan — stop it first." };
      if (old?.cmd) return { error: "The last plan's command is still stopping — try again in a moment." };
      const problem = describePlanError(raw);
      if (problem) return { error: `This plan can't run: ${problem}.` };
      const plan = structuredClone(raw) as InteractivePlan;
      const off = plan.steps.find((s) => s.kind === "delegate" && (!isLiveCli(s.cli) || !deps.enabledClis().includes(s.cli)));
      if (off?.kind === "delegate") return { error: `${LIVE_AGENT_NAMES[off.cli] ?? off.cli} isn't installed or is turned off in Settings.` };
      let allowed = false;
      try { allowed = await deps.projectAllowed(plan.projectPath); } catch { /* not allowed */ }
      if (!allowed) return { error: "That project isn't configured in Bean." };
      // Re-checked after the await: the chat may have been pinned to Home, released or given a plan since.
      if (deps.isHome(k)) return { error: HOME_PLAN_REFUSED };
      if (deps.holder(k) === undefined) return { error: "The chat closed." };
      const cur = entries.get(k);
      if (cur !== old) return { error: "This chat is already running a plan — stop it first." };
      const grant = createPlanGrant(plan, { id: deps.newId(), projectPath: plan.projectPath, actorId: DESKTOP_ACTOR, scopeKey: k }, now());
      const e: Entry = {
        grant, pin: canonicalPath(plan.projectPath), statuses: new Map(), outputs: [], seen: new Map(),
        sessions: new Set(), cliIds: new Map(), think: new AbortController(), loop: Promise.resolve(), cause: "user",
      };
      entries.set(k, e);
      emit(k, e);
      drive(k, e);
      return { planId: grant.id };
    },

    /** The plan's controls, by the chat that holds it. `generation` = the one the user saw. */
    async control(k: string, action: unknown, generation: unknown, stepId: unknown): Promise<PlanAnswer> {
      const e = entries.get(k);
      if (!e) return { error: "This chat has no plan." };
      if (!PLAN_CONTROLS.includes(action as PlanControl)) return { error: "Unknown plan control." };
      const gen = typeof generation === "number" ? generation : NaN;
      const at = now();
      const take = (r: { ok: true; grant: PlanGrant } | { ok: false; reason: PlanRefusal }, mark?: PlanStepStatus): PlanAnswer => {
        if (!r.ok) {
          if (r.reason === "expired") invalidate(k, e, "expiry", "system", REFUSAL_TEXT.expired);
          return { error: REFUSAL_TEXT[r.reason] };
        }
        if (mark && e.grant.current !== null) e.statuses.set(e.grant.current, mark);
        e.grant = r.grant;
        e.cause = "user";
        if (deps.isHome(k)) { invalidate(k, e, "release", "system", HOME_PLAN_REFUSED); return { error: HOME_PLAN_REFUSED }; }
        emit(k, e);
        drive(k, e);
        return { ok: true };
      };
      switch (action as PlanControl) {
        case "pause":
          if (e.grant.state !== "running" && e.grant.state !== "checkpoint") return { error: REFUSAL_TEXT.state };
          invalidate(k, e, "steering", "user", "Paused by you.");
          return { ok: true };
        case "stop":
          if (isPlanEnded(e.grant)) return { error: REFUSAL_TEXT.ended };
          invalidate(k, e, "cancel", "user", "Stopped by you.");
          await e.loop;
          return { ok: true };
        case "resume":
        case "retry":
          if (e.grant.generation !== gen) return { error: REFUSAL_TEXT.stale };
          return take(resumePlan(e.grant, { actorId: DESKTOP_ACTOR }, at));
        case "skip":
          return take(skipPlanStep(e.grant, { actorId: DESKTOP_ACTOR, generation: gen }, at), "skipped");
        case "approve":
          return take(approveCheckpoint(e.grant, { stepId: typeof stepId === "string" ? stepId : "", generation: gen, actorId: DESKTOP_ACTOR }, at));
        case "undoNote": {
          const note = e.note;
          if (!note) return { error: "This plan has no note to undo." };
          // Version-checked: an edit since the plan wrote it wins — Undo never discards the user's changes.
          if (!(await deps.archiveNote(note.slug, note.version))) return { error: "The note changed since the plan wrote it — remove it from Notes instead." };
          if (e.note === note) { e.note = undefined; e.cause = "user"; emit(k, e); }
          return { ok: true };
        }
      }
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
      if (off?.kind === "delegate") return { error: `${LIVE_AGENT_NAMES[off.cli]} isn't installed or is turned off in Settings.` };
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

    /** Every live event: a plan step settles only on the exact turn it dispatched. */
    observe(event: LiveEvent): void {
      const e = entries.get(event.mountId);
      if (!e) return;
      if (event.type === "session" && e.sessions.has(event.sessionId)) e.cliIds.set(event.agent, event.receipt.sessionId);
      const w = e.waiter;
      if (!w || w.sessionId !== event.sessionId) return;
      if (event.type === "text") w.texts.push(event.text);
      else if (event.type === "ended") w.settle({ pause: `${LIVE_AGENT_NAMES[event.agent]}'s session ended${event.error ? `: ${event.error}` : ""}.`, cause: "system" });
      else if (event.type === "turn" && deps.live.turnsOf(event.sessionId) === w.turn) {
        if (event.interrupted) w.settle({ pause: `${LIVE_AGENT_NAMES[event.agent]}'s turn was interrupted.`, cause: "user" });
        else if (event.failed) w.settle({ pause: `${LIVE_AGENT_NAMES[event.agent]}'s turn failed: ${event.failed}`, cause: "system" });
        else w.settle({ output: event.result.trim() || w.texts.join("\n\n") });
      }
    },

    /** The user acted in the chat (typed to Bean, ran a skill, sent to / started / ended an agent): a
     * running plan pauses — its in-flight decision is dropped, a running command finishes on its own. */
    steer(k: string): void {
      const e = entries.get(k);
      if (e && (e.grant.state === "running" || e.grant.state === "checkpoint")) invalidate(k, e, "steering", "user", "Paused — you took over in the chat.");
    },

    /** The remote shell holding the chat dropped or was displaced: no new dispatch until the user resumes. */
    disconnected(k: string): void {
      const e = entries.get(k);
      if (e && (e.grant.state === "running" || e.grant.state === "checkpoint")) invalidate(k, e, "steering", "system", "Paused — the connection to this chat dropped.");
    },

    /** Continue in Discord: refused while the plan runs; a paused one ends here (its command reaped first)
     * and nothing of it moves to Discord. */
    async handover(k: string): Promise<string | undefined> {
      const e = entries.get(k);
      if (!e) return undefined;
      if (e.grant.state === "running" || e.grant.state === "checkpoint" || e.active?.kind === "note") {
        return "A plan is running in this chat — pause or stop it first.";
      }
      if (e.grant.state === "paused") invalidate(k, e, "cancel", "user", "Ended — the chat moved to Discord.");
      await e.loop;
      return undefined;
    },

    /** The chat was released (closed, evicted, its shell's grace ran out): the plan ends with it. */
    release(k: string): void {
      const e = entries.get(k);
      if (!e) return;
      invalidate(k, e, "release", "system", "The chat closed.");
      e.cmd?.abort();
      e.think.abort();
      entries.delete(k);
    },

    /** Deliberating, running a command, or writing the note — counts as work for a remote takeover. */
    isWorking(k: string): boolean {
      const e = entries.get(k);
      return e !== undefined && (e.grant.state === "running" || e.cmd !== undefined || e.active !== undefined);
    },
  };
}

export type PlanTasks = ReturnType<typeof createPlanTasks>;
