import type { LiveCli } from "@bean/core";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { hasPending, userLiveFor, type ChatItem } from "../../shared/chat-types.js";

// "Let them talk": a finished agent's reply goes to the next agent without the user passing it on.
// Pure; ChatSession owns the switch and the sends. See .memory/project-live-sessions.md.

/** Replies passed on in a row before the switch turns itself off: agents run with permissions bypassed. */
export const RELAY_MAX = 10;
const DONE = "🤝";
/** The agent has nothing left for the others: its reply's last line is just the mark. */
const saysDone = (text: string): boolean => text.trimEnd().split("\n").at(-1)!.trim() === DONE;

/** `said` = completed replies in the order they completed (a bubble's place in the transcript is where it
 * started). `due` = the newest one waits to be passed on; `passed` = how many were since the user last
 * spoke; `paused` = a Stop or a turn without an answer, until the user speaks or flips the switch. */
export interface Talk { said: { agent: LiveCli; done: boolean }[]; due: boolean; passed: number; paused: boolean }
export const newTalk = (): Talk => ({ said: [], due: false, passed: 0, paused: false });

/** An agent's turn ended; `text` = its completed reply, "" when stopped, failed or empty. A mark counts
 * only on an answer to another agent, never on one to the user. */
export const turnEnded = (t: Talk, agent: LiveCli, text: string): Talk =>
  text.trim() ? { ...t, said: [...t.said, { agent, done: t.passed > 0 && saysDone(text) }], due: true } : { ...t, due: false, paused: true };

/** The user spoke or flipped the switch: a new round, where earlier marks no longer count. */
export const newRound = (t: Talk): Talk => ({ ...t, said: t.said.map((s) => ({ ...s, done: false })), passed: 0, paused: false });

/** Who may talk: the open sessions the user has messaged, since they opened here or (reopened) in a row
 * stamped with that session — never another session of the same CLI, such as one a plan opened. */
export const relayAgents = (items: readonly ChatItem[], open: readonly { agent: LiveCli; messaged: boolean; session?: string }[]): LiveCli[] =>
  open.filter((l) => l.messaged || (l.session !== undefined && items.some((it) => it.kind === "user" && userLiveFor(it, l.agent)?.session === l.session))).map((l) => l.agent);

/** An agent is still writing, or a message still waits for one: the turn isn't free yet. */
export const relayWaits = (items: readonly ChatItem[]): boolean =>
  items.some((it) => (it.kind === "user" && hasPending(it)) || (it.kind === "reply" && it.agent !== undefined && it.agent !== "bean" && it.streaming === true));

/** What follows the newest reply: `to` (the one quiet the longest) answers `from`, or "done" — every
 * other agent has said it has nothing to add since the last reply that did add something. */
export function relayNext(t: Talk, agents: readonly LiveCli[]): { from: LiveCli; to: LiveCli } | "done" | undefined {
  const said = t.said.filter((s) => agents.includes(s.agent));
  const from = said.at(-1)?.agent;
  if (!from || agents.length < 2) return undefined;
  const quiet = new Set(said.slice(said.findLastIndex((s) => !s.done) + 1).map((s) => s.agent));
  if (quiet.size >= agents.length - 1) return "done";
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
