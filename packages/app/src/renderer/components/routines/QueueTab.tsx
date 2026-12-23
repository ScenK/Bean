import { useState } from "preact/hooks";
import type { Routine, TodoItem } from "@bean/core";
import type { Capabilities } from "../../shared/capabilities.js";
import { unsupportedCopy } from "../../shared/remote-refusal.js";
import { ipcErrorMessage } from "./RoutineBuilder.js";
import { agoText } from "./watch-status.js";

export interface QueueTabProps {
  draft: Routine;
  selected: string | undefined;
  caps: Capabilities;
  todosSupported: boolean;
  todos: TodoItem[];
  todosError: string;
  pendingCount: number;
  runningCount: number;
  /** Slots from the saved definition — what the scheduler runs. */
  slots: number;
  /** The watch's status line, shown when its queue is empty (a watch fills it). */
  watchStatus: string | undefined;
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

// The Queue tab (A2 / D7): add, then NEEDS YOU (failed), RUNNING, UP NEXT (pending, drag to reorder)
// and Finished folded into one row. Every action is today's handler; only the layout is new.
export function QueueTab(props: QueueTabProps) {
  const { draft, selected, caps, todosSupported, todos, todosError, pendingCount, runningCount, slots, watchStatus, canWrite, refreshTodos, setError,
    newTodo, setNewTodo, editingId, setEditingId, editText, setEditText, todoDragId, setTodoDragId, todoOverId, setTodoOverId } = props;
  const [finishedOpen, setFinishedOpen] = useState(false);
  if (!selected) {
    // Queue needs a saved routine name to attach todos to — say why instead of showing nothing.
    return <div class="bean-routines-queue-empty">Save this sprout to start queuing todos.</div>;
  }
  if (!todosSupported) return <div class="bean-routines-queue-empty">{unsupportedCopy(caps)}</div>;

  const failed = todos.filter((t) => t.status === "failed");
  const running = todos.filter((t) => t.status === "running");
  // Reorder targets: pending items already arrive order-ASC from todosList, so this is the drag-drop
  // sequence as-is — no re-sort.
  const pendingOrdered = todos.filter((t) => t.status === "pending");
  const done = todos.filter((t) => t.status === "done");
  const lastDone = done.map((t) => t.finishedAt).filter((f): f is string => Boolean(f)).sort().at(-1);
  // Same splice-and-reassign shape as reorderStep, generalized to any drag distance (not just adjacent
  // swaps) and persisted: after splicing the dragged id into its drop position, re-assign each pending
  // item's `order` from the existing ascending sequence by position — no new integers, no collision risk.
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
  const add = (): void => {
    if (newTodo.trim() && selected) {
      void window.bean.todosAdd(selected, newTodo)
        .then(() => { setNewTodo(""); void refreshTodos(); })
        .catch((e2) => setError(e2 instanceof Error ? e2.message : "couldn't queue the todo"));
    }
  };
  const retry = (t: TodoItem) => (
    <button
      type="button"
      class="bean-routines-todo-link"
      title={t.resultSummary}
      onClick={() => void window.bean.todosRetry(t.id).then(refreshTodos)
        .catch((e) => setError(ipcErrorMessage(e) ?? "couldn't retry the todo"))}
    >Retry</button>
  );
  const removeLink = (t: TodoItem, label: string) => (
    <button
      type="button"
      class="bean-routines-todo-link bean-routines-todo-quiet"
      onClick={() => void window.bean.todosDelete(t.id).then(refreshTodos)
        .catch((e) => setError(ipcErrorMessage(e) ?? "couldn't remove the todo"))}
    >{label}</button>
  );
  const from = (t: TodoItem) => (t.source ? <span class="bean-routines-todo-chip" title="Queued by another sprout">from {t.source}</span> : null);
  const pendingRow = (t: TodoItem) => {
    const editing = editingId === t.id;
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
        class={`bean-routines-todo bean-routines-todo--pending${editing ? " bean-routines-todo--editing" : ""}${todoDragId === t.id ? " bean-routines-todo--dragging" : ""}${todoOverId === t.id && todoDragId !== null && todoDragId !== t.id ? " bean-routines-todo--drop" : ""}`}
        onDragOver={(e) => { if (todoDragId !== null) { e.preventDefault(); setTodoOverId(t.id); } }}
        onDragLeave={() => setTodoOverId((v) => (v === t.id ? null : v))}
        onDrop={(e) => { e.preventDefault(); if (todoDragId !== null) reorderTodoDrag(todoDragId, t.id); setTodoDragId(null); setTodoOverId(null); }}
      >
        <span
          class="bean-routines-handle"
          title="Drag to reorder"
          tabIndex={0}
          draggable
          onDragStart={(e) => { setTodoDragId(t.id); e.dataTransfer?.setData("text/plain", t.id); }}
          onDragEnd={() => { setTodoDragId(null); setTodoOverId(null); }}
        >⠿</span>
        {editing ? (
          <>
            <input
              class="bean-routines-todo-edit"
              aria-label="Edit todo"
              value={editText}
              autoFocus
              onInput={(e) => setEditText((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitEdit();
                else if (e.key === "Escape") setEditingId(null);
              }}
            />
            <span class="bean-routines-todo-hint">↩ save · Esc cancel</span>
          </>
        ) : (
          <>
            <span class="bean-routines-todo-text">{t.text}</span>
            {from(t)}
            <span class="bean-routines-todo-actions">
              <button type="button" class="bean-routines-todo-link bean-routines-todo-quiet" onClick={() => { setEditingId(t.id); setEditText(t.text); }}>Edit</button>
              {removeLink(t, "Remove")}
            </span>
          </>
        )}
      </div>
    );
  };

  return (
    <div class="bean-routines-queue">
      <div class="bean-routines-todo-add">
        <input
          class="bean-input bean-input--boxed bean-routines-todo-add-input"
          aria-label="Queue a todo"
          disabled={!canWrite("todosAdd")}
          placeholder="Queue a todo — e.g. #1612 or a sentence"
          value={newTodo}
          onInput={(e) => setNewTodo((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => { if (e.key === "Enter") add(); }}
        />
        <button type="button" class="bean-btn" disabled={!canWrite("todosAdd") || !newTodo.trim()} onClick={add}>Queue</button>
      </div>
      <div class="bean-routines-queue-meta">
        {draft.watch ? "The watch fills this — you can still add by hand" : "A backlog you fill — each pending item runs through the steps"}
        {draft.watch ? "" : " · gates this sprout"} · up to {slots} at a time.
      </div>
      {todosError ? <div class="bean-routines-banner bean-status--error" role="alert">{todosError}</div> : null}

      {failed.length > 0 ? (
        <section class="bean-routines-queue-group">
          <div class="bean-routines-section-head">
            <div class="bean-field-label bean-routines-queue-needs">NEEDS YOU</div>
            <span class="bean-routines-section-note">{failed.length} failed</span>
          </div>
          {failed.map((t) => (
            <div key={t.id} class="bean-routines-todo bean-routines-todo--failed">
              <span class="bean-routines-todo-dot" />
              <div class="bean-routines-todo-main">
                <span class="bean-routines-todo-text">{t.text}</span>
                {t.resultSummary ? <div class="bean-routines-todo-why">{t.resultSummary}</div> : null}
              </div>
              {from(t)}
              {retry(t)}
              {removeLink(t, "Dismiss")}
            </div>
          ))}
        </section>
      ) : null}

      {running.length > 0 ? (
        <section class="bean-routines-queue-group">
          <div class="bean-routines-section-head">
            <div class="bean-field-label">RUNNING</div>
            {slots > 1 ? <span class="bean-routines-section-note">{runningCount}/{slots} slots busy · Stop all is in the header</span> : null}
          </div>
          {running.map((t) => (
            <div key={t.id} class="bean-routines-todo bean-routines-todo--running">
              <span class="bean-routines-todo-dot" />
              <span class="bean-routines-todo-text">{t.text}</span>
              {from(t)}
              <span class="bean-routines-todo-chip">running now</span>
            </div>
          ))}
        </section>
      ) : null}

      <section class="bean-routines-queue-group">
        <div class="bean-routines-section-head">
          <div class="bean-field-label">UP NEXT</div>
          {pendingOrdered.length > 0 ? <span class="bean-routines-section-note">{pendingCount} · drag to reorder</span> : null}
        </div>
        {pendingOrdered.length > 0 ? pendingOrdered.map(pendingRow) : (
          <div class="bean-routines-queue-empty">Nothing queued.{draft.watch && watchStatus ? ` ${watchStatus}` : ""}</div>
        )}
      </section>

      {done.length > 0 || failed.length > 0 ? (
        <section class="bean-routines-queue-finished">
          <div class="bean-routines-queue-finished-row">
            <button type="button" class="bean-routines-queue-fold" aria-expanded={finishedOpen} onClick={() => setFinishedOpen(!finishedOpen)}>
              {finishedOpen ? "\u25be" : "\u25b8"} Finished
            </button>
            <span class="bean-notes-group-count">{done.length}</span>
            <span class="bean-routines-section-note">
              {lastDone ? `last one ${agoText(lastDone, new Date())} · ` : ""}each run&apos;s digest lives in History
            </span>
            <span class="bean-skills-spacer" />
            <button
              type="button"
              class="bean-routines-todo-link bean-routines-todo-quiet"
              onClick={() => { if (selected) void window.bean.todosClearFinished(selected).then(refreshTodos)
                .catch((e) => setError(ipcErrorMessage(e) ?? "couldn't clear finished todos")); }}
            >Clear finished</button>
          </div>
          {finishedOpen ? done.map((t) => (
            <div key={t.id} class="bean-routines-todo bean-routines-todo--done">
              <span class="bean-routines-todo-dot" />
              <span class="bean-routines-todo-text">{t.text}</span>
              <span class="bean-routines-todo-chip">{t.status}</span>
            </div>
          )) : null}
        </section>
      ) : null}
    </div>
  );
}
