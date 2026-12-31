// The interactive plan (#1454, epic #1449): a chat-runnable subset of Sprout's `RoutineStep` graph
// plus the immutable, memory-only grant a confirmed PlanCard creates. Pure — the host (#1455) owns
// the store, runs the steps over the live pool / runShellCommand, and asks this module what may
// happen next. Every check is by id against the confirmed plan: nothing a step's output (or a model
// reading it) says can rewrite an instruction, a command, the agent, the project or the order.
import { DEFAULT_GATE_ROUNDS, describeContinueErrors, describeEdgeError } from "./routine-graph.js";
import { describeStepError, type RoutineStep } from "./routine-store.js";
import { isLiveCli, type LiveCli } from "./live-session.js";

/** A plan step: a live-pool `delegate` (pinned `cli`) or an exact `command`, with an optional bounded
 * `gate`. `checkpoint: "push"` = the step waits for the user's approval each time it's reached (once per
 * generation), and its instruction stays out of every earlier prompt (`planOutline`). */
export type PlanStep = (
  | { kind: "delegate"; id: string; cli: LiveCli; instruction: string; continues?: string }
  | { kind: "command"; id: string; command: string; timeoutMinutes?: number }
) & { gate?: RoutineStep["gate"]; checkpoint?: "push" };

/** A confirmed plan: every step runs in `projectPath` (the chat's shared, pinned project). `noteFinale` =
 * after the last step Bean writes one new note with this title (host-written, empty-tool summary turn). */
export interface InteractivePlan {
  projectPath: string;
  steps: PlanStep[];
  noteFinale?: { title: string };
}

export const MAX_PLAN_STEPS = 10;
export const NOTE_FINALE_TITLE_MAX = 120;
/** How long a plan waits for the user, at a checkpoint or paused. */
export const PLAN_IDLE_MS = 24 * 60 * 60_000;

/** Characters a reviewer can't see on the card: C0/C1 controls (tab and newline aside), DEL, every
 * Unicode default-ignorable and format character (bidi controls, zero-width, tags, variation
 * selectors, combining grapheme joiner…) and the line/paragraph separators. A command is shown
 * verbatim and run verbatim, so what it looks like must be what it is. */
const DECEPTIVE_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zl}\p{Zp}]/u;

export const hasDeceptiveChars = (s: string): boolean => DECEPTIVE_RE.test(s);

const DELEGATE_KEYS = new Set(["kind", "id", "cli", "instruction", "continues", "gate", "checkpoint", "project"]);
const COMMAND_KEYS = new Set(["kind", "id", "command", "timeoutMinutes", "gate", "checkpoint", "project"]);
/** Sprout features a chat plan leaves out on purpose (epic #1449 "Explicitly not building"). */
const REFUSED: Record<string, string> = {
  route: "a chat plan can't branch with a route — use a gate",
  alongside: "a chat plan runs one step at a time — no alongside steps",
  next: "a chat plan runs its steps in order — loop back with a gate instead of next",
  mode: 'a chat plan has no read-only (mode "plan") steps — live agents work in the shared project',
  freshContext: "a chat plan's agents keep their live sessions — no freshContext",
};

/** Why `v` isn't a valid chat plan, or null. Shape and graph rules are Sprout's own
 * (`describeStepError`, `describeEdgeError`, `describeContinueErrors`), so a plan that passes here
 * converts to a Sprout without a second rule set. */
