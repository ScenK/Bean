import { expect, test } from "vitest";
import { buildActionTools, routineTools } from "../src/action-tools.js";

// #1237: unattended sprout chat steps read untrusted content, so they never get the owner's
// reminders, notes or system control; the desktop chat keeps all five.
test("sprout chat steps get only fetch_url; desktop chat keeps every action tool", () => {
  const all = buildActionTools({ remindersFile: "/nope/reminders.json", dbFile: "/nope/bean.db", systemControls: () => true });
  expect(all.map((t) => t.spec.name)).toEqual(["set_reminder", "list_reminders", "retrieve_note", "fetch_url", "system_control"]);
  expect(routineTools(all).map((t) => t.spec.name)).toEqual(["fetch_url"]);
});
