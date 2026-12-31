import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { openDb, transaction } from "./db.js";
import { closeTodoDispatches, openDispatch, type DispatchSurface } from "./dispatch-store.js";
import type { WatchWork } from "./watch.js";
import { cancelTodoLeg, interruptLegs, openLeg, queueTodoLeg, requeueTodoLeg, settleTodoLeg, startTodoLeg, todoRunReplaced, type LegRun, type TicketRef } from "./work-store.js";

export type TodoStatus = "pending" | "running" | "done" | "failed";

/** One consume-once queue item owned by a todo-driven routine. Plain text only — the
 * routine's steps supply skill/project/model; the text is the task context. */
export interface TodoItem {
  id: string;
  routine: string;
  text: string;
  status: TodoStatus;
  createdAt: string;   // ISO
  finishedAt?: string; // ISO, set on done/failed
  resultSummary?: string;
  order: number;
  /** The non-owner chatops speaker who queued it; absent = the owner's. */
  createdBy?: string;
  /** Queued by another sprout's `then: queue` (#1672): that sprout, the chain it carries on and how
   * many handoffs led here, and the key a repeat merges on while this one is pending. */
  source?: string;
  correlationId?: string;
  hops?: number;
  dedupeKey?: string;
}

interface TodoRow {
  id: string; routine: string; text: string; status: string;
  created_at: string; finished_at: string | null; result_summary: string | null; ord: number;
  created_by: string | null; dedupe_key: string | null; source: string | null; correlation_id: string | null; hops: number;
}

const COLUMNS = "id, routine, text, status, created_at, finished_at, result_summary, ord, created_by, dedupe_key, source, correlation_id, hops";
const SELECT = `SELECT ${COLUMNS} FROM todos`;
/** Another pending todo already holds this row's key (`todos_open_dedupe` allows one per author). */
const HAS_PENDING_TWIN = `EXISTS (SELECT 1 FROM todos t WHERE t.id <> todos.id AND t.status = 'pending' AND t.routine = todos.routine
  AND t.dedupe_key = todos.dedupe_key AND COALESCE(t.created_by, '') = COALESCE(todos.created_by, ''))`;

function toItem(r: TodoRow): TodoItem {
  return {
    id: r.id, routine: r.routine, text: r.text, status: r.status as TodoStatus,
    createdAt: r.created_at, finishedAt: r.finished_at ?? undefined,
    resultSummary: r.result_summary ?? undefined, order: r.ord,
    ...(r.created_by ? { createdBy: r.created_by } : {}),
    ...(r.source !== null ? { source: r.source } : {}), ...(r.correlation_id !== null ? { correlationId: r.correlation_id } : {}),
    ...(r.hops > 0 ? { hops: r.hops } : {}), ...(r.dedupe_key !== null ? { dedupeKey: r.dedupe_key } : {}),
  };
}

/** Queues a todo, tied to its work (#1777) in the same transaction. `project` = its sprout's (`sproutWorkProject`). */
export async function addTodo(
  file: string, routine: string, text: string,
  newId: () => string = randomUUID, now: () => Date = () => new Date(),
  createdBy?: string, project?: string,
): Promise<TodoItem> {
  const db = openDb(file);
  return transaction(db, () => insertTodo(db, { routine, text, createdBy, project }, newId, now));
}

