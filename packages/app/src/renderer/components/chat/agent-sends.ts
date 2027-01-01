import { useRef } from "preact/hooks";
import type { ImageAttachment, LiveCli } from "@bean/core";
import type { AgentLaunchPick, RoomAgentSend, RoomAgentSendReply, RoomSend, StagedRef } from "@bean/host";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { userLiveFor, type AgentId, type ChatItem, type ChatQuote, type PinnedPdf } from "../../shared/chat-types.js";
import { isConnectionLost, stripIpcPrefix } from "../../shared/remote-refusal.js";
import type { useBeanSends } from "./bean-sends.js";
import type { RoomLink, RoomView } from "./room-view.js";

// A message to live agents (#1945), and to Bean too (#1946): the core composes it, checks it, opens or reopens the agents, and says in
// the chat who didn't get it. This side only gives the draft back when nobody got it. See .memory/project-chat-rooms.md.

/** What a message goes back to the composer as. `pdf` = the document it took along as a path; `unswitch` = undoes the addressee switch it made. */
export interface Draft { text: string; quote?: ChatQuote; images?: ImageAttachment[]; pdf?: PinnedPdf; unswitch?: () => void }

/** `typed` = what goes back to the composer; `display` = a generated prompt's label; `staged` = the images its words name. */
export interface AgentSend extends Omit<Draft, "text"> {
  to: LiveCli[]; text: string; typed: string; staged: StagedRef[]; display?: string; skill?: { name: string; rest: string }; noteSlug?: string;
  /** Bean gets it too, with the draft's pictures. `text` = the agents' words, where they differ; `withDoc` = with the document attached. */
  bean?: { withDoc: boolean; text: string };
}

/** A send to several takes you from Bean to `agent`, once the composer let go of its images: a switch stages what it holds. Returns what
 * undoes it, unless you talk to someone else by then. */
export const takeOver = (agent: LiveCli, mode: () => AgentId, switchMode: (to: AgentId) => void): (() => void) => {
  const timer = setTimeout(() => switchMode(agent));
  return () => { clearTimeout(timer); if (mode() === agent) switchMode("bean"); };
};

export function useAgentSends(on: {
  room: RoomLink; mountId: string;
  items: () => readonly ChatItem[];
  /** The chat's id once something was sent in it, though its room isn't viewed yet. */
  chatId: () => string | undefined;
  chat: (title: string) => string;
  viaRoom: <T>(chatId: string, request: Promise<T>) => Promise<T>;
  create: () => RoomSend["create"];
  /** What an agent that isn't open starts with. */
  pick: (agent: LiveCli) => AgentLaunchPick;
  project: () => string;
  isOpen: (agent: LiveCli) => boolean;
  handBack: (d: Draft) => void;
  bean: Pick<ReturnType<typeof useBeanSends>, "ready" | "docAnswered">;
  /** What a message says of itself for Bean. */
  about: () => Pick<RoomSend, "effort" | "bindingGeneration">;
  /** A new session took it. */
  started: (agent: LiveCli, projectPath: string, pick: AgentLaunchPick) => void;
  say: (text: string) => void;
}) {
  const { room, mountId } = on;
  /** One at a time, in the order typed: the first may make the room, or open the agent the next one talks to. */
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(0);
  /** By row, the drafts that may still come back: until the core took it, or for one `agent` alone, until that reported its session
   * (reopened, it may refuse to go on). `seen` = the chat had the row. */
  const kept = useRef(new Map<string, { draft: Draft; agent?: LiveCli; seen?: true }>());
  const handBack = (id: string): void => {
    const k = kept.current.get(id);
    kept.current.delete(id);
    if (k) on.handBack(k.draft);
  };
  const count = <T,>(work: Promise<T>): Promise<T> => { pending.current++; return work.finally(() => { pending.current--; }); };
  const queue = (work: () => Promise<void>): void => { line.current = count(line.current.then(work).catch((err: unknown) => on.say(stripIpcPrefix(err)))); };

  const go = async (id: string, m: AgentSend, picks: ReadonlyMap<LiveCli, AgentLaunchPick>): Promise<void> => {
    const refused = (why: string): void => { handBack(id); on.say(why); };
    const known = on.chatId();
    if (!room.view() && known !== undefined) await room.join(known).catch(() => undefined);
    const chatId = on.chat(m.display ?? m.typed);
    const ready = m.bean ? await on.bean.ready(chatId, m.bean.withDoc) : {};
    if ("refused" in ready) { refused(ready.refused); return; }
    const incarnation = room.view()?.cursor.incarnation;
    const create = on.create();
    const projectPath = on.project();
    const opens = Object.fromEntries([...picks].filter(([agent]) => !on.isOpen(agent)));
    const ask: RoomAgentSend = {
      chatId, ...(incarnation !== undefined ? { incarnation } : {}), mountId, clientMsgId: id, message: m.bean?.text ?? m.text, ...(m.bean && m.bean.text !== m.text ? { agentText: m.text } : {}), to: m.to, projectPath,
      ...(Object.keys(opens).length ? { picks: opens } : {}), ...(m.display !== undefined && !m.skill ? { display: m.display } : {}), ...(m.quote ? { quote: m.quote } : {}),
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
    if (!kept.current.get(id)?.agent) kept.current.delete(id);
    for (const l of r && "legs" in r ? r.legs : []) if (l.state === "starting" && l.agent !== "bean") on.started(l.agent, projectPath, picks.get(l.agent)!);
  };

  return {
    send: (m: AgentSend): void => {
      const id = crypto.randomUUID(); // the message's row
      if (m.bean && m.images?.length) room.picture(id, m.images.map((i) => `data:${i.mimeType};base64,${i.data}`));
      kept.current.set(id, {
        draft: { text: m.typed, ...(m.quote ? { quote: m.quote } : {}), ...(m.images ? { images: m.images } : {}), ...(m.pdf ? { pdf: m.pdf } : {}), ...(m.unswitch ? { unswitch: m.unswitch } : {}) },
        ...(m.to.length === 1 && !m.bean ? { agent: m.to[0]! } : {}),
      });
      const picks = new Map(m.to.map((agent) => [agent, on.pick(agent)])); // as they are on Enter
      queue(() => go(id, m, picks));
    },
    /** After what was typed before it, and before what is typed next. */
    queue,
    /** The room changed: a message its agent never took leaves the chat, and comes back. */
    onRoom: (v: RoomView): void => {
      for (const [id, k] of kept.current) {
        if (!k.agent) continue;
        const row = v.items.find((it) => it.kind === "user" && it.id === id);
        if (row) k.seen = true;
        else if (k.seen && !v.hasMoreBefore) handBack(id);
        else if (k.seen) void room.reach(id).then((there) => { if (there === false) handBack(id); }, () => {}); // it may be above the tail
        if (row?.kind === "user" && userLiveFor(row, k.agent)) kept.current.delete(id); // its session took it for good
      }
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
