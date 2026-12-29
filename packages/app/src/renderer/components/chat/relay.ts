import type { LiveCli } from "@bean/core";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { hasPending, userTargets, type ChatItem } from "../../shared/chat-types.js";

// "Let them talk": a finished agent's reply goes to the next agent without the user passing it on.
// Pure; ChatSession owns the switch and the sends. See .memory/project-live-sessions.md.

/** Replies passed on in a row before the switch turns itself off: agents run with permissions bypassed. */
export const RELAY_MAX = 10;
const DONE = "🤝";
/** The agent has nothing left for the others: its reply's last line is just the mark. */
const saysDone = (text: string): boolean => text.trimEnd().split("\n").at(-1)!.trim() === DONE;

/** Who may talk: the open sessions whose agent the user has messaged in this chat. */
export const relayAgents = (items: readonly ChatItem[], open: readonly LiveCli[]): LiveCli[] =>
  open.filter((a) => items.some((it) => it.kind === "user" && userTargets(it).includes(a)));

/** An agent is still writing, or a message still waits for one: the turn isn't free yet. */
export const relayWaits = (items: readonly ChatItem[]): boolean =>
  items.some((it) => (it.kind === "user" && hasPending(it)) || (it.kind === "reply" && it.agent !== undefined && it.agent !== "bean" && it.streaming === true));

/** What follows the newest reply: `to` (the one quiet the longest) answers `from`, or "done" — everyone
 * else has nothing to add. `passed` = replies passed on since the user last spoke or flipped the switch;
 * at 0 a mark is an old one, so the talk (re)starts. */
export function relayNext(items: readonly ChatItem[], agents: readonly LiveCli[], passed: number): { from: LiveCli; to: LiveCli } | "done" | undefined {
  const said = items.flatMap((it) => {
    const agent = it.kind === "reply" && !it.streaming && it.text.trim() ? agents.find((a) => a === it.agent) : undefined;
    return agent && it.kind === "reply" ? [{ agent, done: saysDone(it.text) }] : [];
  });
  const from = said.at(-1)?.agent;
  if (!from || agents.length < 2) return undefined;
  if (passed > 0 && said.slice(1 - agents.length).every((s) => s.done)) return "done";
  const last = (a: LiveCli): number => said.findLastIndex((s) => s.agent === a);
  return { from, to: agents.filter((a) => a !== from).sort((a, b) => last(a) - last(b))[0]! };
}

/** The turn's ask; `from`'s reply rides ahead of it in the catch-up. */
export const relayAsk = (from: LiveCli): string => {
  const name = AGENT_NAMES[from];
  return `${name} replied in this chat (quoted above), and I've let the agents here talk to each other directly. Answer ${name} yourself: say where you agree or disagree and why, and add what's missing. `
    + "This is discussion only: change no files and run nothing with side effects unless I asked you to in this chat. Reply in the language we've been using. "
    + `Only when nothing is left for ${name} to answer (you agree, or it needs my decision), sum up where things stand and end with a line holding just ${DONE}`;
};
