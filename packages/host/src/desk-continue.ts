import {
  activePlan, checkKeyedTurns, handoffItems, keyedTurns, modelHistory, sinceSummary, userTargets, ConversationCatalog, desktopTurnKey, findDelegateRun, isLiveCli, recordDelegateSession, MAX_CONTINUE_TITLE, MAX_EXCERPT_FIELD, MAX_SEED_CHARS, MAX_SEED_TURNS,
  type ChatItem, type DeskContinueBody, type DeskContinueLinkBody, type LiveCli, type DeskContinueRefusal, type DeskContinueResult, type DeskExcerpt, type DeskRefusal, type DeskSeed, type Destination,
} from "@bean/core";
import type { BoundView } from "./chat.js";
import { buildCarryTail } from "./live-tasks.js";

// Continue in Discord (#697): the desktop side of desk-continue (core chatops/desk.ts, bot side #695).
// An older shell's plain Continue: the renderer names a channel, a title and its recent chat; the host checks
// the channel is a known Discord channel and keeps a chat to one request at a time. This build's shell links
// instead (buildDeskLinkHandlers), an agent chat too — its session no longer moves (#1587).

/** What the renderer sends. `sessionId` = an older shell's agent mode, refused since #1587. */
/** `summary` = the plain chat's latest summary, carried when its older messages don't fit. */
/** `lastAsk` / `lastFinal` = the visible transcript's last exchange, posted in the thread (#1189). */
export interface DeskContinueRequest { channelId: string; title: string; history?: unknown; summary?: unknown; sessionId?: string; lastAsk?: unknown; lastFinal?: unknown }

/** The bot's ack, or why there was none. */
export type DeskContinueReply = DeskContinueResult | { failed: string };

