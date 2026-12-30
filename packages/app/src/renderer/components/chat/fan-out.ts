import type { LiveCli } from "@bean/core";
import { ASK_LIMIT } from "@bean/core/handoff";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { userTargets, type AgentId, type ChatItem } from "../../shared/chat-types.js";
import { isLiveAgent } from "./agent-mode.js";

// Multi-`@` fan-out (#1512): what holds a send to several, checked before it goes; the core does the rest (agent-sends.ts, #1946).

const names = (agents: readonly AgentId[]): string => agents.map((a) => AGENT_NAMES[a]).join(", ");

/** A skill a multi-`@` send names, as the pre-flight checks it (#1513). */
export type FanSkill = { kind: "unknown"; slug: string } | { kind: "ambiguous"; slug: string; names: string[] }
  | { kind: "skill"; name: string; target?: string; browser?: boolean };

/** The synchronous all-or-nothing pre-flight for a multi-`@` send (`to` has 2+ recipients, Bean may be
 * one): the composer hint that holds it, or undefined = it may go. `skill` = the `/skill` it names,
 * resolved once; `images` = Bean's image chips ride it; `pdfNoPath` = a pending document with no file path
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
  if (input.pdfNoPath) return `That document has no file path ${names(live)} can open — message ${AGENT_NAMES.bean} on its own.`;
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

/** Retry's warning, derived from the transcript as it is now: the row's other recipients that have
 * finished a reply since it (a Retry's catch-up shows them to `agent`). "" = none. */
export function retryWarning(items: readonly ChatItem[], rowId: string, agent: LiveCli | "bean"): string {
  const at = items.findIndex((it) => it.id === rowId);
  const row = items[at];
  if (!row || row.kind !== "user" || agent === "bean") return "";
  const replied = userTargets(row).filter((a): a is LiveCli => isLiveAgent(a) && a !== agent
    && items.slice(at + 1).some((it) => it.kind === "reply" && it.agent === a && !it.streaming));
  return replied.length ? ` — ${AGENT_NAMES[agent]} will see ${names(replied)}'s reply` : "";
}
