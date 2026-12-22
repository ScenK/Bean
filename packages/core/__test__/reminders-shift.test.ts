process.env.TZ = "America/Toronto";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { pauseReminderTool } from "../src/chatops/reminder-tools.js";
import {
  claimDueReminders, isReminderPaused, loadReminders, saveReminders, shiftReminder,
  type Reminder, type ReminderRepeat, type ReminderShift,
} from "../src/reminders.js";

// Host-local wall-clock times (TZ fixed above; no DST change on any date used here).
const local = (d: number, h = 0, mi = 0, mo = 7): Date => new Date(2026, mo - 1, d, h, mi);
const iso = (...a: Parameters<typeof local>): string => local(...a).toISOString();
const daily: ReminderRepeat = { time: "08:30", days: "daily" };
const weekdays: ReminderRepeat = { time: "08:30", days: [1, 2, 3, 4, 5] };
const monday: ReminderRepeat = { time: "08:30", days: [1] };

const NOW = local(2, 12); // Thursday Jul 2 2026, noon
const fileWith = async (...reminders: Reminder[]): Promise<string> => {
  const file = join(await mkdtemp(join(tmpdir(), "bean-shift-")), "reminders.json");
  await saveReminders(file, reminders);
  return file;
};
const series = (repeat: ReminderRepeat, at: string, over: Partial<Reminder> = {}): Reminder => ({ id: "s", text: "stand-up", at, repeat, ...over });
const only = async (file: string): Promise<Reminder> => (await loadReminders(file))[0]!;

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

test("skip moves a daily, weekday and monthly series one occurrence on", async () => {
  for (const [repeat, at, next] of [
    [daily, iso(3, 8, 30), iso(4, 8, 30)],
    [weekdays, iso(3, 8, 30), iso(6, 8, 30)], // Friday → Monday
    [{ time: "09:00", days: { monthDay: 31 } }, iso(31, 9), iso(31, 9, 0, 8)],
  ] as const) {
    for (const shift of [{ kind: "skip", at }, { kind: "skip", date: at.slice(0, 10) }] as const) {
      const file = await fileWith(series(repeat as ReminderRepeat, at));
      expect(await shiftReminder(file, "s", shift, NOW)).toEqual({ outcome: "skipped", text: "stand-up", at: next, skipped: at });
      expect(await only(file)).toEqual(series(repeat as ReminderRepeat, next));
    }
  }
});

test("pause picks the first occurrence on or after the day, and an earlier day moves a pause back", async () => {
  const file = await fileWith(series(monday, iso(6, 8, 30)));
  const pause = (until: string) => shiftReminder(file, "s", { kind: "pause", until }, NOW);
  expect(await pause("2026-07-20")).toMatchObject({ outcome: "paused", at: iso(20, 8, 30) }); // on a matching day
  expect(await pause("2026-07-21")).toMatchObject({ outcome: "paused", at: iso(27, 8, 30) }); // after one
  expect(await pause("2026-07-12")).toMatchObject({ outcome: "paused", at: iso(13, 8, 30) }); // before one, and earlier than the current pause
  expect(await pause("2026-07-13")).toMatchObject({ outcome: "unchanged", at: iso(13, 8, 30) });
  expect((await only(file)).at).toBe(iso(13, 8, 30));

  const midnight = await fileWith(series({ time: "00:00", days: "daily" }, iso(3)));
  expect(await shiftReminder(midnight, "s", { kind: "pause", until: "2026-07-08" }, NOW)).toMatchObject({ at: iso(8) });
  // A day already begun never puts `at` in the past.
  expect(await shiftReminder(midnight, "s", { kind: "pause", until: "2026-07-01" }, NOW)).toMatchObject({ outcome: "paused", at: iso(3) });
});

test("isReminderPaused is derived from a later `at`, on a valid pending series only", () => {
  expect(isReminderPaused(series(daily, iso(3, 8, 30)), NOW)).toBe(false);
  expect(isReminderPaused(series(daily, iso(4, 8, 30)), NOW)).toBe(true);
  expect(isReminderPaused(series(daily, iso(2, 8, 30)), NOW)).toBe(false); // due
  expect(isReminderPaused(series(daily, iso(4, 8, 30), { firedAt: iso(2) }), NOW)).toBe(false);
  expect(isReminderPaused({ id: "o", text: "x", at: iso(9) }, NOW)).toBe(false);
  expect(isReminderPaused(series({ time: "25:00", days: "daily" }, iso(9)), NOW)).toBe(false);
});

