import type { ActionTool } from "./converse.js";
import { coordinationOf, describeCoordinationErrors } from "./coordination-types.js";
import { archivedBy, draftNames, hasEnded, isoInstant, SCHEDULE_PENDING_TEXT, isArchived, ownerApproved, todoRunHint, untilLabel, untilTime, type Routine, type RoutineState } from "./routine-store.js";
import { sproutResultsTo, type SproutRunPlan } from "./sprout-trigger.js";
import { whenText, type RunHold } from "./standing.js";

/** A live (non-archived) sprout by the name the owner gave: exact, else a unique case-insensitive
 * match (phones capitalize the first letter). Archived reads as gone. */
export function findLiveSprout(routines: Routine[], name: string, now: Date): Routine | undefined {
  const live = routines.filter((r) => !isArchived(r, now));
  const loose = live.filter((r) => r.name.toLowerCase() === name.toLowerCase());
  return live.find((r) => r.name === name) ?? (loose.length === 1 ? loose[0] : undefined);
}

export interface SproutSwitchResult {
  /** `changed` = saved; anything else changed nothing. */
  outcome: "changed" | "unchanged" | "missing" | "ended" | "unscheduled" | "broken";
  /** The canonical name (`missing`: as asked). */
  name: string;
  text: string;
}

/** Pause or resume a sprout (#1234) — chatops `enable`/`disable` and `set_sprout_enabled` share it.
 * Pausing keeps `until` and queued todos; a running execution finishes. Resuming one past its
 * `until` is refused: it would only expire again on the next tick. `save` persists the new definition
 * (the host's `routines.save`, inside the scheduler's per-sprout lane; the bots' `r.save`). Turning one on
 * clears its owner-approval marker (#1254): an admin's `enable` of a marked sprout is refused before this. */
export async function setSproutEnabled(
  routines: Routine[], name: string, enabled: boolean, save: (r: Routine) => Promise<void>, now: Date = new Date(),
): Promise<SproutSwitchResult> {
  const target = findLiveSprout(routines, name, now);
  if (!target) return { outcome: "missing", name, text: `No sprout named "${name}".` };
  const n = target.name;
  // Before the idempotency check: still on but past `until` (expiry not yet committed) isn't "already on".
  if (enabled && hasEnded(target, now)) {
    return { outcome: "ended", name: n, text: `"${n}" ended ${untilLabel(target.until)} — it needs a later end date before it can run again.` };
  }
  if (enabled && target.schedulePending) return { outcome: "unscheduled", name: n, text: `"${n}": ${SCHEDULE_PENDING_TEXT}.` };
  const broken = enabled ? describeCoordinationErrors(target)[0] : undefined;
  if (broken) return { outcome: "broken", name: n, text: `"${n}" can't be turned on until it's fixed: ${broken}.` };
  if (target.enabled === enabled) return { outcome: "unchanged", name: n, text: `"${n}" is already ${enabled ? "on" : "paused"}.` };
  const next = enabled ? { ...ownerApproved(target), enabled } : { ...target, enabled };
  await save(next);
  return {
    outcome: "changed", name: n,
    text: enabled ? `Resumed "${n}". ${todoRunHint(next, now)}`.trim()
      : `Paused "${n}" — no new runs until it's resumed; a run already going finishes.`,
  };
}

/** Why a conversational end date (#1236) is refused, or undefined: a real `YYYY-MM-DD` day after today
 * in the core's local calendar, at most a year out. Clearing `until` stays a Sprouts panel action. */
export function extendUntilProblem(until: unknown, now: Date): string | undefined {
  return dayProblem(until, now, "the new end date");
}

/** Why a pause's resume day (#1565) is refused, or undefined — the same rule as an end date. */
export function resumeOnProblem(resumeOn: unknown, now: Date): string | undefined {
  return dayProblem(resumeOn, now, "the resume day");
}

/** Why a Seed's snooze day (#1654) is refused, or undefined — the same rule as an end date. */
export function snoozeUntilProblem(until: unknown, now: Date): string | undefined {
  return dayProblem(until, now, "the day it comes back");
}

