import type { ProposedTodo } from "@bean/core";
import type { CardRecordState } from "@bean/core/card-record";
import { runAnywayLabel } from "@bean/core/sprout-trigger";
import type { DashboardTarget } from "../../../channels.js";
import { blockedLine, cardHead, cardStatus, openRow, outcomeStatus } from "./CardBubble.js";

/** Draft-todo confirm card: unlike Note/SkillCard there's only one field to show (the todo
 * text), so it's a read-only card rather than an editable draft. Run now runs only this task;
 * Queue puts it in line (#923). Either way `result` says what happened and the task's own result
 * comes back to this chat. */
export function TodoCard({
  todo,
  state,
  result,
  outcome,
  open,
  canForce,
  blocked,
  onRun,
  onQueue,
  onDismiss,
}: {
  todo: ProposedTodo;
  state: "pending" | "sending" | "queued" | "running" | "done" | "dismissed" | "expired";
  result?: string;
  /** How a `done` card ended (`sproutOutcome`). */
  outcome?: CardRecordState;
  /** With `done`: what it did, in the Dashboard. */
  open?: DashboardTarget;
  /** This core takes a run past a hold (`chatBoardConfirm` supported). */
  canForce: boolean;
  /** Why no task can go to the sprout from here: the chat is off the record, or this core can't confirm cards. */
  blocked?: string;
  /** `force` = past the hold. */
  onRun: (force: boolean) => void;
  onQueue: () => void;
  onDismiss: () => void;
}) {
  const ahead = todo.ahead === undefined ? undefined : todo.ahead === 0 ? "nothing ahead in queue" : `${todo.ahead} ahead in queue`;
  const ended = state === "done" ? outcomeStatus(outcome ?? "unknown", result) : undefined;
  const status = state === "pending" ? null
    : state === "sending" || state === "running" ? cardStatus(state === "sending" ? "Sending" : "Running", "running", result)
    : state === "queued" ? cardStatus("Queued", "done", result)
    : ended ? ended.status
    : cardStatus(state === "dismissed" ? "Dismissed" : "Expired");

  // Held: Run now would only queue it, so it offers the one run past the hold — also once it's queued.
  const anyway = todo.held?.canForce === true && canForce;
  const runLabel = anyway ? runAnywayLabel({ action: "run", todoDriven: true }) : "Run now";
  return (
    <div class="bean-card">
      {cardHead(`Sprout "${todo.routine}"`, "todo", status)}
      <div class="bean-delegate-task">{todo.text}</div>
      {state === "pending" && (
        <div class="bean-delegate-ask">{`${runLabel} runs only this task${ahead ? ` · Queue: ${ahead}` : ""}`}</div>
      )}
      {state === "pending" && todo.held ? <div class="bean-delegate-ask" role="note">{`On hold: ${todo.held.text}`}</div> : null}
      {(ended ? ended.detail : result) !== undefined && <div class="bean-delegate-ask">{ended ? ended.detail : result}</div>}
      {state === "pending" || (state === "queued" && anyway) ? blockedLine(blocked) : null}
      {state === "pending" ? (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" disabled={blocked !== undefined} onClick={() => onRun(anyway)}>{runLabel}</button>
          <button type="button" class="bean-btn" disabled={blocked !== undefined} onClick={onQueue}>Queue</button>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onDismiss}>Dismiss</button>
        </div>
      ) : state === "queued" && anyway ? (
        <div class="bean-card-actions"><button type="button" class="bean-btn" disabled={blocked !== undefined} onClick={() => onRun(true)}>{runLabel}</button></div>
      ) : ended ? openRow(open) : null}
    </div>
  );
}
