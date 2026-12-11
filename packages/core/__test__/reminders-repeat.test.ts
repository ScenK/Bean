process.env.TZ = "America/Toronto";

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  cancelReminder, claimDueReminders, describeRepeat, isValidRepeat, loadReminders, nextOccurrence, saveReminders, snoozeReminder,
  type Reminder, type ReminderRepeat,
} from "../src/reminders.js";

// Host-local wall-clock times (TZ fixed above; no DST change on any date used here).
const local = (y: number, mo: number, d: number, h = 0, mi = 0): Date => new Date(y, mo - 1, d, h, mi);
const iso = (...a: Parameters<typeof local>): string => local(...a).toISOString();

const fileWith = async (reminders: Reminder[]): Promise<string> => {
  const file = join(await mkdtemp(join(tmpdir(), "bean-rem-")), "reminders.json");
  await saveReminders(file, reminders);
  return file;
};
const series = (repeat: ReminderRepeat, at: string, over: Partial<Reminder> = {}): Reminder =>
  ({ id: "s", text: "stand-up", at, repeat, setBy: "u1", ...over });
const byId = async (file: string, id: string): Promise<Reminder | undefined> => (await loadReminders(file)).find((r) => r.id === id);

test("TZ is fixed for this file", () => {
  expect(local(2026, 7, 3, 8, 30).toISOString()).toBe("2026-07-03T12:30:00.000Z");
});

test("a daily series fires one ping per occurrence and moves on to the next", async () => {
  const file = await fileWith([series({ time: "08:30", days: "daily" }, iso(2026, 7, 3, 8, 30))]);
  const [ping] = await claimDueReminders(file, local(2026, 7, 3, 8, 31));
  expect(ping).toMatchObject({ text: "stand-up", setBy: "u1", at: iso(2026, 7, 3, 8, 30), firedAt: iso(2026, 7, 3, 8, 31) });
  expect(ping?.id).not.toBe("s");
  expect(ping?.repeat).toBeUndefined();
  expect((await byId(file, "s"))?.at).toBe(iso(2026, 7, 4, 8, 30));
  expect(await claimDueReminders(file, local(2026, 7, 3, 23, 0))).toEqual([]);
  const [next] = await claimDueReminders(file, local(2026, 7, 4, 8, 30));
  expect(next?.at).toBe(iso(2026, 7, 4, 8, 30));
  expect(next?.id).not.toBe(ping?.id);
  expect(await loadReminders(file)).toHaveLength(3); // the series + two pings
});

test("a weekday series skips the weekend", async () => {
  const file = await fileWith([series({ time: "09:00", days: [1, 2, 3, 4, 5] }, iso(2026, 7, 3, 9, 0))]); // a Friday
  expect(await claimDueReminders(file, local(2026, 7, 3, 9, 0))).toHaveLength(1);
  expect((await byId(file, "s"))?.at).toBe(iso(2026, 7, 6, 9, 0)); // Monday
});

test("a monthly series on day 31 uses the last day of shorter months", async () => {
  const repeat: ReminderRepeat = { time: "09:00", days: { monthDay: 31 } };
  const file = await fileWith([series(repeat, iso(2026, 1, 31, 9, 0))]);
  const seen: string[] = [];
  for (const now of [local(2026, 1, 31, 9, 0), local(2026, 2, 28, 9, 0), local(2026, 3, 31, 9, 0)]) {
    const [ping] = await claimDueReminders(file, now);
    seen.push(ping?.at ?? "none");
  }
  expect(seen).toEqual([iso(2026, 1, 31, 9, 0), iso(2026, 2, 28, 9, 0), iso(2026, 3, 31, 9, 0)]);
  expect((await byId(file, "s"))?.at).toBe(iso(2026, 4, 30, 9, 0));
  expect(nextOccurrence(repeat, local(2028, 1, 31, 9, 0))).toEqual(local(2028, 2, 29, 9, 0)); // leap year
  expect(nextOccurrence({ time: "09:00", days: { monthDay: 15 } }, local(2026, 1, 15, 9, 0))).toEqual(local(2026, 2, 15, 9, 0));
});

test("after sleep, a series sends exactly one ping, for the latest missed occurrence", async () => {
  const file = await fileWith([series({ time: "08:30", days: "daily" }, iso(2026, 7, 1, 8, 30))]);
  const pings = await claimDueReminders(file, local(2026, 7, 5, 12, 0));
  expect(pings.map((p) => p.at)).toEqual([iso(2026, 7, 5, 8, 30)]);
  expect((await byId(file, "s"))?.at).toBe(iso(2026, 7, 6, 8, 30));
});

test("a series with until ends after its last occurrence and never fires past it", async () => {
  const repeat: ReminderRepeat = { time: "08:30", days: "daily", until: "2026-07-04" };
  const file = await fileWith([series(repeat, iso(2026, 7, 4, 8, 30))]);
  expect(await claimDueReminders(file, local(2026, 7, 4, 9, 0))).toHaveLength(1);
  expect(await byId(file, "s")).toBeUndefined();

  const slept = await fileWith([series(repeat, iso(2026, 7, 3, 8, 30))]);
  expect((await claimDueReminders(slept, local(2026, 7, 10, 9, 0))).map((p) => p.at)).toEqual([iso(2026, 7, 4, 8, 30)]);
  expect(await byId(slept, "s")).toBeUndefined();

  const stale = await fileWith([series(repeat, iso(2026, 7, 5, 8, 30))]);
  expect(await claimDueReminders(stale, local(2026, 7, 5, 9, 0))).toEqual([]);
  expect(await loadReminders(stale)).toEqual([]);
  expect(nextOccurrence(repeat, local(2026, 7, 4, 8, 30))).toBeUndefined();
});

