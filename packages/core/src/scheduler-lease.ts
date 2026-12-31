// packages/core/src/scheduler-lease.ts
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "./db.js";
import { pidAlive } from "./signal-writes.js";

/** Who holds (or last held) the lease: `label` is human-readable, for notices. */
export interface LeaseHolder { holder: string; label: string; expires: number }

export const SCHEDULER_LEASE_TTL_MS = 90_000;
export const SCHEDULER_LEASE_HEARTBEAT_MS = 30_000;
/** The desktop app's `label`. */
export const DESKTOP_LEASE_LABEL = "desktop app";
/** A `bean-core` installed directly on its machine. Every other one is a plain "bean-core". */
export const INSTALLED_CORE_LEASE_LABEL = "installed bean-core";
/** Labels whose dead holder is taken over before expiry, by a process with the same one. */
const TAKEOVER_LABELS: readonly string[] = [DESKTOP_LEASE_LABEL, INSTALLED_CORE_LEASE_LABEL];

/** Atomic claim/renew of the `scheduler` lease — one statement, so two processes can't both win.
 * Succeeds when the row is free, expired (holder crashed or gone), or already ours (renewal).
 * Returns undefined on success, else the current holder. */
export function claimSchedulerLease(file: string, holder: string, label: string, nowMs: number, ttlMs: number): LeaseHolder | undefined {
  const db = openDb(file);
  // One write transaction around the claim and the read-back: otherwise the holder can release
  // between them and an empty SELECT would read as "acquired" without owning the row.
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT INTO leases (name, holder, label, expires) VALUES ('scheduler', ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, label = excluded.label, expires = excluded.expires
       WHERE leases.expires < ? OR leases.holder = ?`,
    ).run(holder, label, nowMs + ttlMs, nowMs, holder);
    const row = db.prepare("SELECT holder, label, expires FROM leases WHERE name = 'scheduler'").get() as LeaseHolder | undefined;
    db.exec("COMMIT");
    if (!row) throw new Error("scheduler lease row missing after claim");
    return row.holder === holder ? undefined : { holder: row.holder, label: row.label, expires: Number(row.expires) };
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

/** Drops the lease only if `holder` still has it. */
export function releaseSchedulerLease(file: string, holder: string): void {
  openDb(file).prepare("DELETE FROM leases WHERE name = 'scheduler' AND holder = ?").run(holder);
}

/** Whether the lease row is still `holder`'s. Past its expiry too: until another process claims the row nobody else
 * writes, and a Mac waking from sleep renews its own lapsed one. */
export const ownsSchedulerLease = (file: string, holder: string): boolean =>
  openDb(file).prepare("SELECT 1 FROM leases WHERE name = 'scheduler' AND holder = ?").get(holder) !== undefined;

/** Runs `write` (synchronous, no transaction of its own) in one write transaction with that check, so no other
 * process can take the lease in between. `held: false` = the lease isn't `holder`'s and nothing ran. */
export function withSchedulerLease<T>(file: string, holder: string, write: () => T): { held: true; value: T } | { held: false } {
  const db = openDb(file);
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = ownsSchedulerLease(file, holder) ? { held: true as const, value: write() } : { held: false as const };
    db.exec("COMMIT");
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

const leaseLabel = (label: string, pid: number | string, host: string): string => `${label} (pid ${pid} on ${host})`;

/** `heldBy` is the label of a process like ours (`own`) on this machine that is gone. Never a plain `bean-core`'s: a
 * container has its own pids, so a pid missing here proves nothing about it. */
function isDeadPeer(own: string, heldBy: string): boolean {
  if (!TAKEOVER_LABELS.includes(own)) return false;
  const pid = /\(pid ([1-9]\d*) on /.exec(heldBy)?.[1];
  return pid !== undefined && heldBy === leaseLabel(own, pid, hostname()) && !pidAlive(Number(pid));
}

/** Who holds the lease now, for a process that doesn't want it: read-only, and no database is made. Undefined = nobody, or
 * a desktop app or installed `bean-core` of this machine that is gone (any other's crash shows once it expires). */
export function schedulerLeaseHolder(file: string, nowMs = Date.now()): LeaseHolder | undefined {
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'leases'").get()) return undefined;
    const row = db.prepare("SELECT holder, label, expires FROM leases WHERE name = 'scheduler' AND expires >= ?").get(nowMs) as LeaseHolder | undefined;
    return row && !TAKEOVER_LABELS.some((own) => isDeadPeer(own, row.label)) ? { holder: row.holder, label: row.label, expires: Number(row.expires) } : undefined;
  } finally {
    db.close();
  }
}

export interface HoldSchedulerLeaseOpts {
  file: string;
  /** Who this process is, e.g. "desktop app" — shown to the process that's refused. pid + host are appended. */
  label: string;
  /** Fired once, when this process first holds the lease (synchronously inside the call when it's free). */
  onAcquired: () => void;
  /** Fired once, on the first failed claim. Keeps retrying every heartbeat (standby) until stop(). */
  onBlocked: (by: LeaseHolder) => void;
  /** A renewal found someone else holding it (we stalled past the TTL and were taken over), or
   * renewals kept failing until our last good expiry passed (`by` undefined). Terminal. */
  onLost: (by: LeaseHolder | undefined) => void;
  ttlMs?: number;
  heartbeatMs?: number;
  now?: () => number;
}

/** Takes the scheduler lease and heartbeats it. A refused process stands by and takes over once
 * the holder's heartbeat expires (crash) or it releases (clean quit) — at once when both are
 * desktop apps (#1839) or both installed `bean-core`s (#1913) on this machine and the holder is gone. A sleeping Mac's own expired
 * lease is just renewed on wake, unless another process took it meanwhile (→ onLost). */
export function holdSchedulerLease(opts: HoldSchedulerLeaseOpts): { stop: () => void; held: () => boolean; holderId: () => string } {
  const ttl = opts.ttlMs ?? SCHEDULER_LEASE_TTL_MS;
  const now = opts.now ?? Date.now;
  const holder = randomUUID();
  const label = leaseLabel(opts.label, process.pid, hostname());
  let state: "waiting" | "held" | "done" = "waiting";
  let blocked = false;
  // Expiry of our last successful claim: past it, another process may hold the row.
  let heldUntil = 0;
  const lose = (by: LeaseHolder | undefined): void => {
    state = "done";
    clearInterval(timer);
    opts.onLost(by);
  };
  const beat = (): void => {
    let by: LeaseHolder | undefined;
    const t = now();
    try {
      by = claimSchedulerLease(opts.file, holder, label, t, ttl);
      if (by && state === "waiting" && isDeadPeer(opts.label, by.label)) {
        // Drops only that dead holder's row, so of two processes here the claim still picks one.
        releaseSchedulerLease(opts.file, by.holder);
        by = claimSchedulerLease(opts.file, holder, label, t, ttl);
      }
    } catch (err) {
      // A busy/locked db: try again next beat — but fail closed once our last good expiry passes.
      console.error("bean: scheduler lease heartbeat failed", err);
      if (state === "held" && now() >= heldUntil) lose(undefined);
      return;
    }
    if (!by) heldUntil = t + ttl;
    if (state === "waiting") {
      if (!by) { state = "held"; opts.onAcquired(); }
      else if (!blocked) { blocked = true; opts.onBlocked(by); }
    } else if (state === "held" && by) {
      lose(by);
    }
  };
  const timer = setInterval(beat, opts.heartbeatMs ?? SCHEDULER_LEASE_HEARTBEAT_MS);
  timer.unref?.();
  const stop = (): void => {
    clearInterval(timer);
    if (state === "held") {
      // Best-effort: an unreleased lease just expires after the TTL.
      try { releaseSchedulerLease(opts.file, holder); } catch (err) { console.error("bean: scheduler lease release failed", err); }
    }
    state = "done";
  };
  beat();
  // Fails closed between beats too: a stalled renewal stops scheduling at the old expiry.
  return {
    stop, held: () => state === "held" && now() < heldUntil,
    /** Our id in `leases.holder`, for a transaction that must check the lease itself. */
    holderId: () => holder,
  };
}
