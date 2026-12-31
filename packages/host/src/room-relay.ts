import { activePlan, hasPending, LIVE_AGENT_NAMES, type LiveCli, type StatusRow } from "@bean/core";
import type { ChatRoom } from "./chat-rooms.js";
import { roomRelayGuard, type RoomDone, type RoomRelay } from "./contract.js";
import type { LiveSendResult } from "./live-tasks.js";
import { fencedCalls, type FenceDeps } from "./room-live.js";

// "Let them talk" (#1947): a finished agent's reply goes to the chat's next agent without the user passing it on. The core runs it,
// so it goes on with no window looking; it is in memory only, off after a restart. See .memory/project-live-sessions.md.

/** Replies passed on in a row before it turns itself off: agents run with permissions bypassed. */
export const RELAY_MAX = 10;
const DONE = "🤝";
const PAUSED = "Paused — send a message to go on.";
const PLAN_WAITS = "Let them talk waits while the plan runs.";
/** The agent has nothing left for the others: its reply's last line is just the mark. */
const saysDone = (text: string): boolean => text.trimEnd().split("\n").at(-1)!.trim() === DONE;

/** `said` = completed replies in the order they completed (a bubble's place in the transcript is where it started). `due` = the
 * newest one waits to be passed on; `passed` = how many were since the user last spoke. */
export interface Talk { said: { agent: LiveCli; done: boolean }[]; due: boolean; passed: number; paused: boolean }
export const newTalk = (): Talk => ({ said: [], due: false, passed: 0, paused: false });

/** An agent completed a reply. A mark counts only on an answer to another agent, never on one to the user. */
export const replied = (t: Talk, agent: LiveCli, text: string): Talk => ({ ...t, said: [...t.said, { agent, done: t.passed > 0 && saysDone(text) }], due: true });

/** The user spoke or flipped the switch: a new round, where earlier marks no longer count. */
export const newRound = (t: Talk): Talk => ({ ...t, said: t.said.map((s) => ({ ...s, done: false })), passed: 0, paused: false });

/** What follows the newest reply: `to` (the one quiet the longest) answers `from`, or "done" — every agent, `from` too, has said it has
 * nothing to add since the last reply that did add something: one mark can end a reply the others still have to answer. */
export function relayNext(t: Talk, agents: readonly LiveCli[]): { from: LiveCli; to: LiveCli } | "done" | undefined {
  const said = t.said.filter((s) => agents.includes(s.agent));
  const from = said.at(-1)?.agent;
  if (!from || agents.length < 2) return undefined;
  const quiet = new Set(said.slice(said.findLastIndex((s) => !s.done) + 1).map((s) => s.agent));
  if (quiet.size >= agents.length) return "done";
  const last = (a: LiveCli): number => said.findLastIndex((s) => s.agent === a);
  return { from, to: agents.filter((a) => a !== from).sort((a, b) => last(a) - last(b))[0]! };
}

/** The turn's ask; `from`'s reply rides ahead of it in the catch-up. */
export const relayAsk = (from: LiveCli): string => {
  const name = LIVE_AGENT_NAMES[from];
  return `${name} replied in this chat (quoted above), and I've let the agents here talk to each other directly. Answer ${name} yourself: say where you agree or disagree and why, and add what's missing. `
    + "This is discussion only: change no files and run nothing with side effects unless I asked you to in this chat. Reply in the language we've been using. "
    + `Only when nothing is left for ${name} to answer, sum up where things stand and what needs my decision, and end with a line holding just ${DONE}. `
    + `Never end with it when you disagree or suggest something ${name} hasn't answered yet, even if you also need my decision.`;
};

export interface RelayDeps {
  /** The open agents the user has messaged here, never a session only a plan opened. */
  talkers: (room: ChatRoom) => LiveCli[];
  /** `to` answers `from`'s newest reply: no user row, and no plan hears of it. */
  pass: (room: ChatRoom, to: LiveCli, from: LiveCli, ask: string) => LiveSendResult;
  say: (room: ChatRoom, text: string, tone: StatusRow["tone"]) => void;
}

