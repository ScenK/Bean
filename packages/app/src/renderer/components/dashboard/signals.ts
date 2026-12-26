import type { GuardBlock, HandoffEvent, OwnerSignalMutation, Routine, RunRecord, SignalEntry, SignalRejection } from "@bean/core";
import { coordinationOf, SIGNAL_TOKEN_RE } from "@bean/core/coordination-types";
import { nextRun } from "@bean/core/cron";
import { deriveConnections, guardsText, signalImpact, signalValue } from "@bean/core/standing";
import type { RoutineStateView } from "@bean/host";
import type { SproutsTarget } from "../../../channels.js";
import { wallClock, whenLabel, type ScheduleZone } from "../routines/core-zone.js";
import { failureCount } from "../routines/watch-status.js";

// What the Dashboard's Signals pane says (#1670). Pure, so it's unit-tested; SignalsView.tsx renders it.

type States = Record<string, RoutineStateView>;

const blockedOf = (s: RoutineStateView | undefined): GuardBlock[] => s?.standing?.blocked ?? [];

/** The rail badge: sprouts on hold plus refused writes nobody dismissed. */
export const signalsBadge = (states: States): number =>
  Object.values(states).reduce((n, s) => n + (blockedOf(s).length > 0 ? 1 : 0) + (s.rejectedWrites ?? 0), 0);

/** Whether any sprout waits on a signal or starts another one. */
export const usesSignals = (routines: readonly Routine[]): boolean =>
  routines.some((r) => { const c = coordinationOf(r); return c.requires.length > 0 || c.then.length > 0; });

export interface HeldSprout { routine: Routine; heldSlotAt?: string; also: string }
export interface BlockedCause { cause: string; key: string; held: HeldSprout[]; failing: string[] }

/** What holds sprouts now, by cause. A sprout with two causes is under both, each naming the other. */
export function blockedCauses(routines: readonly Routine[], states: States): BlockedCause[] {
  const writers = new Map(deriveConnections(routines).signals.map((s) => [s.key, [...new Set(s.writers.map((w) => w.routine))]]));
  const out = new Map<string, BlockedCause>();
  for (const routine of routines) {
    const s = states[routine.name];
    const blocked = blockedOf(s);
    for (const b of blocked) {
      const cause = guardsText([b]);
      const row = out.get(cause) ?? { cause, key: b.guard.key, held: [], failing: (writers.get(b.guard.key) ?? []).filter((w) => isFailing(states[w])) };
      row.held.push({ routine, also: guardsText(blocked.filter((x) => x !== b)), ...(s?.standing?.heldSlotAt ? { heldSlotAt: s.standing.heldSlotAt } : {}) });
      out.set(cause, row);
    }
  }
  return [...out.values()].sort((a, b) => b.held.length - a.held.length);
}

/** Its last check or its last run failed, so what it says may be out of date. */
const isFailing = (s: RoutineStateView | undefined): boolean => failureCount(s) > 0 || s?.history?.[0]?.status === "failed";

/** The waiting run by its time. A weekly or rarer one also names its date and the next one's: running it
 * late, or dropping it, costs more. */
export function heldSlotText(cron: string | undefined, slotAt: string, now: Date, zone: ScheduleZone): { text: string; drop: string } {
  const slot = new Date(slotAt);
  const day = (d: Date): string => d.toLocaleDateString("en-US", { timeZone: zone.timeZone, weekday: "short", month: "short", day: "numeric" });
  let next: Date | undefined;
  try { next = nextRun(cron ?? "", slot, zone.timeZone); } catch { /* no fire within a year */ }
  // 6 days: a DST change shortens a week.
  if (next && next.getTime() - slot.getTime() < 6 * 86_400_000) return { text: `${whenLabel(slot, now, zone.timeZone)} run waiting`, drop: "Drop this run" };
  return {
    text: `${day(slot)} ${wallClock(slot, zone.timeZone).hhmm} run waiting${next ? ` · the next is ${day(next)}` : ""}`,
    drop: `Drop the ${day(slot)} run`,
  };
}

/** Signals with a value first, then the ones that ran out or were cleared. */
export const sortSignals = (signals: readonly SignalEntry[], now: Date): SignalEntry[] =>
  [...signals].sort((a, b) => Number(signalValue(a, now) === undefined) - Number(signalValue(b, now) === undefined));

/** What the sprouts last reported behind a pin, if unpinning would use it. */
export const shadowValue = (s: SignalEntry, now: Date): string | undefined =>
  s.shadow && !s.shadow.cleared && !(s.shadow.expiresAt !== undefined && Date.parse(s.shadow.expiresAt) <= now.getTime()) ? s.shadow.value : undefined;

/** "Releases 2 · blocks 1", with who. `next` null = cleared. */
export function impactText(key: string, next: string | null, routines: readonly Routine[], signals: readonly SignalEntry[], now: Date): string {
  const { releases, blocks } = signalImpact(key, next, routines, signals, now);
  const part = (word: string, names: string[]): string => `${word} ${names.length}${names.length > 0 ? ` (${names.join(", ")})` : ""}`;
  return `${part("Releases", releases)} · ${part("blocks", blocks)}`;
}

