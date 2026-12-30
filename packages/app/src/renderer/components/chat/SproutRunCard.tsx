import type { SproutRunPlan } from "@bean/core";
import type { CardRecordState } from "@bean/core/card-record";
import { runAnywayLabel } from "@bean/core/sprout-trigger";
import type { DashboardTarget } from "../../../channels.js";
import { blockedLine, cardHead, cardStatus, openRow, outcomeStatus } from "./CardBubble.js";

/** "Run the X sprout" confirm card (modeled on TodoCard): what a tap does and where results go;
 * once tapped, one header line with the outcome in place. */
export function SproutRunCard({
  plan,
  state,
  result,
  outcome,
  open,
  canForce,
  blocked,
  onTrigger,
  onDismiss,
}: {
  plan: SproutRunPlan;
  state: "pending" | "sending" | "scheduled" | "running" | "done" | "dismissed" | "expired";
  result?: string;
  /** How a `done` card ended (`sproutOutcome`). */
  outcome?: CardRecordState;
  /** With `done`: what it did, in the Dashboard. */
  open?: DashboardTarget;
  /** This core takes a run past a hold (`chatBoardConfirm` supported). */
  canForce: boolean;
  /** Why the tap is off: this core can't confirm cards. */
  blocked?: string;
  /** `force` = past the hold. */
  onTrigger: (force: boolean) => void;
  onDismiss: () => void;
}) {
  const check = plan.action === "check";
  const anyway = !plan.once && plan.held?.canForce === true && canForce;
  const ended = state === "done" ? outcomeStatus(outcome ?? "unknown", result) : undefined;
  const status = state === "pending" ? null
    : state === "sending" ? cardStatus(plan.once ? "Scheduling" : check ? "Checking" : "Starting", "running")
    : state === "scheduled" ? cardStatus("Scheduled", "done", result)
    : state === "running" ? cardStatus("Running", "running")
    : ended ? ended.status
    : cardStatus(state === "dismissed" ? "Cancelled" : "Expired");
  return (
    <div class="bean-card">
      {cardHead(`Sprout "${plan.routine}"`, plan.paused ? "On demand · runs once" : undefined, status)}
      {state === "pending" ? (
        <>
          <div class="bean-delegate-task">{plan.actionLine}</div>
          {plan.notes?.map((note) => <div key={note} class="bean-delegate-ask" role="note">{note}</div>)}
          {plan.held ? <div class="bean-delegate-ask" role="note">{`On hold: ${plan.held.text}`}</div> : null}
          {plan.thenTargets ? <div class="bean-delegate-ask">{`Then hands off to: ${plan.thenTargets.join(", ")}`}</div> : null}
          <div class="bean-delegate-ask">{`Results go to ${plan.resultsTo}`}</div>
          {blockedLine(blocked)}
          <div class="bean-card-actions">
            <button type="button" class="bean-btn" disabled={blocked !== undefined} onClick={() => onTrigger(anyway)}>{plan.once ? "Schedule" : anyway ? runAnywayLabel(plan) : check ? "Check now" : "Run"}</button>
            <button type="button" class="bean-btn bean-btn--ghost" onClick={onDismiss}>Cancel</button>
          </div>
        </>
      ) : state === "scheduled" ? <div class="bean-delegate-ask">{result}</div>
        : ended?.detail ? <div class="bean-delegate-ask">{ended.detail}</div> : null}
      {ended ? openRow(open) : null}
    </div>
  );
}
