import { nextRun } from "@bean/core/cron";

// Schedules (cron, watch windows) run on the core's clock. On a remote core in another zone the
// shell's own clock would show the wrong times, so every schedule display goes through here.

export const UNKNOWN_TZ = "core time zone unknown — showing this computer's time";

export interface ScheduleZone {
  /** The IANA zone to compute in; undefined = this computer's (a local core, or an unknown one). */
  timeZone: string | undefined;
  /** What the times read as: "local time", "devbox time (Asia/Tokyo)". */
  label: string;
  /** A remote core whose handshake has no `tz` (an older core). */
  unknown: boolean;
  /** The core's zone isn't this computer's: times also show their local equivalent. */
  differs: boolean;
}

export const shellTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The zone schedule times are shown in, from the handshake (`useCapabilities()`). */
export function scheduleZone(caps: { host: string | undefined; tz: string | undefined }, localTz = shellTimeZone()): ScheduleZone {
  if (caps.host === undefined) return { timeZone: undefined, label: "local time", unknown: false, differs: false };
  if (caps.tz === undefined) return { timeZone: undefined, label: "this computer's time", unknown: true, differs: false };
  return { timeZone: caps.tz, label: `${caps.host} time (${caps.tz})`, unknown: false, differs: caps.tz !== localTz };
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
const fmt = (timeZone: string | undefined): Intl.DateTimeFormat => {
  const key = timeZone ?? "";
  let f = fmtCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", weekday: "short" });
    fmtCache.set(key, f);
  }
  return f;
};

/** `at`'s wall clock in `timeZone` (this computer's when undefined). */
export function wallClock(at: Date, timeZone?: string): { hhmm: string; day: number; weekday: string; minutes: number } {
  const p: Record<string, string> = {};
  for (const { type, value } of fmt(timeZone).formatToParts(at)) p[type] = value;
  const hour = Number(p.hour) % 24;
  return {
    hhmm: `${String(hour).padStart(2, "0")}:${p.minute}`,
    day: Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / 86_400_000,
    weekday: p.weekday ?? "",
    minutes: hour * 60 + Number(p.minute),
  };
}

/** "today 09:00", "tomorrow 09:00", "Mon 09:00" — the day counted in that zone. */
export function whenLabel(next: Date, now: Date, timeZone?: string): string {
  const n = wallClock(next, timeZone);
  const days = n.day - wallClock(now, timeZone).day;
  if (days === 0) return `today ${n.hhmm}`;
  if (days === 1) return `tomorrow ${n.hhmm}`;
  return `${n.weekday} ${n.hhmm}`;
}

/** `whenLabel`, with the date from six days out ("Dec 28, Mon 09:00"): a weekday alone is ambiguous from a week out. */
export function datedLabel(at: Date, now: Date, timeZone?: string): string {
  const date = at.getTime() - now.getTime() >= 6 * 86_400_000 ? `${at.toLocaleDateString("en-US", { timeZone, month: "short", day: "numeric" })}, ` : "";
  return `${date}${whenLabel(at, now, timeZone)}`;
}

/** What follows a core-clock time: " devbox time (Asia/Tokyo)", the unknown-zone notice, or nothing (a local core). */
export const zoneTail = (zone: ScheduleZone | undefined): string =>
  zone?.unknown ? ` (${UNKNOWN_TZ})` : zone?.timeZone ? ` ${zone.label}` : "";

/** " (20:00 here)" when the core's zone isn't this computer's. */
export const hereSuffix = (at: Date, zone: ScheduleZone): string => (zone.differs ? ` (${wallClock(at).hhmm} here)` : "");

function humanizeDelta(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h < 24) return m ? `${h}h ${m}m` : `${h}h`;
  const d = Math.floor(h / 24), rh = h % 24;
  return rh ? `${d}d ${rh}h` : `${d}d`;
}

/** The Sprouts editor's line: "Next run in 3h · today 09:00 devbox time (Asia/Tokyo) (20:00 here)". */
export function nextRunView(cron: string, now: Date, zone: ScheduleZone): { ok: boolean; text: string } {
  try {
    const next = nextRun(cron, now, zone.timeZone);
    return { ok: true, text: `Next run in ${humanizeDelta(next.getTime() - now.getTime())} · ${whenLabel(next, now, zone.timeZone)}${zoneTail(zone)}${hereSuffix(next, zone)}` };
  } catch {
    return { ok: false, text: "invalid cron — won't be scheduled" };
  }
}

/** The History tab's "next run 09:00 devbox time (Asia/Tokyo) (20:00 here)". Throws on a bad cron. */
export function nextRunShort(cron: string, now: Date, zone: ScheduleZone): string {
  const next = nextRun(cron, now, zone.timeZone);
  return `next run ${wallClock(next, zone.timeZone).hhmm}${zoneTail(zone)}${hereSuffix(next, zone)}`;
}

const ymd = (utcDay: number): string => new Date(utcDay * 86_400_000).toISOString().slice(0, 10);

/** The days a pause may resume on (#1566), as `<input type="date">` bounds in the core's calendar:
 * tomorrow up to the same date a year out — the host's `resumeOnProblem` rule. */
export function pauseDayRange(now: Date, timeZone?: string): { min: string; max: string } {
  const day = wallClock(now, timeZone).day;
  const today = new Date(day * 86_400_000);
  // Feb 29 rolls to Mar 1, like the host's `new Date(y + 1, m, d)`.
  return { min: ymd(day + 1), max: ymd(Date.UTC(today.getUTCFullYear() + 1, today.getUTCMonth(), today.getUTCDate()) / 86_400_000) };
}

/** A paused row's line (#1566): "Paused until Mon, Dec 22", or for a skip "Skipping tomorrow 08:00". */
export function pausedText(pausedUntil: string, now: Date, zone: ScheduleZone): string {
  const t = Date.parse(pausedUntil);
  // The scheduler stores a skip as its slot + 1 ms (slots are whole minutes; a dated pause is a midnight).
  if (t % 60_000 === 1) {
    const slot = new Date(t - 1);
    return `Skipping ${whenLabel(slot, now, zone.timeZone)}${zoneTail(zone)}${hereSuffix(slot, zone)}`;
  }
  const day = new Date(t).toLocaleDateString("en-US", { timeZone: zone.timeZone, weekday: "short", month: "short", day: "numeric" });
  return `Paused until ${day}${zoneTail(zone)}`;
}

/** A pending one-time run's line (#1761): "Also runs once today 22:00"; `also` = the sprout runs by itself too. */
export function runOnceText(at: string, also: boolean, now: Date, zone: ScheduleZone): string {
  const t = new Date(at);
  return `${also ? "Also runs" : "Runs"} once ${datedLabel(t, now, zone.timeZone)}${zoneTail(zone)}${hereSuffix(t, zone)}`;
}
