// packages/core/src/watch-window.ts
// Node-free (exported as `@bean/core/watch-window`) so the scheduler, the Routines panel, and
// the History tab all read the same window math.

/** Local-time window a watch's scheduled polls run in. `from` inclusive, `to` exclusive;
 * absent `to` = until midnight; `from > to` crosses midnight. Manual checks ignore it. */
export interface WatchWindow { from: string; to?: string }

export const DEFAULT_WATCH_MINUTES = 15;
export const watchEveryMinutes = (w: { everyMinutes?: number }): number => w.everyMinutes ?? DEFAULT_WATCH_MINUTES;

export const WATCH_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const minutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export function describeWatchWindowError(v: unknown): string | null {
  if (typeof v !== "object" || v === null) return "watch window must be an object";
  const w = v as Record<string, unknown>;
  if (typeof w.from !== "string" || !WATCH_TIME.test(w.from)) return "watch window needs a start time (HH:MM)";
  if (w.to !== undefined && (typeof w.to !== "string" || !WATCH_TIME.test(w.to))) return "watch window end must be HH:MM";
  if (w.to === w.from) return "watch window start and end can't be the same time";
  return null;
}

const zoneFmt = new Map<string, Intl.DateTimeFormat>();
/** Minutes past midnight of `at` in `timeZone` (an IANA name, e.g. a remote core's). */
function zoneMinutes(at: Date, timeZone: string): number {
  let f = zoneFmt.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", hour: "numeric", minute: "numeric" });
    zoneFmt.set(timeZone, f);
  }
  const p: Record<string, number> = {};
  for (const { type, value } of f.formatToParts(at)) if (type !== "literal") p[type] = Number(value);
  return (p.hour! % 24) * 60 + p.minute!;
}

/** True when `at` (local time, or `timeZone`'s) falls in the window; no window = always. */
export function inWatchWindow(w: WatchWindow | undefined, at: Date, timeZone?: string): boolean {
  if (!w) return true;
  const t = timeZone === undefined ? at.getHours() * 60 + at.getMinutes() : zoneMinutes(at, timeZone);
  const from = minutes(w.from);
  const to = w.to === undefined ? 1440 : minutes(w.to);
  return from < to ? t >= from && t < to : t >= from || t < to;
}

/** `at` itself when inside the window, else the window's next opening after `at`. */
export function nextWindowStart(w: WatchWindow | undefined, at: Date, timeZone?: string): Date {
  if (inWatchWindow(w, at, timeZone)) return at;
  // Walk forward a minute at a time with the same test the scheduler uses, so DST jumps and
  // repeated hours can't make this disagree with when polling actually resumes.
  // Floor in absolute time: a local setSeconds can rewind across a fall-back hour.
  const d = new Date(at.getTime() - (at.getTime() % 60_000));
  for (let i = 0; i < 2 * 1440; i++) {
    d.setTime(d.getTime() + 60_000);
    if (inWatchWindow(w, d, timeZone)) return d;
  }
  return d;
}

/** Window length in minutes (open end runs to midnight; wraps across it). */
export function watchWindowMinutes(w: WatchWindow): number {
  const from = minutes(w.from);
  return w.to === undefined ? 1440 - from : (minutes(w.to) - from + 1440) % 1440;
}

/** "20:00–06:00", or "from 20:00" for an open end. */
export const watchWindowText = (w: WatchWindow): string => (w.to === undefined ? `from ${w.from}` : `${w.from}–${w.to}`);
