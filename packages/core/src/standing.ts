// Node-free (exported as `@bean/core/standing`): where a sprout stands, whether its guards pass and
// what a signal change would do — one derivation for the scheduler, the panels, the brain and the bots.
import {
  coordinationOf, describeCoordinationErrors, groupProblem,
  type GroupHold, type GuardBlock, type HandoffEdge, type HeldCronSlot, type SignalEntry, type SignalGuard, type SignalWriteDecl, type SproutStanding,
  type StandingKind,
} from "./coordination-types.js";
import { nextRun } from "./cron.js";
import type { Routine, RoutineState } from "./routine-store.js";
import { endedView, hasEnded } from "./routine-until.js";
import { watchEveryMinutes, watchWindowText } from "./watch-window.js";

const past = (iso: string | undefined, now: Date): boolean => iso !== undefined && Date.parse(iso) <= now.getTime();

/** What a signal says at `now`: its live value, or why it has none. An expired pin falls back to the
 * automated report behind it. */
function readSignal(s: SignalEntry | undefined, now: Date): Omit<GuardBlock, "guard"> {
  if (!s) return { why: "never-set" };
  if (s.clearedAt !== undefined) return { why: "cleared", since: s.clearedAt };
  if (!s.pinned) return past(s.expiresAt, now) ? { why: "expired", since: s.expiresAt! } : { why: "set", value: s.value, since: s.updatedAt };
  if (!past(s.pinExpiresAt, now)) return { why: "set", value: s.value, since: s.updatedAt };
  if (!s.shadow || s.shadow.cleared) return { why: "expired", since: s.pinExpiresAt! };
  return past(s.shadow.expiresAt, now) ? { why: "expired", since: s.shadow.expiresAt! } : { why: "set", value: s.shadow.value, since: s.shadow.at };
}

/** A signal's value at `now`, or undefined when it's missing, cleared or expired. */
export const signalValue = (s: SignalEntry | undefined, now: Date): string | undefined => readSignal(s, now).value;

const blocksAt = (requires: readonly SignalGuard[], signals: ReadonlyMap<string, SignalEntry>, now: Date): GuardBlock[] =>
  requires.flatMap((guard) => {
    const s = readSignal(signals.get(guard.key), now);
    return (s.value === guard.is) === (guard.mode === "blockIf") ? [{ guard, ...s }] : [];
  });

/** The guards that don't pass at `now` (none = it may run). `clearsAt` = the first moment they all
 * pass if nothing is written meanwhile; absent = never by itself. */
export function evaluateGuards(
  requires: readonly SignalGuard[] | undefined, signals: readonly SignalEntry[], now: Date,
): { blocked: GuardBlock[]; clearsAt?: string } {
  const byKey = new Map(signals.map((s) => [s.key, s]));
  const blocked = blocksAt(requires ?? [], byKey, now);
  if (blocked.length === 0) return { blocked };
  // Values only change when something expires, so those moments are the only candidates.
  const clearsAt = (requires ?? [])
    .flatMap((g) => { const s = byKey.get(g.key); return [s?.expiresAt, s?.pinExpiresAt, s?.shadow?.expiresAt]; })
    .filter((t): t is string => t !== undefined && !past(t, now))
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .find((t) => blocksAt(requires ?? [], byKey, new Date(t)).length === 0);
  return { blocked, ...(clearsAt !== undefined ? { clearsAt } : {}) };
}

const guardText = ({ guard: g, why }: GuardBlock): string =>
  g.mode === "blockIf" ? `${g.key} = ${g.is}`
    : `needs ${g.key} = ${g.is}${why === "never-set" ? " (never set)" : why === "set" ? "" : ` (${why})`}`;

/** What blocks, in words. Names signals: owner only. */
export const guardsText = (blocked: readonly GuardBlock[]): string => blocked.map(guardText).join(", ");

const timeText = (at: Date): string => at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
export const whenText = (at: Date): string => `${at.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}, ${timeText(at)}`;

