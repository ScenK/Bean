import type { ChatopsBot, ChatopsState } from "@bean/host";
import { BOT_ORDER } from "./chatops-tray-menu.js";

// The tray menu on a remote core (#1542): built synchronously on a click, so it can't wait on SSH. This
// cache holds what the menu shows — the core's bot states and its waiting skill-proposal count — filled
// by calls made while attached, and cleared on every detach. Only the wire: never ~/.bean or bean.db
// (Away mode is local-DB only and isn't offered on a remote core).

/** How often an attached shell re-reads the core's waiting proposals. */
export const PROPOSALS_POLL_MS = 60_000;
/** A count older than this (lost polls) isn't shown: no row beats a wrong one. */
export const PROPOSALS_STALE_MS = 2 * 60_000;
/** A Start/Stop whose `chatops` event never comes stops reading "Starting…" after this. */
export const BOT_PENDING_MS = 15_000;
/** Same window as the local tray and Settings: a bot's error shows this long after it first appeared. */
export const CHATOPS_ERROR_DISPLAY_MS = 3000;

export type RemoteBotRow = ChatopsState & { pending?: "Starting…" | "Stopping…" };

const isState = (v: unknown): v is ChatopsState => typeof v === "object" && v !== null
  && typeof (v as ChatopsState).running === "boolean" && typeof (v as ChatopsState).enabled === "boolean";
const clean = (s: ChatopsState): ChatopsState => ({
  running: s.running, enabled: s.enabled, ...(typeof s.error === "string" && s.error ? { error: s.error } : {}),
});

