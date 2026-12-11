const DAY_NAMES = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

/** "7:00 AM" — 12-hour clock for a schedule line. */
export const clock = (hour: number, minute: number): string =>
  `${hour % 12 === 0 ? 12 : hour % 12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;

/** "Every day" / "Weekdays" / "Weekends", else the days listed ("Mondays, Wednesdays", or with
 * `short` "Mon, Wed"). `weekdays` = 0–6, Sunday first. */
export function weekdaysLabel(weekdays: readonly number[], short = false): string {
  const wd = [...new Set(weekdays)].sort((a, b) => a - b);
  const key = wd.join(",");
  return key === "0,1,2,3,4,5,6" ? "Every day"
    : key === "1,2,3,4,5" ? "Weekdays"
      : key === "0,6" ? "Weekends"
        : wd.map((d) => short ? DAY_NAMES[d]?.slice(0, 3) : DAY_NAMES[d]).join(", ");
}