export function describePlanError(v: unknown): string | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return "the plan must be an object";
  const p = v as Record<string, unknown>;
  if (typeof p.projectPath !== "string" || !p.projectPath) return "the plan needs a project";
  if (!Array.isArray(p.steps) || p.steps.length === 0) return "the plan needs at least one step";
  if (p.steps.length > MAX_PLAN_STEPS) return `a plan has at most ${MAX_PLAN_STEPS} steps`;
  if (p.noteFinale !== undefined) {
    const t = (p.noteFinale as { title?: unknown } | null)?.title;
    if (typeof t !== "string" || !t.trim()) return "the note finale needs a title";
    if (t.length > NOTE_FINALE_TITLE_MAX) return `the note title can be at most ${NOTE_FINALE_TITLE_MAX} characters`;
    if (/[\r\n]/.test(t) || hasDeceptiveChars(t)) return "the note title can't contain line breaks or hidden characters";
  }
  const ids = new Map<string, number>();
  for (let i = 0; i < p.steps.length; i++) {
    const s = p.steps[i] as Record<string, unknown> | null;
    const at = `step ${i + 1}`;
    if (typeof s !== "object" || s === null) return `${at} is malformed`;
    for (const [k, why] of Object.entries(REFUSED)) if (s[k] !== undefined) return `${at}: ${why}`;
    if (s.kind !== "delegate" && s.kind !== "command") return `${at}: a chat plan step is an agent (delegate) or a command`;
    const allowed = s.kind === "delegate" ? DELEGATE_KEYS : COMMAND_KEYS;
    const extra = Object.keys(s).find((k) => !allowed.has(k));
    if (extra) return `${at}: a chat plan ${s.kind} step can't set ${extra}`;
    if (typeof s.id !== "string") return `${at} needs an id`;
    const shape = describeStepError(s, i);
    if (shape) return shape;
    if (ids.has(s.id)) return `${at} reuses id "${s.id}" — step ids must be unique`;
    ids.set(s.id, i);
    // Every step works in the plan's one project; a step-level one may only repeat it.
    if (s.project !== undefined && s.project !== p.projectPath) return `${at}: every step works in the plan's project`;
    if (s.checkpoint !== undefined && s.checkpoint !== "push") return `${at}: checkpoint must be "push" when set`;
    if (s.kind === "delegate" && !isLiveCli(s.cli)) return `${at}: pin a live coding agent (claude, codex, opencode or agy)`;
    if (s.kind === "command" && hasDeceptiveChars(s.command as string)) {
      return `${at}: the command has hidden or direction-changing characters — it must read exactly as it runs`;
    }
  }
  // The graph validator compares `project` on continues; the plan's steps all share one, so drop it.
  const graph = (p.steps as Record<string, unknown>[]).map(({ project: _p, ...s }) => s);
  const continueErrors = describeContinueErrors(graph, ids);
  for (let i = 0; i < graph.length; i++) {
    const err = describeEdgeError(graph[i]!, i, ids) ?? continueErrors[i];
    if (err) return err;
  }
  return null;
}

export type PlanState = "running" | "paused" | "checkpoint" | "done" | "stopped" | "failed" | "interrupted";
const ENDED: ReadonlySet<PlanState> = new Set(["done", "stopped", "failed", "interrupted"]);
export const isPlanEnded = (g: PlanGrant): boolean => ENDED.has(g.state);
/** Waiting on the user — the only states that age into expiry on their own. */
export const isPlanWaiting = (g: PlanGrant): boolean => g.state === "paused" || g.state === "checkpoint";

/** A confirmed plan's authority. Immutable (frozen; every helper returns a new one) and memory-only: a
 * restart drops it (fail closed). `generation` is bumped by every pause, resume and invalidation, so a
 * decision computed against an older one (an evaluator turn in flight, a replayed approval) is refused.
 * `current` = the step running, waiting at its checkpoint, or paused at; null once ended. */
export interface PlanGrant {
  readonly id: string;
  readonly plan: InteractivePlan;
  /** Canonical, set by the host at confirm time — always equals `plan.projectPath`. */
  readonly projectPath: string;
  readonly actorId: string;
  /** The chat the plan runs in. */
  readonly scopeKey: string;
  readonly generation: number;
  readonly createdAt: number;
  readonly lastActivity: number;
  readonly state: PlanState;
  readonly current: string | null;
  /** Agent dispatches spent (each delegate step start, retries included). */
  readonly dispatches: number;
  /** Settled outcomes per step (accepted transitions out of it) — what a gate's `maxRounds` counts. A
   * step restarted by Resume settled nothing, so it spends no round. */
  readonly settled: Readonly<Record<string, number>>;
  /** Checkpoint approvals consumed, as `<generation>:<stepId>`. */
  readonly approved: readonly string[];
  /** Why the plan ended or paused (code-built, fixed wording). */
  readonly reason?: string;
  /** Paused because a backward gate ran out of rounds just now (#1456) — the only pause One more accepts.
   * Resume, Skip and One more drop it; a later pause of an extra round never sets it. */
  readonly exhausted?: true;
  /** Ended by sitting idle while paused or at a checkpoint; `current` is the step it waited at. */
  readonly expired?: true;
  /** Paused, expired or released while waiting at a checkpoint: the step at `current` never started in this entry, so
   * an expired plan can be continued there (`continueExpiredPlan`). Resume, Skip and One more drop it. */
  readonly unstarted?: true;
  /** Paused because the step's agent failed (#1849) — the only pause `reassignPlanStep` accepts. Resume, Skip and
   * One more drop it. */
  readonly agentFailed?: true;
}

