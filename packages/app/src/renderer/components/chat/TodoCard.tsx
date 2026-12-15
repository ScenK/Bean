import type { ProposedTodo } from "@bean/core";
import type { CardRecordState } from "@bean/core/card-record";
import { cardHead, cardStatus, outcomeStatus } from "./CardBubble.js";

/** Draft-todo confirm card: unlike Note/SkillCard there's only one field to show (the todo
 * text), so it's a read-only card rather than an editable draft. Run now runs only this task;
 * Queue puts it in line (#923). Either way `result` says what happened and the task's own result
 * comes back to this chat. */
export function TodoCard({
  todo,
  state,
  result,
  outcome,
  onRun,
  onQueue,
  onDismiss,
}: {
  todo: ProposedTodo;
  state: "pending" | "sending" | "queued" | "running" | "done" | "dismissed" | "expired";
  result?: string;
  /** How a `done` card ended (`sproutOutcome`). */
  outcome?: CardRecordState;
  onRun: () => void;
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

  return (
    <div class="bean-card">
      {cardHead(`Sprout "${todo.routine}"`, "todo", status)}
      <div class="bean-delegate-task">{todo.text}</div>
      {state === "pending" && (
        <div class="bean-delegate-ask">{`Run now runs only this task${ahead ? ` · Queue: ${ahead}` : ""}`}</div>
      )}
      {(ended ? ended.detail : result) !== undefined && <div class="bean-delegate-ask">{ended ? ended.detail : result}</div>}
      {state === "pending" ? (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" onClick={onRun}>Run now</button>
          <button type="button" class="bean-btn" onClick={onQueue}>Queue</button>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onDismiss}>Dismiss</button>
        </div>
      ) : null}
    </div>
  );
}