export type SignalEditKind = "edit" | "pin" | "clear";
export const PIN_FOR: [string, string][] = [["1", "1 day"], ["3", "3 days"], ["7", "7 days"], ["", "Until I unpin"]];

/** The owner's edit against the entry they saw (undefined = never set). An edit keeps a pin, or the time
 * the value runs out; `pinDays` "" = until unpinned. */
export function ownerChange(kind: SignalEditKind, key: string, value: string, pinDays: string, seen: SignalEntry | undefined, now: Date): OwnerSignalMutation {
  const at = { key, version: seen?.version ?? 0 };
  if (kind === "clear") return { action: "clear", ...at };
  const set = { ...at, value, ...(seen?.note && seen.value === value ? { note: seen.note } : {}) };
  if (kind === "pin") return { action: "pin", ...set, ...(pinDays ? { pinExpiresAt: new Date(now.getTime() + Number(pinDays) * 86_400_000).toISOString() } : {}) };
  if (seen?.pinned) return { action: "pin", ...set, ...(seen.pinExpiresAt !== undefined ? { pinExpiresAt: seen.pinExpiresAt } : {}) };
  const live = seen !== undefined && signalValue(seen, now) !== undefined;
  return { action: "set", ...set, ...(live && seen.expiresAt !== undefined ? { expiresAt: seen.expiresAt } : {}) };
}

const byModel = (r: SignalRejection): boolean => r.sourceKind === "delegate" || r.sourceKind === "chat";

/** A command's whole report that couldn't be read: there is no write to allow. */
export const isUnreadable = (r: SignalRejection): boolean => r.key === "";

/** What a refused write tried, after the sprout's name. */
export const rejectionText = (r: SignalRejection): string => isUnreadable(r)
  ? `sent a signal report Bean couldn't read: ${r.value ?? ""}`
  : `tried to ${r.op === "clear" ? `clear ${r.key}` : `set ${r.key} = ${r.value ?? ""}`} (not allowed)${byModel(r) && r.op === "set" ? " · value suggested by the model" : ""}`;

/** "Allow…": its Settings with the write drafted. A clear, or a value no declaration could hold, only opens them. */
export const allowTarget = (r: SignalRejection): SproutsTarget => ({
  routine: r.routine, tab: "settings",
  ...(r.op === "set" && r.value !== undefined && SIGNAL_TOKEN_RE.test(r.value)
    ? { prefillWrite: { key: r.key, value: r.value, ...(r.sourceKind === "watch" ? { sourceKind: "poll" as const } : { sourceKind: "step" as const, ...(r.stepId ? { stepId: r.stepId } : {}) }) } }
    : {}),
});

/** One line of the wiring: a missing end = no sprout there. */
export interface ConnectionLine { from?: string; via: string; to?: string }

const DOES: Record<HandoffEvent["action"], string> = { start: "starts it", queue: "queues a task", check: "checks its watch" };
const DID: Record<HandoffEvent["action"], string> = { start: "started", queue: "queued", check: "checked" };

/** What a handoff did: past tense only once it was delivered. */
export function handoffStatusText(e: Pick<HandoffEvent, "action" | "status">): string {
  if (e.status === "delivered") return DID[e.action];
  if (e.status === "starting") return e.action === "check" ? "checking" : "starting";
  return `${e.action} ${e.status}`;
}

/** A handoff that changed nothing: merged into another, or a check that found nothing new. */
export const isQuietHandoff = (e: Pick<HandoffEvent, "action" | "status" | "reason">): boolean =>
  e.status === "deduped" || (e.action === "check" && e.status === "delivered" && e.reason?.startsWith("nothing new") === true);

export function connectionLines(routines: readonly Routine[], filter = ""): ConnectionLine[] {
  const c = deriveConnections(routines);
  const lines: ConnectionLine[] = [
    ...c.handoffs.map(({ source, edge }) => ({ from: source, via: `${typeof edge.on === "object" ? `on ${edge.on.route}` : "on ok"}, ${DOES[edge.action]}`, to: edge.target })),
    ...c.signals.flatMap(({ key, writers, readers }) => {
      const from = [...new Set(writers.map((w) => w.routine))];
      const reads = readers.map(({ routine, guard }) => ({ to: routine, via: `${guard.mode === "needs" ? "runs only when" : "holds while"} ${key} = ${guard.is}` }));
      if (reads.length === 0) return from.map((f) => ({ from: f, via: `sets ${key}` }));
      return reads.flatMap((r): ConnectionLine[] => (from.length === 0 ? [r] : from.map((f) => ({ from: f, ...r }))));
    }),
  ];
  const q = filter.trim().toLowerCase();
  return q ? lines.filter((l) => `${l.from ?? ""} ${l.via} ${l.to ?? ""}`.toLowerCase().includes(q)) : lines;
}

/** The run with that id, while the history still has it. */
export const runOf = (states: States, routine: string, runId: string | undefined): RunRecord | undefined =>
  runId === undefined ? undefined : states[routine]?.history?.find((h) => h.id === runId);