export function createRoomRelay({ talkers, pass, say }: RelayDeps) {
  /** Kept while the switch is off too: turned on, the newest reply goes over. */
  const talks = new WeakMap<ChatRoom, Talk>();
  const waking = new WeakSet<ChatRoom>();
  /** The chats told that a plan holds the talk up. */
  const heldUp = new WeakSet<ChatRoom>();
  const talkOf = (room: ChatRoom): Talk => talks.get(room) ?? newTalk();
  const names = (agents: readonly LiveCli[]): string => agents.map((a) => LIVE_AGENT_NAMES[a]).join(" and ");

  const show = (room: ChatRoom, t: Talk): void => {
    talks.set(room, t);
    if (!room.relay) return;
    room.relay = { enabled: true, passed: t.passed, max: RELAY_MAX, ...(t.paused ? { paused: true as const } : {}) };
    room.publish();
  };
  const off = (room: ChatRoom): void => {
    room.relay = undefined;
    room.publish();
  };
  const pause = (room: ChatRoom, why = PAUSED, tone: StatusRow["tone"] = "info"): void => {
    if (!room.relay || talkOf(room).paused) return;
    show(room, { ...talkOf(room), paused: true });
    say(room, why, tone);
  };

  const advance = (room: ChatRoom): void => {
    if (room.closed || !room.relay) return;
    const agents = talkers(room);
    if (agents.length < 2) { off(room); return; }
    const t = talkOf(room);
    if (!t.due || t.paused || room.refusal || room.ownerChanged) return;
    const { items } = room.state;
    // A message to an agent would pause the plan, a waiting checkpoint's too.
    if (activePlan(items)) {
      if (!heldUp.has(room)) say(room, PLAN_WAITS, "info");
      heldUp.add(room);
      return;
    }
    heldUp.delete(room);
    if (items.some((it) => it.kind === "user" && hasPending(it)) || room.meta.live?.some((l) => l.state !== "open")) return;
    const next = relayNext(t, agents);
    if (next === undefined || next === "done") {
      show(room, { ...t, due: false });
      if (next) {
        off(room); // what the user sends next is answered to them
        say(room, `${names(agents)} are done — over to you.`, "info");
      }
      return;
    }
    if (t.passed >= RELAY_MAX) {
      off(room);
      say(room, `${names(agents)} paused after ${RELAY_MAX} replies — turn Let them talk back on to continue.`, "info");
      return;
    }
    show(room, { ...t, due: false, passed: t.passed + 1 }); // first: its turn may be over inside the send
    const res = pass(room, next.to, next.from, relayAsk(next.from));
    if ("error" in res) pause(room, `${LIVE_AGENT_NAMES[next.to]} didn't get ${LIVE_AGENT_NAMES[next.from]}'s reply: ${res.error.replace(/\.$/, "")}. ${PAUSED}`, "error");
  };
  /** Something it may have waited for changed. Looked at once the change is whole: the registry tells of a turn's end midway. */
  const wake = (room: ChatRoom): void => {
    if (!room.relay || waking.has(room)) return;
    waking.add(room);
    queueMicrotask(() => {
      waking.delete(room);
      try {
        advance(room);
      } catch (err) {
        console.error("bean: Let them talk failed:", err instanceof Error ? err.message : String(err));
      }
    });
  };

  return {
    wake,
    pause: (room: ChatRoom): void => pause(room),
    /** An agent's turn ended; `text` = its completed reply, "" when stopped, failed or empty. */
    turnEnded(room: ChatRoom, agent: LiveCli, text: string): void {
      if (text.trim()) show(room, replied(talkOf(room), agent, text));
      else if (talkers(room).includes(agent) && !activePlan(room.state.items)) {
        show(room, { ...talkOf(room), due: false }); // never an older reply again
        pause(room);
      }
      wake(room);
    },
    /** An agent's session ended: an idle timeout isn't a stop. With one agent left it is just over. */
    left(room: ChatRoom, reason: "stopped" | "failed" | "ended"): void {
      if (reason !== "ended" && talkers(room).length > 1) pause(room);
      wake(room);
    },
    /** A message of the user's reached an agent. */
    spoke(room: ChatRoom): void {
      show(room, newRound(talkOf(room)));
      wake(room);
    },
    /** Off for good, and the chat says why. */
    stop(room: ChatRoom, why: string): void {
      if (!room.relay) return;
      off(room);
      say(room, why, "info");
    },
    set(room: ChatRoom, on: boolean): RoomDone {
      if (on && !room.relay) {
        if (talkers(room).length < 2) return { refused: "Message two agents here first." };
        room.relay = { enabled: true, passed: 0, max: RELAY_MAX };
        heldUp.delete(room);
        show(room, { ...newRound(talkOf(room)), due: true });
        wake(room);
      } else if (!on && room.relay) off(room);
      return { ok: true };
    },
  };
}
export type RoomRelayLoop = ReturnType<typeof createRoomRelay>;

/** `roomRelay`: the switch. Off always goes through. */
export const buildRoomRelayHandler = (deps: FenceDeps & { relay: Pick<RoomRelayLoop, "set">; refuseStart: () => string | undefined }) =>
  fencedCalls<RoomRelay, RoomDone>(deps, roomRelayGuard, (_client, _k, room, { enabled }) => {
    if (!enabled) return deps.relay.set(room, false);
    if (room.refusal || room.ownerChanged) return { refused: "This chat can't be changed right now." };
    const latched = deps.refuseStart();
    return latched === undefined ? deps.relay.set(room, true) : { refused: latched };
  });
