import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { groupProblem, SIGNAL_KEY_RE, SIGNAL_TOKEN_RE, type CoordinationProblem, type GroupHold, type HandoffEvent, type HeldCronSlot, type SignalEntry, type SignalRejection } from "./coordination-types.js";
import { openDb, transaction } from "./db.js";
import { endHandoff, handTodoOn, sendLegs } from "./work-store.js";
import { HANDOFF_HOLD_MS, HANDOFF_MAX_PER_HOUR, HOP_CAP_REASON, notHanded, NOTHING_QUEUED_REASON, RATE_CAP_REASON, type HandoffRow, type NewHandoff } from "./handoffs.js";
import { SIGNAL_NOTE_MAX, type RunSignals, type SignalMutation } from "./signal-writes.js";
import { groupKey, settledHold, signalValue } from "./standing.js";

/** How long an expired or cleared signal stays listed. */
export const SIGNAL_RETENTION_MS = 7 * 86_400_000;
/** Open rejections kept per sprout: a command reporting ever-new values mustn't grow the table forever. */
const REJECTIONS_KEPT = 50;
const HANDOFF_RETENTION_MS = 30 * 86_400_000;

interface Row {
  key: string; value: string; note: string | null; set_by: string; run_id: string | null; updated_at: string;
  expires_at: string | null; cleared_at: string | null; pinned: number; pin_expires_at: string | null;
  shadow_value: string | null; shadow_note: string | null; shadow_by: string | null; shadow_run_id: string | null;
  shadow_at: string | null; shadow_expires_at: string | null; shadow_cleared: number; version: number;
}

const fromRow = (r: Row): SignalEntry => ({
  key: r.key, value: r.value, setBy: r.set_by, updatedAt: r.updated_at, version: r.version,
  ...(r.note !== null ? { note: r.note } : {}),
  ...(r.run_id !== null ? { runId: r.run_id } : {}),
  ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
  ...(r.cleared_at !== null ? { clearedAt: r.cleared_at } : {}),
  ...(r.pinned ? { pinned: true as const } : {}),
  ...(r.pin_expires_at !== null ? { pinExpiresAt: r.pin_expires_at } : {}),
  ...(r.shadow_at !== null ? {
    shadow: {
      value: r.shadow_value ?? "", by: r.shadow_by ?? "", at: r.shadow_at,
      ...(r.shadow_note !== null ? { note: r.shadow_note } : {}),
      ...(r.shadow_run_id !== null ? { runId: r.shadow_run_id } : {}),
      ...(r.shadow_expires_at !== null ? { expiresAt: r.shadow_expires_at } : {}),
      ...(r.shadow_cleared ? { cleared: true as const } : {}),
    },
  } : {}),
});

/** Runs `fn` in one write transaction; a throw rolls it back. */
function transact<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const db = openDb(file);
  return transaction(db, () => fn(db));
}

const holdsLease = (db: DatabaseSync, holder: string, now: Date): boolean =>
  db.prepare("SELECT 1 FROM leases WHERE name = 'scheduler' AND holder = ? AND expires > ?").get(holder, now.getTime()) !== undefined;

type Fields = Omit<SignalEntry, "version">;

const read = (db: DatabaseSync, key: string, now: Date): SignalEntry | undefined => {
  const row = db.prepare("SELECT * FROM coordination_signals WHERE key = ?").get(key) as unknown as Row | undefined;
  return row && settled(fromRow(row), now);
};

