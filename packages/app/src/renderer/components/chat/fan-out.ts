import type { LiveCli } from "@bean/core";
import { ASK_LIMIT } from "@bean/core/handoff";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { userTargets, type AgentId, type ChatItem, type LiveStamp, type PerLive, type UserItem } from "../../shared/chat-types.js";
import { isLiveAgent } from "./agent-mode.js";

// Multi-`@` fan-out (#1512): one shared user row, one delivery ("leg") per live agent. Pure, so the
// acceptance rules test without a DOM; ChatSession owns the refs and the IPC.

export type DeliveryPhase = "awaiting" | "delivered" | "accepted" | "refused" | "unknown";
/** One agent's delivery of a fan-out row. `attempt` = this try (a Retry is a new one: anything the old
 * try answers late is ignored); `sessionKey` = the LiveState it rode on. `delivered` = a resumed
 * session acked the send but hasn't confirmed its receipt yet. `unknown` = the send's answer was lost
 * (a remote reconnect): never retried, refused or refilled automatically. */
export interface DeliveryState { attempt: string; sessionKey?: string; requestId?: string; phase: DeliveryPhase; reason?: string }
export type Legs = ReadonlyMap<LiveCli, DeliveryState>;

const NEXT: Record<DeliveryPhase, readonly DeliveryPhase[]> = {
  awaiting: ["delivered", "accepted", "refused", "unknown"],
  delivered: ["accepted", "refused"],
  accepted: [], refused: [], unknown: [],
};

/** `legs` with `agent`'s leg moved to `phase` — undefined when the answer is stale (another attempt's)
 * or the leg already settled (accepted / refused / unknown never move again). */
export function settleLeg(legs: Legs, agent: LiveCli, attempt: string, phase: DeliveryPhase, reason?: string): Map<LiveCli, DeliveryState> | undefined {
  const leg = legs.get(agent);
  if (!leg || leg.attempt !== attempt || !NEXT[leg.phase].includes(phase)) return undefined;
  return new Map(legs).set(agent, { ...leg, phase, ...(reason !== undefined ? { reason } : {}) });
}

/** Every leg definitively refused: the row leaves the transcript and the draft comes back. */
export const allRefused = (legs: Legs): boolean => legs.size > 0 && [...legs.values()].every((l) => l.phase === "refused");
export const accepted = (legs: Legs): LiveCli[] => [...legs].flatMap(([a, l]) => (l.phase === "accepted" ? [a] : []));

const names = (agents: readonly AgentId[]): string => agents.map((a) => AGENT_NAMES[a]).join(", ");

/** One leg's text: the ask, then who else got it. */
export const fanFrame = (ask: string, agent: LiveCli, all: readonly LiveCli[]): string =>
  `${ask}\n\n(Also sent to ${names(all.filter((a) => a !== agent))} — each replies separately.)`;

/** The synchronous all-or-nothing pre-flight for a multi-`@` send (`to` has 2+ recipients): the
 * composer hint that holds it, or undefined = it may go. `askFor` = the composed text one leg sends. */
export function fanBlocker(input: {
  to: readonly AgentId[]; bare: boolean; slash: boolean; images: boolean; enabled: readonly string[];
  exiting: (a: LiveCli) => boolean; askFor: (a: LiveCli) => string;
}): string | undefined {
  const { to } = input;
  if (to.includes("bean")) return `Message ${AGENT_NAMES.bean} separately for now.`;
  const live = to.filter(isLiveAgent);
  if (input.bare) return `Add a message to send to ${names(live)}.`;
  const off = live.filter((a) => !input.enabled.includes(a));
  if (off.length) return `${names(off)} ${off.length === 1 ? "isn't installed or is" : "aren't installed or are"} turned off in Settings.`;
  if (input.slash) return "Send /skills to one agent for now.";
  if (input.images) return "Send images to one agent for now.";
  const stopping = live.filter(input.exiting);
  if (stopping.length) return `${names(stopping)} ${stopping.length === 1 ? "is" : "are"} still stopping — send that again in a moment.`;
  const long = live.find((a) => input.askFor(a).length > ASK_LIMIT);
  return long ? `That message is too long to send (${input.askFor(long).length} of ${ASK_LIMIT} characters).` : undefined;
}

/** A user row readdressed to `targets` in its canonical form (one live agent = `to`/`live`, more =
 * `targets`/`lives`), keeping each kept agent's session stamp; `stamp` adds one for `add`. */
export function withTargets(it: UserItem, targets: readonly LiveCli[], add?: { agent: LiveCli; stamp?: LiveStamp }): UserItem {
  const { to: _t, live: _l, targets: _ts, lives: _ls, ...rest } = it;
  const lives: PerLive<LiveStamp> = {};
  for (const a of targets) {
    const s = a === add?.agent && add.stamp ? add.stamp : it.lives?.[a] ?? (it.to === a ? it.live : undefined);
    if (s) lives[a] = s;
  }
  if (targets.length === 1) {
    const only = targets[0]!;
    return { ...rest, to: only, ...(lives[only] ? { live: lives[only] } : {}) };
  }
  return { ...rest, targets: [...targets], ...(Object.keys(lives).length ? { lives } : {}) };
}

/** `cli`'s confirmed session on a row it was sent to (a row not — yet — addressed to it is unchanged). */
export function stampLive(it: UserItem, cli: LiveCli, stamp: LiveStamp): UserItem {
  const to = userTargets(it);
  if (!to.includes(cli)) return it;
  return to.length > 1 ? { ...it, lives: { ...it.lives, [cli]: stamp } } : { ...it, live: stamp };
}

/** What the shared transcript (Bean's history, handoffs, the save) sees of a fan-out row: only the
 * agents that accepted it — none yet = not there at all. */
export function projectFan(it: ChatItem, legs: Legs | undefined): ChatItem[] {
  if (!legs || it.kind !== "user") return [it];
  const took = userTargets(it).filter((a): a is LiveCli => isLiveAgent(a) && legs.get(a)?.phase === "accepted");
  if (!took.length) return [];
  return took.length === userTargets(it).length ? [it] : [withTargets(it, took)];
}

/** A refused leg's status line; `replied` = siblings that already answered the row (a Retry's
 * catch-up will show them to it). */
export function refusalText(agent: LiveCli, reason: string, replied: readonly LiveCli[]): string {
  const why = reason.trim().replace(/[.\s]+$/, "") || "no details";
  return `${AGENT_NAMES[agent]} didn't get this: ${why}${replied.length ? ` — ${AGENT_NAMES[agent]} will see ${names(replied)}'s reply` : ""}`;
}