function dayProblem(v: unknown, now: Date, what: string): string | undefined {
  const d = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  if (!d || untilTime(v as string) === undefined) return `${what} must be a day as YYYY-MM-DD`;
  const day = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3])).getTime();
  if (day <= new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) return `${what} must be after today`;
  if (day > new Date(now.getFullYear() + 1, now.getMonth(), now.getDate()).getTime()) return `${what} can be at most a year out`;
  return undefined;
}

/** A dated pause (#1565) from Home or an owner DM: `resumeOn` = a core-local YYYY-MM-DD (no run
 * before that day starts), `skipNext` = just the next slot, `resume` = clear it now. */
export type SproutPauseRequest = { resumeOn: string } | { skipNext: true } | { resume: true };

/** A renderer/bridge payload as a pause request — exactly one form — or undefined. */
export function parsePauseRequest(v: unknown): SproutPauseRequest | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined);
  if (keys.length !== 1) return undefined;
  if (typeof o.resumeOn === "string") return { resumeOn: o.resumeOn };
  if (o.skipNext === true) return { skipNext: true };
  if (o.resume === true) return { resume: true };
  return undefined;
}

/** Why the scheduler host refused a pause (#1565) — a fixed set the bots word themselves. */
export const SPROUT_PAUSE_REFUSALS = ["missing", "invalid", "standby", "failed", "unavailable", "watch", "triggered", "off", "ended", "unscheduled", "unpaused"] as const;
export type SproutPauseRefusal = (typeof SPROUT_PAUSE_REFUSALS)[number];
/** `until` = the ISO time runs pick up from; `skipped` = the skipped slot's ISO time. */
export type SproutPauseResult =
  | { status: "paused"; name: string; until: string; skipped?: string }
  | { status: "resumed"; name: string }
  | { status: "refused"; reason: SproutPauseRefusal; detail?: string };

/** "Monday, Dec 22" for a pause starting a local day, else "Monday, Dec 22, 8:00 AM". */
export function pauseLabel(iso: string): string {
  const t = new Date(iso);
  const day = t.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
  return t.getHours() === 0 && t.getMinutes() === 0 ? day : `${day}, ${slotTime(t)}`;
}
const slotLabel = (iso: string): string => {
  const t = new Date(iso);
  return `${t.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" })}, ${slotTime(t)}`;
};
const slotTime = (t: Date): string => t.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

const PAUSE_REFUSAL_TEXT: Record<SproutPauseRefusal, (name: string) => string> = {
  missing: (name) => `No sprout named "${name}".`,
  invalid: () => "That resume day isn't allowed — pick a day after today, at most a year out.",
  standby: () => "Sprouts are paused on this Bean — another Bean process runs them for this data directory.",
  failed: (name) => `I couldn't change "${name}"'s schedule just now — try again.`,
  unavailable: () => "Bean's sprout scheduler isn't reachable from here — change this sprout's schedule from Home.",
  watch: (name) => `"${name}" runs when new items arrive, not on a schedule — it can only be turned off.`,
  triggered: (name) => `"${name}" runs after another sprout, not on a schedule — it can only be turned off.`,
  off: (name) => `"${name}" is off — it has no scheduled runs to pause.`,
  ended: (name) => `"${name}" has ended — it has no scheduled runs to pause.`,
  unscheduled: (name) => `"${name}": ${SCHEDULE_PENDING_TEXT}.`,
  unpaused: (name) => `"${name}" isn't paused.`,
};

/** The owner-facing line for a pause, naming the day (or the skipped slot) and that it resumes by itself. */
export function pauseText(asked: string, r: SproutPauseResult): string {
  if (r.status === "refused") return r.detail ? `Couldn't pause "${asked}": ${r.detail}.` : PAUSE_REFUSAL_TEXT[r.reason](asked);
  if (r.status === "resumed") return `Resumed "${r.name}" — its schedule restarts from now.`;
  return r.skipped !== undefined
    ? `Skipped "${r.name}"'s next run (${slotLabel(r.skipped)}) — it picks up on schedule after that.`
    : `Paused "${r.name}" until ${pauseLabel(r.until)} — it picks up on schedule after that.`;
}

