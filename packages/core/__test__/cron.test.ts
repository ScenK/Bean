// packages/core/__test__/cron.test.ts
import { describe, expect, it } from "vitest";
import { isValidCron, nextRun, parseCron } from "../src/cron.js";

// Local-time constructor: (2026, 6, 10) = Jul 10 2026, a Friday.
const d = (y: number, mo: number, day: number, h = 0, mi = 0) => new Date(y, mo, day, h, mi);

describe("parseCron", () => {
  it("parses the 5 fields with *, lists, ranges, steps", () => {
    const spec = parseCron("30 6 * * 1-5");
    expect(spec.minutes.has(30)).toBe(true);
    expect(spec.minutes.size).toBe(1);
    expect(spec.hours.has(6)).toBe(true);
    expect(spec.weekdays.has(1)).toBe(true);
    expect(spec.weekdays.has(5)).toBe(true);
    expect(spec.weekdays.has(0)).toBe(false);
    expect(parseCron("*/15 9-18 * * *").minutes.size).toBe(4);
    expect(parseCron("0 8,12,17 * * *").hours.size).toBe(3);
  });
  it("rejects malformed expressions", () => {
    for (const bad of ["", "30 6 * *", "61 * * * *", "* 25 * * *", "* * * * 8", "a b c d e", "30 6 * * 1-5 extra"]) {
      expect(() => parseCron(bad), bad).toThrow();
    }
  });
});

describe("isValidCron", () => {
  it("mirrors parseCron without throwing", () => {
    expect(isValidCron("30 6 * * 1-5")).toBe(true);
    expect(isValidCron("nope")).toBe(false);
  });
});

describe("nextRun", () => {
  it("finds the next weekday 6:30 from a Friday morning", () => {
    // Fri Jul 10 2026 07:00 → next weekday 6:30 is Mon Jul 13 06:30.
    expect(nextRun("30 6 * * 1-5", d(2026, 6, 10, 7, 0))).toEqual(d(2026, 6, 13, 6, 30));
  });
  it("fires later the same day when still ahead", () => {
    expect(nextRun("30 6 * * 1-5", d(2026, 6, 10, 6, 0))).toEqual(d(2026, 6, 10, 6, 30));
  });
  it("is strictly after `from` (exact-match minute rolls to the next occurrence)", () => {
    expect(nextRun("30 6 * * *", d(2026, 6, 10, 6, 30))).toEqual(d(2026, 6, 11, 6, 30));
  });
  it("handles hourly-in-window schedules", () => {
    expect(nextRun("0 9-18 * * *", d(2026, 6, 10, 18, 30))).toEqual(d(2026, 6, 11, 9, 0));
  });
  it("handles day-of-month and month fields", () => {
    expect(nextRun("0 8 1 * *", d(2026, 6, 10))).toEqual(d(2026, 7, 1, 8, 0));
    expect(nextRun("0 8 * 12 *", d(2026, 6, 10))).toEqual(d(2026, 11, 1, 8, 0));
  });
});

describe("nextRun in a given time zone", () => {
  const utc = (iso: string) => new Date(iso);
  it("computes the fire time in that zone, whatever the local one", () => {
    // 09:00 Tokyo (UTC+9) = 00:00 UTC; from 2026-07-10 01:00 UTC the next is the 11th.
    expect(nextRun("0 9 * * *", utc("2026-07-10T01:00:00Z"), "Asia/Tokyo")).toEqual(utc("2026-07-11T00:00:00Z"));
    // Weekdays 06:30 New York (EDT, UTC-4): Fri 2026-07-10 11:00 UTC is past it → Mon 10:30 UTC.
    expect(nextRun("30 6 * * 1-5", utc("2026-07-10T11:00:00Z"), "America/New_York")).toEqual(utc("2026-07-13T10:30:00Z"));
    // Day-of-week is the zone's: 23:30 UTC Sunday is already Monday 08:30 in Tokyo.
    expect(nextRun("0 9 * * 1", utc("2026-07-12T23:30:00Z"), "Asia/Tokyo")).toEqual(utc("2026-07-13T00:00:00Z"));
    // Quarter-hour offsets (Nepal, UTC+5:45).
    expect(nextRun("0 9 * * *", utc("2026-07-10T00:00:00Z"), "Asia/Kathmandu")).toEqual(utc("2026-07-10T03:15:00Z"));
  });
  it("follows DST transitions", () => {
    // US spring-forward 2026-03-08: 09:00 is EST (UTC-5) on the 7th and EDT (UTC-4) on the 8th.
    expect(nextRun("0 9 * * *", utc("2026-03-07T15:00:00Z"), "America/New_York")).toEqual(utc("2026-03-08T13:00:00Z"));
    // 02:30 doesn't exist on the spring-forward day — the next one is the 9th.
    expect(nextRun("30 2 * * *", utc("2026-03-08T05:00:00Z"), "America/New_York")).toEqual(utc("2026-03-09T06:30:00Z"));
    // Fall-back 2026-11-01: 09:00 EDT on Oct 31, EST on Nov 1.
    expect(nextRun("0 9 * * *", utc("2026-10-31T14:00:00Z"), "America/New_York")).toEqual(utc("2026-11-01T14:00:00Z"));
    // 01:30 happens twice on the fall-back day: the first (EDT) is the one picked.
    expect(nextRun("30 1 * * *", utc("2026-11-01T04:00:00Z"), "America/New_York")).toEqual(utc("2026-11-01T05:30:00Z"));
  });
  it("skips the repeated fall-back hour once seen, as the core's local scan does", () => {
    // From 01:45 EDT, 01:30 comes round again in EST — the scheduler doesn't fire it, so neither does this.
    expect(nextRun("30 1 * * *", utc("2026-11-01T05:45:00Z"), "America/New_York")).toEqual(utc("2026-11-02T06:30:00Z"));
    // …and from inside the repeat (01:15 EST, after the 01:30 EDT run) it still isn't due again.
    expect(nextRun("30 1 * * *", utc("2026-11-01T06:15:00Z"), "America/New_York")).toEqual(utc("2026-11-02T06:30:00Z"));
    // Past the repeat, nothing is skipped.
    expect(nextRun("0 2 * * *", utc("2026-11-01T06:15:00Z"), "America/New_York")).toEqual(utc("2026-11-01T07:00:00Z"));
  });
  it("matches the local scan when the zone is the process's own", () => {
    const saved = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      for (const expr of ["30 1 * * *", "0 2 * * *", "30 2 * * *", "*/20 0-3 * * *", "0 9 * * 1-5"]) {
        for (const iso of ["2026-03-08T05:45:00Z", "2026-03-08T06:59:00Z", "2026-11-01T04:30:00Z", "2026-11-01T05:45:00Z", "2026-07-10T12:00:00Z"]) {
          expect(nextRun(expr, utc(iso), "America/New_York"), `${expr} from ${iso}`).toEqual(nextRun(expr, utc(iso)));
        }
      }
    } finally {
      if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    }
  });
  it("throws on an unknown zone", () => {
    expect(() => nextRun("0 9 * * *", new Date(), "Not/AZone")).toThrow();
  });
});
