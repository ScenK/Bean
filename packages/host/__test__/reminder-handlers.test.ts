import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeRepeat, updateReminders } from "@bean/core";
import { buildReminderHandlers } from "../src/handlers.js";

// Home's Reminders chip (#1364): only the owner's pending untargeted reminders are listed or cancelled.
let dir: string;
let file: string;
const series = { time: "08:30", days: [1, 2, 3, 4, 5] };
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bean-home-reminders-"));
  file = join(dir, "reminders.json");
  await updateReminders(file, (all) => {
    all.push({ id: "late", text: "call the plumber", at: "2026-12-18T20:00:00Z" });
    all.push({ id: "meds", text: "take meds", at: "2026-12-14T13:30:00Z", repeat: series });
    all.push({ id: "fired", text: "old", at: "2026-12-01T09:00:00Z", firedAt: "2026-12-01T09:00:01Z" });
    all.push({ id: "member", text: "member's", at: "2026-12-12T09:00:00Z", setBy: "u2", target: { transport: "discord", userId: "u2" } });
  });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

test("list: pending untargeted only, soonest first, a schedule on a series", async () => {
  const h = buildReminderHandlers({ remindersFile: file });
  expect(await h.list()).toEqual([
    { id: "meds", text: "take meds", at: "2026-12-14T13:30:00Z", schedule: describeRepeat(series) },
    { id: "late", text: "call the plumber", at: "2026-12-18T20:00:00Z" },
  ]);
});

test("cancel: removes a one-off, stops a whole series, never touches a member's", async () => {
  const h = buildReminderHandlers({ remindersFile: file });
  const before = await readFile(file, "utf8");
  expect(await h.cancel("member")).toBe(false);
  expect(await h.cancel("fired")).toBe(false);
  expect(await h.cancel("nope")).toBe(false);
  expect(await readFile(file, "utf8")).toBe(before);
  expect(await h.cancel("meds")).toBe(true);
  expect(await h.cancel("late")).toBe(true);
  expect(await h.list()).toEqual([]);
  expect(JSON.parse(await readFile(file, "utf8")).map((r: { id: string }) => r.id)).toEqual(["fired", "member"]);
  expect(() => h.cancel(42)).toThrow(/malformed/);
});