export interface DeskContinueDeps {
  listDestinations: () => Destination[];
  /** The host's bots.deskContinue for the Discord bot — rejects when it isn't running or doesn't ack. */
  deskContinue: (body: DeskContinueBody) => Promise<DeskContinueResult>;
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
  return async (owner: { mountId: string }, incognito: boolean, raw: unknown): Promise<DeskContinueReply> => {
    const req = raw as Partial<DeskContinueRequest> | null;
    if (!req || typeof req.channelId !== "string" || typeof req.title !== "string") return failed("Invalid request.");
    const title = req.title.trim();
    if (!title || title.length > MAX_CONTINUE_TITLE) return failed(`The thread title needs 1–${MAX_CONTINUE_TITLE} characters.`);
    if (incognito) return failed("Off-the-record chats can't continue in Discord.");
    if (req.sessionId !== undefined) return failed("Update this Bean app to continue an agent chat in Discord.");
    const channel = deps.listDestinations().find((d) => d.surface === "discord" && d.kind === "channel" && d.conversationId === req.channelId);
    if (!channel) return failed("Pick a Discord channel Bean knows.");
    if (inFlight.has(owner.mountId)) return failed("This chat is already being continued.");
    const planBlock = await deps.planHandover?.(owner.mountId);
    if (planBlock) return failed(planBlock);
    if (inFlight.has(owner.mountId)) return failed("This chat is already being continued.");
    inFlight.add(owner.mountId);
    try {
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

/** Continue in Discord (#1579): what the renderer sends. The context that goes along is read from the chat's room (#1944). `threadAgent`
 * (#1587) = an agent chat's addressed CLI: the thread is catalogued as its session's, which keeps running here. */
export interface DeskContinueLinkRequest { channelId: string; title: string; threadAgent?: unknown }

/** A link's answer: `linked` = the chat is bound (its view, as `chatThreadGet` shows it); `unlinked` = a
 * thread opened but the link didn't commit (Retry link); `unknown` = no answer, and no binding on a re-read
 * (Check again). A refusal or `failed` = nothing happened. */
export type DeskLinkReply =
  | { linked: BoundView } | { unlinked: { threadId: string } } | { unknown: true }
  | { refused: DeskRefusal | DeskContinueRefusal } | { failed: string };

export interface DeskLinkDeps {
  listDestinations: () => Destination[];
  /** The host's bots.deskContinueLink for the Discord bot — rejects when it isn't running or doesn't ack. */
  send: (body: DeskContinueLinkBody) => Promise<DeskContinueResult>;
  /** The chat's pinned thread id (its `desktopId`), once saved. */
  pinned: (mountId: string) => string | undefined;
  /** The chat's binding, re-read now (`threads.bindingOf`). */
  bound: (mountId: string) => BoundView | undefined;
  /** The CLI id of the chat's open session of that CLI, once reported (`liveTasks.cliIdOf`). */
  cliIdOf?: (mountId: string, cli: LiveCli) => string | undefined;
  /** The chat's transcript, from its room. */
  items: (mountId: string) => readonly ChatItem[];
}

/** What the thread opens with (#1189): the owner's last ask to `agent` and its last finished reply (Bean's when no agent) — another
 * agent's exchange never stands in for it (#1452). None while a plan runs, whose steps stay off the thread (#1587). */
export function linkExcerpt(items: ChatItem[], agent?: LiveCli): DeskExcerpt {
  if (activePlan(items)) return {};
  // Who an ask went to is read off the row: a multi-recipient row has no `to` on the wire.
  const asked = items.findLast((it) => it.kind === "user" && userTargets(it).includes(agent ?? "bean"));
  return excerptOf({
    lastAsk: asked && handoffItems([asked])[0]?.text,
    lastFinal: handoffItems(items).findLast((h) => h.role === "reply" && h.agent === agent)?.text,
  });
}

/** The newest turns that fit the seed caps, plus the summary (cut to the budget if it alone overflows). */
export function linkSeed(summary: unknown, turns: unknown): DeskSeed {
  const sum = typeof summary === "string" && summary.trim() ? summary.slice(0, MAX_SEED_CHARS) : undefined;
  let budget = MAX_SEED_CHARS - (sum?.length ?? 0);
  const out: DeskSeed["turns"] = [];
  const all = checkKeyedTurns(Array.isArray(turns) ? turns : []);
  for (let i = all.length - 1; i >= 0 && out.length < MAX_SEED_TURNS; i--) {
    const t = all[i]!;
    if (t.content.length > budget) break;
    budget -= t.content.length;
    out.unshift({ key: desktopTurnKey(t.key), role: t.role, content: t.content });
  }
  return { ...(sum ? { summary: sum } : {}), turns: out };
}

export function buildDeskLinkHandlers(deps: DeskLinkDeps) {
  const inFlight = new Set<string>();
  // The last request per chat until it links or the chat is released: Retry link resends it.
  const kept = new Map<string, DeskContinueLinkBody>();
  const settle = async (mountId: string, body: DeskContinueLinkBody): Promise<DeskLinkReply> => {
    inFlight.add(mountId);
    try {
      let r: DeskContinueResult | undefined;
      try { r = await deps.send(body); } catch { r = undefined; }
      if (r && "refused" in r) {
        if (!body.threadId) kept.delete(mountId);
        return { refused: r.refused };
      }
      // Whatever the ack said (or didn't — a timeout may hide a late commit), the binding decides.
      const view = deps.bound(mountId);
      if (view) {
        kept.delete(mountId);
        return { linked: view };
      }
      if (r && "partial" in r) {
        kept.set(mountId, { ...body, threadId: r.threadId });
        return { unlinked: { threadId: r.threadId } };
      }
      return { unknown: true };
    } finally {
      inFlight.delete(mountId);
    }
  };
  return {
    /** A link is on its way: it may still bind this chat. */
    linking: (mountId: string): boolean => inFlight.has(mountId),
    link: async (mountId: string, incognito: boolean, raw: unknown): Promise<DeskLinkReply> => {
      const req = raw as Partial<DeskContinueLinkRequest> | null;
      if (!req || typeof req.channelId !== "string" || typeof req.title !== "string") return { failed: "Invalid request." };
      const title = req.title.trim();
      if (!title || title.length > MAX_CONTINUE_TITLE) return { failed: `The thread title needs 1–${MAX_CONTINUE_TITLE} characters.` };
      if (incognito) return { failed: "Off-the-record chats can't continue in Discord." };
      const channel = deps.listDestinations().find((d) => d.surface === "discord" && d.kind === "channel" && d.conversationId === req.channelId);
      if (!channel) return { failed: "Pick a Discord channel Bean knows." };
      if (req.threadAgent !== undefined && !isLiveCli(req.threadAgent)) return { failed: "Invalid request." };
      const desktopId = deps.pinned(mountId);
      if (!desktopId) return { failed: "Nothing to continue yet." };
      if (inFlight.has(mountId)) return { failed: "This chat is already being continued." };
      if (deps.bound(mountId)) return { failed: "This chat is already linked to a Discord thread." };
      const agent = req.threadAgent as LiveCli | undefined;
      const cliId = agent && deps.cliIdOf?.(mountId, agent);
      const items = [...deps.items(mountId)];
      const body: DeskContinueLinkBody = {
        desktopId, channelId: channel.conversationId, title, seed: linkSeed(modelHistory(items).summary, keyedTurns(sinceSummary(items))), ...linkExcerpt(items, agent),
        ...(agent ? { threadAgent: agent, ...(cliId ? { sessionId: cliId } : {}) } : {}),
      };
      kept.set(mountId, body);
      return settle(mountId, body);
    },
    /** Retry link / Check again: resends the kept request to the thread it opened (`unlinked`), or only
     * re-reads the binding (`unknown`) — never a new thread on an unknown outcome. */
    relink: async (mountId: string, incognito: boolean): Promise<DeskLinkReply> => {
      // Gone off the record since: the kept seed is dropped, never linked.
      if (incognito) {
        kept.delete(mountId);
        return { failed: "Off-the-record chats can't continue in Discord." };
      }
      if (inFlight.has(mountId)) return { failed: "This chat is already being continued." };
      const view = deps.bound(mountId);
      if (view) {
        kept.delete(mountId);
        return { linked: view };
      }
      const body = kept.get(mountId);
      if (!body?.threadId) {
        kept.delete(mountId);
        return { failed: "It isn't linked — continue in Discord again." };
      }
      return settle(mountId, body);
    },
    release: (mountId: string): void => { kept.delete(mountId); },
  };
}

/** Unlink with no session running (#1587): the chat's last session (`cliId`) gets a `discord` delegate_runs row
 * and becomes the thread's catalogued session, so the thread's Continue live resumes it in the bot. The newest row
 * owns a session, so the desk's own receipt for it refuses from then on. False = no usable record. */
export function unlinkReceipt(dbFile: string, cliId: string, conversationId: string): boolean {
  const d = findDelegateRun(dbFile, cliId, undefined, "desktop");
  const found = "run" in d ? d : findDelegateRun(dbFile, cliId);
  if (!("run" in found)) return false;
  if (found.run.surface !== "discord" && !recordDelegateSession(dbFile, { ...found.run, surface: "discord" })) return false;
  new ConversationCatalog(dbFile, "discord").setLiveSession(conversationId, found.run.cli, cliId);
  return true;
}
