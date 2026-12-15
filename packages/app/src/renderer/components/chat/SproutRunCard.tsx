import type { SproutRunPlan } from "@bean/core";
import type { CardRecordState } from "@bean/core/card-record";
import { cardHead, cardStatus, outcomeStatus } from "./CardBubble.js";

/** "Run the X sprout" confirm card (modeled on TodoCard): what a tap does and where results go;
 * once tapped, one header line with the outcome in place. */
export function SproutRunCard({
  plan,
  state,
  result,
  outcome,
  onTrigger,
  onDismiss,
}: {
  plan: SproutRunPlan;
  state: "pending" | "running" | "done" | "dismissed" | "expired";
  result?: string;
  /** How a `done` card ended (`sproutOutcome`). */
  outcome?: CardRecordState;
  onTrigger: () => void;
  onDismiss: () => void;
}) {
  const check = plan.action === "check";
  const ended = state === "done" ? outcomeStatus(outcome ?? "unknown", result) : undefined;
  const status = state === "pending" ? null
    : state === "running" ? cardStatus(check ? "Checking" : "Running", "running")
    : ended ? ended.status
    : cardStatus(state === "dismissed" ? "Cancelled" : "Expired");
  return (
    <div class="bean-card">
      {cardHead(`Sprout "${plan.routine}"`, plan.paused ? "On demand · runs once" : undefined, status)}
      {state === "pending" ? (
        <>
          <div class="bean-delegate-task">{plan.actionLine}</div>
          <div class="bean-delegate-ask">{`Results go to ${plan.resultsTo}`}</div>
          <div class="bean-card-actions">
            <button type="button" class="bean-btn" onClick={onTrigger}>{check ? "Check now" : "Run"}</button>
            <button type="button" class="bean-btn bean-btn--ghost" onClick={onDismiss}>Cancel</button>
          </div>
        </>
      ) : ended?.detail ? <div class="bean-delegate-ask">{ended.detail}</div> : null}
    </div>
  );
}