/** `addTodo` in the caller's transaction. `work` = the ticket it is about, `on` = the id of its work (`ref` = its ticket there); neither = a work of its own. */
export function insertTodo(
  db: DatabaseSync, t: { routine: string; text: string; createdBy?: string; project?: string; work?: WatchWork; on?: string; ref?: TicketRef },
  newId: () => string = randomUUID, now: () => Date = () => new Date(),
): TodoItem {
  const text = t.text.trim();
  if (!text) throw new Error("todo text is required");
  if (!t.routine.trim()) throw new Error("todo sprout is required");
  const max = db.prepare("SELECT COALESCE(MAX(ord), 0) AS m FROM todos WHERE routine = ?").get(t.routine) as unknown as { m: number };
  const item: TodoItem = {
    id: newId(), routine: t.routine, text, status: "pending", createdAt: now().toISOString(), order: max.m + 1,
    ...(t.createdBy ? { createdBy: t.createdBy } : {}),
  };
  db.prepare("INSERT INTO todos (id, routine, text, status, created_at, ord, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(item.id, item.routine, item.text, item.status, item.createdAt, item.order, t.createdBy ?? null);
  if (t.on !== undefined) openLeg(db, t.on, { routine: item.routine, todoId: item.id, ref: t.ref ?? undefined }, now);
  else queueTodoLeg(db, item, t.project, now, t.work);
  return item;
}

/** Where a todo's result goes back to (#923): the conversation it was queued from. */
export interface TodoOrigin { surface: DispatchSurface; conversation?: string; actor?: string; keepBrief?: boolean }

/** Queues a todo together with its dispatch row (#923), in one transaction: the row is never seen
 * without its pending todo, so a scheduler-holder start (which keeps rows whose todo is pending)
 * can't close it as interrupted — any process on this bean.db may call it. `front` = ahead of every
 * queued todo (Run now). `answer` = its sprout isn't task-driven, and an answer belongs to no work.
 * `ahead` = the routine's pending todos it waits behind. */
export function queueTodoDispatch(
  file: string, t: { routine: string; text: string; createdBy?: string; front?: boolean; answer?: boolean; project?: string }, origin: TodoOrigin,
  newId: () => string = randomUUID, now: () => Date = () => new Date(),
): { todo: TodoItem; jobId: string; ahead: number } {
  const text = t.text.trim();
  if (!text) throw new Error("todo text is required");
  if (!t.routine.trim()) throw new Error("todo sprout is required");
  const db = openDb(file);
  const item: TodoItem = {
    id: newId(), routine: t.routine, text, status: "pending", createdAt: now().toISOString(), order: 0,
    ...(t.createdBy ? { createdBy: t.createdBy } : {}),
  };
  return transaction(db, () => {
    const { lo, hi, pending } = db.prepare(
      "SELECT COALESCE(MIN(ord), 1) AS lo, COALESCE(MAX(ord), 0) AS hi, SUM(status = 'pending') AS pending FROM todos WHERE routine = ?",
    ).get(t.routine) as unknown as { lo: number; hi: number; pending: number | null };
    item.order = t.front ? lo - 1 : hi + 1;
    db.prepare("INSERT INTO todos (id, routine, text, status, created_at, ord, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(item.id, item.routine, item.text, item.status, item.createdAt, item.order, t.createdBy ?? null);
    if (!t.answer) queueTodoLeg(db, item, t.project, now);
    const jobId = openDispatch(file, { ...origin, routine: t.routine, todoId: item.id }, newId, now);
    return { todo: item, jobId, ahead: t.front ? 0 : pending ?? 0 };
  });
}

/** The routine's pending todos — what a new one would wait behind. */
export function pendingTodoCount(file: string, routine: string): number {
  return (openDb(file).prepare("SELECT COUNT(*) AS n FROM todos WHERE routine = ? AND status = 'pending'").get(routine) as unknown as { n: number }).n;
}

/** How many pending todos of its sprout run before this one. */
export function todosAhead(file: string, id: string): number {
  return (openDb(file).prepare(
    "SELECT COUNT(*) AS n FROM todos t JOIN todos me ON me.id = ? WHERE t.routine = me.routine AND t.status = 'pending' AND (t.ord, t.created_at) < (me.ord, me.created_at)",
  ).get(id) as unknown as { n: number }).n;
}

/** Puts a pending todo first in its sprout's queue. */
export function frontTodo(file: string, id: string): void {
  openDb(file).prepare("UPDATE todos SET ord = (SELECT MIN(t.ord) - 1 FROM todos t WHERE t.routine = todos.routine) WHERE id = ? AND status = 'pending'").run(id);
}

export async function listTodos(file: string, routine: string): Promise<TodoItem[]> {
  const rows = openDb(file).prepare(`${SELECT} WHERE routine = ? ORDER BY ord ASC, created_at ASC`)
    .all(routine) as unknown as TodoRow[];
  return rows.map(toItem);
}

export function getTodo(file: string, id: string): TodoItem | undefined {
  const row = openDb(file).prepare(`${SELECT} WHERE id = ?`).get(id) as unknown as TodoRow | undefined;
  return row ? toItem(row) : undefined;
}

export async function listAllTodos(file: string): Promise<TodoItem[]> {
  const rows = openDb(file).prepare(`${SELECT} ORDER BY routine ASC, ord ASC`).all() as unknown as TodoRow[];
  return rows.map(toItem);
}

/** How a quiet pass's `resultSummary` starts. */
export const NOTHING_NEW = "nothing new: ";

/** `run` = what the run that took it tells its leg. A result from a run the todo was queued again after
 * goes to that run's own leg only (#1778). */
export async function updateTodoStatus(
  file: string, id: string, status: TodoStatus, resultSummary?: string,
  now: () => Date = () => new Date(), run: LegRun = {},
): Promise<void> {
  const finished = status === "done" || status === "failed";
  const db = openDb(file);
  // One transaction: a dispatch following this todo (#919) closes with the todo's own result,
  // whichever run took it — never a finished todo whose dispatch a restart then calls interrupted.
  // Its work's leg settles the same way.
  transaction(db, () => {
    if (finished && run.runId !== undefined && todoRunReplaced(db, id, run.runId)) return settleTodoLeg(db, id, status, resultSummary, now, run);
    db.prepare("UPDATE todos SET status = ?, finished_at = ?, result_summary = ? WHERE id = ?")
      .run(status, finished ? now().toISOString() : null, resultSummary ?? null, id);
    if (finished) {
      const runStatus = status === "done" ? "ok" : resultSummary?.startsWith("needs attention:") ? "needs-attention" : "failed";
      closeTodoDispatches(file, id, runStatus, resultSummary, now, run.runId);
      settleTodoLeg(db, id, status, resultSummary, now, run);
    }
  });
}

/** Atomically moves the routine's first pending todo (queue order) to `running` and returns it;
 * undefined = nothing pending. One statement, so two drains can never claim the same todo, and
 * an edit/cancel (pending-only) can't land on a todo once it's claimed. */
export async function claimTodo(file: string, routine: string, project?: string): Promise<TodoItem | undefined> {
  return claimWithLeg(file, project, (db) => db.prepare(
    "UPDATE todos SET status = 'running' WHERE id = (SELECT id FROM todos WHERE routine = ? AND status = 'pending' ORDER BY ord ASC, created_at ASC LIMIT 1) " +
    `AND status = 'pending' RETURNING ${COLUMNS}`,
  ).get(routine));
}

/** Its queued leg turns running with it. A todo an older build queued gets its leg here. */
function claimWithLeg(file: string, project: string | undefined, claim: (db: DatabaseSync) => unknown): TodoItem | undefined {
  const db = openDb(file);
  return transaction(db, () => {
    const row = claim(db) as TodoRow | undefined;
    if (!row) return undefined;
    const item = toItem(row);
    if (!startTodoLeg(db, item.id)) {
      queueTodoLeg(db, item, project);
      startTodoLeg(db, item.id);
    }
    return item;
  });
}

/** A plain run's answers (#1135): atomically moves up to `limit` of the routine's pending todos (queue
 * order) to `running` — one statement, so a scheduled run and a Run now never take the same one.
 * An answer has no leg; one queued while the sprout was task-driven does. */
export async function claimAnswers(file: string, routine: string, limit: number): Promise<TodoItem[]> {
  const db = openDb(file);
  return transaction(db, () => {
    const rows = db.prepare(
      "UPDATE todos SET status = 'running' WHERE id IN (SELECT id FROM todos WHERE routine = ? AND status = 'pending' ORDER BY ord ASC, created_at ASC LIMIT ?) " +
      `AND status = 'pending' RETURNING ${COLUMNS}`,
    ).all(routine, limit) as unknown as TodoRow[];
    for (const r of rows) startTodoLeg(db, r.id);
    return rows.map(toItem).sort((a, b) => a.order - b.order);
  });
}

/** Hands a claimed answer back to the queue (running → pending), keeping its place; `note` marks
 * that it already went back once (#1135). Its dispatch row stays open with it. When a repeat was queued
 * meanwhile both stay: this one gives up its key. */
export async function releaseTodo(file: string, id: string, note: string): Promise<void> {
  const db = openDb(file);
  transaction(db, () => {
    const changed = db.prepare(
      `UPDATE todos SET status = 'pending', result_summary = ?, dedupe_key = CASE WHEN ${HAS_PENDING_TWIN} THEN NULL ELSE dedupe_key END WHERE id = ? AND status = 'running'`,
    ).run(note, id);
    if (changed.changes > 0) requeueTodoLeg(db, id);
  });
}

/** Exact-todo claim (Run now, #923): this one todo pending → running, or undefined when a drain
 * already took it (or it was cancelled). */
export async function claimTodoById(file: string, id: string, project?: string): Promise<TodoItem | undefined> {
  return claimWithLeg(file, project, (db) => db.prepare(
    "UPDATE todos SET status = 'running' WHERE id = ? AND status = 'pending' " +
    `RETURNING ${COLUMNS}`,
  ).get(id));
}

export async function editTodoText(file: string, id: string, text: string): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("todo text is required");
  const changed = openDb(file).prepare("UPDATE todos SET text = ? WHERE id = ? AND status = 'pending'").run(trimmed, id);
  if (changed.changes === 0) throw new Error("only pending todos can be edited");
}

export async function reorderTodo(file: string, id: string, newOrder: number): Promise<void> {
  openDb(file).prepare("UPDATE todos SET ord = ? WHERE id = ?").run(newOrder, id);
}

/** Chatops list: pending/running todos across routines. `createdBy` set = only that speaker's
 * (non-owners — filtered in SQL); absent = everyone's (the owner). */
export async function listOpenTodos(file: string, createdBy?: string): Promise<TodoItem[]> {
  const open = `${SELECT} WHERE status IN ('pending', 'running')`;
  const rows = (createdBy === undefined
    ? openDb(file).prepare(`${open} ORDER BY routine ASC, ord ASC`).all()
    : openDb(file).prepare(`${open} AND created_by = ? ORDER BY routine ASC, ord ASC`).all(createdBy)) as unknown as TodoRow[];
  return rows.map(toItem);
}

/** Chatops cancel: deletes one pending todo. `createdBy` set = only if that speaker queued it
 * (non-owners — enforced in SQL). False = no such pending todo (or not theirs). */
export async function cancelPendingTodo(file: string, id: string, createdBy?: string): Promise<boolean> {
  const del = "DELETE FROM todos WHERE id = ? AND status = 'pending'";
  const db = openDb(file);
  return transaction(db, () => {
    const changed = createdBy === undefined
      ? db.prepare(del).run(id)
      : db.prepare(`${del} AND created_by = ?`).run(id, createdBy);
    if (changed.changes > 0) dropTodo(db, id);
    return changed.changes > 0;
  });
}

export async function deleteTodo(file: string, id: string): Promise<void> {
  const db = openDb(file);
  transaction(db, () => {
    db.prepare("DELETE FROM todos WHERE id = ?").run(id);
    dropTodo(db, id);
  });
}

/** A removed todo never runs: its still-open dispatch rows go too, so no restart later reports it
 * as interrupted, and its queued leg is cancelled. */
function dropTodo(db: DatabaseSync, id: string, reason = "Removed from the queue"): void {
  db.prepare("DELETE FROM sprout_dispatches WHERE todo_id = ? AND status IS NULL").run(id);
  cancelTodoLeg(db, id, reason);
}

export async function clearFinishedTodos(file: string, routine: string): Promise<void> {
  openDb(file).prepare("DELETE FROM todos WHERE routine = ? AND status IN ('done', 'failed')").run(routine);
}

/** Back in the queue as it was, author and dedupe key included, with a new leg on its work. */
export async function retryTodo(file: string, id: string, project?: string): Promise<void> {
  const db = openDb(file);
  const retried = transaction(db, () => {
    const todo = getTodo(file, id);
    const changed = db.prepare(`UPDATE todos SET status = 'pending', finished_at = NULL, result_summary = NULL WHERE id = ? AND status = 'failed' AND NOT ${HAS_PENDING_TWIN}`)
      .run(id);
    if (!todo || changed.changes === 0) return false;
    settleTodoLeg(db, id, "failed", todo.resultSummary); // still open when an older build failed it
    queueTodoLeg(db, todo, project);
    return true;
  });
  if (retried) return;
  throw new Error(getTodo(file, id)?.status === "failed" ? "the same task is already waiting in the queue" : "only failed todos can be retried");
}

/** Startup recovery: anything still `running` was interrupted by a quit/crash mid-run.
 * Marked failed ("interrupted") — visible and retryable, never silently lost. Every leg still running
 * goes with them. `live` = this process's own runs, which are left alone. */
export async function recoverInterruptedTodos(file: string, now: () => Date = () => new Date(), live: readonly string[] = []): Promise<number> {
  const db = openDb(file);
  return transaction(db, () => {
    const changed = db.prepare("UPDATE todos SET status = 'failed', finished_at = ?, result_summary = 'interrupted' WHERE status = 'running' " +
      "AND NOT EXISTS (SELECT 1 FROM work_entries e WHERE e.todo_id = todos.id AND e.status = 'running' AND e.run_id IN (SELECT value FROM json_each(?)))")
      .run(now().toISOString(), JSON.stringify(live));
    interruptLegs(db, live, now);
    return Number(changed.changes);
  });
}

export async function renameTodosRoutine(file: string, from: string, to: string): Promise<void> {
  const db = openDb(file);
  transaction(db, () => {
    for (const table of ["todos", "work_entries", "works"]) db.prepare(`UPDATE ${table} SET routine = ? WHERE routine = ?`).run(to, from);
  });
}

/** What a chat-queued todo's receipt says when its sprout ended before reaching it (#980). */
export const ENDED_BEFORE_RUN = "Not run — the sprout ended before it got to this.";

/** A sprout that ended (`done` or expiry, #980): its pending todos go. Their open dispatch rows are
 * closed (failed, `ENDED_BEFORE_RUN`), not deleted, so the chat that queued each one still gets a
 * receipt through the dispatch sweep. Running todos finish on their own. Returns how many dropped. */
export async function dropPendingTodos(file: string, routine: string, now: () => Date = () => new Date()): Promise<number> {
  const db = openDb(file);
  return transaction(db, () => {
    db.prepare(
      "UPDATE sprout_dispatches SET status = 'failed', brief = CASE WHEN keep_brief = 1 THEN ? END, finished_at = ? " +
      "WHERE status IS NULL AND todo_id IN (SELECT id FROM todos WHERE routine = ? AND status = 'pending')",
    ).run(ENDED_BEFORE_RUN, now().toISOString(), routine);
    const dropped = db.prepare("DELETE FROM todos WHERE routine = ? AND status = 'pending' RETURNING id").all(routine) as { id: string }[];
    for (const t of dropped) cancelTodoLeg(db, t.id, ENDED_BEFORE_RUN, now);
    return dropped.length;
  });
}

export async function deleteTodosForRoutine(file: string, routine: string): Promise<void> {
  const db = openDb(file);
  transaction(db, () => {
    const gone = db.prepare("DELETE FROM todos WHERE routine = ? RETURNING id").all(routine) as { id: string }[];
    for (const t of gone) dropTodo(db, t.id, "The sprout was deleted");
  });
}