test("snoozing a ping leaves the series' next time alone; cancelling the series stops it", async () => {
  const file = await fileWith([series({ time: "08:30", days: "daily" }, iso(2026, 7, 3, 8, 30))]);
  const [ping] = await claimDueReminders(file, local(2026, 7, 3, 8, 30));
  const snoozed = await snoozeReminder(file, ping!.id, undefined, { ids: [], owner: true }, local(2026, 7, 3, 8, 35));
  expect(snoozed.outcome).toBe("snoozed");
  expect((await byId(file, "s"))?.at).toBe(iso(2026, 7, 4, 8, 30));

  expect((await cancelReminder(file, "s")).outcome).toBe("cancelled");
  const later = await claimDueReminders(file, local(2026, 7, 5, 9, 0));
  expect(later.map((p) => p.text)).toEqual(["stand-up"]); // only the snoozed ping comes back
  expect(later[0]?.repeat).toBeUndefined();
  expect(await claimDueReminders(file, local(2026, 7, 6, 9, 0))).toEqual([]);
});

test("a malformed series is reported once and doesn't stop the other due reminders", async () => {
  const bad = { ...series({ time: "25:00", days: "daily" }, iso(2026, 7, 3, 8, 0)), id: "bad" };
  const notDue = { ...series({ time: "08:00", days: [] }, iso(2026, 7, 9, 8, 0)), id: "bad2" };
  const badUntil = { ...series({ time: "08:00", days: "daily", until: "2026-13-01" }, iso(2026, 7, 9, 8, 0)), id: "bad3" };
  const file = await fileWith([bad, { id: "one", text: "tea", at: iso(2026, 7, 3, 8, 0) }, notDue, badUntil]);
  const failed: string[] = [];
  const onFail = (r: Reminder): void => { failed.push(r.id); };
  expect((await claimDueReminders(file, local(2026, 7, 3, 9, 0), onFail)).map((p) => p.id)).toEqual(["one"]);
  expect(failed).toEqual(["bad", "bad2", "bad3"]);
  expect(await claimDueReminders(file, local(2026, 7, 4, 9, 0), onFail)).toEqual([]);
  expect(failed).toEqual(["bad", "bad2", "bad3"]);
});

test("fired entries older than 7 days are pruned; newer fired, pending and snoozed ones stay", async () => {
  const now = local(2026, 7, 10, 12, 0);
  const file = await fileWith([
    { id: "old", text: "a", at: iso(2026, 7, 1), firedAt: iso(2026, 7, 3, 11, 59) },
    { id: "recent", text: "b", at: iso(2026, 7, 4), firedAt: iso(2026, 7, 4) },
    { id: "pending", text: "c", at: iso(2026, 8, 1) },
    { id: "snooze-me", text: "d", at: iso(2026, 7, 1), firedAt: iso(2026, 7, 1) },
  ]);
  const snoozed = await snoozeReminder(file, "snooze-me", 30 * 24 * 60 * 60_000, { ids: [], owner: true }, local(2026, 7, 1));
  await claimDueReminders(file, now);
  expect((await loadReminders(file)).map((r) => r.id).sort()).toEqual(["pending", "recent", snoozed.outcome === "snoozed" ? snoozed.id : "?"].sort());
});

test("isValidRepeat checks the shape", () => {
  expect(isValidRepeat({ time: "08:30", days: "daily" })).toBe(true);
  expect(isValidRepeat({ time: "23:59", days: [0, 6], until: "2028-02-29" })).toBe(true);
  expect(isValidRepeat({ time: "07:00", days: { monthDay: 31 } })).toBe(true);
  for (const bad of [
    null, "daily", { time: "8:30", days: "daily" }, { time: "*:30", days: "daily" }, { time: "24:00", days: "daily" },
    { time: "08:30", days: [] }, { time: "08:30", days: [7] }, { time: "08:30", days: [1.5] }, { time: "08:30", days: "weekly" },
    { time: "08:30", days: { monthDay: 0 } }, { time: "08:30", days: { monthDay: 32 } },
    { time: "08:30", days: "daily", until: "2026-02-30" }, { time: "08:30", days: "daily", until: "2026-13-01" },
    { time: "08:30", days: "daily", until: "soon" },
  ]) expect(isValidRepeat(bad)).toBe(false);
});

test("describeRepeat reads a series in plain English", () => {
  const tz = "America/Toronto";
  expect(describeRepeat({ time: "08:30", days: [1, 2, 3, 4, 5] }, tz)).toBe("Weekdays at 8:30 AM (America/Toronto)");
  expect(describeRepeat({ time: "19:00", days: "daily" }, "UTC")).toBe("Every day at 7:00 PM (UTC)");
  expect(describeRepeat({ time: "19:00", days: [0, 1, 2, 3, 4, 5, 6] }, "UTC")).toBe("Every day at 7:00 PM (UTC)");
  expect(describeRepeat({ time: "10:00", days: [6, 0] }, "UTC")).toBe("Weekends at 10:00 AM (UTC)");
  expect(describeRepeat({ time: "09:00", days: [3, 1] }, "UTC")).toBe("Mon, Wed at 9:00 AM (UTC)");
  expect(describeRepeat({ time: "09:00", days: { monthDay: 31 } }, "UTC"))
    .toBe("Day 31 of each month (last day in shorter months) at 9:00 AM (UTC)");
  expect(describeRepeat({ time: "09:00", days: { monthDay: 15 } }, "UTC")).toBe("Day 15 of each month at 9:00 AM (UTC)");
  expect(describeRepeat({ time: "00:05", days: "daily", until: "2026-12-20" }, "UTC")).toBe("Every day at 12:05 AM (UTC) until Dec 20");
});
