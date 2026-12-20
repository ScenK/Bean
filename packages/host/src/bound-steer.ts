import { realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { composePrompt, liveImagesDirFor, type BoundAckResult, type BoundStart, type BoundSteer, type BoundStop, type ChatTurn, type Skill, type TurnSurface } from "@bean/core";
import type { BoundAnswer, BoundStartRequest, LiveBinding } from "./live-tasks.js";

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

export interface BoundStartDeps extends Pick<BoundRequestDeps, "binding" | "turnAt"> {
  /** The skills Bean has now (the card's pick must still be one). */
  skills: () => Promise<readonly Skill[]>;
  /** live-tasks' boundStart, given the chat holding the binding's desk chat (undefined = none: detached). */
  start: (b: LiveBinding, req: BoundStartRequest) => Promise<BoundAckResult>;
}

/** Discord's start or resume in a linked thread (#1586): the binding as for a steer, the opening line read from the
 * log by seq (a Discord-written user row only), the skill re-checked here; CLI, model and project in live-tasks. */
export async function answerBoundStart(req: BoundStart, deps: BoundStartDeps): Promise<BoundAckResult> {
  const b = deps.binding(req.conversationId);
  if (!b || b.generation !== req.generation) return { refused: "stale-generation" };
  if (req.action === "resume") return deps.start(b, { action: "resume", ...(req.sessionId !== undefined ? { cliId: req.sessionId } : {}) });
  const sel = req.selection;
  if (!sel) return { refused: "invalid-selection" };
  let text = "";
  if (req.seq !== undefined) {
    const row = deps.turnAt(req.conversationId, req.seq);
    if (!row || row.role !== "user" || row.surface !== "discord") return { refused: "stale-generation" };
    text = steerText(row.content, false);
  }
  let skill: Skill | undefined;
  if (sel.skill !== undefined) {
    skill = (await deps.skills()).find((s) => s.name === sel.skill);
    // opencode can't drive the browser a browser skill needs (the bot's own card check).
    if (!skill || (skill.browser && sel.cli === "opencode")) return { refused: "invalid-selection" };
  }
  return deps.start(b, {
    action: "start", cli: sel.cli, projectPath: sel.project ?? "", ask: skill ? composePrompt(skill, text) : text,
    ...(sel.model !== undefined ? { model: sel.model } : {}), ...(skill ? { label: `▶ ${skill.name}${text ? ` — ${text}` : ""}` } : {}),
  });
}
