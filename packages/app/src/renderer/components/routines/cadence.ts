import type { Routine } from "@bean/core";
import { parseCron } from "@bean/core/cron";

// The cadence sentence model, shared by the Recipe tab and the rail (moved from RoutinesPanel).
const DOW_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const pad2 = (n: number): string => String(n).padStart(2, "0");
// --- cadence sentence model -------------------------------------------------
// The cadence reads as "Run every <day> at <time> in local time". Those two chips
// are dropdowns backed by a 5-field cron; anything richer than a single time on a
// known day-set (ranges, day-of-month, months, stepped minutes) falls back to a
// raw cron field — see toSentence()/cadenceCustom.

export type DaySel = "everyday" | "weekday" | "weekend" | "0" | "1" | "2" | "3" | "4" | "5" | "6";

export const DAY_OPTIONS: { value: DaySel; label: string }[] = [
  { value: "everyday", label: "day" },
  { value: "weekday", label: "weekday" },
  { value: "weekend", label: "weekend" },
  { value: "1", label: "Monday" },
  { value: "2", label: "Tuesday" },
  { value: "3", label: "Wednesday" },
  { value: "4", label: "Thursday" },
  { value: "5", label: "Friday" },
  { value: "6", label: "Saturday" },
  { value: "0", label: "Sunday" },
];

export const timeLabel = (h: number, m: number): string =>
  `${((h + 11) % 12) + 1}:${pad2(m)} ${h < 12 ? "AM" : "PM"}`;

export const TIME_OPTIONS: { value: string; label: string }[] = [];
for (let h = 0; h < 24; h++) {
  for (const m of [0, 30]) TIME_OPTIONS.push({ value: `${h}:${m}`, label: timeLabel(h, m) });
}

const dowField = (day: DaySel): string =>
  day === "everyday" ? "*" : day === "weekday" ? "1-5" : day === "weekend" ? "0,6" : day;

export const buildCron = (day: DaySel, hour: number, minute: number): string =>
  `${minute} ${hour} * * ${dowField(day)}`;

export interface Sentence { day: DaySel; hour: number; minute: number }

// Map a cron string to the (day, time) sentence model, or null when it's richer than
// the two chips can express — the caller then shows the raw cron field instead.
export function toSentence(cron: string): Sentence | null {
  let spec;
  try { spec = parseCron(cron); } catch { return null; }
  if (spec.dayRestricted || spec.months.size !== 12) return null;
  if (spec.hours.size !== 1 || spec.minutes.size !== 1) return null;
  const hour = [...spec.hours][0]!;
  const minute = [...spec.minutes][0]!;
  if (!spec.weekdayRestricted) return { day: "everyday", hour, minute };
  const wd = [...spec.weekdays].sort((a, b) => a - b);
  const key = wd.join(",");
  const day: DaySel | null =
    key === "1,2,3,4,5" ? "weekday" : key === "0,6" ? "weekend"
      : wd.length === 1 ? (String(wd[0]) as DaySel) : null;
  return day ? { day, hour, minute } : null;
}

// Short cadence caption for the list rows, e.g. "Weekdays 6:30" — raw cron otherwise.
export function humanCadence(cron: string): string {
  const s = toSentence(cron);
  if (!s) return cron;
  const dw = s.day === "everyday" ? "Daily" : s.day === "weekday" ? "Weekdays"
    : s.day === "weekend" ? "Weekends" : DOW_SHORT[Number(s.day)]!;
  return `${dw} ${s.hour}:${pad2(s.minute)}`;
}

/** When a sprout without a watch starts by itself: its schedule, or which sprouts start it. */
export const cadenceText = (r: Routine, sources: readonly string[] = []): string =>
  r.triggered ? `After ${sources.length > 0 ? sources.join(", ") : "another sprout"}` : humanCadence(r.cron ?? "");
