import { realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { liveImagesDirFor, type BoundAckResult, type BoundSteer, type BoundStop, type ChatTurn, type TurnSurface } from "@bean/core";
import type { BoundAnswer, LiveBinding } from "./live-tasks.js";

// The host's side of Discord steering a linked chat's host-held session (#1585). The bot sends ids
// only: the host re-checks the binding's generation, reads the owner's line from the thread's log by
// seq, checks staged image paths, pauses the chat's running plan, then hands the line to the thread
// agent. See .memory/project-live-sessions.md.

/** The plan card's reason when a Discord steer pauses it. */
export const PLAN_PAUSED_FROM_DISCORD = "Plan paused — you sent a message from Discord.";
/** The plan card's reason when a Discord `stop` ends it. */
export const PLAN_STOPPED_FROM_DISCORD = "Stopped from Discord.";

export interface BoundRequestDeps {
  /** The conversation's active binding (never a tombstone). */
  binding: (conversationId: string) => LiveBinding | undefined;
  /** One row of the conversation's log by seq (core turnAt). */
  turnAt: (conversationId: string, seq: number) => { role: ChatTurn["role"]; content: string; surface?: TurnSurface } | undefined;
  live: {
    boundMount: (b: LiveBinding, sessionId: string) => { mountId: string } | BoundAnswer;
    boundSend: (b: LiveBinding, sessionId: string, text: string, images?: readonly string[]) => BoundAnswer;
    boundStop: (b: LiveBinding, sessionId: string) => { mountId: string } | BoundAnswer;
  };
  /** The chat's running plan pauses (live-tasks mount id). */
  pausePlan: (mountId: string, reason: string) => void;
  /** The chat's running plan ends. */
  endPlan: (mountId: string, reason: string) => void;
  /** The bot's staging root (core liveImagesDirFor's); absent = its default. */
  imagesRoot?: string;
}

/** The owner's words in a bot-written row: its `[Name]: ` speaker line off, and (with images) the
 * `[image attached]` marker the bot saves in their place. */
export function steerText(content: string, withImages: boolean): string {
  const text = content.replace(/^\[[^\]\r\n]*\]: /, "");
  return withImages ? text.replace(/(^|\n)\[image attached\]$/, "") : text;
}

/** Whether `path` is a file the bot staged for this conversation (core liveImagesDirFor), links resolved. */
export function stagedImage(path: string, conversationId: string, root?: string): boolean {
  try {
    const real = realpathSync.native(path);
    return statSync(real).isFile() && dirname(real) === realpathSync.native(liveImagesDirFor(conversationId, root));
  } catch {
    return false;
  }
}

export function answerBoundRequest(req: BoundSteer | BoundStop, deps: BoundRequestDeps): BoundAckResult {
  const b = deps.binding(req.conversationId);
  if (!b || b.generation !== req.generation) return { refused: "stale-generation" };
  if (req.type === "bound-stop") {
    const r = deps.live.boundStop(b, req.sessionId);
    if (!("mountId" in r)) return r;
    if (r.mountId) deps.endPlan(r.mountId, PLAN_STOPPED_FROM_DISCORD);
    return { ok: true };
  }
  // Only the bot's own append of a Discord line: never a desk row, a summary or Bean's reply.
  const row = deps.turnAt(req.conversationId, req.seq);
  if (!row || row.role !== "user" || row.surface !== "discord") return { refused: "stale-generation" };
  const images = (req.images ?? []).filter((p) => {
    const ok = stagedImage(p, req.conversationId, deps.imagesRoot);
    if (!ok) console.warn("bean: a bound steer named an image outside the staging dir; dropped");
    return ok;
  });
  const at = deps.live.boundMount(b, req.sessionId);
  if (!("mountId" in at)) return at;
  // Before the steer goes in, so the plan's next step can't race it to the agent.
  if (at.mountId) deps.pausePlan(at.mountId, PLAN_PAUSED_FROM_DISCORD);
  return deps.live.boundSend(b, req.sessionId, steerText(row.content, req.images !== undefined), images);
}
