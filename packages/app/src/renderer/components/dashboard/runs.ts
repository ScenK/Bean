import type { RoutineStep, RunRecord, StepKind } from "@bean/core";
import { stepGroups } from "@bean/core/routine-graph";
import type { RoutineStateView, StepAttemptView } from "@bean/host";

/** One routine run, tagged with the routine it came from — the dashboard reads every
 * routine's history as a single newest-first stream, not one routine at a time. */
export interface DashRun extends RunRecord {
  routine: string;
  /** `${routine}@${startedAt}` — stable across polls, so the selection survives a refresh. */
  id: string;
  /** The record's own uuid (RunRecord.id, which `id` shadows) — keys its step attempts in bean.db. */
  recordId?: string;
}

export interface DashStep {
  /** Position in the run's recorded step list — NOT the routine's step number when the
   * routine is todo-driven (the runner appends one pass of every step per todo). `todo`
   * disambiguates those; see stepLabel(). */
  index: number;
  kind: StepKind;
  ok: boolean;
  /** The first 200 characters of the step's output (the record's cap), todo label removed. */
  summary: string;
  /** The record cut the output off: `summary` is only its start. */
  cut?: true;
  /** The todo this pass ran for, when the runner labelled the output `[todo: ...] `. */
  todo?: string;
  /** Gated routines: the step's stable id, its round (executions so far this pass), harness and verdict. */
  id?: string;
  round?: number;
  cli?: string;
  verdict?: string;
  /** A retry reused this step (#1500): the `startedAt` of the run that produced it. */
  reusedFrom?: string;
}

type RecordedStep = RunRecord["steps"][number];

const SUMMARY_CAP = 200; // routine-runner.ts caps RunRecord.steps[].summary here
const TODO_LABEL = /^\[todo: ([^\]]*)\] ?/;
const TODO_OPEN = "[todo: ";

/** The runner prefixes a todo pipeline's output with `[todo: <text>] ` — lift that out so the
 * card can name the todo instead of claiming a step number that doesn't line up.
 *
 * A summary is capped at 200 chars by the runner, so a long todo's prefix can arrive with its
 * `]` cut off; that still means "this was a todo pass", just without a usable name — never
 * "step N", which would be a wrong claim. A `]` inside the todo text itself only truncates the
 * displayed name (cosmetic): matching to the LAST `]` would misread the far more common case
 * of a `]` in the step's own output. */
export function parseStep(step: { kind: StepKind; ok: boolean; summary: string } & Partial<RecordedStep>, index: number): DashStep {
  const extra = {
    ...(step.summary.length >= SUMMARY_CAP ? { cut: true as const } : {}),
    ...(step.id ? { id: step.id } : {}), ...(step.round ? { round: step.round } : {}),
    ...(step.cli ? { cli: step.cli } : {}), ...(step.verdict ? { verdict: step.verdict } : {}),
    ...(step.reusedFrom ? { reusedFrom: step.reusedFrom } : {}),
  };
  const m = TODO_LABEL.exec(step.summary);
  if (m) return { index, kind: step.kind, ok: step.ok, summary: step.summary.slice(m[0].length), todo: m[1], ...extra };
  if (step.summary.startsWith(TODO_OPEN)) {
    return { index, kind: step.kind, ok: step.ok, summary: step.summary.slice(TODO_OPEN.length), todo: "", ...extra };
  }
  return { index, kind: step.kind, ok: step.ok, summary: step.summary, ...extra };
}

/** A recorded step's whole output: the run's attempts are kept in the order the steps were
 * recorded, so step `index` is attempt `index` — trusted only when the counts agree and the
 * attempt is the same step (a refused todo records a step with no attempt). */
export function stepAttempt(step: DashStep, stepCount: number, attempts: readonly StepAttemptView[] | undefined): StepAttemptView | undefined {
  const a = attempts?.length === stepCount ? attempts[step.index] : undefined;
  if (!a || a.kind !== step.kind || (step.id !== undefined && a.stepId !== step.id)) return undefined;
  return step.round === undefined || a.round === step.round ? a : undefined;
}