/** Replaces the key's row. Without `keep` it gets a new, never-used version. */
function save(db: DatabaseSync, s: Fields, keep?: number): SignalEntry {
  const r = db.prepare(
    `INSERT OR REPLACE INTO coordination_signals (key, value, note, set_by, run_id, updated_at, expires_at, cleared_at, pinned, pin_expires_at,
       shadow_value, shadow_note, shadow_by, shadow_run_id, shadow_at, shadow_expires_at, shadow_cleared, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    s.key, s.value, s.note ?? null, s.setBy, s.runId ?? null, s.updatedAt, s.expiresAt ?? null, s.clearedAt ?? null,
    s.pinned ? 1 : 0, s.pinExpiresAt ?? null, s.shadow?.value ?? null, s.shadow?.note ?? null, s.shadow?.by ?? null,
    s.shadow?.runId ?? null, s.shadow?.at ?? null, s.shadow?.expiresAt ?? null, s.shadow?.cleared ? 1 : 0, keep ?? null,
  );
  return { ...s, version: Number(r.lastInsertRowid) };
}

const past = (iso: string | undefined, now: Date): boolean => iso !== undefined && Date.parse(iso) <= now.getTime();

/** `s` with its pin gone: the automated report behind it takes over if it still holds, else the
 * signal is cleared as of `at`. */
function unpinned(s: SignalEntry, now: Date, at: string): SignalEntry {
  const { key, version, shadow } = s;
  if (shadow && !shadow.cleared && !past(shadow.expiresAt, now)) {
    // Its value counts from when the pin stopped hiding it, not from the report itself.
    const from = past(s.pinExpiresAt, now) ? s.pinExpiresAt! : now.toISOString();
    return {
      key, version, value: shadow.value, setBy: shadow.by, updatedAt: Date.parse(shadow.at) > Date.parse(from) ? shadow.at : from,
      ...(shadow.note !== undefined ? { note: shadow.note } : {}),
      ...(shadow.runId !== undefined ? { runId: shadow.runId } : {}),
      ...(shadow.expiresAt !== undefined ? { expiresAt: shadow.expiresAt } : {}),
    };
  }
  const { shadow: _s, pinned: _p, pinExpiresAt: _e, ...rest } = s;
  return { ...rest, clearedAt: at };
}

/** How a stored row reads at `now`: an expired pin ends by itself, with no write. */
function settled(s: SignalEntry, now: Date): SignalEntry {
  if (!s.pinned || !past(s.pinExpiresAt, now)) return s;
  const report = s.shadow && !s.shadow.cleared ? s.shadow.expiresAt : undefined;
  const end = s.pinExpiresAt!;
  return unpinned(s, now, report !== undefined && Date.parse(report) > Date.parse(end) ? report : end);
}

/** Every signal at `now`, expired and cleared ones (up to a week old) included, by key.
 * `routines` = the saved sprouts' names, to mark signals whose sprout was deleted. */
export function listSignals(file: string, opts: { now?: Date; routines?: readonly string[] } = {}): SignalEntry[] {
  const now = opts.now ?? new Date();
  return (openDb(file).prepare("SELECT * FROM coordination_signals ORDER BY key").all() as unknown as Row[])
    .map((r) => settled(fromRow(r), now)).filter((s) => !stale(s, now))
    .map((s) => (opts.routines && s.setBy !== "owner" && !opts.routines.includes(s.setBy) ? { ...s, sourceDeleted: true as const } : s));
}

/** Expired or cleared more than a week ago. A pin in force never is. */
const stale = (s: SignalEntry, now: Date): boolean => {
  const end = s.pinned ? undefined : s.clearedAt ?? s.expiresAt;
  return end !== undefined && Date.parse(end) < now.getTime() - SIGNAL_RETENTION_MS;
};

function prune(db: DatabaseSync, now: Date): void {
  const drop = db.prepare("DELETE FROM coordination_signals WHERE key = ?");
  for (const r of db.prepare("SELECT * FROM coordination_signals").all() as unknown as Row[]) {
    if (stale(settled(fromRow(r), now), now)) drop.run(r.key);
  }
}

/** One automated write. The version only moves when the value people see does, so a poll repeating
 * itself never invalidates an owner's open edit. */
function applyAutomated(db: DatabaseSync, m: SignalMutation, routine: string, runId: string | undefined, now: Date): void {
  const at = now.toISOString();
  const cur = read(db, m.key, now);
  const from = runId !== undefined ? { runId } : {};
  if (m.op === "clear") {
    if (!cur || cur.clearedAt !== undefined) return;
    if (cur.pinned) save(db, { ...cur, shadow: { value: cur.shadow?.value ?? "", by: routine, ...from, at, cleared: true } }, cur.version);
    else save(db, { key: m.key, value: cur.value, setBy: routine, ...from, updatedAt: at, clearedAt: at });
    return;
  }
  const report = {
    value: m.value, ...(m.note !== undefined ? { note: m.note } : {}), ...from,
    ...(m.ttlMinutes !== null ? { expiresAt: new Date(now.getTime() + m.ttlMinutes * 60_000).toISOString() } : {}),
  };
  if (cur?.pinned) save(db, { ...cur, shadow: { ...report, by: routine, at } }, cur.version);
  else save(db, { key: m.key, ...report, setBy: routine, updatedAt: at }, signalValue(cur, now) === m.value ? cur!.version : undefined);
}

/** Commits what a finished run (or a watch's poll, `runId` absent) reported, in one transaction that
 * first checks `leaseHolder` still holds the scheduler lease. False = it doesn't; nothing was written. */
export function commitRunOutcome(
  file: string, leaseHolder: string,
  outcome: RunSignals & { routine: string; runId?: string; handoffs: readonly NewHandoff[] },
  now: Date,
): boolean {
  return transact(file, (db) => {
    if (!holdsLease(db, leaseHolder, now)) return false;
    for (const m of outcome.signals) applyAutomated(db, m, outcome.routine, outcome.runId, now);
    const add = db.prepare(
      `INSERT INTO signal_rejections (id, routine, step_id, op, key, value, source_kind, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (routine, step_id, op, key, value) DO UPDATE SET count = count + 1, last_at = excluded.last_at, source_kind = excluded.source_kind`,
    );
    for (const r of outcome.rejected) add.run(randomUUID(), outcome.routine, r.stepId ?? "", r.op, r.key, r.value ?? "", r.sourceKind, now.toISOString());
    if (outcome.rejected.length > 0) {
      db.prepare(
        `DELETE FROM signal_rejections WHERE routine = ?1 AND dismissed = 0 AND id NOT IN
           (SELECT id FROM signal_rejections WHERE routine = ?1 AND dismissed = 0 ORDER BY last_at DESC, rowid DESC LIMIT ?2)`,
      ).run(outcome.routine, REJECTIONS_KEPT);
    }
    if (outcome.runId !== undefined) {
      const put = db.prepare(
        `INSERT INTO handoff_events (id, source, run_id, edge_id, target, action, task, dedupe_key, created_by, source_todo_id, correlation_id, hop_count, definition_hash, status, reason, created_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, edge_id) DO NOTHING`,
      );
      for (const h of outcome.handoffs) {
        const id = randomUUID();
        const added = put.run(id, outcome.routine, outcome.runId, h.edgeId, h.target, h.action, h.task ?? null, h.dedupeKey ?? null, h.createdBy ?? null,
          h.sourceTodoId ?? null, h.correlationId, h.hopCount, h.definitionHash,
          h.refused === undefined ? "pending" : "refused", h.refused ?? null, now.toISOString(), h.refused === undefined ? null : now.toISOString());
        if (added.changes === 0) continue;
        sendLegs(db, id, outcome.runId, h.todoIds, () => now);
        tellLegs(db, id, now);
      }
    }
    // Only settled rows have settled_at.
    db.prepare("DELETE FROM handoff_events WHERE settled_at < ?").run(new Date(now.getTime() - HANDOFF_RETENTION_MS).toISOString());
    db.exec("DELETE FROM handoff_legs WHERE event_id NOT IN (SELECT id FROM handoff_events)");
    prune(db, now);
    return true;
  });
}

/** The refused writes the owner hasn't dismissed, newest first. */
export function listSignalRejections(file: string): SignalRejection[] {
  const rows = openDb(file).prepare("SELECT * FROM signal_rejections WHERE dismissed = 0 ORDER BY last_at DESC, rowid DESC").all() as unknown as
    { id: string; routine: string; step_id: string; op: "set" | "clear"; key: string; value: string; source_kind: string; count: number; last_at: string }[];
  return rows.map((r) => ({
    id: r.id, routine: r.routine, op: r.op, key: r.key, sourceKind: r.source_kind, count: r.count, lastAt: r.last_at,
    ...(r.step_id ? { stepId: r.step_id } : {}), ...(r.op === "set" ? { value: r.value } : {}),
  }));
}

/** An owner's edit. `version` = the one they saw (0 = no such signal, or a cleared one). `set` ends a
 * pin; `pin` holds its value against automated writes until `pinExpiresAt` (absent = until unpinned).
 * `shadowAt` = the report the owner chose to adopt, when they were shown one. */
export type OwnerSignalMutation =
  | { action: "set"; key: string; version: number; value: string; note?: string; expiresAt?: string }
  | { action: "pin"; key: string; version: number; value: string; note?: string; pinExpiresAt?: string }
  | { action: "unpin"; key: string; version: number; shadowAt?: string }
  | { action: "clear"; key: string; version: number }
  | { action: "dismissRejection"; id: string };

/** `ok: false` = the signal changed since the owner looked; `current` is how it reads now. */
export type OwnerSignalResult = { ok: true; signal?: SignalEntry } | { ok: false; current?: SignalEntry };

/** Applies an owner's edit if the signal is still as they saw it. Throws on malformed input. */
export function applyOwnerSignalMutation(file: string, m: OwnerSignalMutation, now: Date): OwnerSignalResult {
  if (m.action === "dismissRejection") {
    openDb(file).prepare("UPDATE signal_rejections SET dismissed = 1 WHERE id = ?").run(m.id);
    return { ok: true };
  }
  if (!SIGNAL_KEY_RE.test(m.key)) throw new Error("that isn't a valid signal key");
  if (m.action === "set" || m.action === "pin") {
    if (!SIGNAL_TOKEN_RE.test(m.value)) throw new Error("that isn't a valid signal value");
    if (m.note !== undefined && m.note.length > SIGNAL_NOTE_MAX) throw new Error(`a note can have up to ${SIGNAL_NOTE_MAX} characters`);
    const end = m.action === "set" ? m.expiresAt : m.pinExpiresAt;
    if (end !== undefined && !(Date.parse(end) > now.getTime())) throw new Error("the end time must be a date in the future");
  }
  return transact(file, (db): OwnerSignalResult => {
    prune(db, now); // first: a row `listSignals` no longer shows mustn't refuse a new one
    const cur = read(db, m.key, now);
    const gone = !cur || cur.clearedAt !== undefined;
    const conflict: OwnerSignalResult = { ok: false, ...(cur ? { current: cur } : {}) };
    if (m.version === 0 ? !gone : m.version !== cur?.version) return conflict;
    const at = now.toISOString();
    const saved = (s: Fields): OwnerSignalResult => ({ ok: true, signal: save(db, s) });
    const owner = { key: m.key, setBy: "owner", updatedAt: at };
    if (m.action === "clear") return gone ? { ok: true, ...(cur ? { signal: cur } : {}) } : saved({ ...owner, value: cur.value, clearedAt: at });
    if (m.action === "unpin") {
      if (!cur?.pinned || (m.shadowAt !== undefined && m.shadowAt !== cur.shadow?.at)) return conflict;
      return saved(unpinned(cur, now, at));
    }
    const note = m.note ? { note: m.note } : {};
    if (m.action === "set") return saved({ ...owner, value: m.value, ...note, ...(m.expiresAt !== undefined ? { expiresAt: new Date(m.expiresAt).toISOString() } : {}) });
    return saved({
      ...owner, value: m.value, ...note, pinned: true,
      ...(m.pinExpiresAt !== undefined ? { pinExpiresAt: new Date(m.pinExpiresAt).toISOString() } : {}),
      ...(cur?.pinned && cur.shadow ? { shadow: cur.shadow } : {}), // editing a pin keeps the report behind it
    });
  });
}

interface HeldRow { routine: string; cron: string; tz: string; slot_at: string; blocked_since: string | null }
const fromHeldRow = (r: HeldRow): HeldCronSlot => ({
  routine: r.routine, cron: r.cron, tz: r.tz, slotAt: r.slot_at, ...(r.blocked_since !== null ? { blockedSince: r.blocked_since } : {}),
});

/** Holds `s.slotAt`, replacing an older held slot but keeping when the block began. A slot of the same
 * schedule that was already consumed is never held again. */
export function upsertHeldSlot(file: string, s: Required<HeldCronSlot>): void {
  openDb(file).prepare(
    `INSERT INTO held_cron_slots (routine, cron, tz, slot_at, blocked_since) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (routine) DO UPDATE SET cron = excluded.cron, tz = excluded.tz, slot_at = excluded.slot_at,
       blocked_since = CASE WHEN cron = excluded.cron AND tz = excluded.tz THEN COALESCE(blocked_since, excluded.blocked_since) ELSE excluded.blocked_since END
     WHERE cron <> excluded.cron OR tz <> excluded.tz OR slot_at < excluded.slot_at`,
  ).run(s.routine, s.cron, s.tz, s.slotAt, s.blockedSince);
}

/** The held slot ran, or no longer counts: nothing waits, and the cursor is at `slotAt` or later. */
export function consumeHeldSlot(file: string, routine: string, slotAt: string): void {
  openDb(file).prepare("UPDATE held_cron_slots SET blocked_since = NULL, slot_at = MAX(slot_at, ?) WHERE routine = ?").run(slotAt, routine);
}

/** The owner drops the waiting slot they saw. False = it's no longer the one waiting; nothing changed. */
export function dropHeldSlot(file: string, routine: string, expectedSlotAt: string): boolean {
  return openDb(file).prepare("UPDATE held_cron_slots SET blocked_since = NULL WHERE routine = ? AND slot_at = ? AND blocked_since IS NOT NULL")
    .run(routine, expectedSlotAt).changes > 0;
}

export function getHeldSlot(file: string, routine: string): HeldCronSlot | undefined {
  const r = openDb(file).prepare("SELECT * FROM held_cron_slots WHERE routine = ?").get(routine) as unknown as HeldRow | undefined;
  return r && fromHeldRow(r);
}

/** Consumed cursors (no `blockedSince`) included. */
export function listHeldSlots(file: string): HeldCronSlot[] {
  return (openDb(file).prepare("SELECT * FROM held_cron_slots ORDER BY routine").all() as unknown as HeldRow[]).map(fromHeldRow);
}

export function deleteHeldSlot(file: string, routine: string): void {
  openDb(file).prepare("DELETE FROM held_cron_slots WHERE routine = ?").run(routine);
}

interface GroupRow { group_name: string; paused_at: string | null; paused_until: string | null; resumed_at: string | null; reason: string | null; version: number }
const fromGroupRow = (r: GroupRow): GroupHold => ({
  group: r.group_name, version: r.version,
  ...(r.paused_at !== null ? { pausedAt: r.paused_at } : {}), ...(r.paused_until !== null ? { pausedUntil: r.paused_until } : {}),
  ...(r.resumed_at !== null ? { resumedAt: r.resumed_at } : {}), ...(r.reason !== null ? { reason: r.reason } : {}),
});

/** Every group ever paused, as it reads at `now`: an ended timed pause is already a resume, with no write. */
export function listGroupHolds(file: string, now: Date): GroupHold[] {
  return (openDb(file).prepare("SELECT * FROM group_holds ORDER BY group_key").all() as unknown as GroupRow[]).map((r) => settledHold(fromGroupRow(r), now));
}

/** The owner pauses a group (`until` null = until resumed) or resumes it. `version` = the pause they saw;
 * 0 = it wasn't paused. */
export type GroupHoldMutation =
  | { action: "pause"; group: string; version: number; until: string | null; reason?: string }
  | { action: "resume"; group: string; version: number };
/** `ok: false` = the pause changed since they looked; `current` is how it reads now (absent = not paused). */
export type GroupHoldResult = { ok: true; hold?: GroupHold } | { ok: false; current?: GroupHold };

/** Applies the owner's pause or resume. One that's already so changes nothing and succeeds, so a repeat
 * (a lost answer, two windows) is harmless. Throws on malformed input. */
export function applyGroupHold(file: string, m: GroupHoldMutation, now: Date): GroupHoldResult {
  const problem = groupProblem(m.group);
  if (problem) throw new Error(problem);
  if (m.action === "pause") {
    if (m.until !== null && !(Date.parse(m.until) > now.getTime())) throw new Error("the end time must be a date in the future");
    if (m.reason !== undefined && m.reason.length > SIGNAL_NOTE_MAX) throw new Error(`a reason can have up to ${SIGNAL_NOTE_MAX} characters`);
  }
  const key = groupKey(m.group);
  return transact(file, (db): GroupHoldResult => {
    const row = db.prepare("SELECT * FROM group_holds WHERE group_key = ?").get(key) as unknown as GroupRow | undefined;
    const cur = row && settledHold(fromGroupRow(row), now);
    const paused = cur?.pausedAt !== undefined ? cur : undefined;
    const until = m.action === "pause" && m.until !== null ? new Date(m.until).toISOString() : undefined;
    const reason = m.action === "pause" ? m.reason?.trim() || undefined : undefined;
    const already = m.action === "resume" ? !paused : paused !== undefined && paused.pausedUntil === until && paused.reason === reason;
    if (already) return { ok: true, ...(cur ? { hold: cur } : {}) };
    if (m.version !== (paused?.version ?? 0)) return { ok: false, ...(paused ? { current: paused } : {}) };
    const at = now.toISOString();
    const next: Omit<GroupHold, "version"> = m.action === "pause"
      ? { group: m.group.trim().normalize("NFC"), pausedAt: paused?.pausedAt ?? at, ...(until ? { pausedUntil: until } : {}), ...(reason ? { reason } : {}) }
      : { group: cur!.group, resumedAt: at };
    const { lastInsertRowid } = db.prepare(
      "INSERT OR REPLACE INTO group_holds (group_name, group_key, paused_at, paused_until, resumed_at, paused_by, reason) VALUES (?, ?, ?, ?, ?, 'owner', ?)",
    ).run(next.group, key, next.pausedAt ?? null, next.pausedUntil ?? null, next.resumedAt ?? null, next.reason ?? null);
    return { ok: true, hold: { ...next, version: Number(lastInsertRowid) } };
  });
}

interface HandoffDbRow {
  id: string; source: string; run_id: string; edge_id: string; target: string; action: HandoffEvent["action"]; task: string | null; dedupe_key: string | null; created_by: string | null;
  correlation_id: string; hop_count: number; definition_hash: string; status: HandoffEvent["status"]; reason: string | null;
  hold_expires_at: string | null; created_at: string; settled_at: string | null;
}
const fromHandoffRow = (r: HandoffDbRow): HandoffRow => ({
  id: r.id, source: r.source, runId: r.run_id, edgeId: r.edge_id, target: r.target, action: r.action, correlationId: r.correlation_id,
  hopCount: r.hop_count, definitionHash: r.definition_hash, status: r.status, createdAt: r.created_at,
  ...(r.task !== null ? { task: r.task } : {}), ...(r.dedupe_key !== null ? { dedupeKey: r.dedupe_key } : {}), ...(r.created_by !== null ? { createdBy: r.created_by } : {}),
  ...(r.reason !== null ? { reason: r.reason } : {}),
  ...(r.settled_at !== null ? { settledAt: r.settled_at } : {}), ...(r.hold_expires_at !== null ? { holdExpiresAt: r.hold_expires_at } : {}),
});

/** The handoffs of the last 30 days, newest first; `after` = only those behind the row with that id. */
export function listHandoffs(file: string, page: { after?: string; limit?: number } = {}): HandoffRow[] {
  return (openDb(file).prepare(
    `SELECT * FROM handoff_events WHERE ?1 IS NULL OR (created_at, rowid) < (SELECT created_at, rowid FROM handoff_events WHERE id = ?1)
     ORDER BY created_at DESC, rowid DESC LIMIT ?2`,
  ).all(page.after ?? null, page.limit ?? -1) as unknown as HandoffDbRow[]).map(fromHandoffRow);
}

/** The newest handoffs `routine` made or received. */
export function listHandoffsForSprout(file: string, routine: string, limit = 5): HandoffRow[] {
  return (openDb(file).prepare("SELECT * FROM handoff_events WHERE source = ?1 OR target = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2")
    .all(routine, limit) as unknown as HandoffDbRow[]).map(fromHandoffRow);
}

/** The handoffs still to deliver, oldest first. */
export function dueHandoffs(file: string): HandoffRow[] {
  return (openDb(file).prepare("SELECT * FROM handoff_events WHERE status IN ('pending', 'held') ORDER BY created_at, rowid")
    .all() as unknown as HandoffDbRow[]).map(fromHandoffRow);
}

/** Tells the legs a handoff carries how it ended, once it has. A start that was delivered is still on its
 * way: the run it started opens the legs (`openRunLegs`), or there are none to open (`endHandoffs`). */
function tellLegs(db: DatabaseSync, id: string, now: Date): void {
  const e = db.prepare("SELECT target, action, status, reason FROM handoff_events WHERE id = ?").get(id) as Pick<HandoffDbRow, "target" | "action" | "status" | "reason"> | undefined;
  if (!e) return;
  if (e.status === "refused" || e.status === "failed") endHandoff(db, id, () => now, e.reason === NOTHING_QUEUED_REASON ? undefined : notHanded(e.target, e.reason ?? "it failed"));
  else if ((e.status === "delivered" || e.status === "deduped") && e.action !== "start") endHandoff(db, id, () => now);
}

/** These starts only woke a sprout that takes tasks: no leg comes of them. */
export function endHandoffs(file: string, ids: readonly string[], now: Date): void {
  transact(file, (db) => { for (const id of ids) endHandoff(db, id, () => now); });
}

/** Before each delivery pass: a start or check left in the middle (a crash, a lost lease) may have
 * happened, so it is never repeated. `excludeIds` = those still being delivered. False = `leaseHolder` doesn't hold the lease; nothing changed. */
export function recoverHandoffs(file: string, leaseHolder: string, now: Date, excludeIds: readonly string[] = []): boolean {
  return transact(file, (db) => {
    if (!holdsLease(db, leaseHolder, now)) return false;
    const failed = db.prepare(
      `UPDATE handoff_events SET status = 'failed', settled_at = ?, reason = CASE action
         WHEN 'check' THEN 'interrupted while checking · its next timed check still runs'
         ELSE 'interrupted while starting — not re-run automatically' END
       WHERE status = 'starting' AND id NOT IN (SELECT value FROM json_each(?)) RETURNING id`,
    ).all(now.toISOString(), JSON.stringify(excludeIds)) as { id: string }[];
    for (const { id } of failed) tellLegs(db, id, now);
    return true;
  });
}

/** Reserves a start (and its place under the hourly cap) before the target is touched. "capped" = it was
 * refused; "gone" = it's no longer waiting, or the lease is lost. */
export function claimHandoff(file: string, leaseHolder: string, id: string, now: Date): "claimed" | "capped" | "gone" {
  return transact(file, (db) => {
    if (!holdsLease(db, leaseHolder, now)) return "gone";
    const e = db.prepare("SELECT source, edge_id FROM handoff_events WHERE id = ? AND status IN ('pending', 'held')").get(id) as { source: string; edge_id: string } | undefined;
    if (!e) return "gone";
    if (overHourlyCap(db, id, e.source, e.edge_id, now)) return "capped";
    db.prepare("UPDATE handoff_events SET status = 'starting', reason = NULL, claimed_at = ? WHERE id = ?").run(now.toISOString(), id);
    return "claimed";
  });
}

/** Reserves one check of the lead's target for the lead and every follower still waiting for the same
 * check, so a crash can't replay any of them. Only the lead counts toward its hourly cap. "capped" = the
 * lead was refused, the followers still wait; "gone" as in `claimHandoff`. */
export function claimChecks(
  file: string, leaseHolder: string, leadId: string, followerIds: readonly string[], now: Date,
): { status: "claimed"; ids: string[] } | { status: "capped" | "gone" } {
  return transact(file, (db) => {
    if (!holdsLease(db, leaseHolder, now)) return { status: "gone" };
    const lead = db.prepare("SELECT source, edge_id, target FROM handoff_events WHERE id = ? AND status IN ('pending', 'held') AND action = 'check'")
      .get(leadId) as { source: string; edge_id: string; target: string } | undefined;
    if (!lead) return { status: "gone" };
    if (overHourlyCap(db, leadId, lead.source, lead.edge_id, now)) return { status: "capped" };
    const claim = db.prepare(
      "UPDATE handoff_events SET status = 'starting', reason = NULL, claimed_at = ? WHERE id = ? AND status IN ('pending', 'held') AND action = 'check' AND target = ?",
    );
    claim.run(now.toISOString(), leadId, lead.target);
    // The lead and a repeated id are `starting` by now, so neither is admitted twice.
    return { status: "claimed", ids: [leadId, ...followerIds.filter((id) => claim.run(null, id, lead.target).changes > 0)] };
  });
}

/** The check `claimChecks` reserved happened: the lead is delivered and its followers deduped, together. */
export function settleCheckSuccess(
  file: string, leaseHolder: string, leadId: string, leadReason: string | undefined, followerIds: readonly string[], now: Date,
): void {
  transact(file, (db) => {
    if (!holdsLease(db, leaseHolder, now)) return;
    const settle = db.prepare("UPDATE handoff_events SET status = ?, reason = ?, settled_at = ? WHERE id = ? AND status = 'starting'");
    settle.run("delivered", leadReason ?? null, now.toISOString(), leadId);
    for (const id of followerIds) settle.run("deduped", "another handoff checked it at the same time", now.toISOString(), id);
    for (const id of [leadId, ...followerIds]) tellLegs(db, id, now);
  });
}

/** Refuses handoff `id` when its edge has used up the hour. */
function overHourlyCap(db: DatabaseSync, id: string, source: string, edgeId: string, now: Date): boolean {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM handoff_events WHERE source = ? AND edge_id = ? AND claimed_at > ? AND status IN ('starting', 'delivered', 'failed')")
    .get(source, edgeId, new Date(now.getTime() - 60 * 60_000).toISOString()) as { n: number };
  if (n < HANDOFF_MAX_PER_HOUR) return false;
  db.prepare("UPDATE handoff_events SET status = 'refused', reason = ?, settled_at = ? WHERE id = ?").run(RATE_CAP_REASON, now.toISOString(), id);
  tellLegs(db, id, now);
  return true;
}

/** Queues a `then: queue` handoff's task on its target, with a leg on each work it carries, and settles the handoff, in one transaction.
 * "deduped" = the same author's todo with that key is still pending; it stands for both, on the longer
 * chain. "capped" and "gone" as in `claimHandoff`. */
export function enqueueHandoffTodo(file: string, leaseHolder: string, e: HandoffRow, now: Date, project?: string): "queued" | "deduped" | "capped" | "gone" {
  return transact(file, (db) => {
    if (!holdsLease(db, leaseHolder, now) || e.task === undefined) return "gone";
    if (!db.prepare("SELECT 1 FROM handoff_events WHERE id = ? AND status IN ('pending', 'held')").get(e.id)) return "gone";
    const at = now.toISOString();
    const key = e.dedupeKey ?? null;
    const by = e.createdBy ?? null;
    const settle = (status: "delivered" | "deduped", reason: string | null, todoId: string): void => {
      db.prepare("UPDATE handoff_events SET status = ?, reason = ?, target_todo_id = ?, claimed_at = ?, settled_at = ? WHERE id = ?").run(status, reason, todoId, at, at, e.id);
    };
    const twin = db.prepare("SELECT id FROM todos WHERE routine = ? AND dedupe_key = ? AND COALESCE(created_by, '') = COALESCE(?, '') AND status = 'pending'")
      .get(e.target, key, by) as { id: string } | undefined;
    if (twin) {
      db.prepare("UPDATE todos SET correlation_id = ?1, hops = ?2 WHERE id = ?3 AND hops < ?2").run(e.correlationId, e.hopCount, twin.id);
      handTodoOn(db, e.id, { id: twin.id, routine: e.target, text: e.task }, true, project, () => now);
      settle("deduped", "the same task was already waiting", twin.id);
      return "deduped";
    }
    if (overHourlyCap(db, e.id, e.source, e.edgeId, now)) return "capped";
    const todoId = randomUUID();
    db.prepare(
      `INSERT INTO todos (id, routine, text, status, created_at, ord, created_by, dedupe_key, source, correlation_id, hops)
       SELECT ?1, ?2, ?3, 'pending', ?4, COALESCE(MAX(ord), 0) + 1, ?5, ?6, ?7, ?8, ?9 FROM todos WHERE routine = ?2`,
    ).run(todoId, e.target, e.task, at, by, key, e.source, e.correlationId, e.hopCount);
    handTodoOn(db, e.id, { id: todoId, routine: e.target, text: e.task }, false, project, () => now);
    settle("delivered", null, todoId);
    return "queued";
  });
}

/** Moves unsettled handoffs on, while `leaseHolder` holds the lease. A held one expires 24 h after it was made. */
export function settleHandoffs(
  file: string, leaseHolder: string, ids: readonly string[], status: "held" | "delivered" | "deduped" | "refused" | "failed", reason: string | undefined, now: Date,
): void {
  transact(file, (db) => {
    if (!holdsLease(db, leaseHolder, now)) return;
    for (const id of ids) {
      const e = db.prepare("SELECT created_at FROM handoff_events WHERE id = ? AND status IN ('pending', 'held', 'starting')").get(id) as { created_at: string } | undefined;
      if (!e) continue;
      db.prepare("UPDATE handoff_events SET status = ?, reason = ?, hold_expires_at = COALESCE(?, hold_expires_at), settled_at = ? WHERE id = ?").run(
        status, reason ?? null, status === "held" ? new Date(Date.parse(e.created_at) + HANDOFF_HOLD_MS).toISOString() : null,
        status === "held" ? null : now.toISOString(), id,
      );
      tellLegs(db, id, now);
    }
  });
}

/** Handoffs a cap stopped in the last day, as warnings on the sprout that made them. */
export function handoffProblems(file: string, now: Date): CoordinationProblem[] {
  const rows = openDb(file).prepare(
    "SELECT DISTINCT source, target, reason FROM handoff_events WHERE status = 'refused' AND reason IN (?, ?) AND settled_at > ? ORDER BY source, target, reason",
  ).all(HOP_CAP_REASON, RATE_CAP_REASON, new Date(now.getTime() - 86_400_000).toISOString()) as { source: string; target: string; reason: string }[];
  return rows.map((r) => ({ routine: r.source, severity: "warning", text: `its handoff to ${r.target} was stopped: ${r.reason}` }));
}

/** A sprout was deleted (call in its lane): nothing waits for it or because of it any more. The signals
 * it set stay until they expire. */
export function forgetSproutCoordination(file: string, routine: string, now: Date): void {
  transact(file, (db) => {
    const refused = db.prepare("UPDATE handoff_events SET status = 'refused', reason = ?1 || ' was deleted', settled_at = ?2 WHERE status IN ('pending', 'held') AND (source = ?1 OR target = ?1) RETURNING id")
      .all(routine, now.toISOString()) as { id: string }[];
    for (const { id } of refused) tellLegs(db, id, now);
    db.prepare("DELETE FROM held_cron_slots WHERE routine = ?").run(routine);
    db.prepare("DELETE FROM signal_rejections WHERE routine = ?").run(routine);
  });
}
