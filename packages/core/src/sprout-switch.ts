import type { ActionTool } from "./converse.js";
import { draftNames, hasEnded, isArchived, todoRunHint, untilLabel, type Routine } from "./routine-store.js";

/** A live (non-archived) sprout by the name the owner gave: exact, else a unique case-insensitive
 * match (phones capitalize the first letter). Archived reads as gone. */
export function findLiveSprout(routines: Routine[], name: string, now: Date): Routine | undefined {
  const live = routines.filter((r) => !isArchived(r, now));
  const loose = live.filter((r) => r.name.toLowerCase() === name.toLowerCase());
  return live.find((r) => r.name === name) ?? (loose.length === 1 ? loose[0] : undefined);
}

export interface SproutSwitchResult {
  /** `changed` = saved; anything else changed nothing. */
  outcome: "changed" | "unchanged" | "missing" | "ended";
  /** The canonical name (`missing`: as asked). */
  name: string;
  text: string;
}

/** Pause or resume a sprout (#1234) — chatops `enable`/`disable` and `set_sprout_enabled` share it.
 * Pausing keeps `until` and queued todos; a running execution finishes. Resuming one past its
 * `until` is refused: it would only expire again on the next tick. `save` persists the new definition
 * (the host's `routines.save`, inside the scheduler's per-sprout lane; the bots' `r.save`). */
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
  if (target.enabled === enabled) return { outcome: "unchanged", name: n, text: `"${n}" is already ${enabled ? "on" : "paused"}.` };
  const next = { ...target, enabled };
  await save(next);
  return {
    outcome: "changed", name: n,
    text: enabled ? `Resumed "${n}". ${todoRunHint(next, now)}`.trim()
      : `Paused "${n}" — no new runs until it's resumed; a run already going finishes.`,
  };
}

/** set_sprout_enabled (#1234): the owner's own typed turns only — Home and their 1:1 DMs, never a
 * channel, loopback or routine step. Names are enum-constrained to the live sprouts (draftNames'
 * sorted list), so the spec stays byte-stable until the set changes; undefined when there are none. */
export function setSproutEnabledTool(
  routines: Routine[], io: { load: () => Promise<Routine[]>; save: (r: Routine) => Promise<void> }, now: () => Date = () => new Date(),
): ActionTool | undefined {
  const live = draftNames(routines, now()).live;
  if (live.length === 0) return undefined;
  return {
    spec: {
      name: "set_sprout_enabled",
      description: "Pause (enabled: false) or resume (enabled: true) one of the owner's sprouts when they ask to " +
        "stop, pause, turn off, resume or turn back on an existing one. Pausing keeps its end date and queue.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", enum: live, description: "the sprout's exact name" },
          enabled: { type: "boolean", description: "false = pause, true = resume" },
        },
        required: ["name", "enabled"],
      },
    },
    run: async (args, ctx) => {
      const { name, enabled } = (args ?? {}) as { name?: unknown; enabled?: unknown };
      if (typeof name !== "string" || !name || typeof enabled !== "boolean") return "error: set_sprout_enabled needs { name, enabled }";
      if (ctx?.signal?.aborted) return "error: turn stopped";
      // Re-read at call time: the enum is from the turn's start, the file may have moved since.
      return (await setSproutEnabled(await io.load(), name, enabled, io.save, now())).text;
    },
  };
}