export const stepFullOutput = (step: DashStep, stepCount: number, attempts: readonly StepAttemptView[] | undefined): string | undefined =>
  stepAttempt(step, stepCount, attempts)?.output;

/** What a card shows for a step: its whole output once the attempts are loaded, else the record's
 * 200-char cut marked with "…". */
export const stepText = (step: DashStep, stepCount: number, attempts: readonly StepAttemptView[] | undefined): string =>
  stepFullOutput(step, stepCount, attempts) ?? (step.cut ? `${step.summary}…` : step.summary);

/** A gated step can finish `ok` with a FAIL verdict (the gate routed it), and a route that stopped
 * the run `ok` with NO MATCH — neither is a pass. */
export const stepPassed = (step: { ok: boolean; verdict?: string }): boolean =>
  step.ok && step.verdict !== "FAIL" && step.verdict !== "NO MATCH";

/** Name of an executed step: its id, plus the round when it ran more than once. */
export const pathName = (step: { kind: StepKind; id?: string; round?: number }): string =>
  `${step.id ?? step.kind}${step.round && step.round > 1 ? ` r${step.round}` : ""}`;

/** Step id → its first index in the definition. */
const idIndex = (steps: readonly RoutineStep[]): Map<string, number> => {
  const ids = new Map<string, number>();
  steps.forEach((s, i) => { if (s.id && !ids.has(s.id)) ids.set(s.id, i); });
  return ids;
};

/** The route a run actually took, e.g. `lint ✓ → test ✗ → implement r2 ✓ → test r2 ✓`; a route
 * step adds the path it picked: `triage ✓ ⑂bug → fix ✓`. Where `steps` (the definition) shows a
 * parallel group, its members read as one hop: `[lint ✓ | test ✗ | review ✓] → merge ✓`. */
export function executedPath(run: Pick<RunRecord, "steps">, steps: readonly RoutineStep[] = []): string {
  const ids = idIndex(steps);
  const groups = new Map(stepGroups(steps).map((g) => [g.first, g] as const));
  const one = (s: RecordedStep): string => `${pathName(s)} ${stepPassed(s) ? "✓" : "✗"}${s.chose ? ` ⑂${s.chose}` : ""}`;
  const parts: string[] = [];
  for (let k = 0; k < run.steps.length; k++) {
    const g = groups.get(ids.get(run.steps[k]!.id ?? "") ?? -1);
    const block = g ? run.steps.slice(k, k + g.last - g.first + 1) : [];
    if (g && block.length === g.last - g.first + 1 && block.every((b, j) => ids.get(b.id ?? "") === g.first + j)) {
      parts.push(`[${block.map(one).join(" | ")}]`);
      k += block.length - 1;
    } else parts.push(one(run.steps[k]!));
  }
  return parts.join(" → ");
}


export interface AttemptSession {
  /** Step number of the session's first attempt — set only on a session more than one attempt shares. */
  session?: number;
  /** The session's latest attempt; also any attempt whose session is unknown or its own. */
  last: boolean;
  /** Index of the session's next attempt, on every attempt but its last. */
  next?: number;
  /** It was meant to continue another step's session but started a new one. */
  fresh?: true;
}

type SessionAttempt = Pick<StepAttemptView, "stepIndex" | "resume" | "output">;

/** The runner's note on a step whose `continues` target left no session (routine-runner.ts). */
const FRESH_NOTE = "(No earlier session from ";

/** Which attempts of one run were one agent session. `resume` is built only from the session id,
 * so equal strings are the same session; that is all grouping reads, so editing the sprout later
 * can't regroup a past run. An attempt with no `resume` is never grouped. `fresh` is the runner's
 * own note when it's still there (outputs are tail-capped), else what `steps` says: the step
 * continues another, yet its session starts here. Pure. */
