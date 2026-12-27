// Node-free: when a sprout ends (`Routine.until`), shared by the store, the scheduler and `@bean/core/standing`.
import type { Routine, RoutineState } from "./routine-store.js";

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `until` as epoch ms (a bare date = the end of that core-local day), or undefined when absent
 * or not a valid date. */
export function untilTime(until: string | undefined): number | undefined {
  if (until === undefined) return undefined;
  const d = DATE_ONLY_RE.exec(until);
  if (d) {
    const [y, m, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
    const start = new Date(y, m - 1, day);
    // Rejects 2026-02-30 (rolls over into March).
    if (start.getFullYear() !== y || start.getMonth() !== m - 1 || start.getDate() !== day) return undefined;
    return new Date(y, m - 1, day + 1).getTime();
  }
  // A date-time: its calendar date must exist (Date.parse rolls 2026-02-30 into March).
  const dt = /^(\d{4})-(\d{2})-(\d{2})T/.exec(until);
  if (!dt) return undefined;
  const [y, m, day] = [Number(dt[1]), Number(dt[2]), Number(dt[3])];
  const probe = new Date(Date.UTC(y, m - 1, day));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== day) return undefined;
  const t = Date.parse(until);
  return Number.isFinite(t) ? t : undefined;
}

/** `until` as the owner would say it — "Dec 20, 2026" (a bare date is that day, not its end). */
export function untilLabel(until: string | undefined): string {
  const d = until === undefined ? null : DATE_ONLY_RE.exec(until);
  const t = d ? new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3])).getTime() : untilTime(until);
  return t === undefined ? String(until) : new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** How long an ended (paused, past `until`) sprout stays among live ones before it's archived.
 * The done message's "I'll file this away in a week" says this length. */
export const ARCHIVE_GRACE_DAYS = 7;
const GRACE_MS = ARCHIVE_GRACE_DAYS * 24 * 60 * 60_000;

/** Ended and past the grace: off every run/check/todo path and out of every catalog. Derived, not
 * stored — a later `until` (restore) makes it live again. */
export function isArchived(r: Pick<Routine, "enabled" | "until">, now: Date): boolean {
  const end = untilTime(r.until);
  return !r.enabled && end !== undefined && end + GRACE_MS < now.getTime();
}

/** Whether a sprout will be archived at a future `at`, on or off today: the scheduler switches it off when its
 * `until` passes. The boundary itself counts, since a run due then only starts moments later. */
export function archivedBy(r: Pick<Routine, "until">, at: Date): boolean {
  const end = untilTime(r.until);
  return end !== undefined && end + GRACE_MS <= at.getTime();
}

/** Past its `until` (on = expired, off = ended): nothing new is admitted, claimed or handed off. */
export function hasEnded(r: Pick<Routine, "until">, now: Date): boolean {
  const end = untilTime(r.until);
  return end !== undefined && end <= now.getTime();
}

/** Still on but past its `until`: the scheduler's expiry ends it. */
export function isExpired(r: Pick<Routine, "enabled" | "until">, now: Date): boolean {
  const end = untilTime(r.until);
  return r.enabled && end !== undefined && end < now.getTime();
}

/** Why an ended sprout ended: found = a done run whose finish time is the current `until` (the done
 * ending stamps exactly that), so a sibling run recorded later, or a restore that later expired,
 * doesn't change the answer; else its `until` passed. Undefined = it hasn't ended (on, or paused
 * before its `until`). */
export function endReason(r: Pick<Routine, "enabled" | "until">, state: RoutineState | undefined, now: Date): "found" | "expired" | undefined {
  const end = untilTime(r.until);
  if (r.enabled || end === undefined || end > now.getTime()) return undefined;
  return state?.history.some((h) => h.done && h.finishedAt === r.until) ? "found" : "expired";
}

const dayLabel = (t: number): string => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** An ended sprout as the Sprouts panel lists it (#983), in core time so a remote shell sorts and
 * words it the same: archived → "Found Nov 28" / "Nothing by Dec 20"; still in the grace →
 * "Paused — found Nov 28 · archives Dec 5". Undefined = it hasn't ended. */
export function endedView(r: Pick<Routine, "enabled" | "until">, state: RoutineState | undefined, now: Date): { archived: boolean; text: string } | undefined {
  const reason = endReason(r, state, now);
  const end = untilTime(r.until);
  if (!reason || end === undefined) return undefined;
  // A bare date is that day, not its end (untilTime's midnight after).
  const d = DATE_ONLY_RE.exec(r.until!);
  const on = dayLabel(d ? new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3])).getTime() : end);
  const how = reason === "found" ? `found ${on}` : `nothing by ${on}`;
  if (isArchived(r, now)) return { archived: true, text: how[0]!.toUpperCase() + how.slice(1) };
  return { archived: false, text: `Paused — ${how} · archives ${dayLabel(end + GRACE_MS)}` };
}