/** What standing reads of a sprout's runtime state: `.state.json` plus the host's live facts. */
export type StandingState = Partial<RoutineState> & {
  runningCount?: number;
  /** A watch's; false = never enabled since its source was set. */
  seeded?: boolean;
  /** A todo-driven sprout's. */
  queue?: { pending: number };
};

/** Groups match by NFC and ignore case. */
export const groupKey = (name: string): string => name.trim().normalize("NFC").toLowerCase();
export const sameGroup = (a: string, b: string): boolean => groupKey(a) === groupKey(b);

/** `r`'s group, or undefined when it has none or a hand edit broke it. */
export const groupOf = (r: Routine): string | undefined => (r.group !== undefined && !groupProblem(r.group) ? r.group : undefined);

/** How a hold reads at `now`: a timed pause ends by itself, as if resumed then. */
export const settledHold = (h: GroupHold, now: Date): GroupHold =>
  h.pausedAt !== undefined && past(h.pausedUntil, now) ? { group: h.group, resumedAt: h.pausedUntil!, version: h.version } : h;

/** The hold row of `r`'s group at `now`; it's paused when `pausedAt` is set. */
export function groupHoldOf(r: Routine, holds: readonly GroupHold[], now: Date): GroupHold | undefined {
  const group = groupOf(r);
  const hold = group === undefined ? undefined : holds.find((h) => sameGroup(h.group, group));
  return hold && settledHold(hold, now);
}

/** A paused group, in words. Names the group: owner only. */
export const groupPausedText = (h: GroupHold): string => `${h.group} is paused${h.pausedUntil ? ` until ${whenText(new Date(h.pausedUntil))}` : ""}`;

/** What keeps `r` from running at `now`, for a confirm card. `on` = the same in a few words ("deploy", "the
 * iTester group"); `canForce` = the owner may still run it once anyway; `signal` = the first one it waits on. Names signals: owner only. */
export interface RunHold { text: string; on: string; canForce: boolean; group?: true; signal?: string }
export function runHold(r: Routine, signals: readonly SignalEntry[], groupHolds: readonly GroupHold[], now: Date): RunHold | undefined {
  const canForce = !r.needsOwnerApproval && !hasEnded(r, now);
  const hold = groupHoldOf(r, groupHolds, now);
  if (hold?.pausedAt !== undefined) return { text: groupPausedText(hold), on: `the ${hold.group} group`, canForce, group: true };
  const { blocked } = evaluateGuards(coordinationOf(r).requires, signals, now);
  return blocked[0] ? { text: guardsText(blocked), on: [...new Set(blocked.map((b) => b.guard.key))].join(", "), canForce, signal: blocked[0].guard.key } : undefined;
}

/** One line on where `routine` stands, the first that applies: archived → ended → fix → review → off
 * → group → paused → blocked → pollError → empty → scheduled | triggered. `errors` = what stops its
 * automatic runs (`describeCoordinationErrors`, plus the caller's own). Names signals: owner only. */