export function attemptSessions(attempts: readonly SessionAttempt[], steps: readonly RoutineStep[] = []): AttemptSession[] {
  return attempts.map((a, i) => {
    const same = (b: SessionAttempt): boolean => a.resume !== undefined && b.resume === a.resume;
    const first = attempts.findIndex(same);
    const next = attempts.findIndex((b, j) => j > i && same(b));
    const shared = first >= 0 && (first !== i || next >= 0);
    const fresh = a.output.startsWith(FRESH_NOTE) || (first === i && steps[a.stepIndex]?.continues !== undefined);
    return {
      ...(shared ? { session: attempts[first]!.stepIndex + 1 } : {}),
      last: next < 0, ...(next >= 0 ? { next } : {}), ...(fresh ? { fresh: true as const } : {}),
    };
  });
}

/** One line over a run's full output when any session was shared:
 * `2 agent sessions · ↻2 steps 2→4→6 (opencode) · ↻3 steps 3→5 (claude)`. */
export function sessionSummary(attempts: readonly (SessionAttempt & { cli?: string })[]): string | undefined {
  const sessions = new Map<string, number[]>();
  attempts.forEach((a, i) => { if (a.resume !== undefined) sessions.set(a.resume, [...(sessions.get(a.resume) ?? []), i]); });
  const shared = [...sessions.values()].filter((l) => l.length > 1);
  if (shared.length === 0) return undefined;
  const lane = (l: number[]): string => {
    const nums = l.map((i) => attempts[i]!.stepIndex + 1).filter((n, k, all) => n !== all[k - 1]);
    const cli = attempts[l[0]!]!.cli;
    return `↻${nums[0]} steps ${nums.join("→")}${cli ? ` (${cli})` : ""}`;
  };
  return [`${sessions.size} agent session${sessions.size === 1 ? "" : "s"}`, ...shared.map(lane)].join(" · ");
}

/** A gate stopped (or exhausted) this run: where it stopped and the verdict it stopped on — the
 * last step that didn't pass (a later todo pass may have succeeded after it). */
export function attentionOf(run: Pick<RunRecord, "status" | "steps">): { at: string; verdict?: string; step?: DashStep } | undefined {
  if (run.status !== "needs-attention") return undefined;
  const index = run.steps.findLastIndex((s) => !stepPassed(s));
  if (index < 0) return { at: "an unknown step" };
  const step = parseStep(run.steps[index]!, index);
  return { at: pathName(step), step, ...(step.verdict ? { verdict: step.verdict } : {}) };
}

/** What to call a step in the UI. A todo-labelled pass can't honestly claim "step N". */
export const stepLabel = (step: DashStep): string =>
  step.todo === undefined ? `step ${step.index + 1}` : "todo";

export const runId = (routine: string, startedAt: string): string => `${routine}@${startedAt}`;

