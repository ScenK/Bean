// packages/core/src/sprout-trigger.ts
// Node-free (exported as `@bean/core/sprout-trigger`) so the Sprouts panel, chat cards and the
// scheduler all pick run vs check by the same rule.
import type { Routine, RunStatus } from "./routine-store.js";
import type { TriggerResult } from "./routine-scheduler.js";
import { coordinationOf } from "./coordination-types.js";
import type { SproutRunOnceResult } from "./sprout-switch.js";
import type { RunHold } from "./standing.js";

/** What triggering a saved sprout means right now. A watch drains through its queue, so with
 * nothing queued (or no steps at all) the useful action is checking its source; everything
 * else runs. `pendingCount` = the sprout's pending todos. */
export function sproutTriggerAction(routine: Routine, pendingCount: number): "run" | "check" {
  if (!routine.watch) return "run";
  return routine.steps.length > 0 && routine.todoDriven && pendingCount > 0 ? "run" : "check";
}

/** Which owner DMs are reachable, so a Home post is copied there (#1184: always, no toggle). */
export interface HomeDms { discord: boolean; teams: boolean }

/** The owner DMs a Home post is copied to: "your Discord DM", "your Discord and Teams DMs", or "". */
export function homeDmNames(dms?: HomeDms): string {
  const phone = (["discord", "teams"] as const).filter((t) => dms?.[t]).map((t) => (t === "discord" ? "Discord" : "Teams"));
  return phone.length === 0 ? "" : `your ${phone.join(" and ")} DM${phone.length > 1 ? "s" : ""}`;
}

/** Where a sprout's Home post lands (#1069), the one wording for the run card, the Sprouts footer
 * and the builder review: "your chat with <name>", plus the owner DMs it's copied to. */
export function homeDestination(beanName: string, dms?: HomeDms): string {
  const dm = homeDmNames(dms);
  return `your chat with ${beanName}${dm ? ` and ${dm}` : ""}`;
}

/** What a sprout-run confirm card does, decided when Bean proposes it and frozen on the card:
 * a tap triggers exactly this action. */
export interface SproutRunPlan {
  routine: string;
  action: "run" | "check";
  /** "Runs its steps once now" / "Works through 3 queued todos" / "Checks <source> now". */
  actionLine: string;
  /** Where results go, from the sprout's sinks; a run's result also comes back to the chat that asked. */
  resultsTo: string;
  /** A disabled schedule sprout — on demand: it runs once now and keeps no schedule. */
  paused: boolean;
  /** A check queues new items (steps) rather than only sending them on (notify-only). */
  queuesNew: boolean;
  /** It wouldn't start now. The card still shows; `canForce` = the owner may run it once anyway. Names
   * signals: owner only. */
  held?: { text: string; canForce: boolean };
  /** Works through its queue: a run past a hold takes one task. */
  todoDriven?: true;
  /** The sprouts this run may hand off to (start, check or queue in) when it ends. Names the wiring: owner only. */
  thenTargets?: string[];
  /** A run at a set time instead of now (#1762): a tap schedules exactly this. `replaces` = the pending time it
   * was shown to replace; `when` = its time and zone in words, the core's own. */
  once?: { at: string; replaces?: string; when: string };
  /** What else a set-time card says (its replaced time, a pause, a hold). A hold's names signals: owner only. */
  notes?: string[];
}

/** Why a private chat can't hand a sprout a task: the queue would keep it. */
export const OFF_RECORD_TODO = "This chat is off the record, so it can't queue tasks. Ask in a new chat.";

/** The button that runs a held sprout once. */
export const runAnywayLabel = (p: Pick<SproutRunPlan, "action" | "todoDriven">): string =>
  p.action === "check" ? "Check anyway" : p.todoDriven ? "Run 1 task anyway" : "Run anyway";

/** Why there's no card: a paused watch, a watch that was never reviewed, or a todo sprout with
 * nothing queued. Each surface words its own reply. */
export type SproutRunBlock = "off" | "review" | "empty";

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

export function sproutResultsTo(r: Routine, action: "run" | "check", home: string): string {
  const out: string[] = [...new Set((r.sinks.chatops ?? []).map((s) => (s.transport === "teams" ? "Teams" : "Discord")))];
  if (r.sinks.note) out.push("a note");
  if (r.sinks.notify) out.push("a desktop notification");
  if (r.feedBrain || r.sinks.home) out.push(`${home} (Seeds & check-ins)`);
  // A run's end comes back to the chat that started it (#921); a check's doesn't.
  if (action === "run") return out.length > 0 ? `this chat, ${out.join(", ")}` : "this chat";
  return out.length > 0 ? out.join(", ") : "Sprouts only";
}