export function sproutStanding(
  routine: Routine, state: StandingState | undefined, signals: readonly SignalEntry[], groupHolds: readonly GroupHold[],
  heldSlot: HeldCronSlot | undefined, errors: readonly string[], now: Date,
): SproutStanding {
  const runningCount = state?.runningCount ?? 0;
  const out = (kind: StandingKind, text: string, more: Partial<SproutStanding> = {}): SproutStanding => ({ kind, text, ...more, runningCount });

  const ended = endedView(routine, { ...state, history: state?.history ?? [] }, now);
  if (ended) return out(ended.archived ? "archived" : "ended", ended.text);
  if (hasEnded(routine, now)) return out("ended", "Past its end date"); // on, until the scheduler ends it
  if (errors[0] !== undefined) return out("fix", `Needs fixing · ${errors[0]}`);
  if (!routine.enabled) {
    if (routine.watch && state?.seeded === false) return out("review", "Needs review");
    return out("off", routine.watch || routine.triggered ? "Paused" : "On demand");
  }
  const hold = groupHoldOf(routine, groupHolds, now);
  if (hold?.pausedAt !== undefined) {
    return out("group", groupPausedText(hold), {
      since: hold.pausedAt, ...(hold.pausedUntil ? { clearsAt: hold.pausedUntil } : {}),
    });
  }
  const pausedUntil = routine.cron !== undefined && !past(state?.pausedUntil, now) ? state?.pausedUntil : undefined;
  if (pausedUntil !== undefined) return out("paused", `Paused until ${whenText(new Date(pausedUntil))}`, { clearsAt: pausedUntil });

  const { blocked, clearsAt } = evaluateGuards(coordinationOf(routine).requires, signals, now);
  if (blocked.length > 0) {
    const held = heldSlot?.blockedSince !== undefined ? heldSlot : undefined;
    const since = held?.blockedSince ?? blocked.flatMap((b) => b.since ?? []).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    return out("blocked", `${held ? `${timeText(new Date(held.slotAt))} run waiting` : "Blocked"} · ${guardsText(blocked)}`, {
      blocked, ...(since !== undefined ? { since } : {}), ...(clearsAt !== undefined ? { clearsAt } : {}), ...(held ? { heldSlotAt: held.slotAt } : {}),
    });
  }
  if (routine.watch && state?.pollError) return out("pollError", `Last check failed · ${state.pollError}`, state.lastPoll ? { since: state.lastPoll } : {});
  if (routine.todoDriven && routine.steps.length > 0 && state?.queue?.pending === 0) return out("empty", "Nothing queued");
  if (routine.triggered) return out("triggered", "After another sprout");
  if (routine.watch) {
    const w = routine.watch;
    return out("scheduled", `Checks every ${watchEveryMinutes(w)} min${w.window ? `, ${watchWindowText(w.window)}` : ""}`);
  }
  try {
    return out("scheduled", `Next run ${whenText(nextRun(routine.cron ?? "", now))}`);
  } catch {
    return out("scheduled", "No upcoming run"); // e.g. Feb 29: no fire within a year
  }
}

/** Which sprouts setting `key` to `next` (null = clearing it) would let run or hold, by name. Only
 * ones that run by themselves count: on, not ended, nothing to fix. `queuedTasks` (todos waiting on
 * the released ones) is the host's to add: queues aren't known here. */
export function signalImpact(
  key: string, next: string | null, routines: readonly Routine[], signals: readonly SignalEntry[], now: Date,
): { releases: string[]; blocks: string[]; queuedTasks?: number } {
  const at = now.toISOString();
  const after = signals.filter((s) => s.key !== key);
  if (next !== null) after.push({ key, value: next, setBy: "owner", updatedAt: at, version: 0 });
  const releases: string[] = [];
  const blocks: string[] = [];
  for (const r of routines) {
    if (!r.enabled || hasEnded(r, now) || describeCoordinationErrors(r).length > 0) continue;
    const was = evaluateGuards(r.requires, signals, now).blocked.length > 0;
    const will = evaluateGuards(r.requires, after, now).blocked.length > 0;
    if (was && !will) releases.push(r.name);
    if (!was && will) blocks.push(r.name);
  }
  return { releases, blocks };
}

export interface SproutConnections {
  /** By key: who sets it and whose guards read it. */
  signals: { key: string; writers: { routine: string; decl: SignalWriteDecl }[]; readers: { routine: string; guard: SignalGuard }[] }[];
  handoffs: { source: string; edge: HandoffEdge }[];
}

/** How the saved sprouts are wired, from their definitions alone. Malformed entries are left out. */
export function deriveConnections(routines: readonly Routine[]): SproutConnections {
  const byKey = new Map<string, SproutConnections["signals"][number]>();
  const at = (key: string): SproutConnections["signals"][number] => {
    const row = byKey.get(key) ?? { key, writers: [], readers: [] };
    byKey.set(key, row);
    return row;
  };
  const handoffs: SproutConnections["handoffs"] = [];
  for (const r of routines) {
    const c = coordinationOf(r);
    for (const decl of c.writes) at(decl.key).writers.push({ routine: r.name, decl });
    for (const guard of c.requires) at(guard.key).readers.push({ routine: r.name, guard });
    for (const edge of c.then) handoffs.push({ source: r.name, edge });
  }
  return { signals: [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : 1)), handoffs };
}