/** A one-time run (#1760): set it for `at`, or cancel the one waiting. `replaces` / `cancel` = the pending
 * time the caller saw; when another one is pending by now, nothing changes. */
export type SproutRunOnceRequest = { at: string; replaces?: string } | { cancel: string };
export type SproutRunOnceResult =
  | { status: "scheduled"; name: string; at: string }
  | { status: "cancelled"; name: string; at: string }
  | { status: "refused"; reason: "missing" | "invalid" | "standby" | "failed" | "unavailable" | "unsupported" | "changed"; detail?: string };

/** A renderer/bridge payload as a one-time-run request — exactly one form, its times normalized — or why not. */
export function parseRunOnceRequest(v: unknown, now: Date): SproutRunOnceRequest | { problem: string } {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort().join();
  if (keys === "cancel") {
    const cancel = isoInstant(o.cancel);
    return cancel ? { cancel } : { problem: "cancel must be the pending run's time" };
  }
  if (keys !== "at" && keys !== "at,replaces") return { problem: "pass at (with replaces when a run is already pending) or cancel" };
  const at = isoInstant(o.at);
  if (!at) return { problem: "the time must be an ISO date and time with its offset" };
  if (Date.parse(at) <= now.getTime()) return { problem: "the time must be in the future" };
  const limit = new Date(now);
  limit.setFullYear(limit.getFullYear() + 1);
  if (Date.parse(at) > limit.getTime()) return { problem: "the time can be at most a year out" };
  if (o.replaces === undefined) return { at };
  const replaces = isoInstant(o.replaces);
  return replaces ? { at, replaces } : { problem: "replaces must be the pending run's time" };
}

/** Whether a sprout can be started once at a set time: it has steps, and neither a watch nor a queue decides what it runs. */
export const canRunOnce = (r: Routine): boolean => !r.watch && !r.todoDriven && r.steps.length > 0;

/** Why a one-time run can't be set for `at` (#1766): the sprout will be archived by then. */
export const runOnceEndProblem = (r: Routine, at: string, now: Date): string | undefined =>
  archivedBy(r, new Date(at)) ? `${r.name} ${hasEnded(r, now) ? "ended" : "ends"} ${untilLabel(r.until)} and will be archived by then, so it needs a later end date first` : undefined;

/** The card for "run the X sprout at <at>" (#1762), its wording on this machine's clock and zone, or why there's
 * none. `at` was checked by `parseRunOnceRequest`; `state` = the sprout's runtime state, `hold` = what holds it now. */
export function planSproutOnce(r: Routine, at: string, home: string, now: Date, state?: RoutineState, hold?: RunHold): { plan: SproutRunPlan } | { problem: string } {
  if (!canRunOnce(r)) {
    const why = r.watch ? "runs when it finds something new" : r.todoDriven ? "works through its queue" : "has no steps";
    return { problem: `Only ordinary sprouts can run at a set time, and ${r.name} ${why}. Nothing was scheduled.` };
  }
  const endProblem = runOnceEndProblem(r, at, now);
  if (endProblem) return { problem: `${endProblem}. Nothing was scheduled.` };
  const replaces = state?.runOnce?.at;
  const paused = r.cron !== undefined && state?.pausedUntil !== undefined && Date.parse(state.pausedUntil) > now.getTime() ? state.pausedUntil : undefined;
  const when = `${whenText(new Date(at))} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
  const then = [...new Set(coordinationOf(r).then.map((e) => e.target))];
  const notes = [
    ...(replaces !== undefined ? [`Replaces the run set for ${whenText(new Date(replaces))}`] : []),
    ...(paused !== undefined ? [`Paused until ${pauseLabel(paused)}. This run still happens.`] : []),
    ...(hasEnded(r, new Date(at)) ? [`${hasEnded(r, now) ? "Ended" : "Ends"} ${untilLabel(r.until)}. This run still happens.`] : []),
    ...(hold ? [`On hold now: ${hold.text}. If it's still on hold then, this run is skipped.`] : []),
  ];
  return {
    plan: {
      routine: r.name, action: "run", actionLine: `Runs once ${when}`, resultsTo: sproutResultsTo(r, "run", home),
      paused: !r.enabled, queuesNew: false, ...(then.length > 0 ? { thenTargets: then } : {}),
      once: { at, ...(replaces !== undefined ? { replaces } : {}), when }, ...(notes.length > 0 ? { notes } : {}),
    },
  };
}

