import { useState } from "preact/hooks";
import type { PlanStep } from "@bean/core";
import type { PlanStepStatus } from "@bean/host";
import { cardHead, cardStatus, type CardTone } from "./CardBubble.js";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import type { ChatItem } from "../../shared/chat-types.js";

type PlanItem = Extract<ChatItem, { kind: "plan" }>;
type PlanRun = NonNullable<PlanItem["run"]>;

// Renderer copy of core's DEFAULT_GATE_ROUNDS (routine-graph.ts) — the renderer imports core types only.
const GATE_ROUNDS = 3;
const ENDED: ReadonlySet<PlanRun["state"]> = new Set(["done", "stopped", "failed", "interrupted"]);

export const planEnded = (it: PlanItem): boolean =>
  it.state !== "pending" && it.state !== "starting" && (it.state !== "started" || !it.run || ENDED.has(it.run.state));

/** The plan's card state as a dot and a word (null while it still waits on Start). */
export function planCardState(it: PlanItem): [string, CardTone] | null {
  if (it.state === "pending") return null;
  if (it.state === "starting") return ["Starting…", "running"];
  if (it.state === "cancelled") return ["Cancelled", "idle"];
  if (it.state === "expired") return ["Expired", "idle"];
  switch (it.run?.state ?? "running") {
    case "running": return ["Running", "running"];
    case "paused": return ["Paused", "idle"];
    case "checkpoint": return ["Waiting for you", "idle"];
    // A note finale that wasn't written: the steps finished, the plan didn't fully succeed.
    case "done": return it.run?.reason ? ["Finished — no note", "idle"] : ["Finished", "done"];
    case "failed": return ["Failed", "failed"];
    case "stopped": return ["Stopped", "idle"];
    case "interrupted": return ["Interrupted", "idle"];
  }
}

/** What a step does on a fail, in words: the loop bound, or the stop. */
export function failLine(step: PlanStep, steps: readonly PlanStep[]): string | undefined {
  const onFail = step.gate?.onFail;
  if (onFail === undefined) return step.kind === "command" ? "if it fails, the plan stops" : undefined;
  if (onFail === "stop") return "if it fails, the plan stops";
  const to = steps.findIndex((s) => s.id === onFail.goto);
  // Only a backward gate loops (and is bounded); a forward one just jumps ahead.
  return to < steps.indexOf(step) ? `if it fails, back to ${to + 1} · max ${onFail.maxRounds ?? GATE_ROUNDS}` : `if it fails, skip to ${to + 1}`;
}

const STATUS_WORD: Record<PlanStepStatus, string> = {
  pending: "", running: "running", waiting: "waiting for you", passed: "done", failed: "failed", skipped: "skipped",
};

/** One step's live word: `round 2/3` while a loop re-runs it. */
export function stepWord(step: PlanStep, s: { status: PlanStepStatus; rounds: number } | undefined): string {
  if (!s) return "";
  const onFail = step.gate?.onFail;
  const max = typeof onFail === "object" ? onFail.maxRounds ?? GATE_ROUNDS : undefined;
  if (s.status === "running" && max !== undefined && s.rounds > 0 && s.rounds < max) return `round ${s.rounds + 1}/${max}`;
  return STATUS_WORD[s.status];
}

/** Bean's propose_plan (#1456): a compact numbered checklist — never StepFlow — that updates in place
 * while the host runs it. Edits go through a reply to Bean (a new card), so there is no inline editor.
 * Commands show in full, verbatim: they run exactly as shown. */