/** The card for "run the X sprout", from the saved definition, its pending todos, and whether a
 * watch's seen-set is seeded. `home` = homeDestination's wording for a Home post; `hold` = what keeps it
 * from starting now (`runHold`). */
export function planSproutRun(r: Routine, pendingCount: number, seeded: boolean, home = homeDestination("Bean"), hold?: RunHold): { plan: SproutRunPlan } | { blocked: SproutRunBlock } {
  if (r.watch && !r.enabled) return { blocked: seeded ? "off" : "review" };
  const action = sproutTriggerAction(r, pendingCount);
  if (action === "run" && r.todoDriven && pendingCount === 0) return { blocked: "empty" };
  const w = r.watch;
  // Guards alone don't stop a watch with steps from being checked: what it finds just waits in its queue.
  const held = hold && (action === "run" || hold.group || r.steps.length === 0) ? { text: hold.text, canForce: hold.canForce } : undefined;
  const then = action === "run" ? [...new Set(coordinationOf(r).then.map((e) => e.target))] : [];
  const actionLine = action === "check" && w
    ? `Checks ${w.kind === "feed" ? w.url : "its command"} now${w.window ? ", even outside its window" : ""}`
    : r.todoDriven ? `Works through ${plural(pendingCount, "queued todo")}` : "Runs its steps once now";
  return {
    plan: {
      routine: r.name, action, actionLine, resultsTo: sproutResultsTo(r, action, home),
      paused: !r.enabled, queuesNew: Boolean(w && r.steps.length > 0),
      ...(held ? { held } : {}), ...(action === "run" && r.todoDriven ? { todoDriven: true as const } : {}), ...(then.length > 0 ? { thenTargets: then } : {}),
    },
  };
}

/** What a tap on a set-time card came to, in words; every refusal starts nothing. */
export function runOnceResultText(plan: Pick<SproutRunPlan, "routine" | "once">, r: SproutRunOnceResult | { status: "unknown" }): string {
  if (r.status === "scheduled") return `Scheduled for ${plan.once?.when ?? r.at}`;
  if (r.status === "unknown") return RUN_ONCE_UNKNOWN;
  const why = r.status === "cancelled" ? "it was cancelled" : {
    missing: `there's no sprout named "${plan.routine}" anymore`,
    invalid: r.detail ?? "that time has passed or isn't allowed",
    standby: "another Bean process runs the sprouts for this data directory",
    failed: "it couldn't be saved",
    unavailable: "Bean's sprout scheduler isn't reachable",
    unsupported: `${plan.routine} can't run at a set time any more`,
    changed: "its pending run changed since this card",
  }[r.reason];
  return `Not scheduled: ${why}. Ask me again if you still want it.`;
}
/** The answer to a tap was lost: it may have gone through, so the card isn't offered again. */
export const RUN_ONCE_UNKNOWN = "May have been scheduled, check Sprouts";

/** A check's result as one short line: "3 new — queued", "nothing new", or the error. */
export function sproutCheckText(result: { newItems: number; error?: string }, queuesNew: boolean): string {
  if (result.error) return result.error;
  if (result.newItems === 0) return "nothing new";
  return `${result.newItems} new — ${queuesNew ? "queued" : "sent"}`;
}

/** The one fixed line a chat posts when a run it started ends — never step output.
 * `interrupted` = Bean restarted before the run ended; nothing was re-run. */
export function sproutFinishText(name: string, status: RunStatus | "interrupted"): string {
  if (status === "ok") return `${name} finished ✓`;
  if (status === "interrupted") return `${name} was interrupted ✗ · Bean restarted before it finished, nothing was re-run`;
  return status === "needs-attention" ? `${name} needs attention ⚠` : `${name} failed ✗ · see Dashboard`;
}

/** Run or check a sprout for a chat, the result going to `origin` (`channel` absent = the
 * owner's DM; `actor` = who tapped; `force` = past a hold, once). What a bot's `routines.sprouts.trigger` is; the scheduler
 * host records the dispatch (`withDispatch`, dispatch-store.ts) and names it by `jobId`. */
export type SproutTrigger = (name: string, action: "run" | "check", origin: SproutOrigin, force?: boolean) => Promise<TriggerResult & { jobId?: string }>;
/** `keepBrief: false` = an off-the-record desktop chat: the dispatch never stores the run's brief. */
export interface SproutOrigin { channel?: string; actor?: string; keepBrief?: boolean }