/** Why a one-time run didn't start (#1760). Never carries a signal or group name. */
export type RunOnceSkipReason = "running" | "held" | "late" | "archived" | "changed" | "failed";
export interface RunOnceSkip { name: string; at: string; reason: RunOnceSkipReason }

const RUN_ONCE_SKIP_TEXT: Record<RunOnceSkipReason, string> = {
  running: "it was already running",
  held: "it was on hold",
  late: "I was closed or asleep at that time",
  archived: "it has ended and is archived",
  changed: "it changed and can't be started this way any more",
  failed: "it couldn't be started",
};

/** The owner's notice for a skipped one-time run, in Bean's words. An earlier day's time carries its date. */
export function runOnceSkipText(s: RunOnceSkip, now: Date): string {
  const at = new Date(s.at);
  const day = at.toDateString() === now.toDateString() ? "" : `on ${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })} `;
  return `I didn't run **${s.name}** ${day}at ${slotTime(at)} because ${RUN_ONCE_SKIP_TEXT[s.reason]}.` +
    (s.reason === "changed" || s.reason === "archived" ? "" : " Use **Run now** in the Sprouts window to start it.");
}

/** Why the scheduler host refused an extension (#1236) — a fixed set the bots word themselves. */
export const SPROUT_EXTEND_REFUSALS = ["missing", "invalid", "standby", "failed", "unavailable"] as const;
export type SproutExtendRefusal = (typeof SPROUT_EXTEND_REFUSALS)[number];
/** `prior` = the end it had; `detail` = the host's own reason (local surfaces only, never bridged). */
export type SproutExtendResult =
  | { status: "extended"; name: string; until: string; prior?: string }
  | { status: "refused"; reason: SproutExtendRefusal; detail?: string };

/** "Friday, Dec 12, 2026" for a `YYYY-MM-DD` day. */
const dayLabel = (until: string): string => {
  const [y, m, d] = until.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", year: "numeric" });
};

const EXTEND_REFUSAL_TEXT: Record<SproutExtendRefusal, (name: string) => string> = {
  missing: (name) => `No sprout named "${name}".`,
  invalid: () => "That end date isn't allowed — pick a day after today, at most a year out.",
  standby: () => "Sprouts are paused on this Bean — another Bean process runs them for this data directory.",
  failed: (name) => `I couldn't extend "${name}" just now — try again, or set a later end date in Home.`,
  unavailable: () => "Bean's sprout scheduler isn't reachable from here — set a later end date in Home.",
};

/** The owner-facing line for an extension, echoing the resolved day (and the end it had). */
export function extendText(asked: string, r: SproutExtendResult): string {
  if (r.status === "refused") return r.detail ? `Couldn't extend "${asked}": ${r.detail}.` : EXTEND_REFUSAL_TEXT[r.reason](asked);
  return `Extended "${r.name}" to ${dayLabel(r.until)}${r.prior !== undefined ? ` (it was ${untilLabel(r.prior)})` : ""} — it's on until then.`;
}

/** set_sprout_enabled (#1234): the owner's own typed turns only — Home and their 1:1 DMs, never a
 * channel, loopback or routine step. Names are enum-constrained to the live sprouts (draftNames'
 * sorted list), so the spec stays byte-stable until the set changes; undefined when there are none. */
