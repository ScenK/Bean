import type { DatabaseSync } from "node:sqlite";
import { openDb, transaction } from "./db.js";
import { insertTodo } from "./todo-store.js";
import { watchTodoText, type WatchItem } from "./watch.js";

// A watch's seen-set lives in bean.db (not .state.json): insert-or-ignore is atomic, and the
// cap/cascade are plain SQL. `watch_source` records which source the set was seeded from — a
// different url/command (panel edit or hand edit) wipes the set so it re-seeds, and "seeded"
// is explicit, so a source that was empty at seed time still counts as seeded.

export const WATCH_SEEN_CAP = 500;

/** True when the seen-set was seeded from `source`. A mismatched source is cleared here. */
export function isWatchSeeded(file: string, routine: string, source: string): boolean {
  const db = openDb(file);
  const row = db.prepare("SELECT source FROM watch_source WHERE routine = ?").get(routine) as unknown as { source: string } | undefined;
  if (!row) return false;
  if (row.source === source) return true;
  clearWatch(file, routine);
  return false;
}

/** First poll (or Enable): record every current item as seen, fire nothing. */
export function seedWatch(file: string, routine: string, source: string, ids: string[], now: () => Date = () => new Date()): void {
  const db = openDb(file);
  transaction(db, () => seedSeen(db, routine, source, ids, now));
}

/** `seedWatch` in the caller's transaction. */
function seedSeen(db: DatabaseSync, routine: string, source: string, ids: string[], now: () => Date): void {
  db.prepare("DELETE FROM watch_seen WHERE routine = ?").run(routine);
  db.prepare("INSERT OR REPLACE INTO watch_source (routine, source) VALUES (?, ?)").run(routine, source);
  const ins = db.prepare("INSERT OR IGNORE INTO watch_seen (routine, item_id, seen_at) VALUES (?, ?, ?)");
  const at = now().toISOString();
  for (const id of ids) ins.run(routine, id, at);
}

/** Read-only: the ids not seen yet, in input order. They are marked with their todo
 * (queueWatchItems) or after their digest is handed off (markNewItems) — at-least-once, never silently dropped. */
export function unseenIds(file: string, routine: string, ids: string[]): string[] {
  const q = openDb(file).prepare("SELECT 1 FROM watch_seen WHERE routine = ? AND item_id = ?");
  return ids.filter((id) => q.get(routine, id) === undefined);
}

/** Records `ids` as seen and returns the ones that weren't already — in input order. Keeps the
 * newest `max(500, 2 × ids.length)` rows so a feed's current page is never evicted. */
export function markNewItems(file: string, routine: string, ids: string[], now: () => Date = () => new Date()): string[] {
  const db = openDb(file);
  return transaction(db, () => markSeen(db, routine, ids, now));
}

/** `markNewItems` in the caller's transaction. */
function markSeen(db: DatabaseSync, routine: string, ids: string[], now: () => Date): string[] {
  const fresh: string[] = [];
  // Still-present items get their seen_at refreshed, so the cap below only ever evicts ids
  // that dropped out of the source — never one the next poll would see as "new" again.
  const touch = db.prepare("UPDATE watch_seen SET seen_at = ? WHERE routine = ? AND item_id = ?");
  const ins = db.prepare("INSERT OR IGNORE INTO watch_seen (routine, item_id, seen_at) VALUES (?, ?, ?)");
  const at = now().toISOString();
  for (const id of ids) {
    if (Number(touch.run(at, routine, id).changes) > 0) continue;
    if (Number(ins.run(routine, id, at).changes) > 0) fresh.push(id);
  }
  const cap = Math.max(WATCH_SEEN_CAP, 2 * ids.length);
  db.prepare(
    "DELETE FROM watch_seen WHERE routine = ? AND rowid NOT IN " +
    "(SELECT rowid FROM watch_seen WHERE routine = ? ORDER BY seen_at DESC, rowid DESC LIMIT ?)",
  ).run(routine, routine, cap);
  return fresh;
}

/** Queues a todo per item, on the work its `work` names, and records them as seen, all in one transaction:
 * a crash leaves either both or neither. `seed` = the source these items seed the watch from (Queue existing). */
export function queueWatchItems(
  file: string, routine: string, items: WatchItem[], opts: { seed?: string; project?: string } = {}, now: () => Date = () => new Date(),
): void {
  const db = openDb(file);
  const ids = items.map((i) => i.id);
  transaction(db, () => {
    for (const i of items) insertTodo(db, { routine, text: watchTodoText(i), project: opts.project, work: i.work }, undefined, now);
    if (opts.seed !== undefined) seedSeen(db, routine, opts.seed, ids, now);
    else markSeen(db, routine, ids, now);
  });
}

export function countSeen(file: string, routine: string): number {
  const row = openDb(file).prepare("SELECT COUNT(*) AS n FROM watch_seen WHERE routine = ?").get(routine) as unknown as { n: number };
  return Number(row.n);
}

/** Routine deleted (or source changed): drop its seen-set and seed marker. */
export function clearWatch(file: string, routine: string): void {
  const db = openDb(file);
  db.prepare("DELETE FROM watch_seen WHERE routine = ?").run(routine);
  db.prepare("DELETE FROM watch_source WHERE routine = ?").run(routine);
}