export function PlanCard({ item, projectName, canOpenNote, canGraduate, onStart, onCancel, onUndoNote, onOpenNote, onGraduate, onSetSchedule }: {
  item: PlanItem;
  projectName: string;
  /** The core lists notes, so the note receipt offers Open. */
  canOpenNote: boolean;
  /** The core runs `planGraduate`, so a finished plan offers Save as Sprout. */
  canGraduate: boolean;
  onStart: () => void;
  onCancel: () => void;
  onUndoNote: () => void;
  onOpenNote: () => void;
  /** Resolves to an error to show, or undefined once saved. */
  onGraduate: (name: string) => Promise<string | undefined>;
  onSetSchedule: () => void;
}) {
  const { plan, run } = item;
  const state = planCardState(item);
  const [saving, setSaving] = useState<"ask" | "busy" | undefined>(undefined);
  const [name, setName] = useState(plan.noteFinale?.title ?? "");
  const [error, setError] = useState<string | undefined>(undefined);
  const graduate = async (): Promise<void> => {
    if (!name.trim()) return;
    setSaving("busy");
    const err = await onGraduate(name.trim());
    setSaving(err ? "ask" : undefined);
    setError(err);
  };
  const done = item.planId !== undefined && run?.state === "done";
  return (
    <div class="bean-card bean-plan-card">
      {cardHead(`Plan · ${plan.steps.length} step${plan.steps.length === 1 ? "" : "s"}`, projectName, state ? cardStatus(state[0], state[1], run?.reason) : null)}
      <ol class="bean-plan-steps">
        {plan.steps.map((step, i) => {
          const s = run?.steps.find((x) => x.id === step.id);
          const word = stepWord(step, s);
          const fail = failLine(step, plan.steps);
          return (
            <li key={step.id} class={`bean-plan-step${s ? ` bean-plan-step--${s.status}` : ""}`}>
              <div class="bean-plan-step-head">
                <span class="bean-plan-step-label">{step.kind === "delegate" ? AGENT_NAMES[step.cli] : "Check"}</span>
                {step.checkpoint === "push" ? <span class="bean-plan-badge">asks before it runs</span> : null}
                {word ? <span class="bean-plan-step-state">{word}</span> : null}
              </div>
              {step.kind === "command"
                ? <code class="bean-plan-step-text bean-plan-command">{step.command}</code>
                : <div class="bean-plan-step-text">{step.instruction}</div>}
              {fail ? <div class="bean-plan-step-meta">{fail}</div> : null}
            </li>
          );
        })}
        {plan.noteFinale ? (
          <li class="bean-plan-step bean-plan-step--finale">
            <div class="bean-plan-step-head"><span class="bean-plan-step-label">Note</span></div>
            <div class="bean-plan-step-text">Save new note "{plan.noteFinale.title}"</div>
          </li>
        ) : null}
      </ol>
      {item.state === "pending" ? (
        <div class="bean-offer-ask" role="note">
          Live agents run with permissions bypassed and may edit the repo's scripts before a command runs. To change the plan, reply to Bean.
        </div>
      ) : null}
      {run?.note ? (
        <div class="bean-status bean-status--done bean-plan-receipt">
          Note saved
          {canOpenNote ? <>{" · "}<button type="button" class="bean-status-action" onClick={onOpenNote}>Open</button></> : null}
          {item.planId ? <>{" · "}<button type="button" class="bean-status-action" onClick={onUndoNote}>Undo</button></> : null}
        </div>
      ) : null}
      {run?.reason && planEnded(item) ? <div class="bean-status bean-status--info">{run.reason}</div> : null}
      {item.error ? <div class="bean-status bean-status--error">{item.error}</div> : null}
      {item.state === "pending" ? (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" onClick={onStart}>Start</button>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onCancel}>Cancel</button>
        </div>
      ) : null}
      {item.sprout ? (
        <div class="bean-status bean-status--done">
          Saved as the sprout "{item.sprout}" — on demand until you pick a schedule
          {" · "}<button type="button" class="bean-status-action" onClick={onSetSchedule}>Set a schedule…</button>
        </div>
      ) : done && canGraduate && saving === undefined ? (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn bean-btn--ghost" onClick={() => setSaving("ask")}>Save as Sprout</button>
        </div>
      ) : done && canGraduate ? (
        <div class="bean-plan-graduate">
          <div class="bean-offer-ask">
            {sproutDisclosure(plan)}
          </div>
          <input class="bean-input" aria-label="Sprout name" value={name} disabled={saving === "busy"} placeholder="Sprout name"
            onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
          {error ? <div class="bean-status bean-status--error">{error}</div> : null}
          <div class="bean-card-actions">
            <button type="button" class="bean-btn" disabled={saving === "busy" || !name.trim()} onClick={() => void graduate()}>{saving === "busy" ? "Saving…" : "Save sprout"}</button>
            <button type="button" class="bean-btn bean-btn--ghost" disabled={saving === "busy"} onClick={() => { setSaving(undefined); setError(undefined); }}>Cancel</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** What Save as Sprout changes, said before it saves (#1456). */
export function sproutDisclosure(plan: PlanItem["plan"]): string {
  const pushes = plan.steps.filter((s) => s.checkpoint === "push").length;
  return [
    "Runs in the background, on demand until you pick a schedule in Sprouts.",
    plan.noteFinale ? "Each run updates one living note." : "",
    "It notifies you when a run fails too.",
    pushes ? `It won't ask before ${pushes === 1 ? "the step that asks for approval here" : `the ${pushes} steps that ask for approval here`} — a sprout runs them unattended.` : "",
  ].filter(Boolean).join(" ");
}

/** What a paused plan's step needs (#1456): `exhausted` = its backward gate ran out of rounds (One more);
 * `failed` = it failed (Retry); `command` = a check paused mid-run (it may have finished — Run again repeats it). */
export function pausedKind(item: PlanItem): "exhausted" | "failed" | "command" | "other" {
  const run = item.run;
  const at = run?.stepIndex ?? -1;
  const step = item.plan.steps[at];
  const s = run?.steps[at];
  if (!run || run.state !== "paused" || !step || !s) return "other";
  // The host says when the pause *is* the gate running out (not an extra round paused mid-way).
  if (run.exhausted) return "exhausted";
  // Cleared at each new attempt (host): "failed" is this attempt's outcome, never an earlier one's.
  if (s.status === "failed") return "failed";
  return step.kind === "command" ? "command" : "other";
}

/** The bar above the composer while a plan is on (#1456): where it is and its controls. */
export function PlanBar({ item, onControl }: {
  item: PlanItem;
  onControl: (action: "pause" | "resume" | "skip" | "stop" | "approve" | "oneMore") => void;
}) {
  const run = item.run;
  if (!run || item.planId === undefined || ENDED.has(run.state)) return null;
  const at = run.stepIndex ?? 0;
  const step = item.plan.steps[at];
  const where = `Step ${at + 1} of ${item.plan.steps.length}`;
  const btn = (label: string, action: Parameters<typeof onControl>[0]) => (
    <button type="button" class="bean-status-action" onClick={() => onControl(action)}>{label}</button>
  );
  const who = run.active?.kind === "delegate" ? `${AGENT_NAMES[run.active.agent]} working`
    : run.active?.kind === "command" ? "Running a check"
    : run.active?.kind === "review" ? "Bean is reviewing"
    : run.active?.kind === "note" ? "Writing the note"
    : step?.kind === "delegate" ? `${AGENT_NAMES[step.cli]} working` : "Working";
  return (
    <div class="bean-agent-banner bean-plan-bar" role="status">
      <span class="bean-agent-banner-dot" aria-hidden="true">●</span>
      {run.state === "running" ? (
        <><span>{where} · {who}</span>{btn("Pause", "pause")}{btn("Stop", "stop")}</>
      ) : run.state === "checkpoint" ? (
        <><span>{where} · Waiting for approval</span>{btn("Continue", "approve")}{btn("Stop", "stop")}</>
      ) : pausedKind(item) === "exhausted" ? (
        // The fix loop ran out of rounds: One more goes back to the fix step for exactly one more loop.
        <><span>{where} · {run.reason ?? "Out of rounds"}</span>{btn("One more", "oneMore")}{btn("Skip", "skip")}{btn("End", "stop")}</>
      ) : (
        <>
          <span>
            {where} · {run.reason ?? "Paused"}
            {pausedKind(item) === "command" ? " — the check may have finished meanwhile; Run again repeats it" : ""}
          </span>
          {btn(pausedKind(item) === "failed" ? "Retry" : pausedKind(item) === "command" ? "Run again" : "Resume", "resume")}{btn("Skip", "skip")}{btn("Stop", "stop")}
        </>
      )}
    </div>
  );
}
