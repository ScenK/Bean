import type { ActionTool } from "./converse.js";
import { draftNames, hasEnded, SCHEDULE_PENDING_TEXT, isArchived, ownerApproved, todoRunHint, untilLabel, untilTime, type Routine } from "./routine-store.js";

/** A live (non-archived) sprout by the name the owner gave: exact, else a unique case-insensitive
 * match (phones capitalize the first letter). Archived reads as gone. */
export function findLiveSprout(routines: Routine[], name: string, now: Date): Routine | undefined {
  const live = routines.filter((r) => !isArchived(r, now));
  const loose = live.filter((r) => r.name.toLowerCase() === name.toLowerCase());
  return live.find((r) => r.name === name) ?? (loose.length === 1 ? loose[0] : undefined);
}

export interface SproutSwitchResult {
  /** `changed` = saved; anything else changed nothing. */
  outcome: "changed" | "unchanged" | "missing" | "ended" | "unscheduled";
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
  const d = typeof until === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(until) : null;
  if (!d || untilTime(until as string) === undefined) return "the new end date must be a day as YYYY-MM-DD";
  const day = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3])).getTime();
  if (day <= new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) return "the new end date must be after today";
  if (day > new Date(now.getFullYear() + 1, now.getMonth(), now.getDate()).getTime()) return "the new end date can be at most a year out";
  return undefined;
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
        "span in their latest message; to a bare \"yes\" ask \"until when?\" instead — never pick a date yourself.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", enum: live, description: "the sprout's exact name" },
          enabled: { type: "boolean", description: "false = pause, true = resume" },
          until: { type: "string", description: "the new last day, YYYY-MM-DD, after today and at most a year out — only a day the owner named" },
        },
        required: ["name", "enabled"],
      },
    },
    run: async (args, ctx) => {
      const { name, enabled, until } = (args ?? {}) as { name?: unknown; enabled?: unknown; until?: unknown };
      if (typeof name !== "string" || !name || typeof enabled !== "boolean") return "error: set_sprout_enabled needs { name, enabled }";
      if (ctx?.signal?.aborted) return "error: turn stopped";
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