test("every refusal names its reason and leaves the entry unchanged", async () => {
  const at = iso(3, 8, 30);
  const skip: ReminderShift = { kind: "skip", at };
  const kinds: ReminderShift[] = [skip, { kind: "pause", until: "2026-07-20" }, { kind: "resume" }];
  const cases: Array<[string, Reminder, ReminderShift[], string?]> = [
    ["due", series(daily, iso(2, 12)), kinds],
    ["moved", series(daily, at), [{ kind: "skip", at: iso(2, 8, 30) }, { kind: "skip", date: "2026-07-04" }, { kind: "resume", at: iso(4, 8, 30) }]],
    ["ends", series({ ...daily, until: "2026-07-03" }, at), [skip, { kind: "pause", until: "2026-07-04" }]],
    ["unchanged", series(daily, at), [{ kind: "resume" }, { kind: "pause", until: "2026-07-03" }]],
    ["missing", series(daily, at, { target: { transport: "discord", userId: "mia" } }), kinds],
    ["missing", series(daily, at, { firedAt: iso(2) }), kinds],
    ["missing", series(daily, at), kinds, "nope"],
    ["one-off", { id: "s", text: "tea", at }, kinds],
  ];
  for (const [outcome, entry, shifts, id = "s"] of cases) {
    for (const shift of shifts) {
      const file = await fileWith(entry);
      expect((await shiftReminder(file, id, shift, NOW)).outcome, `${outcome} ${JSON.stringify(shift)}`).toBe(outcome);
      expect(await loadReminders(file)).toEqual([entry]);
    }
  }
});

test("a skipped day stays silent and the series fires on the following one", async () => {
  const file = await fileWith(series(daily, iso(3, 8, 30)));
  await shiftReminder(file, "s", { kind: "skip", date: "2026-07-03" }, NOW);
  expect(await claimDueReminders(file, local(3, 23))).toEqual([]);
  expect((await claimDueReminders(file, local(4, 8, 30))).map((r) => r.at)).toEqual([iso(4, 8, 30)]);
});

test("skip 8:30, resume at 10:00: nothing fires and the next time is in the future", async () => {
  const file = await fileWith(series(daily, iso(3, 8, 30)));
  await shiftReminder(file, "s", { kind: "skip", at: iso(3, 8, 30) }, local(3, 8));
  await shiftReminder(file, "s", { kind: "pause", until: "2026-07-10" }, local(3, 9));
  expect(await shiftReminder(file, "s", { kind: "resume" }, local(3, 10))).toMatchObject({ outcome: "resumed", at: iso(4, 8, 30) });
  expect(await claimDueReminders(file, local(3, 10))).toEqual([]);
  expect((await only(file)).at).toBe(iso(4, 8, 30));
});

test("pause_reminder takes exactly one valid action; anything else, or a stopped turn, writes nothing", async () => {
  const entry = series(daily, iso(3, 8, 30));
  const file = await fileWith(entry);
  const lines: string[] = [];
  const tool = pauseReminderTool(file, (l) => lines.push(l));
  for (const args of [
    {}, { resume: false }, { skipDate: "2026-07-03", resume: true }, { skipDate: "2026-07-03", resumeOn: "2026-07-10" },
    { resumeOn: "2026-07-10", resume: true }, { skipDate: 3 }, { until: "2026-07-10" }, { resume: true, until: "2026-07-10" },
  ]) expect(await tool.run({ id: "s", ...args })).toMatch(/exactly one of skipDate, resumeOn or resume: true; nothing changed$/);
  expect(await tool.run({ resume: true })).toMatch(/needs \{ id \}/);
  for (const [day, why] of [["2026-07-02", "after today"], ["2026-07-01", "after today"], ["2026-02-30", "YYYY-MM-DD"], ["2027-07-03", "at most a year out"]] as const) {
    expect(await tool.run({ id: "s", resumeOn: day })).toMatch(new RegExp(`^error: the resume day .*${why}; nothing changed$`));
  }
  expect(await tool.run({ id: "s", skipDate: "2026-07-03" }, { signal: AbortSignal.abort() })).toBe("error: turn stopped");
  // "Skip tomorrow's" when the next one is another day.
  expect(await tool.run({ id: "s", skipDate: "2026-07-04" })).toBe("nothing changed: the next time is Fri, Jul 3, 8:30 AM, and only the next one can be skipped: stand-up");
  expect(await tool.run({ id: "nope", resume: true })).toMatch(/^nothing changed: no such pending reminder/);
  expect(await loadReminders(file)).toEqual([entry]);
  expect(lines).toEqual([]);

  await saveReminders(file, [series({ ...daily, until: "2026-07-03" }, iso(3, 8, 30))]);
  expect(await tool.run({ id: "s", skipDate: "2026-07-03" })).toMatch(/^nothing changed: .*end date.*still Fri, Jul 3, 8:30 AM.*stop the whole series/);
  expect(lines).toEqual([]);
});

test("a stop, or the reminder coming due, while waiting for the file lock changes nothing", async () => {
  const entry = series(daily, iso(3, 8, 30));
  const file = await fileWith(entry);
  const tool = pauseReminderTool(file, () => { throw new Error("no line expected"); });
  const skip = { id: "s", skipDate: "2026-07-03" };

  await writeFile(`${file}.lock`, "");
  const stop = new AbortController();
  const stopped = tool.run(skip, { signal: stop.signal });
  stop.abort();
  await rm(`${file}.lock`);
  await expect(stopped).rejects.toThrow();
  expect(await loadReminders(file)).toEqual([entry]);

  await writeFile(`${file}.lock`, "");
  const late = tool.run(skip);
  vi.setSystemTime(local(3, 8, 30));
  await rm(`${file}.lock`);
  expect(await late).toMatch(/^nothing changed: it was due Fri, Jul 3, 8:30 AM/);
  expect(await loadReminders(file)).toEqual([entry]);
});
