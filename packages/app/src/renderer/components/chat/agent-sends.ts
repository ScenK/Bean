import { useRef } from "preact/hooks";
import type { ImageAttachment, LiveCli } from "@bean/core";
import type { AgentLaunchPick, RoomAgentSend, RoomAgentSendReply, RoomMeta, RoomSend, StagedRef } from "@bean/host";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import type { ChatItem, ChatQuote, PinnedPdf } from "../../shared/chat-types.js";
import { isConnectionLost, stripIpcPrefix } from "../../shared/remote-refusal.js";
import type { useBeanSends } from "./bean-sends.js";
import type { LiveState } from "./chat-session-util.js";
import type { useLivePool } from "./live-meta.js";
import type { RoomLink } from "./room-view.js";

// A message to live agents (#1945), and to Bean too (#1946): the core composes it, checks it, opens or reopens the agents, and says in
// the chat who didn't get it. This side only shows the sessions as opening until the core answers, and gives the draft back when nobody
// got it. See .memory/project-chat-rooms.md.

/** What a message goes back to the composer as. `pdf` = the document it took along as a path. `shared` = several agents were to get
 * it: it stays out while one of them may; with `bean`, whatever happens to theirs. `delivered` = a reopened session has it, unconfirmed. */
export interface Draft { text?: string; quote?: ChatQuote; images?: ImageAttachment[]; pdf?: PinnedPdf; shared?: "agents" | "bean"; delivered?: true }

