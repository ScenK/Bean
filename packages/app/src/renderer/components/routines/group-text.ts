import type { GroupHold, GroupHoldMutation, Routine } from "@bean/core";
import { groupKey, groupOf, sameGroup } from "@bean/core/standing";
import type { RoutineStateView } from "@bean/host";
import { whenLabel, zoneTail, type ScheduleZone } from "./core-zone.js";

// Sprout groups and their pause (#1671): wording and choices. Pure, so it's unit-tested.

type States = Record<string, RoutineStateView>;

/** The groups in use, by name; the first sprout's spelling stands for them all. */
export function groupNames(routines: readonly Routine[]): string[] {
  const names = new Map<string, string>();
  for (const r of routines) {
    const g = groupOf(r);
    if (g !== undefined && !names.has(groupKey(g))) names.set(groupKey(g), g.trim());
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

export const membersOf = (group: string, routines: readonly Routine[]): Routine[] =>
  routines.filter((r) => { const g = groupOf(r); return g !== undefined && sameGroup(g, group); });

export const holdFor = (group: string | undefined, holds: readonly GroupHold[]): GroupHold | undefined =>
  typeof group === "string" ? holds.find((h) => sameGroup(h.group, group)) : undefined;

/** A typed group name as saved: trimmed, in the spelling already in use; "" = none. */
export const adoptGroup = (typed: string, existing: readonly string[]): string | undefined =>
  existing.find((g) => sameGroup(g, typed)) ?? (typed.trim() || undefined);

export const PAUSE_FOR: [days: number | undefined, label: string][] = [[undefined, "Until I resume it"], [1, "For 1 day"], [3, "For 3 days"], [7, "For 7 days"]];

export const pauseChange = (group: string, seen: GroupHold | undefined, days: number | undefined, now: Date): GroupHoldMutation => ({
  action: "pause", group, version: seen?.version ?? 0, until: days === undefined ? null : new Date(now.getTime() + days * 86_400_000).toISOString(),
});
export const resumeChange = (h: GroupHold): GroupHoldMutation => ({ action: "resume", group: h.group, version: h.version });

/** "Paused until tomorrow 09:00". */
export function holdText(h: GroupHold, now: Date, zone: ScheduleZone): string {
  if (h.pausedUntil === undefined) return "Paused until you resume it";
  const end = new Date(h.pausedUntil);
  // A weekday alone is ambiguous from a week out.
  const date = end.getTime() - now.getTime() >= 6 * 86_400_000 ? `${end.toLocaleDateString("en-US", { timeZone: zone.timeZone, month: "short", day: "numeric" })}, ` : "";
  return `Paused until ${date}${whenLabel(end, now, zone.timeZone)}${zoneTail(zone)}`;
}

/** The group header's second line: its pause, and how many of its sprouts wait on something of their own. */
export function groupLine(members: readonly Routine[], states: States, hold: GroupHold | undefined, now: Date, zone: ScheduleZone): string {
  const count = (kind: string): number => members.filter((r) => states[r.name]?.standing?.kind === kind).length;
  const blocked = count("blocked");
  const paused = count("paused") + count("group");
  return [
    ...(hold ? [holdText(hold, now, zone)] : []),
    ...(blocked > 0 ? [`${blocked} blocked`] : []),
    ...(paused > 0 ? [`${paused} paused`] : []),
  ].join(" · ");
}

/** What pausing costs, under the Pause menu. */
export function pauseNotes(members: readonly Routine[], states: States): string[] {
  const waiting = members.filter((r) => states[r.name]?.standing?.heldSlotAt !== undefined).length;
  return ["Runs during the pause are skipped.", ...(waiting > 0 ? [`Drops ${waiting} waiting run${waiting === 1 ? "" : "s"}.`] : [])];
}

/** What resuming starts straight away: tasks its watches had queued. */
export function resumeNote(members: readonly Routine[], states: States): string | undefined {
  const n = members.reduce((sum, r) => sum + (r.enabled && r.watch ? states[r.name]?.queue?.pending ?? 0 : 0), 0);
  return n > 0 ? `${n} queued task${n === 1 ? "" : "s"} will start.` : undefined;
}
