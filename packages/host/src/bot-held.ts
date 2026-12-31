import type { DeviceKind, DeskAckResult, DeskRefusal, ReleaseAckResult, ReleaseRefusal } from "@bean/core";

// An adopted thread whose session the Discord bot still runs (#1589): the desk steers it through the bot's
// desk-turn (pinned to the binding's generation), and moves it here once it's idle (release-live).

/** The linked thread a chat is bound to, under its current generation. */
export type BoundThread = { conversationId: string; generation: string };

export interface BotHeldDeps {
  /** The chat's bound thread (undefined = not bound, or bound under a changed owner). */
  boundOf: (chatId: string) => BoundThread | undefined;
  /** The Discord bot runs a live session in that thread now (its activity mirror). */
  botHolds: (conversationId: string) => boolean;
  /** The thread's catalogued CLI session id (the one the bot runs or last ran). */
  sessionOf: (conversationId: string) => string | undefined;
  /** release-live; rejects when the bot isn't running, exits or doesn't answer in time. */
  release: (conversationId: string, generation: string) => Promise<ReleaseAckResult>;
  /** The session's newest `delegate_runs` row is a desktop one (the bot's hand-over landed). */
  isDesktopRun: (cliId: string) => boolean;
  /** desk-turn with the binding's generation. */
  deskTurn: (conversationId: string, text: string, generation: string, device?: DeviceKind) => Promise<DeskAckResult>;
}

/** Why a hand-over didn't happen, worded for the desk. */
export const HAND_OVER_REFUSED: Record<ReleaseRefusal | "unreachable", string> = {
  busy: "It's mid-task in Discord — Continue live here once it's idle.",
  resuming: "Discord is reopening that session right now — try again in a moment.",
  "no-record": "The Discord bot has no record of that session — it can't move here.",
  "stale-generation": "This chat isn't linked to that thread any more.",
  unreachable: "The Discord bot didn't confirm the hand-over — try again in a moment.",
};

const STEER_REFUSED: Partial<Record<DeskRefusal, string>> = {
  "no-session": "That session has ended in Discord — Continue live moves it out of Discord.",
  "stale-generation": "This chat isn't linked to that thread any more — nothing was sent.",
  "queue-full": "The session has too many messages queued — try again in a moment.",
  "channel-busy": "Someone else is driving that session in Discord — nothing was sent.",
  "bot-busy": "The Discord bot is busy with other desk messages — try again in a moment.",
  "post-failed": "Couldn't post the message in the thread — nothing was sent.",
  "too-long": "Too long for Discord — nothing was sent.",
};

export function createBotHeld(deps: BotHeldDeps): {
  handOver: (chatId: string, cliId: string) => Promise<ReleaseRefusal | "unreachable" | undefined> | undefined;
  handOverThread: (t: BoundThread, cliId: string) => Promise<ReleaseRefusal | "unreachable" | undefined>;
  steer: (chatId: string, text: unknown, generation?: string, device?: DeviceKind) => Promise<{ ok: true } | { error: string }>;
} {
  // One hand-over per thread at a time: concurrent asks (the desk's Continue live and a forwarded /continue)
  // share it, and then race only for the resume, which takes one session id once.
  const inFlight = new Map<string, Promise<ReleaseRefusal | "unreachable" | undefined>>();
  const run = async (t: BoundThread, cliId: string): Promise<ReleaseRefusal | "unreachable" | undefined> => {
    let r: ReleaseAckResult | undefined;
    try {
      r = await deps.release(t.conversationId, t.generation);
    } catch {
      r = undefined; // a lost ack: the newest row says whether it went through
    }
    if (r && "refused" in r) return r.refused;
    return deps.isDesktopRun(cliId) ? undefined : "unreachable";
  };
  const handOverThread = (t: BoundThread, cliId: string): Promise<ReleaseRefusal | "unreachable" | undefined> => {
    let p = inFlight.get(t.conversationId);
    if (!p) {
      p = run(t, cliId).finally(() => inFlight.delete(t.conversationId));
      inFlight.set(t.conversationId, p);
    }
    return p;
  };
  return {
    /** Before a desk resume of `cliId`: undefined = not the bot-held session (resume as usual); else the hand-over's
     * outcome (undefined = it's the desk's now). */
    handOver(chatId, cliId) {
      const t = deps.boundOf(chatId);
      if (!t || !deps.botHolds(t.conversationId) || deps.sessionOf(t.conversationId) !== cliId) return undefined;
      return handOverThread(t, cliId);
    },
    handOverThread,
    /** A desk message (or `stop`) to the session the bot holds in this chat's thread. `generation` = the link it was typed under. */
    async steer(chatId, text, generation, device) {
      if (typeof text !== "string" || !text.trim()) return { error: "Nothing to send." };
      const t = deps.boundOf(chatId);
      if (generation !== undefined && t?.generation !== generation) return { error: STEER_REFUSED["stale-generation"]! };
      if (!t || !deps.botHolds(t.conversationId)) return { error: STEER_REFUSED["no-session"]! };
      let r: DeskAckResult;
      try {
        r = await deps.deskTurn(t.conversationId, text, t.generation, device);
      } catch {
        return { error: "The Discord bot didn't confirm that — check the thread before sending it again." };
      }
      return "refused" in r ? { error: STEER_REFUSED[r.refused] ?? "The Discord bot refused that — nothing was sent." } : { ok: true };
    },
  };
}
