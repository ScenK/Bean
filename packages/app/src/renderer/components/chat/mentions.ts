import type { LiveCli } from "@bean/core";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import type { AgentId } from "../../shared/chat-types.js";
import type { AgentState } from "./agent-mode.js";
import { slashInsert, slashPick } from "./slash-commands.js";

// The composer's `@agent` addressing (#1450) — pure, so it tests without a DOM. Only a leading
// mention routes a submission; `@claude` mid-sentence is plain text to whoever is addressed now
// (telling Bean "have @claude research it" goes to Bean). Agent output is never parsed for these.

const AGENTS: readonly AgentId[] = ["bean", "claude", "codex", "opencode", "agy"];
const asAgent = (word: string | undefined): AgentId | undefined =>
  AGENTS.find((a) => a === word?.toLowerCase());

export type MentionResolution = { kind: "agent"; agent: AgentId; rest: string } | { kind: "error"; error: string };

export const ONE_AGENT_AT_A_TIME = "Message one agent at a time — send it to each separately.";

/** A submission's leading `@agent`: bare = switch the addressee, `@agent <ask>` = switch and send
 * (`rest` may itself be a `/skill …`, parsed after the mention). `@a @b …` is refused. undefined =
 * no leading agent mention (an unknown `@name` too) — plain text. Installed-ness is the caller's check. */
export function resolveMention(text: string): MentionResolution | undefined {
  const m = /^@(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const agent = asAgent(m?.[1]);
  if (!m || !agent) return undefined;
  const rest = (m[2] ?? "").trim();
  if (asAgent(/^@(\S+)/.exec(rest)?.[1])) return { kind: "error", error: ONE_AGENT_AT_A_TIME };
  return { kind: "agent", agent, rest };
}

/** The `@word` the caret sits right after ("" = none) — what the `@` menu filters on. At the
 * composer's start a pick addresses; mid-text it only completes the name (`mentionInsert`). */
export function mentionToken(value: string, caret: number): string {
  return /(?:^|\s)(@\S*)$/.exec(value.slice(0, caret))?.[1] ?? "";
}

export interface MentionEntry { agent: AgentId; command: string; caption: string; state?: AgentState }

/** The `@` menu for the typed token (`@`, `@co`): Bean plus the enabled live agents whose id or
 * name starts with what's typed, Bean first; each agent with its live `state` badge when known (#1453). */
export function mentionMenu(token: string, agents: readonly LiveCli[], states: Partial<Record<LiveCli, AgentState>> = {}): MentionEntry[] {
  if (!token.startsWith("@")) return [];
  const q = token.slice(1).toLowerCase();
  return AGENTS.filter((a) => a === "bean" || agents.includes(a))
    .filter((a) => a.startsWith(q) || AGENT_NAMES[a].toLowerCase().startsWith(q))
    .map((a) => {
      const state = a === "bean" ? undefined : states[a];
      return { agent: a, command: `@${a}`, caption: AGENT_NAMES[a], ...(state ? { state } : {}) };
    });
}

/** A leading pick: `@agent` in place of the typed token, the draft behind it kept as the ask. */
export const mentionPick = slashPick;
/** A mid-text pick: the name completed in place plus a space; nothing is sent. */
export const mentionInsert = slashInsert;