export function createRemoteTray(deps: {
  call: (op: string, args: unknown[]) => Promise<unknown>;
  /** The attached core runs this op (handshake-checked). */
  supports: (op: string) => boolean;
  /** A Start/Stop failed: the menu has closed by then, so the error is also said out loud. */
  onToggleError: (bot: ChatopsBot, message: string) => void;
  now?: () => number;
  timers?: { setInterval: typeof setInterval; clearInterval: typeof clearInterval; setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
}) {
  const now = deps.now ?? Date.now;
  const t = deps.timers ?? { setInterval, clearInterval, setTimeout, clearTimeout };
  /** Bumped on every attach and detach: a reply from an earlier connection is dropped. */
  let generation = 0;
  let attached = false;
  let poll: ReturnType<typeof setInterval> | undefined;
  let bots: Partial<Record<ChatopsBot, ChatopsState>> = {};
  /** Per bot, bumped on each live event: a status reply sent before it can't overwrite it. */
  const seq: Record<ChatopsBot, number> = { discord: 0, teams: 0 };
  const errorSince: Partial<Record<ChatopsBot, number>> = {};
  const pending: Partial<Record<ChatopsBot, { label: NonNullable<RemoteBotRow["pending"]>; timer: ReturnType<typeof setTimeout> }>> = {};
  let proposals: { count: number; updatedAt: number } | undefined;
  let proposalsRead = 0;

  const clearPending = (bot: ChatopsBot): void => {
    const p = pending[bot];
    if (p) t.clearTimeout(p.timer);
    delete pending[bot];
  };
  const setBot = (bot: ChatopsBot, s: ChatopsState): void => {
    const prev = bots[bot]?.error;
    bots[bot] = clean(s);
    if (!bots[bot]!.error) delete errorSince[bot];
    else if (bots[bot]!.error !== prev || errorSince[bot] === undefined) errorSince[bot] = now();
  };

  const seedBots = (): void => {
    if (!attached || !deps.supports("chatopsStatus")) return;
    const g = generation;
    const sent = { ...seq };
    deps.call("chatopsStatus", []).then((reply) => {
      if (g !== generation || typeof reply !== "object" || reply === null) return;
      for (const bot of BOT_ORDER) {
        const s = (reply as Record<string, unknown>)[bot];
        if (seq[bot] === sent[bot] && isState(s)) setBot(bot, s);
      }
    }, () => {});
  };
  const refreshProposals = (): void => {
    if (!attached || !deps.supports("skillProposalsList")) return;
    const g = generation;
    const mine = ++proposalsRead;
    // The host answers `{ pending, applied }`; only the pending ones wait for review.
    deps.call("skillProposalsList", []).then((reply) => {
      const list = typeof reply === "object" && reply !== null ? (reply as { pending?: unknown }).pending : undefined;
      if (g === generation && mine === proposalsRead && Array.isArray(list)) proposals = { count: list.length, updatedAt: now() };
    }, () => {});
  };

  return {
    attached(): void {
      generation++;
      attached = true;
      t.clearInterval(poll);
      poll = t.setInterval(refreshProposals, PROPOSALS_POLL_MS);
      seedBots();
      refreshProposals();
    },
    /** Disconnected, taken over, busy or mismatched: nothing cached survives. */
    detached(): void {
      generation++;
      attached = false;
      t.clearInterval(poll);
      poll = undefined;
      bots = {};
      proposals = undefined;
      for (const bot of BOT_ORDER) { clearPending(bot); delete errorSince[bot]; }
    },
    /** A tray click: refresh in the background for the next open (this one shows the cache). */
    refresh(): void {
      if (BOT_ORDER.some((bot) => !bots[bot])) seedBots();
      refreshProposals();
    },
    /** The core's live `chatops` event (already contract-checked). */
    onChatopsEvent(e: unknown): void {
      if (!attached || typeof e !== "object" || e === null) return;
      const bot = (e as { bot?: unknown }).bot;
      if ((bot !== "discord" && bot !== "teams") || !isState(e)) return;
      seq[bot]++;
      const waiting = pending[bot] !== undefined;
      clearPending(bot);
      setBot(bot, e);
      // A Start the core accepted can still fail to launch (no bot config): that error comes as this event.
      if (waiting && bots[bot]!.error) deps.onToggleError(bot, bots[bot]!.error!);
    },
    /** `n Skill Proposals Waiting` — 0 (no row) unless attached with a fresh count. */
    proposalCount(): number {
      return attached && proposals && now() - proposals.updatedAt <= PROPOSALS_STALE_MS ? proposals.count : 0;
    },
    /** Each bot's row, or undefined while the core can't say (no submenu then). */
    botRows(): Record<ChatopsBot, RemoteBotRow> | undefined {
      if (!attached || !deps.supports("chatopsStatus") || !bots.discord || !bots.teams) return undefined;
      const row = (bot: ChatopsBot): RemoteBotRow => {
        const s = bots[bot]!;
        const since = errorSince[bot];
        const shown = s.error && since !== undefined && now() - since > CHATOPS_ERROR_DISPLAY_MS ? { running: s.running, enabled: s.enabled } : s;
        const p = pending[bot];
        return p ? { ...shown, pending: p.label } : shown;
      };
      return { discord: row("discord"), teams: row("teams") };
    },
    canToggle(start: boolean): boolean {
      return attached && deps.supports(start ? "chatopsStart" : "chatopsStop");
    },
    /** Start or stop a bot on the core; never awaited by the menu. */
    toggle(bot: ChatopsBot, start: boolean): void {
      if (!attached || pending[bot] || !deps.supports(start ? "chatopsStart" : "chatopsStop")) return;
      const g = generation;
      pending[bot] = { label: start ? "Starting…" : "Stopping…", timer: t.setTimeout(() => { delete pending[bot]; }, BOT_PENDING_MS) };
      deps.call(start ? "chatopsStart" : "chatopsStop", [bot]).then(() => {}, (err: unknown) => {
        if (g !== generation) return;
        clearPending(bot);
        const message = err instanceof Error ? err.message : String(err);
        const s = bots[bot] ?? { running: false, enabled: false };
        setBot(bot, { ...s, error: message });
        deps.onToggleError(bot, message);
      });
    },
  };
}

export type RemoteTray = ReturnType<typeof createRemoteTray>;
