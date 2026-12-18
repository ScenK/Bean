import type { LiveCli } from "@bean/core";
import { ASK_LIMIT } from "@bean/core/handoff";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { userTargets, type AgentId, type ChatItem, type LiveStamp, type PerLive, type UserItem } from "../../shared/chat-types.js";
import { imageLabel, isLiveAgent, mappedImageLabels, type ImageLabels } from "./agent-mode.js";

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

/** One leg's text: the ask, then who else got it (Bean too, #1513). */
export const fanFrame = (ask: string, agent: LiveCli, all: readonly AgentId[]): string =>
  `${ask}\n\n(Also sent to ${names(all.filter((a) => a !== agent))} — each replies separately.)`;

/** A fan-out leg's text for `agent` (#1513): `composed` (the framed ask, quote, skill prompt), then the
 * paths of only the `[Image #N]` labels the user's own words (`own`) name that `agent` may read — its
 * own, or one staged for this send (`staged`). A quote's or a skill body's labels, or another agent's,
 * never expand. */
export function legText(composed: string, own: string, labels: ImageLabels, agent: LiveCli, staged: readonly number[] = []): string {
  const mine: ImageLabels = new Map([...labels].filter(([n, l]) => l.agent === agent || staged.includes(n)));
  const lines = mappedImageLabels(own, mine).map((n) => `${imageLabel(n)}: ${mine.get(n)!.path}`);
  return lines.length ? `${composed}\n\n${lines.join("\n")}` : composed;
}

/** A skill a multi-`@` send names, as the pre-flight checks it (#1513). */
export type FanSkill = { kind: "unknown"; slug: string } | { kind: "ambiguous"; slug: string; names: string[] }
  | { kind: "skill"; name: string; target?: string; browser?: boolean };

/** The synchronous all-or-nothing pre-flight for a multi-`@` send (`to` has 2+ recipients, Bean may be
 * one): the composer hint that holds it, or undefined = it may go. `skill` = the `/skill` it names,
 * resolved once; `images` = Bean's image chips ride it; `pdfNoPath` = a pending PDF with no file path
 * while Bean is a recipient (the agents would get nothing); `askFor` = the composed text one leg sends. */
export function fanBlocker(input: {
  to: readonly AgentId[]; bare: boolean; skill?: FanSkill; images: boolean; pdfNoPath?: boolean; enabled: readonly string[];
  exiting: (a: LiveCli) => boolean; askFor: (a: LiveCli) => string;
}): string | undefined {
  const { to, skill } = input;
  const live = to.filter(isLiveAgent);
  if (input.bare) return `Add a message to send to ${names(to)}.`;
  const off = live.filter((a) => !input.enabled.includes(a));
  if (off.length) return `${names(off)} ${off.length === 1 ? "isn't installed or is" : "aren't installed or are"} turned off in Settings.`;
  if (skill?.kind === "unknown") return `No skill "${skill.slug}" — check the / menu.`;
  if (skill?.kind === "ambiguous") return `/${skill.slug} matches more than one skill: ${skill.names.map((n) => `"${n}"`).join(", ")} — rename one in Skills.`;
  if (skill) {
    if (to.includes("bean") && skill.target !== "chat") return `"${skill.name}" runs as a background agent — send it to ${AGENT_NAMES.bean} on its own.`;
    if (skill.browser && live.includes("opencode")) return `"${skill.name}" needs the browser; opencode can't — leave @opencode out.`;
    if (input.images) return "Send /skills without images — attach them in the next message.";
  }
  if (input.pdfNoPath) return `That PDF has no file path — drop it from Finder to hand it to ${names(live)} too, or message ${AGENT_NAMES.bean} on its own.`;
  return liveBlocker({ to: live, exiting: input.exiting, askFor: input.askFor });
}

/** What holds any send to live agents (one or several) before it goes: one still stopping, or a
 * composed ask past ASK_LIMIT (`askFor` undefined = not known yet, e.g. a /skill composed later). */
export function liveBlocker(input: { to: readonly LiveCli[]; exiting: (a: LiveCli) => boolean; askFor: (a: LiveCli) => string | undefined }): string | undefined {
  const stopping = input.to.filter(input.exiting);
  if (stopping.length) return `${names(stopping)} ${stopping.length === 1 ? "is" : "are"} still stopping — send that again in a moment.`;
  const long = input.to.map((a) => input.askFor(a)?.length ?? 0).find((n) => n > ASK_LIMIT);
  return long ? `That message is too long to send (${long} of ${ASK_LIMIT} characters).` : undefined;
}

/** A user row readdressed to `targets` in its canonical form (one live agent = `to`/`live`, Bean alone =
 * neither, more = `targets`/`lives`), keeping each kept agent's session stamp; `stamp` adds one for `add`. */
export function withTargets(it: UserItem, targets: readonly AgentId[], add?: { agent: LiveCli; stamp?: LiveStamp }): UserItem {
  const { to: _t, live: _l, targets: _ts, lives: _ls, ...rest } = it;
  const lives: PerLive<LiveStamp> = {};
  for (const a of targets.filter(isLiveAgent)) {
    const s = a === add?.agent && add.stamp ? add.stamp : it.lives?.[a] ?? (it.to === a ? it.live : undefined);
    if (s) lives[a] = s;
  }
  if (targets.length === 1) {
    const only = targets[0]!;
    if (!isLiveAgent(only)) return rest;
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

/** What the shared transcript (Bean's history, handoffs, the save) sees of a fan-out row: Bean (its own
 * turn, #1513) and the agents that accepted it — none yet = not there at all. */
export function projectFan(it: ChatItem, legs: Legs | undefined): ChatItem[] {
  if (!legs || it.kind !== "user") return [it];
  const took = userTargets(it).filter((a) => a === "bean" || (isLiveAgent(a) && legs.get(a)?.phase === "accepted"));
  if (!took.length) return [];
  return took.length === userTargets(it).length ? [it] : [withTargets(it, took)];
}

/** A refused leg's status line. */
export function refusalText(agent: LiveCli, reason: string): string {
  const why = reason.trim().replace(/[.\s]+$/, "") || "no details";
  return `${AGENT_NAMES[agent]} didn't get this: ${why}`;
}

/** Retry's warning, derived from the transcript as it is now: the row's other recipients that have
 * finished a reply since it (a Retry's catch-up shows them to `agent`). "" = none. */
export function retryWarning(items: readonly ChatItem[], rowId: string, agent: LiveCli): string {
  const at = items.findIndex((it) => it.id === rowId);
  const row = items[at];
  if (!row || row.kind !== "user") return "";
  const replied = userTargets(row).filter((a): a is LiveCli => isLiveAgent(a) && a !== agent
    && items.slice(at + 1).some((it) => it.kind === "reply" && it.agent === a && !it.streaming));
  return replied.length ? ` — ${AGENT_NAMES[agent]} will see ${names(replied)}'s reply` : "";
}
