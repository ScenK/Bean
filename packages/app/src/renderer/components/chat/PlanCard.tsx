import type { RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { DeviceKind, LiveCli, PlanProgress, PlanStep, PlanStepStatus } from "@bean/core";
import type { RoomMeta, RoomPlanDo } from "@bean/host";
import { interruptedText, isPlanStateOver, planClock } from "@bean/core/plan-progress";
import { cardHead, cardStatus, type CardTone } from "./CardBubble.js";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { ChipMenu } from "../../shared/ChipMenu.js";
import type { ChatItem } from "../../shared/chat-types.js";
import { DEVICES } from "./card-draft.js";
import { planEnded, planOffered, type PlanAgain, type PlanItem } from "./chat-cards.js";

// Renderer copy of core's DEFAULT_GATE_ROUNDS (routine-graph.ts) — the renderer imports core types only.
const GATE_ROUNDS = 3;

/** The card with where its plan really ended (#1793): a chat that lost the plan (a restart) saved an older state. */
export function withProgress(it: PlanItem, p: PlanProgress | undefined): PlanItem {
  if (!p || it.planId !== undefined || it.ranAs !== p.planId || !isPlanStateOver(p.state)) return it;
  const { active: _a, continuable: _c, reason, ...run } = it.run ?? { generation: 0, cause: "system" as const };
  const why = p.state === "interrupted" && !p.expired ? interruptedText(p) : reason;
  return { ...it, state: "started", run: {
    ...run, state: p.state, stepIndex: null, steps: p.steps.map((s, i) => ({ id: s.id, status: p.statuses[i] ?? "pending", rounds: p.rounds[i] ?? 0 })),
    ...(p.expired ? { expired: { stepIndex: p.current } } : {}), ...(why !== undefined ? { reason: why } : {}),
  } };
}

export type PlanAction = "pause" | "resume" | "skip" | "stop" | "approve" | "oneMore" | "continueExpired" | "undoNote";

/** What a press asks the core, with what this window shows: the core refuses it once the plan moved on. Undefined = there is nothing to ask. */
export function planAsk({ id, plan, planId, run }: PlanItem, action: PlanAction): RoomPlanDo | undefined {
  if (planId === undefined) return action === "stop" ? { do: "stop", cardId: id } : undefined; // still starting
  if (action === "stop") return { do: "stop", planId };
  if (!run) return undefined;
  const { generation, state, note } = run;
  const stepId = run.stepIndex === null ? null : plan.steps[run.stepIndex]?.id ?? null;
  if (action === "undoNote") return note && { do: "undoNote", planId, version: note.version };
  if (action === "pause") return state === "running" || state === "checkpoint" ? { do: "pause", planId, generation, state, stepId } : undefined;
  if (action === "approve") return stepId === null ? undefined : { do: "approve", planId, stepId, generation };
  return { do: action, planId, generation };
}

const DID: Partial<Record<RoomPlanDo["do"], string>> = { approve: "Approved", resume: "Resumed", skip: "Skipped", oneMore: "Continued", reassign: "Reassigned" };
/** Another device was first with the same press. */
export const didOn = (act: RoomPlanDo["do"], by: DeviceKind): string => `${DID[act] ?? "Done"} on ${DEVICES[by]}`;

/** The agents a waiting plan goes on with whose sessions ended meanwhile: it reopens them itself. `open` = the ones with a session. */
export function endedAgents({ plan, run }: PlanItem, open: readonly LiveCli[]): LiveCli[] {
  if (!run || (run.state !== "checkpoint" && run.state !== "paused") || run.stepIndex === null) return [];
  const { steps } = plan;
  const back = steps.slice(run.stepIndex).flatMap((s) => (typeof s.gate?.onFail === "object" ? [steps.findIndex((x) => x.id === (s.gate!.onFail as { goto: string }).goto)] : []));
  const next = steps.slice(Math.max(0, Math.min(run.stepIndex, ...back)));
  const ran = new Set(steps.flatMap((s, i) => (s.kind === "delegate" && ((run.steps[i]?.status ?? "pending") !== "pending" || (run.steps[i]?.rounds ?? 0) > 0) ? [s.cli] : [])));
  return [...new Set(next.flatMap((s) => (s.kind === "delegate" && ran.has(s.cli) && !open.includes(s.cli) ? [s.cli] : [])))];
}

const SOON_MS = 3_600_000;
/** When a waiting plan ends, in a warning tone for its last hour. */
function PlanExpiry({ at }: { at: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { // the tone changes, and "tomorrow" becomes "today", while it is shown
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const soon = at - Math.max(now, Date.now()) <= SOON_MS;
  return <span class={`bean-plan-expiry${soon ? " bean-plan-expiry--soon" : ""}`}>expires {planClock(at)}</span>;
}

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
    case "interrupted": return [it.run?.expired ? "Expired" : "Interrupted", "idle"];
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
  pending: "", running: "running", waiting: "waiting for you", passed: "done", failed: "failed", skipped: "skipped", interrupted: "interrupted",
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
export function PlanCard({ item, projectName, canOpenNote, canGraduate, blocked, starting, again, onAgain, onStart, onCancel, onContinue, onUndoNote, onOpenNote, onGraduate, onSetSchedule }: {
  item: PlanItem;
  projectName: string;
  /** The core lists notes, so the note receipt offers Open. */
  canOpenNote: boolean;
  /** Why nothing here can be asked of the core now. */
  blocked?: string | undefined;
  /** Its Start is on the way. */
  starting?: boolean;
  /** The core can save a finished plan as a sprout. */
  canGraduate: boolean;
  /** It was cut off: a new card can go on from there. `onAgain` adds that card; nothing starts. */
  again?: PlanAgain | undefined;
  onAgain?: () => void;
  onStart: () => void;
  onCancel: () => void;
  /** Picks up an expired plan at the step that waited for approval; resolves once the core answered. */
  onContinue: () => Promise<void>;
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
  const [continuing, setContinuing] = useState(false);
  const graduate = async (): Promise<void> => {
    if (!name.trim()) return;
    setSaving("busy");
    const err = await onGraduate(name.trim());
    setSaving(err ? "ask" : undefined);
    setError(err);
  };
  const done = item.planId !== undefined && run?.state === "done";
  return (
    <div class="bean-card bean-plan-card" data-item-id={item.id}>
      {cardHead(`Plan · ${plan.steps.length} step${plan.steps.length === 1 ? "" : "s"}`, projectName, state ? cardStatus(state[0], state[1], run?.reason) : null)}
      <ol class="bean-plan-steps">
        {plan.steps.map((step, i) => {
          const s = run?.steps.find((x) => x.id === step.id);
          const word = stepWord(step, s);
          const fail = failLine(step, plan.steps);
          const was = run?.reassigned?.find((r) => r.stepId === step.id)?.from;
          return (
            <li key={step.id} class={`bean-plan-step${s ? ` bean-plan-step--${s.status}` : ""}`}>
              <div class="bean-plan-step-head">
                <span class="bean-plan-step-label">{step.kind === "delegate" ? `${AGENT_NAMES[step.cli]}${was ? ` (was ${AGENT_NAMES[was]})` : ""}` : "Check"}</span>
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
      {item.state === "pending" && item.note ? <div class="bean-offer-ask" role="note">{item.note}</div> : null}
      {item.state === "pending" ? (
        <div class="bean-offer-ask" role="note">Keeps running if you close this window. Waits up to 24 hours at each approval.</div>
      ) : null}
      {item.state === "pending" ? (
        <div class="bean-offer-ask" role="note">
          Live agents run with permissions bypassed and may edit the repo's scripts before a command runs. To change the plan, reply to Bean.
        </div>
      ) : null}
      {run?.note ? (
        <div class="bean-status bean-status--done bean-plan-receipt">
          Note saved
          {canOpenNote ? <>{" · "}<button type="button" class="bean-status-action" onClick={onOpenNote}>Open</button></> : null}
          {item.planId && blocked === undefined ? <>{" · "}<button type="button" class="bean-status-action" onClick={onUndoNote}>Undo</button></> : null}
        </div>
      ) : null}
      {run?.reason && planEnded(item) ? <div class="bean-status bean-status--info">{run.reason}</div> : null}
      {item.actedBy && item.state !== "pending" ? <div class="bean-offer-ask" role="note">{`Started on ${DEVICES[item.actedBy]}`}</div> : null}
      {run?.expiresAt !== undefined && (run.state === "checkpoint" || run.state === "paused") ? <div class="bean-offer-ask"><PlanExpiry at={run.expiresAt} /></div> : null}
      {blocked && (item.state === "pending" || planOffered(item)) ? <div class="bean-offer-ask" role="note">{blocked}</div> : null}
      {item.error ? <div class="bean-status bean-status--error">{item.error}</div> : null}
      {item.state === "pending" ? (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" disabled={starting || blocked !== undefined} onClick={onStart}>Start</button>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onCancel}>Cancel</button>
        </div>
      ) : null}
      {planOffered(item) ? (
        <>
          <div class="bean-offer-ask" role="note">The project may have changed since the earlier steps ran.</div>
          <div class="bean-card-actions">
            <button type="button" class="bean-btn" disabled={continuing || blocked !== undefined}
              onClick={() => { setContinuing(true); void onContinue().finally(() => setContinuing(false)); }}>Continue from step {(run?.expired?.stepIndex ?? 0) + 1}…</button>
          </div>
        </>
      ) : null}
      {again ? (
        <>
          {again.note ? <div class="bean-offer-ask" role="note">{again.note}</div> : null}
          <div class="bean-card-actions"><button type="button" class="bean-btn" onClick={onAgain}>{again.label}</button></div>
        </>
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

/** What to confirm before the paused step goes to `cli` (#1850): the swap, and the steps `cli` already did here. */
export function reassignAsk({ plan, run }: PlanItem, at: number, from: LiveCli, cli: LiveCli): string {
  const did = plan.steps.flatMap((s, i) => (i !== at && s.kind === "delegate" && s.cli === cli && (run?.steps.find((x) => x.id === s.id)?.rounds ?? 0) > 0 ? [i + 1] : []));
  const list = did.length > 1 ? `steps ${did.slice(0, -1).join(", ")} and ${did.at(-1)}` : `step ${did[0]}`;
  return `Run step ${at + 1} with ${AGENT_NAMES[cli]} instead of ${AGENT_NAMES[from]}? ${AGENT_NAMES[from]} may have left partial changes in the project.`
    + (did.length ? ` ${AGENT_NAMES[cli]} also did ${list}.` : "");
}

/** The bar above the composer while a plan is on (#1456): where it is and its controls. */
export function PlanBar({ item, at: now, blocked, agents, onReassign, onControl }: {
  item: PlanItem;
  /** Where the core says it is. */
  at: NonNullable<RoomMeta["plan"]>;
  /** Why the core can't be asked now. */
  blocked?: string | undefined;
  /** The turned-on live agents a failed step can go to; empty when the core can't do that. */
  agents: readonly LiveCli[];
  /** Resolves once the core answered. */
  onReassign: (stepId: string, cli: LiveCli) => Promise<void>;
  onControl: (action: PlanAction) => void;
}) {
  const run = item.run;
  const bar = useRef<HTMLDivElement>(null);
  const [pick, setPick] = useState<{ cli: LiveCli; generation: number } | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const cancelled = useRef(false);
  const at = now.stepIndex ?? run?.stepIndex ?? 0;
  const step = item.plan.steps[at];
  const others = run?.reassignable && step?.kind === "delegate" ? agents.filter((a) => a !== step.cli) : [];
  // A pick is for the pause it was made on: any move of the plan drops it.
  const asked = pick && pick.generation === run?.generation && others.includes(pick.cli) ? pick.cli : undefined;
  // Keyboard: the menu row and Cancel unmount under the focus. Cancel gets it first, so a held Enter confirms nothing.
  useEffect(() => {
    if (asked) bar.current?.querySelector<HTMLElement>(".bean-plan-reassign-cancel")?.focus();
    else if (cancelled.current) bar.current?.querySelector<HTMLElement>(".bean-chip-menu-trigger")?.focus();
    cancelled.current = false;
  }, [asked]);
  if (run && isPlanStateOver(run.state)) return null;
  const where = `Step ${at + 1} of ${item.plan.steps.length}`;
  const btn = (label: string, action: Parameters<typeof onControl>[0]) => (
    <button type="button" class="bean-status-action" disabled={blocked !== undefined} title={blocked} onClick={() => onControl(action)}>{label}</button>
  );
  if (!run || now.state === "starting") return (
    <div ref={bar} class="bean-agent-banner bean-plan-bar" role="status">
      <span class="bean-agent-banner-dot" aria-hidden="true">●</span>
      <span>Starting the plan…</span>{btn("Stop", "stop")}
    </div>
  );
  const expiry = now.expiresAt === undefined ? null : <> · <PlanExpiry at={now.expiresAt} /></>;
  const who = run.active?.kind === "delegate" ? `${AGENT_NAMES[run.active.agent]} working`
    : run.active?.kind === "command" ? "Running a check"
    : run.active?.kind === "review" ? "Bean is reviewing"
    : run.active?.kind === "note" ? "Writing the note"
    : step?.kind === "delegate" ? `${AGENT_NAMES[step.cli]} working` : "Working";
  return (
    <div ref={bar} class="bean-agent-banner bean-plan-bar" role="status">
      <span class="bean-agent-banner-dot" aria-hidden="true">●</span>
      {run.state === "running" ? (
        <><span>{where} · {who}</span>{btn("Pause", "pause")}{btn("Stop", "stop")}</>
      ) : run.state === "checkpoint" ? (
        <><span>{where} · Waiting for approval{expiry}</span>{btn("Continue", "approve")}{btn("Stop", "stop")}</>
      ) : asked && step?.kind === "delegate" ? (
        <>
          <span class="bean-plan-ask">{reassignAsk(item, at, step.cli, asked)}</span>
          <button type="button" class="bean-status-action" disabled={sending}
            onClick={() => { setSending(true); void onReassign(step.id, asked).finally(() => { setSending(false); setPick(undefined); }); }}>Run with {AGENT_NAMES[asked]}</button>
          <button type="button" class="bean-status-action bean-plan-reassign-cancel" disabled={sending}
            onClick={() => { cancelled.current = true; setPick(undefined); }}>Cancel</button>
        </>
      ) : pausedKind(item) === "exhausted" ? (
        // The fix loop ran out of rounds: One more goes back to the fix step for exactly one more loop.
        <><span>{where} · {run.reason ?? "Out of rounds"}{expiry}</span>{btn("One more", "oneMore")}{btn("Skip", "skip")}{btn("End", "stop")}</>
      ) : (
        <>
          <span>
            {where} · {run.reason ?? "Paused"}
            {pausedKind(item) === "command" ? " — the check may have finished meanwhile; Run again repeats it" : ""}{expiry}
          </span>
          {btn(pausedKind(item) === "failed" ? "Retry" : pausedKind(item) === "command" ? "Run again" : "Resume", "resume")}{btn("Skip", "skip")}{btn("Stop", "stop")}
          {others.length ? (
            <ChipMenu chipLabel="Use another agent" up>
              {(close) => (
                <div class="bean-chip-menu-list">
                  {others.map((cli) => (
                    <button key={cli} type="button" class="bean-chip-menu-row" onClick={() => { close(); setPick({ cli, generation: run.generation }); }}>{AGENT_NAMES[cli]}</button>
                  ))}
                </div>
              )}
            </ChipMenu>
          ) : null}
        </>
      )}
    </div>
  );
}

const NODE: Partial<Record<PlanStepStatus, string>> = { passed: "✓", waiting: "!", failed: "✕", skipped: "–" };

/** The step a plan is at, or expired or failed at (the host drops `stepIndex` once it ends); -1 = none. */
const planAt = ({ run }: PlanItem): number =>
  run?.stepIndex ?? run?.expired?.stepIndex ?? (run?.state === "failed" ? run.steps.findIndex((s) => s.status === "failed") : -1);

/** The rail's footer: `Running · step 3 of 4`, `Finished · 4 steps`. */
export function railWhere(item: PlanItem): string {
  const at = planAt(item);
  const n = item.plan.steps.length;
  return `${planCardState(item)?.[0] ?? ""} · ${at >= 0 ? `step ${at + 1} of ${n}` : `${n} step${n === 1 ? "" : "s"}`}`;
}

/** Every step's status, floating over the transcript from the plan's start, wherever its card is.
 * An ended plan's rail goes once its card was seen. Mounted (keyed by plan) under `railPlan`. */
export function PlanRail({ item, items, scrollRef, onShow }: {
  item: PlanItem;
  items: readonly ChatItem[];
  scrollRef: RefObject<HTMLElement | null>;
  onShow: () => void;
}) {
  // The transcript's height while the rail shows, else 0.
  const [room, setRoom] = useState(0);
  const seen = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  const at = planAt(item);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    // Started but no push yet also reads as ended to planEnded.
    const ended = planEnded(item) && !(item.state === "started" && !item.run);
    const measure = (): void => {
      const card = scroller.querySelector(`[data-item-id="${CSS.escape(item.id)}"]`)?.getBoundingClientRect();
      const view = scroller.getBoundingClientRect();
      if (!card?.height || !view.height) return; // a hidden chat measures zero
      const visible = Math.min(card.bottom, view.bottom) - Math.max(card.top, view.top);
      // Half of what fits: a sliver of the card doesn't show how the plan ended.
      if (!ended) seen.current = false; // an expired plan was continued: it's on again
      else if (!document.hidden && visible >= Math.min(card.height, view.height) / 2) seen.current = true;
      setRoom(seen.current ? 0 : view.height);
    };
    scroller.addEventListener("scroll", measure);
    document.addEventListener("visibilitychange", measure); // it ended while the window was away
    // Its first callback is the measure for this change, after layout. (jsdom has no ResizeObserver.)
    const resized = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    resized?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", measure);
      document.removeEventListener("visibilitychange", measure);
      resized?.disconnect();
    };
  }, [items]);
  // A window too short for every node keeps the current one in view, above the footer when that's open.
  useEffect(() => {
    const el = button.current;
    const row = el?.children[at] as HTMLElement | undefined;
    const foot = el?.lastElementChild as HTMLElement | null | undefined;
    if (el && row && foot) el.scrollTop = row.offsetTop + row.offsetHeight + 4 + foot.offsetHeight - el.clientHeight;
  }, [room, at]);
  if (!room) return null;
  const where = railWhere(item);
  return (
    <div class="bean-plan-rail-slot">
      <button ref={button} type="button" class="bean-plan-rail" style={{ "--rail-room": `${room}px` }} aria-label={`Plan: ${where}. Show plan`} onClick={onShow}>
        {item.plan.steps.map((step, i) => {
          const s = item.run?.steps.find((x) => x.id === step.id);
          return (
            <span key={step.id} class={`bean-plan-rail-row bean-plan-rail-row--${s?.status ?? "pending"}`}>
              <span class="bean-plan-rail-text">
                <span class="bean-plan-step-label">{step.kind === "delegate" ? AGENT_NAMES[step.cli] : "Check"}</span>
                <span class="bean-plan-rail-what">{step.kind === "command" ? step.command : step.instruction}</span>
                <span class="bean-plan-step-state">{stepWord(step, s)}</span>
              </span>
              <span class="bean-plan-rail-node">{(s && NODE[s.status]) ?? i + 1}</span>
            </span>
          );
        })}
        <span class="bean-plan-rail-foot"><span>{where}</span><span class="bean-plan-rail-show">Show plan</span></span>
      </button>
    </div>
  );
}
