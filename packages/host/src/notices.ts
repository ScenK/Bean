import type { ConverseResult } from "@bean/core";
import type { ReplyPush, SproutPush } from "./chat.js";
import type { DelegateEvent } from "./delegate-tasks.js";
import type { LiveEvent } from "./live-tasks.js";
import type { PlanStateEvent } from "./plan-tasks.js";
import { preview } from "./preview.js";
import type { MountPushKind } from "./shell-ops.js";

export type Notice = { key: string; body: string };

/** A chat plan's desktop notification (#1456), from its mount's `plan` push — fixed wording only: no
 * agent output, command output or note body ever reaches the OS notification center. Notifies on the
 * finish and on a pause/failure the user didn't cause; never on their own Pause, Stop or steering. */
export function planNotice(e: PlanStateEvent): Notice | undefined {
  if (e.cause !== "system") return undefined;
  const n = e.steps.length;
  if (e.state === "done") return { key: `${e.planId}:done`, body: `Plan finished · ${n} step${n === 1 ? "" : "s"}` };
  if ((e.state === "paused" || e.state === "checkpoint") && e.stepIndex !== null) {
    // Once per pause: a remote replay of the same state (same generation) never notifies twice.
    return { key: `${e.planId}:${e.generation}:${e.stepIndex}`, body: e.state === "checkpoint" ? `Plan waiting for approval at step ${e.stepIndex + 1}` : `Plan paused at step ${e.stepIndex + 1}` };
  }
  if (e.state === "failed") return { key: `${e.planId}:failed`, body: "Plan stopped — a step failed" };
  return undefined;
}

/** A chat delegate run's desktop notification (#1561), from its mount's `delegate` push — same fixed,
 * output-free wording rule as plans. Only a run that ended on its own: the user's Stop is `cancelled`. */
export function delegateNotice(e: DelegateEvent): Notice | undefined {
  if (e.type === "done") return { key: e.taskId, body: "Agent run finished" };
  if (e.type === "failed") return { key: e.taskId, body: "Agent run failed" };
  return undefined;
}

const WAITS = "Waiting for your OK";
const asksOwner = (r: ConverseResult): boolean => Object.entries(r).some(([k, v]) => k.startsWith("proposed") && v !== undefined);

/** What a phone that isn't looking hears of its chat, from any mount push. Unlike the Mac's own notices it says
 * what was answered, as a chat app does. `offRecord` = an off-the-record chat: never its words. */
export function phoneNotice(kind: MountPushKind, payload: unknown, offRecord: boolean): (Notice & { waits?: string }) | undefined {
  const said = (text: string, or: string): string => (offRecord ? "" : preview(text)) || or;
  if (kind === "plan") return planNotice(payload as PlanStateEvent);
  if (kind === "delegate") return delegateNotice(payload as DelegateEvent);
  if (kind === "live") {
    const e = payload as LiveEvent;
    if (e.type !== "turn" || e.interrupted) return undefined;
    return { key: `${e.sessionId}:${e.seq}`, body: e.failed !== undefined ? "The agent's turn failed" : said(e.result, "The agent answered") };
  }
  if (kind === "sprout") {
    const e = payload as SproutPush;
    return "status" in e ? { key: e.jobId, body: e.status === "ok" ? "The sprout finished" : "The sprout needs a look" } : undefined;
  }
  if (kind === "reply") {
    const e = payload as ReplyPush;
    if (!e.result || e.result.error !== undefined) return { key: e.turnId, body: "Your message wasn't answered" };
    const waits = asksOwner(e.result);
    return { key: e.turnId, body: said(e.result.reply, waits ? WAITS : "New reply"), ...(waits ? { waits: WAITS } : {}) };
  }
  return undefined;
}