/** Flattens routinesState() into one newest-first list of runs across every routine. */
export function flattenRuns(states: Record<string, RoutineStateView>): DashRun[] {
  const runs: DashRun[] = [];
  for (const [routine, state] of Object.entries(states)) {
    for (const record of state.history) {
      runs.push({ ...record, routine, id: runId(routine, record.startedAt), ...(record.id ? { recordId: record.id } : {}) });
    }
  }
  return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** A failed step is the only thing in a run that gets a NEEDS YOU card (a run with no steps at all:
 * isCutOff); everything else resolved without you and collapses to one line. A step's latest
 * attempt decides: a failure that a later attempt of the same step (same todo) got past — a group member retried on a loop —
 * resolved, and nothing in an `ok` run needs you. */
export function splitSteps(run: DashRun | undefined): { needs: DashStep[]; resolved: DashStep[] } {
  const steps: DashStep[] = (run?.steps ?? []).map(parseStep);
  const needsYou = (s: DashStep, k: number): boolean => !s.ok && run?.status !== "ok" &&
    !(s.id !== undefined && steps.slice(k + 1).some((t) => t.id === s.id && t.todo === s.todo && t.ok));
  return { needs: steps.filter(needsYou), resolved: steps.filter((s, k) => !needsYou(s, k)) };
}

/** A run that failed before it recorded any step — Bean quit or crashed under it. It counts as one
 * thing that needs you though no step can say so; one the user stopped doesn't. */
export const isCutOff = (run: Pick<RunRecord, "status" | "steps" | "stopped">): boolean =>
  run.status === "failed" && run.steps.length === 0 && !run.stopped;

/** Runs you haven't marked reviewed — the rail's unread dot. Reviewing is per run rather than
 * a single "seen up to here" timestamp, because the panel marks one day at a time: a timestamp
 * would silently clear every older day too. */
export function unreadRuns(runs: DashRun[], reviewed: ReadonlySet<string>): DashRun[] {
  return runs.filter((r) => !reviewed.has(r.id));
}

/** Adds `ids` to the reviewed set, dropping any that no longer exist in `runs` — history is
 * capped, so without the prune the stored list would grow past what it can ever match. */
export function reviewRuns(reviewed: ReadonlySet<string>, ids: string[], runs: DashRun[]): string[] {
  const live = new Set(runs.map((r) => r.id));
  return [...new Set([...reviewed, ...ids])].filter((id) => live.has(id));
}

/** Every run a routine did on one local day — the dashboard's unit of selection and of
 * reading. The spine renders the whole bucket as one timeline, run after run. */
export interface RunBucket {
  /** `${date}|${routine}` — the selection key, stable across polls. */
  key: string;
  routine: string;
  /** Local calendar date of these runs, ISO `YYYY-MM-DD`; the panel formats the label. */
  date: string;
  /** Newest-first, like every other level — the latest run reads at the top of the spine. A
   * run's displayed ordinal is its chronological place in the day, so the first run of the day
   * is still RUN 1, it just sits at the bottom. */
  runs: DashRun[];
  /** Failed steps plus cut-off runs across the whole bucket — what the day still needs from you. */
  needs: number;
  /** Runs a gate stopped (status needs-attention). */
  attention: number;
}

export interface DayGroup {
  /** The local date, which is also its fold key. */
  date: string;
  buckets: RunBucket[];
  runCount: number;
  needs: number;
}

export const localDate = (iso: string): string => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export const bucketKey = (date: string, routine: string): string => `${date}|${routine}`;

/** The bucket a run lands in: its routine on the run's local day. */
export const bucketKeyFor = (routine: string, startedAt: string): string => bucketKey(localDate(startedAt), routine);

/** Rail shape: local day → routine → that routine's runs on that day. A routine that fires
 * several times a day becomes ONE row, whose runs the spine then reads newest-first. Input must
 * already be newest-first (flattenRuns' order), which every level here preserves. */
export function groupRuns(runs: DashRun[]): DayGroup[] {
  const days: DayGroup[] = [];
  const byDate = new Map<string, DayGroup>();
  const byBucket = new Map<string, RunBucket>();
  for (const run of runs) {
    const date = localDate(run.startedAt);
    let day = byDate.get(date);
    if (!day) {
      day = { date, buckets: [], runCount: 0, needs: 0 };
      byDate.set(date, day);
      days.push(day);
    }
    const key = bucketKey(date, run.routine);
    let bucket = byBucket.get(key);
    if (!bucket) {
      bucket = { key, routine: run.routine, date, runs: [], needs: 0, attention: 0 };
      byBucket.set(key, bucket);
      day.buckets.push(bucket);
    }
    bucket.runs.push(run);
    const failed = splitSteps(run).needs.length + (isCutOff(run) ? 1 : 0);
    bucket.needs += failed;
    if (run.status === "needs-attention") bucket.attention++;
    day.runCount++;
    day.needs += failed;
  }
  return days;
}
