// packages/core/src/cron.ts
/** Minimal 5-field cron (minute hour day-of-month month day-of-week), local time (or a given zone).
 * Supports `*`, lists (`1,5`), ranges (`1-5`), and steps (`*` with `/N`, or `a-b/N`).
 * No names, no seconds, no `L/W/#`. Day-of-month and day-of-week combine with OR only
 * when both are restricted (standard cron semantics). */
export interface CronSpec {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;      // 1-31
  months: Set<number>;    // 1-12
  weekdays: Set<number>;  // 0-6, 0 = Sunday
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

const FIELDS: { min: number; max: number }[] = [
  { min: 0, max: 59 }, { min: 0, max: 23 }, { min: 1, max: 31 }, { min: 1, max: 12 }, { min: 0, max: 7 },
];

function parseField(raw: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const [rangeRaw, stepRaw] = part.split("/") as [string, string?];
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad cron step: ${part}`);
    let lo: number;
    let hi: number;
    if (rangeRaw === "*") {
      lo = min; hi = max;
    } else if (rangeRaw.includes("-")) {
      const [a, b] = rangeRaw.split("-").map(Number);
      if (a === undefined || b === undefined || !Number.isInteger(a) || !Number.isInteger(b)) {
        throw new Error(`bad cron range: ${part}`);
      }
      lo = a; hi = b;
    } else {
      const n = Number(rangeRaw);
      if (!Number.isInteger(n)) throw new Error(`bad cron value: ${part}`);
      lo = n; hi = n;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`cron value out of range: ${part}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  if (out.size === 0) throw new Error(`empty cron field: ${raw}`);
  return out;
}

export function parseCron(expr: string): CronSpec {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron needs 5 fields, got ${parts.length}: "${expr}"`);
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]!.min, FIELDS[i]!.max));
  const weekdays = new Set([...sets[4]!].map((v) => (v === 7 ? 0 : v))); // 7 = Sunday alias
  return {
    minutes: sets[0]!, hours: sets[1]!, days: sets[2]!, months: sets[3]!, weekdays,
    dayRestricted: parts[2] !== "*",
    weekdayRestricted: parts[4] !== "*",
  };
}

export function isValidCron(expr: string): boolean {
  try { parseCron(expr); return true; } catch { return false; }
}

interface WallClock { minute: number; hour: number; date: number; month: number; weekday: number }

function matches(spec: CronSpec, t: WallClock): boolean {
  if (!spec.minutes.has(t.minute) || !spec.hours.has(t.hour) || !spec.months.has(t.month)) return false;
  const dayOk = spec.days.has(t.date);
  const weekdayOk = spec.weekdays.has(t.weekday);
  // Standard cron: both restricted → OR; otherwise both must match (an unrestricted field always does).
  if (spec.dayRestricted && spec.weekdayRestricted) return dayOk || weekdayOk;
  return dayOk && weekdayOk;
}

const localClock = (t: Date): WallClock =>
  ({ minute: t.getMinutes(), hour: t.getHours(), date: t.getDate(), month: t.getMonth() + 1, weekday: t.getDay() });

/** `ms`'s wall-clock offset from UTC in `fmt`'s zone (ms, minute-rounded). */
function zoneOffset(fmt: Intl.DateTimeFormat, ms: number): number {
  const p: Record<string, number> = {};
  for (const { type, value } of fmt.formatToParts(ms)) if (type !== "literal") p[type] = Number(value);
  const wall = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour! % 24, p.minute!);
  return wall - (ms - (ms % 60_000));
}

/** First matching minute strictly after `from`, in local time — or in `timeZone` (an IANA name)
 * when given, e.g. a remote core's zone. Scans minute-by-minute — bounded at 366 days, plenty for
 * any 5-field expression with a match. */
export function nextRun(expr: string, from: Date, timeZone?: string): Date {
  const spec = parseCron(expr);
  const limit = 366 * 24 * 60;
  if (timeZone === undefined) {
    const t = new Date(from.getTime());
    t.setSeconds(0, 0);
    for (let i = 0; i < limit; i++) {
      t.setMinutes(t.getMinutes() + 1);
      if (matches(spec, localClock(t))) return new Date(t.getTime());
    }
  } else {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    });
    const start = from.getTime() - (from.getTime() % 60_000);
    // The wall clock only moves forward, as the local scan's does: a fall-back's repeated hour is
    // skipped once seen — so the scan starts an hour back (the longest repeat), and from inside a
    // repeat the hour's first pass already counts as seen. Matches only count after `from`.
    let ms = start - 3_600_000;
    let offset = zoneOffset(fmt, ms);
    let latestWall = ms + offset;
    for (let i = 0; i < limit + 60; i++) {
      ms += 60_000;
      // Zone offsets only change on a quarter-hour boundary, so re-read the zone just there.
      if (ms % 900_000 === 0) offset = zoneOffset(fmt, ms);
      const wall = ms + offset;
      if (wall <= latestWall) continue;
      latestWall = wall;
      if (ms <= start) continue;
      const w = new Date(wall);
      const clock = { minute: w.getUTCMinutes(), hour: w.getUTCHours(), date: w.getUTCDate(), month: w.getUTCMonth() + 1, weekday: w.getUTCDay() };
      if (matches(spec, clock)) return new Date(ms);
    }
  }
  throw new Error(`cron never matches within a year: "${expr}"`);
}
