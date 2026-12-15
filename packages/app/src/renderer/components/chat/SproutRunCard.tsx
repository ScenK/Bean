import type { SproutRunPlan } from "@bean/core";
import { cardHead, cardStatus } from "./CardBubble.js";

/** "Run the X sprout" confirm card (modeled on TodoCard): what a tap does and where results go;
 * once tapped, one header line with the outcome in place. */
export function SproutRunCard({
  plan,
  state,
  result,
  failed,
  onTrigger,
  onDismiss,
}: {
  plan: SproutRunPlan;
  state: "pending" | "running" | "done" | "dismissed" | "expired";
  result?: string;
  failed?: boolean;
  onTrigger: () => void;
  onDismiss: () => void;
}) {
  const check = plan.action === "check";
  // A short result ("Finished", "Needs attention") is the status itself; a sentence stays below it.
  const short = result !== undefined && result.length <= 24;
  const status = state === "pending" ? null
    : state === "running" ? cardStatus(check ? "Checking" : "Running", "running")
    : state === "done" ? cardStatus(short ? result : failed ? "Failed" : "Done", failed || /^(Failed|Needs attention|Couldn't)/.test(result ?? "") ? "failed" : "done")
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
      ) : result !== undefined && !short ? <div class="bean-delegate-ask">{result}</div> : null}
    </div>
  );
}
