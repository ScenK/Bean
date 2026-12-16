import { MAX_CONTINUE_TITLE, MAX_EXCERPT_FIELD, type DeskContinueBody, type DeskExcerpt, type DeskContinueResult, type Destination } from "@bean/core";
import { buildCarryTail, type LiveHandover, type LiveOwner } from "./live-tasks.js";

// Continue in Discord (#697): the desktop side of desk-continue (core chatops/desk.ts, bot side #695/#696).
// The renderer names a channel, a title, and either its recent chat (plain) or its agent session;
// the host checks the channel is a known Discord channel, keeps a chat to one request at a time, and for
// an agent session stops it and waits for its exit before the bot resumes it (one owner at a time).

/** What the renderer sends. `sessionId` = Bean's own id of this chat's live session (agent mode). */
/** `summary` = the plain chat's latest summary, carried when its older messages don't fit. */
/** `lastAsk` / `lastFinal` = the visible transcript's last exchange, posted in the thread (#1189). */
export interface DeskContinueRequest { channelId: string; title: string; history?: unknown; summary?: unknown; sessionId?: string; lastAsk?: unknown; lastFinal?: unknown }

/** The bot's ack, or why there was none. */
export type DeskContinueReply = DeskContinueResult | { failed: string };

export interface DeskContinueDeps {
  listDestinations: () => Destination[];
  /** The host's bots.deskContinue for the Discord bot — rejects when it isn't running or doesn't ack. */
  deskContinue: (body: DeskContinueBody) => Promise<DeskContinueResult>;
  handover: (owner: LiveOwner, sessionId: unknown) => Promise<LiveHandover>;
  /** The chat's plan (#1455): why it can't move now (running), else undefined — a paused plan is ended
   * (its command reaped) before this resolves. Nothing of the plan moves to Discord. */
  planHandover?: (mountId: string) => Promise<string | undefined>;
}

const failed = (failed: string): DeskContinueReply => ({ failed });

/** The excerpt fields that are text, cut to the wire cap (the bot trims further to its budget). */
export function excerptOf(req: Partial<DeskContinueRequest>): DeskExcerpt {
  const out: DeskExcerpt = {};
  for (const k of ["lastAsk", "lastFinal"] as const) {
    const t = req[k];
    if (typeof t === "string" && t.trim()) out[k] = t.slice(0, MAX_EXCERPT_FIELD);
  }
  return out;
}

export function buildDeskContinueHandler(deps: DeskContinueDeps) {
  // Mounts with a request in flight: a double click sends one.
  const inFlight = new Set<string>();
  return async (owner: LiveOwner, incognito: boolean, raw: unknown): Promise<DeskContinueReply> => {
    const req = raw as Partial<DeskContinueRequest> | null;
    if (!req || typeof req.channelId !== "string" || typeof req.title !== "string") return failed("Invalid request.");
    const title = req.title.trim();
    if (!title || title.length > MAX_CONTINUE_TITLE) return failed(`The thread title needs 1–${MAX_CONTINUE_TITLE} characters.`);
    if (incognito) return failed("Off-the-record chats stay on this Mac.");
    const channel = deps.listDestinations().find((d) => d.surface === "discord" && d.kind === "channel" && d.conversationId === req.channelId);
    if (!channel) return failed("Pick a Discord channel Bean knows.");
    if (inFlight.has(owner.mountId)) return failed("This chat is already being continued.");
    const planBlock = await deps.planHandover?.(owner.mountId);
    if (planBlock) return failed(planBlock);
    if (inFlight.has(owner.mountId)) return failed("This chat is already being continued.");
    inFlight.add(owner.mountId);
    try {
      if (req.sessionId !== undefined) {
        const held = await deps.handover(owner, req.sessionId);
        if ("error" in held) return failed(held.error);
        try {
          return await deps.deskContinue({ mode: "agent", channelId: channel.conversationId, title, sessionId: held.cliId, ...excerptOf(req) });
        } finally {
          held.release();
        }
      }
      const { tail, count } = buildCarryTail(req.history, req.summary);
      if (count === 0) return failed("Nothing to carry over yet.");
      return await deps.deskContinue({ mode: "chat", channelId: channel.conversationId, title, tail, count, ...excerptOf(req) });
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.delete(owner.mountId);
    }
  };
}
