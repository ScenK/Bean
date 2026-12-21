import type { Routine, TodoItem } from "@bean/core";
import type { Capabilities } from "../../shared/capabilities.js";
import { unsupportedCopy } from "../../shared/remote-refusal.js";
import { ipcErrorMessage } from "./RoutineBuilder.js";

export interface QueueTabProps {
  draft: Routine;
  selected: string | undefined;
  caps: Capabilities;
  todosSupported: boolean;
  todos: TodoItem[];
  todosError: string;
  pendingCount: number;
  runningCount: number;
  slotsText: string;
  canWrite: (op: string) => boolean;
  refreshTodos: () => Promise<void>;
  setError: (e: string) => void;
  newTodo: string;
  setNewTodo: (v: string) => void;
  editingId: string | null;
  setEditingId: (v: string | null) => void;
  editText: string;
  setEditText: (v: string) => void;
  todoDragId: string | null;
  setTodoDragId: (v: string | null) => void;
  todoOverId: string | null;
  setTodoOverId: (v: string | null | ((v: string | null) => string | null)) => void;
}

// The Queue tab: a todo-driven sprout's queue (add, edit, retry, reorder, clear finished).
export function QueueTab(props: QueueTabProps) {
  const { draft, selected, caps, todosSupported, todos, todosError, pendingCount, runningCount, slotsText, canWrite, refreshTodos, setError,
    newTodo, setNewTodo, editingId, setEditingId, editText, setEditText, todoDragId, setTodoDragId, todoOverId, setTodoOverId } = props;
  return (
    <>
        {draft.todoDriven && !selected ? (
          // Queue needs a saved routine name to attach todos to (Task 8's original design) —
          // but showing nothing here is indistinguishable from the feature being missing
          // (reported: "there isn't a place I can add any todo items"). Say why instead.
          <div class="bean-skills-projects">
            <div class="bean-routines-section-head">
              <div class="bean-field-label">QUEUE</div>
            </div>
            <span class="bean-routines-section-note">Save this sprout to start queuing todos.</span>
          </div>
        ) : null}

        {draft.todoDriven && selected ? (
          <div class="bean-skills-projects">
            <div class="bean-routines-section-head">
              <div class="bean-field-label">QUEUE</div>
              <span class="bean-routines-section-note">
                {draft.watch
                  ? "the watch fills this — you can still add by hand"
                  : "a backlog you fill — each pending item runs through the steps below"}
              </span>
            </div>
            {!todosSupported ? <span class="bean-routines-section-note">{unsupportedCopy(caps)}</span> : (
            <>
            <div class="bean-routines-queue-meta">
              {pendingCount} pending{runningCount > 0 ? ` · ${slotsText}` : ""}{draft.watch ? "" : " · gates this sprout"}
            </div>
            {todosError ? <div class="bean-routines-section-note" role="alert">{todosError}</div> : null}
            {(() => {
              // Reorder targets: pending items already arrive order-ASC from todosList, so this
              // is the drag-drop sequence as-is — no re-sort.
              const pendingOrdered = todos.filter((t) => t.status === "pending");
              // Same splice-and-reassign shape as reorderStep, generalized to any drag distance
              // (not just adjacent swaps) and persisted: after splicing the dragged id into its
              // drop position, re-assign each pending item's `order` from the existing ascending
              // sequence by position — no new integers needed, no collision risk.
              const reorderTodoDrag = (fromId: string, toId: string): void => {
                if (fromId === toId) return;
                const ids = pendingOrdered.map((t) => t.id);
                const fromIdx = ids.indexOf(fromId);
                const toIdx = ids.indexOf(toId);
                if (fromIdx < 0 || toIdx < 0) return;
                const reordered = [...ids];
                const [moved] = reordered.splice(fromIdx, 1);
                reordered.splice(toIdx, 0, moved!);
                const orderValues = pendingOrdered.map((t) => t.order); // already ascending
                // A reorder cut short (#1534) can leave two equal values: spread them out from the lowest.
                if (new Set(orderValues).size < orderValues.length) orderValues.forEach((_, i) => { orderValues[i] = orderValues[0]! + i; });
                // One write at a time (#1534): a dropped remote call stops the rest, and the queue is read
                // back either way, so a partial reorder shows as it is.
                void (async () => {
                  try {
                    for (const [idx, id] of reordered.entries()) await window.bean.todosReorder(id, orderValues[idx]!);
                  } catch (e) {
                    setError(ipcErrorMessage(e) ?? "couldn't reorder the queue");
                  }
                  await refreshTodos();
                })();
              };
              return [...todos]
                .sort((a, b) => Number(a.status === "done" || a.status === "failed") - Number(b.status === "done" || b.status === "failed"))
                .map((t) => {
                  const editing = editingId === t.id;
                  const isPending = t.status === "pending";
                  const commitEdit = (): void => {
                    const text = editText.trim();
                    if (!text) return;
                    void window.bean.todosEdit(t.id, text)
                      .then(() => { setEditingId(null); void refreshTodos(); })
                      .catch((e) => setError(ipcErrorMessage(e) ?? "couldn't save the edit"));
                  };
                  return (
                    <div
                      key={t.id}
                      class={`bean-routines-todo bean-routines-todo--${t.status}${todoDragId === t.id ? " bean-routines-todo--dragging" : ""}${todoOverId === t.id && todoDragId !== null && todoDragId !== t.id ? " bean-routines-todo--drop" : ""}`}
                      onDragOver={(e) => { if (todoDragId !== null && isPending) { e.preventDefault(); setTodoOverId(t.id); } }}
                      onDragLeave={() => setTodoOverId((v) => (v === t.id ? null : v))}
                      onDrop={(e) => { e.preventDefault(); if (todoDragId !== null) reorderTodoDrag(todoDragId, t.id); setTodoDragId(null); setTodoOverId(null); }}
                    >
                      {editing ? (
                        <input
                          class="bean-input bean-input--boxed"
                          value={editText}
                          onInput={(e) => setEditText((e.target as HTMLInputElement).value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitEdit();
                            else if (e.key === "Escape") setEditingId(null);
                          }}
                        />
                      ) : (
                        <span class="bean-routines-todo-text">{t.text}</span>
                      )}
                      <span class="bean-routines-todo-chip">{t.status === "running" ? "running now" : t.status}</span>
                      {!editing && t.status === "failed" ? (
                        <button
                          type="button"
                          class="bean-skills-delete-link"
                          title={t.resultSummary}
                          onClick={() => void window.bean.todosRetry(t.id).then(refreshTodos)
                            .catch((e) => setError(ipcErrorMessage(e) ?? "couldn't retry the todo"))}
                        >Retry</button>
                      ) : null}
                      {!editing && isPending ? (
                        <>
                          <button
                            type="button"
                            class="bean-routines-todo-link"
                            onClick={() => { setEditingId(t.id); setEditText(t.text); }}
                          >Edit</button>
                          <button
                            type="button"
                            class="bean-skills-delete-link"
                            onClick={() => void window.bean.todosDelete(t.id).then(refreshTodos)
                              .catch((e) => setError(ipcErrorMessage(e) ?? "couldn't remove the todo"))}
                          >Remove</button>
                          <span
                            class="bean-routines-handle"
                            title="Drag to reorder"
                            draggable
                            onDragStart={(e) => { setTodoDragId(t.id); e.dataTransfer?.setData("text/plain", t.id); }}
                            onDragEnd={() => { setTodoDragId(null); setTodoOverId(null); }}
                          >⠿</span>
                        </>
                      ) : null}
                    </div>
                  );
                });
            })()}
            <div class="bean-routines-todo-add">
              <input
                class="bean-input bean-routines-todo-add-input"
                disabled={!canWrite("todosAdd")}
                placeholder="+ Queue a todo"
                value={newTodo}
                onInput={(e) => setNewTodo((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && newTodo.trim() && selected) {
                    void window.bean.todosAdd(selected, newTodo)
                      .then(() => { setNewTodo(""); void refreshTodos(); })
                      .catch((e2) => setError(e2 instanceof Error ? e2.message : "couldn't queue the todo"));
                  }
                }}
              />
            </div>
            {todos.some((t) => t.status === "done" || t.status === "failed") ? (
              <button
                type="button"
                class="bean-skills-delete-link"
                onClick={() => { if (selected) void window.bean.todosClearFinished(selected).then(refreshTodos)
                  .catch((e) => setError(ipcErrorMessage(e) ?? "couldn't clear finished todos")); }}
              >Clear finished</button>
            ) : null}
            </>
            )}
          </div>
        ) : null}
    </>
  );
}