/** `typed` = what goes back to the composer; `display` = a generated prompt's label; `staged` = the images its words name. */
export interface AgentSend extends Pick<Draft, "quote" | "images" | "pdf"> {
  to: LiveCli[]; text: string; typed: string; staged: StagedRef[]; display?: string; skill?: { name: string; rest: string }; noteSlug?: string;
  /** Bean gets it too, with the draft's pictures. `text` = the agents' words, where they differ; `withDoc` = with the document attached. */
  bean?: { withDoc: boolean; text: string };
}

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
  /** The messages the core hasn't answered, with their drafts: one is gone from it once its session went away and the draft came back. */
  unacceptedRef: { current: Map<string, Draft> };
  /** What the agent hasn't picked up yet. */
  batches: (agent: LiveCli) => { consumed: boolean }[];
  /** The user spoke: "Let them talk" starts a new round. */
  spoke: () => void;
  handBackRows: (ids: readonly string[]) => void;
  handBack: (l: LiveState) => void;
  bean: Pick<ReturnType<typeof useBeanSends>, "ready" | "docAnswered">;
  /** What a message says of itself for Bean. */
  about: () => Pick<RoomSend, "effort" | "bindingGeneration">;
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

  /** `opens` = shown here as opening; `unwait` = it isn't on its way to the agent. */
  interface Leg { agent: LiveCli; opens: boolean; unwait: () => void }
  const go = async (id: string, m: AgentSend, legs: Leg[]): Promise<void> => {
    const mine = (agent: LiveCli): LiveState | undefined => { const l = livesRef.current[agent]; return l?.key === id ? l : undefined; };
    /** This one didn't get it. */
    const out = ({ agent, opens, unwait }: Leg): void => {
      unwait();
      const l = mine(agent);
      if (l) { setLive(agent, undefined); on.handBack(l); }
      if (opens) on.opened({ agent, key: id });
    };
    const refused = (why: string): void => {
      const told = unaccepted.has(id); // ended meanwhile: the draft is back already
      on.handBackRows([id]);
      legs.forEach(out);
      if (told) on.say(why);
    };
    if (!unaccepted.has(id)) { legs.forEach(out); return; } // ended before it went out
    const known = on.chatId();
    if (!room.view() && known !== undefined) await room.join(known).catch(() => undefined);
    const chatId = on.chat(m.display ?? m.typed);
    const ready = m.bean ? await on.bean.ready(chatId, m.bean.withDoc) : {};
    if ("refused" in ready) { refused(ready.refused); return; }
    const incarnation = room.view()?.cursor.incarnation;
    const create = on.create();
    const launches = new Map(m.to.map((agent) => [agent, on.launch(agent)]));
    const { projectPath } = launches.get(m.to[0]!)!;
    const picks = Object.fromEntries(legs.flatMap(({ agent, opens }) => (opens ? [[agent, launches.get(agent)!.pick]] : [])));
    const ask: RoomAgentSend = {
      chatId, ...(incarnation !== undefined ? { incarnation } : {}), mountId, clientMsgId: id, message: m.bean?.text ?? m.text, ...(m.bean && m.bean.text !== m.text ? { agentText: m.text } : {}), to: m.to, projectPath,
      ...(Object.keys(picks).length ? { picks } : {}), ...(m.display !== undefined && !m.skill ? { display: m.display } : {}), ...(m.quote ? { quote: m.quote } : {}),
      ...(m.skill ? { skill: m.skill } : {}), ...(m.noteSlug !== undefined ? { noteSlug: m.noteSlug } : {}), ...(m.staged.length ? { staged: m.staged } : {}), ...(create ? { create } : {}),
      ...(m.bean ? { bean: true, ...on.about(), ...ready, ...(m.images?.length ? { images: m.images } : {}) } : {}),
    };
    let r: RoomAgentSendReply | undefined;
    try {
      r = await on.viaRoom(chatId, window.bean.roomAgentSend(ask));
    } catch (err) {
      const lost = isConnectionLost(err);
      if (!lost || !on.items().some((it) => it.id === id)) {
        const names = [...(m.bean ? [AGENT_NAMES.bean] : []), ...m.to.map((a) => AGENT_NAMES[a])].join(" and ");
        refused(lost ? `Delivery unknown — ${names} may already have this message. Check the chat before sending it again.` : stripIpcPrefix(err));
        return;
      }
    }
    const no = r && "refused" in r ? r.refused : undefined;
    on.bean.docAnswered(ready.documentId, no === undefined);
    if (no !== undefined) { refused(no); return; }
    const states = new Map((r && "legs" in r ? r.legs : []).map((l) => [l.agent, l.state]));
    const draft = unaccepted.get(id);
    const now = livesRef.current[m.to[0]!];
    if (draft && !draft.shared && now?.continuing && !now.receipt) draft.delivered = true; // the CLI may still refuse to go on
    else unaccepted.delete(id);
    const got = legs.filter((leg) => { if (states.get(leg.agent) !== "refused") return true; out(leg); return false; }); // the chat says why, with its Retry
    const opening = got.filter((l) => l.opens);
    for (const { agent } of opening) if (states.get(agent) === "starting") on.started(agent, projectPath, launches.get(agent)!.pick);
    if (opening.some((l) => !on.listed(l.agent))) await room.join(chatId, true).catch(() => undefined); // its push is still on the way
    for (const { agent } of opening) {
      const at = on.listed(agent);
      const l = mine(agent);
      if (!l) { // ended while opening
        if (at) on.end(at.sessionId);
        on.opened({ agent, key: id });
        continue;
      }
      const sessionId = at?.sessionId ?? l.sessionId;
      if (sessionId === undefined) { // over already: the room says why
        setLive(agent, undefined);
        on.handBack(l);
        on.opened(l);
        continue;
      }
      const path = at?.project ?? projectPath;
      knownSessionsRef.current.add(sessionId);
      on.worksIn(path);
      setLive(agent, { ...l, sessionId, projectPath: path, ...(at?.model ? { model: at.model } : {}), ...(at?.effort ? { effort: at.effort } : {}), queued: [] });
      on.opened(l);
      for (const q of l.queued) await on.deliver(sessionId, agent, q.text, q.rowId);
    }
  };

  return {
    send: (m: AgentSend): void => {
      const id = crypto.randomUUID(); // the message's row, and what an End names while a session it opens has no id yet
      on.spoke();
      const shared = m.bean ? "bean" : m.to.length > 1 ? "agents" : undefined;
      unaccepted.set(id, { text: m.typed, ...(m.quote ? { quote: m.quote } : {}), ...(m.images ? { images: m.images } : {}), ...(m.pdf ? { pdf: m.pdf } : {}), ...(shared ? { shared } : {}) });
      if (m.bean && m.images?.length) room.picture(id, m.images.map((i) => `data:${i.mimeType};base64,${i.data}`));
      const legs = m.to.map((agent): Leg => {
        const batch = { consumed: false };
        on.batches(agent).push(batch);
        const l = livesRef.current[agent];
        if (l) l.rows.push(id);
        else {
          const { projectPath, pick } = on.launch(agent);
          openingRef.current.set(agent, id);
          setLive(agent, { key: id, agent, projectPath, ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}), turns: 0, busy: true, queued: [], rows: [id] });
        }
        return { agent, opens: !l, unwait: () => { const list = on.batches(agent); if (list.includes(batch)) list.splice(list.indexOf(batch), 1); } };
      });
      line.current = count(line.current.then(() => go(id, m, legs)).catch((err: unknown) => on.say(stripIpcPrefix(err))));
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
