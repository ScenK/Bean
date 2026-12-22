process.env.TZ = "America/Toronto";

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReminders, updateReminders, type Persona } from "@bean/core";
import { buildActionTools, cancelReminderTool, setReminderTool } from "../src/action-tools.js";
import { buildChatHandler, type ChatHandlerDeps } from "../src/chat.js";

// Friday Dec 11 2026, noon in Toronto.
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 11, 11, 12, 0)); });
afterEach(() => { vi.useRealTimers(); });

let dir = "";
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "bean-repeat-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const file = (): string => join(dir, "reminders.json");

const handlerFor = (calls: Array<{ name: string; args: unknown }>, results: string[]): ReturnType<typeof buildChatHandler> => {
  let n = 0;
  const deps: ChatHandlerDeps = {
    loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse: async ({ messages }) => {
      n += 1;
      if (n === 1) return { content: "", toolCalls: calls.map((c, i) => ({ id: String(i), ...c })) };
      for (const m of messages) if (m.role === "tool" && typeof m.content === "string") results.push(m.content);
      return { content: "done", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/ps", skillsDir: "/b/s", projectsFile: "/b/p.json", personaFile: "/b/pe.json", projectPersonaFile: "/b/ppe.json",
    loadMemories: async () => [], appendMemories: async () => {}, deleteMemories: async () => [], dbFile: "/b/memory.json",
    actions: buildActionTools({ remindersFile: file(), dbFile: "/b/memory.json", systemControls: () => false }),
    remindersFile: file(),
    isHome: (mountId) => mountId === "home",
  };
  return buildChatHandler(deps);
};

test("a typed 'every weekday at 8:30' saves a series; the reply names schedule, zone and next date; tracked line has the schedule", async () => {
  const results: string[] = [];
  const tracked: string[] = [];
  const handler = handlerFor([{ name: "set_reminder", args: { text: "water the seedlings", repeat: { time: "08:30", days: [1, 2, 3, 4, 5] } } }], results);
  await handler({ history: [], message: "every weekday at 8:30 remind me to water the seedlings", source: "typed", incognito: true }, undefined, "m1", undefined, undefined, undefined, tracked);
  const [saved] = await loadReminders(file());
  expect(saved).toMatchObject({ text: "water the seedlings", at: new Date(2026, 11, 14, 8, 30).toISOString(), repeat: { time: "08:30", days: [1, 2, 3, 4, 5] } });
  expect(results).toEqual([`repeating reminder saved: Weekdays at 8:30 AM (America/Toronto), next Mon, Dec 14 (id ${saved!.id})`]);
  expect(tracked).toEqual(["[repeating reminder set, Weekdays at 8:30 AM (America/Toronto): water the seedlings]"]);
});

test("'every day for 10 days' keeps until and the confirmation shows the end date", async () => {
  const out = await setReminderTool(file(), true).run({ text: "stretch", repeat: { time: "09:00", days: "daily", until: "2026-12-21" } });
  expect(out).toMatch(/^repeating reminder saved: Every day at 9:00 AM \(America\/Toronto\) until Dec 21, next Sat, Dec 12 \(id /);
  expect((await loadReminders(file()))[0]?.repeat).toEqual({ time: "09:00", days: "daily", until: "2026-12-21" });
});

test("repeat on a non-typed turn is refused and saves nothing — not even a one-off", async () => {
  for (const source of ["loopback", "skill", undefined] as const) {
    const results: string[] = [];
    const tracked: string[] = [];
    const handler = handlerFor([{ name: "set_reminder", args: { text: "x", at: "2026-12-12T09:00:00-05:00", repeat: { time: "09:00", days: "daily" } } }], results);
    await handler({ history: [], message: "remind me daily", ...(source ? { source } : {}), incognito: true }, undefined, "m1", undefined, undefined, undefined, tracked);
    expect(results[0]).toMatch(/^error: a repeating reminder can only be set/);
    expect(tracked).toEqual([]);
  }
  // The shared list (routine chat steps' source) refuses it too.
  const shared = buildActionTools({ remindersFile: file(), dbFile: "/b/m", systemControls: () => false }).find((t) => t.spec.name === "set_reminder")!;
  expect(await shared.run({ text: "x", repeat: { time: "09:00", days: "daily" } })).toMatch(/^error: a repeating reminder/);
  expect(await loadReminders(file())).toEqual([]);
});

test("unsupported schedules are refused with the supported shapes, and nothing is saved", async () => {
  const tool = setReminderTool(file(), true);
  for (const repeat of [
    { time: ["09:00", "17:00"], days: "daily" }, // several times a day
    { time: "09:00", days: "daily", every: 2 }, // an interval
    { time: "09:00", days: { everyHours: 3 } },
    { time: "25:00", days: "daily" },
    { time: "09:00", days: [7] },
    { time: "09:00", days: "daily", until: "next week" },
  ]) expect(await tool.run({ text: "x", repeat })).toMatch(/^error: unsupported repeat, nothing was saved — supported: one fixed time a day/);
  expect(await tool.run({ text: "x", repeat: { time: "09:00", days: "daily", until: "2026-12-01" } })).toMatch(/^error: the end date is before the first time/);
  expect(await loadReminders(file())).toEqual([]);
});

test("list_reminders shows a series' schedule and next time, hides fired pings; cancel on its id stops it", async () => {
  await updateReminders(file(), (all) => {
    all.push({ id: "s", text: "stand-up", at: new Date(2026, 11, 14, 8, 30).toISOString(), repeat: { time: "08:30", days: [1, 2, 3, 4, 5] } });
    all.push({ id: "p", text: "stand-up", at: new Date(2026, 11, 11, 8, 30).toISOString(), firedAt: new Date(2026, 11, 11, 8, 30).toISOString() });
  });
  const list = buildActionTools({ remindersFile: file(), dbFile: "/b/m", systemControls: () => false }).find((t) => t.spec.name === "list_reminders")!;
  const shown = JSON.parse(await list.run({})) as Array<Record<string, unknown>>;
  expect(shown).toEqual([expect.objectContaining({ id: "s", at: new Date(2026, 11, 14, 8, 30).toISOString(), schedule: "Weekdays at 8:30 AM (America/Toronto)" })]);
  expect(await cancelReminderTool(file()).run({ id: "s" })).toBe("reminder cancelled: stand-up");
  expect((await loadReminders(file())).map((r) => r.id)).toEqual(["p"]);
});

test("one-off set_reminder is unchanged", async () => {
  const tool = setReminderTool(file(), true);
  expect(await tool.run({ text: "call mom", at: "2026-12-12T09:00:00-05:00" })).toBe("reminder saved for 2026-12-12T09:00:00-05:00");
  expect(await tool.run({ text: "bad", at: "never" })).toMatch(/^error: set_reminder needs \{ text, at \}/);
  const [r] = await loadReminders(file());
  expect(r).toEqual({ id: expect.any(String), text: "call mom", at: "2026-12-12T09:00:00-05:00" });
});

test("pause_reminder (#1630): a typed turn skips, pauses and resumes, tracking one line each and none on a refusal", async () => {
  await updateReminders(file(), (all) => { all.push({ id: "s", text: "stand-up", at: new Date(2026, 11, 12, 8, 30).toISOString(), repeat: { time: "08:30", days: "daily" } }); });
  const results: string[] = [];
  const tracked: string[] = [];
  for (const args of [{ skipDate: "2026-12-12" }, { skipDate: "2026-12-12" }, { resumeOn: "2026-12-14" }, { resume: true }, { resume: true }]) {
    await handlerFor([{ name: "pause_reminder", args: { id: "s", ...args } }], results)(
      { history: [], message: "change it", source: "typed", incognito: true }, undefined, "home", undefined, undefined, undefined, tracked);
  }
  expect(results).toEqual([
    "skipped Sat, Dec 12, 8:30 AM; next time is Sun, Dec 13, 8:30 AM: stand-up",
    "nothing changed: the next time is Sun, Dec 13, 8:30 AM, and only the next one can be skipped: stand-up",
    "paused; next time is Mon, Dec 14, 8:30 AM: stand-up",
    "resumed; next time is Sat, Dec 12, 8:30 AM: stand-up",
    "nothing changed: it isn't paused; the next time is still Sat, Dec 12, 8:30 AM: stand-up",
  ]);
  expect(tracked).toEqual([
    "[repeating reminder skipped for Sat, Dec 12, next Sun, Dec 13, 8:30 AM: stand-up]",
    "[repeating reminder paused, next Mon, Dec 14, 8:30 AM: stand-up]",
    "[repeating reminder resumed, next Sat, Dec 12, 8:30 AM: stand-up]",
  ]);
});

test("list_reminders marks a paused series (#1630)", async () => {
  await updateReminders(file(), (all) => {
    all.push({ id: "p", text: "a", at: new Date(2026, 11, 14, 8, 30).toISOString(), repeat: { time: "08:30", days: "daily" } });
    all.push({ id: "n", text: "b", at: new Date(2026, 11, 12, 8, 30).toISOString(), repeat: { time: "08:30", days: "daily" } });
  });
  const list = buildActionTools({ remindersFile: file(), dbFile: "/b/m", systemControls: () => false }).find((t) => t.spec.name === "list_reminders")!;
  const shown = JSON.parse(await list.run({})) as Array<Record<string, unknown>>;
  expect(shown.map((r) => r.paused)).toEqual([true, undefined]);
});
