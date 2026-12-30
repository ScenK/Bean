import { useRef } from "preact/hooks";
import type { LiveCli } from "@bean/core";
import type { AgentLaunchPick, RoomAgentSend, RoomAgentSendReply, RoomMeta, RoomSend, StagedRef } from "@bean/host";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import type { ChatItem, ChatQuote } from "../../shared/chat-types.js";
import { isConnectionLost, stripIpcPrefix } from "../../shared/remote-refusal.js";
import type { LiveState } from "./chat-session-util.js";
import type { useLivePool } from "./live-meta.js";
import type { RoomLink } from "./room-view.js";

// A message to one live agent (#1945): the core composes it, checks it, and opens or reopens the agent. This side only shows the
// session as opening until the core answers, and gives the draft back when it wasn't sent. See .memory/project-chat-rooms.md.

/** `typed` = what goes back to the composer; `display` = a generated prompt's label. */
export interface AgentSend { agent: LiveCli; text: string; typed: string; display?: string; quote?: ChatQuote; skill?: { name: string; rest: string }; noteSlug?: string }

export function useAgentSends(on: {
  room: RoomLink; mountId: string; pool: Pick<ReturnType<typeof useLivePool>, "livesRef" | "setLive" | "openingRef" | "knownSessionsRef">;
  items: () => readonly ChatItem[];
  /** The chat's id once something was sent in it, though its room isn't viewed yet. */
  chatId: () => string | undefined;
  chat: (title: string) => string;
  viaRoom: <T>(chatId: string, request: Promise<T>) => Promise<T>;
  create: () => RoomSend["create"];
  /** What an agent that isn't open starts with, and where. */
  launch: (agent: LiveCli) => { projectPath: string; pick: AgentLaunchPick };
  staged: (typed: string) => StagedRef[];
  /** The messages the core hasn't answered, with their drafts: one is gone from it once its session went away and the draft came back. */
  unacceptedRef: { current: Map<string, { text?: string; quote?: ChatQuote; delivered?: true }> };
  /** What the agent hasn't picked up yet. */
  batches: (agent: LiveCli) => { consumed: boolean }[];
  /** The user spoke: "Let them talk" starts a new round. */
  spoke: () => void;
  handBackRows: (ids: readonly string[]) => void;
  handBack: (l: LiveState, reason: string) => void;
  opened: (l: Pick<LiveState, "agent" | "key">) => void;
  /** The agent's session as the chat's room lists it. */
  listed: (agent: LiveCli) => NonNullable<RoomMeta["live"]>[number] | undefined;
  /** A new session took it. */
  started: (agent: LiveCli, projectPath: string, pick: AgentLaunchPick) => void;
  /** The chat works in this project now. */
  worksIn: (path: string) => void;
  end: (sessionId: string) => void;
  deliver: (sessionId: string, agent: LiveCli, text: string, rowId: string) => Promise<void>;
  say: (text: string) => void;
}) {
  const { room, mountId, unacceptedRef: { current: unaccepted }, pool: { livesRef, setLive, openingRef, knownSessionsRef } } = on;
  /** One at a time, in the order typed: the first may make the room, or open the agent the next one talks to. */
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(0);
  const count = <T,>(work: Promise<T>): Promise<T> => { pending.current++; return work.finally(() => { pending.current--; }); };

  const go = async (id: string, m: AgentSend, opens: boolean, unwait: () => void): Promise<void> => {
    const { agent } = m;
    if (!unaccepted.has(id)) { unwait(); return; }
    const refused = (why: string): void => {
      unwait();
      const told = unaccepted.has(id); // ended meanwhile: the draft is back already
      const l = livesRef.current[agent];
      if (l?.key === id) { setLive(agent, undefined); on.handBack(l, why); } else on.handBackRows([id]);
      if (opens) on.opened({ agent, key: id });
      if (told) on.say(why);
    };
    const known = on.chatId();
    if (!room.view() && known !== undefined) await room.join(known).catch(() => undefined);
    const chatId = on.chat(m.display ?? m.typed);
    const incarnation = room.view()?.cursor.incarnation;
    const create = on.create();
    const { projectPath, pick } = on.launch(agent);
    const staged = on.staged(m.typed);
    const ask: RoomAgentSend = {
      chatId, ...(incarnation !== undefined ? { incarnation } : {}), mountId, clientMsgId: id, message: m.text, to: [agent], projectPath,
      ...(opens ? { picks: { [agent]: pick } } : {}), ...(m.display !== undefined && !m.skill ? { display: m.display } : {}), ...(m.quote ? { quote: m.quote } : {}),
      ...(m.skill ? { skill: m.skill } : {}), ...(m.noteSlug !== undefined ? { noteSlug: m.noteSlug } : {}), ...(staged.length ? { staged } : {}), ...(create ? { create } : {}),
    };
    let r: RoomAgentSendReply | undefined;
    try {
      r = await on.viaRoom(chatId, window.bean.roomAgentSend(ask));
    } catch (err) {
      const lost = isConnectionLost(err);
      if (!lost || !on.items().some((it) => it.id === id)) {
        refused(lost ? `Delivery unknown — ${AGENT_NAMES[agent]} may already have this message. Check the chat before sending it again.` : stripIpcPrefix(err));
        return;
      }
    }
    if (r && "refused" in r) { refused(r.refused); return; }
    const draft = unaccepted.get(id);
    const now = livesRef.current[agent];
    if (draft && now?.continuing && !now.receipt) draft.delivered = true; // the CLI may still refuse to go on
    else unaccepted.delete(id);
    if (!opens) return;
    if (r?.legs[0]?.state === "starting") on.started(agent, projectPath, pick);
    if (!on.listed(agent)) await room.join(chatId, true).catch(() => undefined); // its push is still on the way
    const at = on.listed(agent);
    const l = livesRef.current[agent];
    if (l?.key !== id) { // ended while opening
      if (at) on.end(at.sessionId);
      on.opened({ agent, key: id });
      return;
    }
    const sessionId = at?.sessionId ?? l.sessionId;
    if (sessionId === undefined) { // over already: the room says why
      setLive(agent, undefined);
      on.handBack(l, "its session ended");
      on.opened(l);
      return;
    }
    const path = at?.project ?? projectPath;
    knownSessionsRef.current.add(sessionId);
    on.worksIn(path);
    setLive(agent, { ...l, sessionId, projectPath: path, ...(at?.model ? { model: at.model } : {}), ...(at?.effort ? { effort: at.effort } : {}), queued: [] });
    on.opened(l);
    for (const q of l.queued) await on.deliver(sessionId, agent, q.text, q.rowId);
  };

  return {
    send: (m: AgentSend): void => {
      const { agent } = m;
      const id = crypto.randomUUID(); // the message's row, and what an End names while its session has no id yet
      on.spoke();
      unaccepted.set(id, { text: m.typed, ...(m.quote ? { quote: m.quote } : {}) });
      const batch = { consumed: false };
      on.batches(agent).push(batch);
      const unwait = (): void => { const list = on.batches(agent); if (list.includes(batch)) list.splice(list.indexOf(batch), 1); };
      const l = livesRef.current[agent];
      if (l) l.rows.push(id);
      else {
        const { projectPath, pick } = on.launch(agent);
        openingRef.current.set(agent, id);
        setLive(agent, { key: id, agent, projectPath, ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}), turns: 0, busy: true, queued: [], rows: [id] });
      }
      line.current = count(line.current.then(() => go(id, m, !l, unwait)).catch((err: unknown) => on.say(stripIpcPrefix(err))));
    },
    /** Once more to one that didn't get row `rowId`: the core has what it was asked. */
    retry: (rowId: string, agent: LiveCli | "bean"): void => {
      const at = room.view()?.cursor;
      if (!at) return;
      void count(window.bean.roomAgentSend({ chatId: at.chatId, incarnation: at.incarnation, mountId, clientMsgId: crypto.randomUUID(), retry: { rowId, agent } }))
        .then((r) => { if ("refused" in r) on.say(r.refused); }, (err: unknown) => on.say(stripIpcPrefix(err)));
    },
    /** The core still has to answer one: the chat stays mounted. */
    pending: (): boolean => pending.current > 0,
  };
}
