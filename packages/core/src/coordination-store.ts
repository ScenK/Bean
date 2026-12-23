import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { SIGNAL_KEY_RE, SIGNAL_TOKEN_RE, type HeldCronSlot, type SignalEntry, type SignalRejection } from "./coordination-types.js";
import { openDb } from "./db.js";
import { SIGNAL_NOTE_MAX, type RunSignals, type SignalMutation } from "./signal-writes.js";
import { signalValue } from "./standing.js";

/** How long an expired or cleared signal stays listed. */
export const SIGNAL_RETENTION_MS = 7 * 86_400_000;
/** Open rejections kept per sprout: a command reporting ever-new values mustn't grow the table forever. */
const REJECTIONS_KEPT = 50;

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
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn(db);
    db.exec("COMMIT");
    return out;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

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
    return {
      key, version, value: shadow.value, setBy: shadow.by, updatedAt: shadow.at,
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

/** Every signal at `now`, expired and cleared ones (up to a week old) included, by key. */
export function listSignals(file: string, opts: { now?: Date } = {}): SignalEntry[] {
  const now = opts.now ?? new Date();
  return (openDb(file).prepare("SELECT * FROM coordination_signals ORDER BY key").all() as unknown as Row[])
    .map((r) => settled(fromRow(r), now)).filter((s) => !stale(s, now));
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
  /** `handoffs`: written in this same transaction once #1667 brings the outbox. */
  outcome: RunSignals & { routine: string; runId?: string; handoffs: readonly never[] },
  now: Date,
): boolean {
  return transact(file, (db) => {
    if (!db.prepare("SELECT 1 FROM leases WHERE name = 'scheduler' AND holder = ? AND expires > ?").get(leaseHolder, now.getTime())) return false;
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