const freeze = (g: PlanGrant): PlanGrant => Object.freeze({ ...g, settled: Object.freeze({ ...g.settled }), approved: Object.freeze([...g.approved]) });

/** Own counts only: a step id like `constructor` must not read Object.prototype's. */
const countOf = (counts: Readonly<Record<string, number>>, id: string): number => (Object.hasOwn(counts, id) ? counts[id]! : 0);

const deepFreeze = <T>(v: T): T => {
  if (typeof v === "object" && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
};

const stepOf = (plan: InteractivePlan, id: string | null): PlanStep | undefined => plan.steps.find((s) => s.id === id);
export const isPlanExpired = (g: PlanGrant, now: number): boolean => now - g.lastActivity >= PLAN_IDLE_MS;

export type PlanRefusal =
  | "ended" | "expired" | "stale" | "state" | "actor" | "step" | "transition" | "rounds" | "approved" | "agent";
export type PlanResult = { ok: true; grant: PlanGrant } | { ok: false; reason: PlanRefusal };
const no = (reason: PlanRefusal): PlanResult => ({ ok: false, reason });

/** Enter step `id` (or end the plan on null): stops at a push checkpoint and counts delegate
 * dispatches. Loops are bounded by per-gate `maxRounds` (settled counts never reset). `approved` =
 * this entry is the one a checkpoint approval admits — only `approveCheckpoint` passes it, so every
 * other arrival stops and asks. */
function enter(g: PlanGrant, id: string | null, now: number, approved = false): PlanGrant {
  if (id === null) return freeze({ ...g, state: "done", current: null, lastActivity: now });
  const step = stepOf(g.plan, id)!;
  if (step.checkpoint === "push" && !approved) {
    return freeze({ ...g, state: "checkpoint", current: id, lastActivity: now });
  }
  return freeze({
    ...g, state: "running", current: id, lastActivity: now,
    dispatches: g.dispatches + (step.kind === "delegate" ? 1 : 0),
  });
}

/** A confirmed PlanCard's grant, already on step 1 (or its checkpoint). Throws on an invalid plan or a
 * project that isn't the plan's — the host validates before confirming, so this is a bug guard. */
export function createPlanGrant(
  plan: InteractivePlan, f: { id: string; projectPath: string; actorId: string; scopeKey: string }, now: number,
): PlanGrant {
  const err = describePlanError(plan);
  if (err) throw new Error(`invalid plan: ${err}`);
  if (f.projectPath !== plan.projectPath) throw new Error("the grant's project must be the plan's");
  const frozen = deepFreeze(structuredClone(plan));
  const g: PlanGrant = {
    ...f, plan: frozen, generation: 1, createdAt: now, lastActivity: now,
    state: "running", current: null, dispatches: 0, settled: {}, approved: [],
  };
  return enter(g, plan.steps[0]!.id, now);
}

/** A way out of the current step, by id: `<step>:next` (an ungated agent), `<step>:pass` / `<step>:fail`
 * (a gated step or any command — an ungated command's fail stops).
 * `to` = the step it enters, or null = the plan ends (done) — or, for a fail that stops, fails. */
export interface PlanTransition { id: string; to: string | null; fail?: true }

const effectiveGate = (s: PlanStep): RoutineStep["gate"] => s.gate ?? (s.kind === "command" ? { onFail: "stop" } : undefined);

const following = (plan: InteractivePlan, id: string): string | null => {
  const i = plan.steps.findIndex((s) => s.id === id);
  return plan.steps[i + 1]?.id ?? null;
};

/** The transitions the current step allows — the only ids `advancePlan` accepts. Empty unless running. */
export function allowedTransitions(g: PlanGrant): PlanTransition[] {
  const step = g.state === "running" ? stepOf(g.plan, g.current) : undefined;
  if (!step) return [];
  const pass = following(g.plan, step.id);
  // An ungated command still stops the plan on a non-zero exit (planToRoutine exports that as a stop gate).
  const gate = effectiveGate(step);
  if (!gate) return [{ id: `${step.id}:next`, to: pass }];
  const onFail = gate.onFail;
  return [
    { id: `${step.id}:pass`, to: pass },
    { id: `${step.id}:fail`, to: onFail === "stop" ? null : onFail.goto, fail: true },
  ];
}

const live = (g: PlanGrant, generation: number, now: number): PlanRefusal | null =>
  isPlanEnded(g) ? "ended" : isPlanExpired(g, now) ? "expired" : generation !== g.generation ? "stale" : null;

/** The current step settled and `transitionId` says where to go (the host picks it from a command's
 * exit code or an ungated step; the evaluator turn picks it for a gated agent step). Refused unless the
 * grant is running at `generation` and the id is one of `allowedTransitions`. A fail that stops, or a
 * failing gate that loops past its `maxRounds`, pauses the plan on that step (#1456): the user retries
 * it (Resume — a delegate spends a dispatch again), skips it or stops the plan. */
export function advancePlan(g: PlanGrant, req: { transitionId: string; generation: number }, now: number): PlanResult {
  const bad = live(g, req.generation, now);
  if (bad) return no(bad);
  if (g.state !== "running") return no("state");
  const t = allowedTransitions(g).find((x) => x.id === req.transitionId);
  if (!t) return no("transition");
  const step = stepOf(g.plan, g.current)!;
  const rounds = countOf(g.settled, step.id) + 1;
  const settledG = freeze({ ...g, settled: { ...g.settled, [step.id]: rounds } });
  // Paused, not ended: a new generation, so nothing decided before the failure can ride the next move.
  const failedAt = (reason: string, exhausted?: true): PlanResult => ({
    ok: true, grant: freeze({ ...settledG, state: "paused", generation: g.generation + 1, lastActivity: now, reason, ...(exhausted ? { exhausted } : {}) }),
  });
  if (t.fail && t.to === null) return failedAt(`step ${step.id} failed`);
  const back = t.to !== null && g.plan.steps.findIndex((s) => s.id === t.to) < g.plan.steps.findIndex((s) => s.id === step.id);
  if (back) {
    const max = (effectiveGate(step)!.onFail as { maxRounds?: number }).maxRounds ?? DEFAULT_GATE_ROUNDS;
    if (rounds >= max) {
      return failedAt(`step ${step.id} still failed after ${max} rounds`, true);
    }
    // A loop is a new pass over the same step ids: a decision or approval from the last pass is stale,
    // and a push step it re-reaches asks again (and is hidden from the outline again).
    return { ok: true, grant: enter(freeze({ ...settledG, generation: g.generation + 1 }), t.to, now) };
  }
  return { ok: true, grant: enter(settledG, t.to, now) };
}

/** The user approved the waiting push checkpoint: once per `(generation, stepId)` — a replay or a second
 * click is refused. A gate loop and Resume bump the generation, so a re-arrival asks again. */
export function approveCheckpoint(g: PlanGrant, req: { stepId: string; generation: number; actorId: string }, now: number): PlanResult {
  const bad = live(g, req.generation, now);
  if (bad) return no(bad);
  if (req.actorId !== g.actorId) return no("actor");
  if (g.state !== "checkpoint") return no("state");
  if (req.stepId !== g.current) return no("step");
  const key = `${g.generation}:${req.stepId}`;
  if (g.approved.includes(key)) return no("approved");
  return { ok: true, grant: enter(freeze({ ...g, approved: [...g.approved, key] }), req.stepId, now, true) };
}

/** The evaluator said the goal is met: the plan ends done without running the rest (push steps
 * included — skipping one never runs it). */
export function finishPlan(g: PlanGrant, req: { generation: number }, now: number): PlanResult {
  const bad = live(g, req.generation, now);
  if (bad) return no(bad);
  if (g.state !== "running") return no("state");
  return { ok: true, grant: freeze({ ...g, state: "done", current: null, lastActivity: now }) };
}

/** Resume a paused plan at the step it paused on, by the one who confirmed it. Bumps the generation,
 * so an approval or decision from before the pause can't ride it; an expired plan never comes back. */
export function resumePlan(g: PlanGrant, req: { actorId: string }, now: number): PlanResult {
  if (isPlanEnded(g)) return no("ended");
  if (isPlanExpired(g, now)) return no("expired");
  if (req.actorId !== g.actorId) return no("actor");
  if (g.state !== "paused") return no("state");
  const { reason: _r, exhausted: _x, unstarted: _u, agentFailed: _a, ...rest } = g;
  const next = freeze({ ...rest, generation: g.generation + 1 });
  // The paused step starts over: re-entering re-checks its checkpoint and spends its dispatch again.
  return { ok: true, grant: enter(next, g.current, now) };
}

/** A running plan's step is working (an agent turn, a command, a review): that's not idle, so its clock
 * restarts. Only a running grant — a paused or waiting one keeps aging toward expiry. */
export const touchPlan = (g: PlanGrant, now: number): PlanGrant =>
  g.state === "running" ? freeze({ ...g, lastActivity: now }) : g;

/** Skip the step a paused plan stopped on, by the one who confirmed it, at the generation they saw: it
 * never runs (no dispatch, no round — a gate's fail branch isn't taken) and the plan goes on at the step
 * after it, re-checking that one's checkpoint. Bumps the generation, like Resume. */
export function skipPlanStep(g: PlanGrant, req: { actorId: string; generation: number }, now: number): PlanResult {
  const bad = live(g, req.generation, now);
  if (bad) return no(bad);
  if (req.actorId !== g.actorId) return no("actor");
  if (g.state !== "paused") return no("state");
  if (g.current === null) return no("step");
  const { reason: _r, exhausted: _x, unstarted: _u, agentFailed: _a, ...rest } = g;
  return { ok: true, grant: enter(freeze({ ...rest, generation: g.generation + 1 }), following(g.plan, g.current), now) };
}

/** One more round (#1456): the plan paused on a backward gate that ran out of rounds; this loops back to
 * the gate's target once more, by the one who confirmed it, at the generation they saw. The gate's next
 * fail pauses again, so each One more is exactly one extra loop; checkpoints apply as on any entry. */
export function oneMoreRound(g: PlanGrant, req: { actorId: string; generation: number }, now: number): PlanResult {
  const bad = live(g, req.generation, now);
  if (bad) return no(bad);
  if (req.actorId !== g.actorId) return no("actor");
  if (g.state !== "paused") return no("state");
  const step = stepOf(g.plan, g.current);
  const onFail = step?.gate?.onFail;
  // Only right after the gate ran out (not an extra round paused before it settled again).
  if (!g.exhausted || !step || typeof onFail !== "object") return no("transition");
  const { reason: _r, exhausted: _x, unstarted: _u, agentFailed: _a, ...rest } = g;
  return { ok: true, grant: enter(freeze({ ...rest, generation: g.generation + 1 }), onFail.goto, now) };
}

/** Why a running plan stops being trusted to continue on its own:
 * `failure` → failed, `cancel` (Stop) → stopped, `steering` (the user typed, ran a skill, ended an
 * agent, changed project, or the evaluator paused) → paused, `release` (mount released, core quit) and
 * `expiry` → interrupted. Every one bumps the generation; an ended grant is returned unchanged. */
export type PlanInvalidation = "failure" | "cancel" | "steering" | "release" | "expiry";
const INVALIDATED: Record<PlanInvalidation, PlanState> = {
  failure: "failed", cancel: "stopped", steering: "paused", release: "interrupted", expiry: "interrupted",
};

/** `agentFailed` = the host saw the step's agent fail; it only marks a pause. */
export function invalidatePlan(g: PlanGrant, why: PlanInvalidation, now: number, reason?: string, agentFailed = false): PlanGrant {
  if (isPlanEnded(g)) return g;
  // An expired grant can't be paused back to life: steering it interrupts it, and its clock never restarts.
  const expired = why === "expiry" || isPlanExpired(g, now);
  const state = expired && INVALIDATED[why] === "paused" ? "interrupted" : INVALIDATED[why];
  // Pausing a paused plan changes nothing (no generation churn from repeated steering).
  if (state === "paused" && g.state === "paused") return g;
  return freeze({
    ...g, state, generation: g.generation + 1, lastActivity: expired ? g.lastActivity : now,
    ...(reason !== undefined ? { reason } : {}),
    ...(isPlanWaiting(g) && expired && (why === "expiry" || why === "steering") ? { expired: true as const } : {}),
    ...(g.state === "checkpoint" && (why === "expiry" || why === "steering" || why === "release") ? { unstarted: true as const } : {}),
    ...(agentFailed && state === "paused" ? { agentFailed: true as const } : {}),
  });
}

/** Whether the user may give the paused step to another agent: its agent failed, and it shares no session with
 * another step (`continues`, either way). */
export function canReassignStep(g: PlanGrant): boolean {
  const step = stepOf(g.plan, g.current);
  return g.state === "paused" && g.agentFailed === true && step?.kind === "delegate" && step.continues === undefined
    && !g.plan.steps.some((s) => s.kind === "delegate" && s.continues === step.id);
}

/** The user gives the step whose agent failed to another agent (#1849), at the generation they saw: a **new** grant,
 * its plan a copy with only that step's `cli` changed. Settled rounds carry over, approvals don't; the step is
 * entered like on Resume. The only way a confirmed plan's agent changes — no transition or model output gets here. */
export function reassignPlanStep(
  g: PlanGrant, req: { id: string; actorId: string; generation: number; stepId: string; cli: LiveCli }, now: number,
): PlanResult {
  const bad = live(g, req.generation, now);
  if (bad) return no(bad);
  if (req.actorId !== g.actorId) return no("actor");
  if (req.stepId !== g.current) return no("step");
  if (!canReassignStep(g)) return no("state");
  const step = stepOf(g.plan, g.current);
  if (step?.kind !== "delegate" || step.cli === req.cli) return no("agent");
  const plan = structuredClone({ ...g.plan, steps: g.plan.steps.map((s) => (s === step ? { ...step, cli: req.cli } : s)) });
  if (describePlanError(plan)) return no("agent");
  const { reason: _r, exhausted: _x, unstarted: _u, agentFailed: _a, ...rest } = g;
  const next = freeze({ ...rest, id: req.id, plan: deepFreeze(plan), generation: g.generation + 1, createdAt: now, approved: [] });
  return { ok: true, grant: enter(next, g.current, now) };
}

/** An expired plan whose step never started (it waited for approval), so it can be picked up there. */
export const isPlanContinuable = (g: PlanGrant): boolean => g.state === "interrupted" && g.expired === true && g.unstarted === true;

/** Pick up an expired plan at the step that waited for approval, by the one who confirmed it: a **new**
 * grant for the same plan, back at that checkpoint and asking again — the old one is never revived.
 * Settled rounds carry over, approvals don't. */
export function continueExpiredPlan(g: PlanGrant, req: { id: string; actorId: string }, now: number): PlanResult {
  if (req.actorId !== g.actorId) return no("actor");
  if (!isPlanContinuable(g)) return no("state");
  const { reason: _r, expired: _e, unstarted: _u, ...rest } = g;
  return { ok: true, grant: enter(freeze({ ...rest, id: req.id, generation: g.generation + 1, createdAt: now, approved: [] }), g.current, now) };
}

/** The plan as the evaluator and agents may see it: every step's id, kind and agent, and its
 * instruction or command — except a push checkpoint not yet approved in this generation, whose
 * instruction stays out of every earlier prompt. */
export function planOutline(g: PlanGrant): string {
  return g.plan.steps.map((s, i) => {
    const hidden = s.checkpoint === "push" && !g.approved.includes(`${g.generation}:${s.id}`);
    const what = s.kind === "delegate" ? `${s.cli}: ${s.instruction}` : `command: ${s.command}`;
    const gate = s.gate ? (s.gate.onFail === "stop" ? " [gate: fail stops]" : ` [gate: fail → ${s.gate.onFail.goto}]`) : "";
    return `${i + 1}. ${s.id} — ${hidden ? `${s.kind === "delegate" ? s.cli : "command"}: (waits for the user's approval)` : what}${gate}`;
  }).join("\n");
}

/** The step to run now — its instruction or command comes only from here (the confirmed plan). */
export const currentStep = (g: PlanGrant): PlanStep | undefined => (g.state === "running" ? stepOf(g.plan, g.current) : undefined);