export function setSproutEnabledTool(
  routines: Routine[],
  io: {
    load: () => Promise<Routine[]>; save: (r: Routine) => Promise<void>;
    /** A new end date (#1236), committed by the scheduler-owning host. Absent = refused as unavailable. */
    extend?: (name: string, until: string) => Promise<SproutExtendResult>;
    /** A dated pause / skip / resume (#1565), committed by the scheduler-owning host. Absent = refused as unavailable. */
    pause?: (name: string, req: SproutPauseRequest) => Promise<SproutPauseResult>;
  },
  now: () => Date = () => new Date(),
): ActionTool | undefined {
  const live = draftNames(routines, now()).live;
  if (live.length === 0) return undefined;
  return {
    spec: {
      name: "set_sprout_enabled",
      description: "Pause (enabled: false) or resume (enabled: true) one of the owner's sprouts when they ask to " +
        "stop, pause, turn off, resume or turn back on an existing one. Pausing keeps its end date and queue. " +
        "To give one a later end date (extend it — e.g. answering \"Nothing by <date> — extend?\"), pass enabled: true " +
        "with until; that also turns a paused or ended one back on. Pass until only when the owner named a date or a " +
        "span in their latest message; to a bare \"yes\" ask \"until when?\" instead — never pick a date yourself. " +
        "To pause a scheduled one until a day (it then picks up by itself), pass enabled: false with resumeOn — only a day " +
        "the owner named; to skip just its next run, enabled: false with skipNext: true.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", enum: live, description: "the sprout's exact name" },
          enabled: { type: "boolean", description: "false = pause, true = resume" },
          until: { type: "string", description: "the new last day, YYYY-MM-DD, after today and at most a year out — only a day the owner named" },
          resumeOn: { type: "string", description: "with enabled: false — the day it picks up again, YYYY-MM-DD, after today and at most a year out — only a day the owner named" },
          skipNext: { type: "boolean", description: "with enabled: false — skip only the next scheduled run" },
        },
        required: ["name", "enabled"],
      },
    },
    run: async (args, ctx) => {
      const { name, enabled, until, resumeOn, skipNext } = (args ?? {}) as { name?: unknown; enabled?: unknown; until?: unknown; resumeOn?: unknown; skipNext?: unknown };
      if (typeof name !== "string" || !name || typeof enabled !== "boolean") return "error: set_sprout_enabled needs { name, enabled }";
      if (ctx?.signal?.aborted) return "error: turn stopped";
      const pause = io.pause ?? (async (): Promise<SproutPauseResult> => ({ status: "refused", reason: "unavailable" }));
      if (resumeOn !== undefined || (skipNext !== undefined && skipNext !== false)) {
        if (enabled || until !== undefined) return "error: resumeOn and skipNext go with enabled: false and no until";
        if (resumeOn !== undefined && skipNext !== undefined && skipNext !== false) return "error: pass resumeOn or skipNext, not both";
        if (skipNext !== undefined && skipNext !== true) return "error: skipNext must be true";
        const problem = resumeOn !== undefined ? resumeOnProblem(resumeOn, now()) : undefined;
        if (problem) return `error: ${problem}`;
        return pauseText(name, await pause(name, resumeOn !== undefined ? { resumeOn: resumeOn as string } : { skipNext: true }));
      }
      if (enabled && until === undefined && io.pause && findLiveSprout(await io.load(), name, now())?.enabled) {
        // Still on but maybe paused until a day: resuming clears that. Anything else reads as "already on" below.
        const r = await io.pause(name, { resume: true });
        // Only "nothing to resume" (or a refusal the switch words itself) falls through; a host that couldn't answer says so.
        if (r.status !== "refused" || ["standby", "unavailable", "failed"].includes(r.reason)) return pauseText(name, r);
      }
      if (until !== undefined) {
        if (!enabled) return "error: until goes with enabled: true (extending turns the sprout on)";
        const problem = extendUntilProblem(until, now());
        if (problem) return `error: ${problem}`;
        return extendText(name, io.extend ? await io.extend(name, until as string) : { status: "refused", reason: "unavailable" });
      }
      // Re-read at call time: the enum is from the turn's start, the file may have moved since.
      return (await setSproutEnabled(await io.load(), name, enabled, io.save, now())).text;
    },
  };
}
