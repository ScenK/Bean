import { useRef, useState } from "preact/hooks";
import type { LiveCli } from "@bean/core";
import type { DeskLinkReply, RoomMeta } from "@bean/host";
import { continueRefusal } from "./chat-cards.js";
import { linkedOf, sameDelivery } from "./chat-session-util.js";
import type { LinkedThread } from "./chat-session-types.js";

type Linked = Exclude<DeskLinkReply, { failed: string } | { refused: unknown }>;
const failed = (err: unknown): { failed: string } => ({ failed: err instanceof Error ? err.message : String(err) });

/** The chat's link to a Discord thread as this window shows it, and the user's asks to make, renew or end it (#1579). The binding is the
 * core's (`RoomMeta.binding`), and so is every row about it. */
export function useDiscordLink(on: {
  mountId: string; gone: () => boolean;
  /** The addressed agent (#1587): the thread is catalogued as its session's, which keeps running here. */
  agent: () => LiveCli | undefined;
  busy: () => boolean;
  /** The plain Continue's pointer this chat ends with. */
  pointer: () => { conversationId: string; title: string } | undefined;
  title: () => string;
  /** A link was made. */
  made: () => void;
  relinked: () => void;
  say: (text: string) => void;
}) {
  // `generation` rides every bound op (a stale one answers `unbound`).
  const bindingRef = useRef<{ generation: string } | undefined>(undefined);
  // The thread it's linked to, for the header chip, with where its delivery stands (#1581).
  const [linked, setLinkedState] = useState<LinkedThread | undefined>(undefined);
  const linkedRef = useRef<LinkedThread | undefined>(undefined);
  const setLinked = (v: LinkedThread | undefined): void => { linkedRef.current = v; setLinkedState(v); };
  // Owner changed (#1581): the thread is another Discord owner's now. The chat keeps the chip, read-only,
  // until Unlink (under this generation); no bound op runs meanwhile.
  const frozenRef = useRef<string | undefined>(undefined);
  // Reconnect here (#1581): the restored chat's older plain Continue pointer can link back to its thread.
  const [reconnectable, setReconnectable] = useState(false);
  // A request awaiting the bot's ack: the chat stays mounted and a close waits for it, so a thread the bot opens always gets its pointer saved here.
  const pendingRef = useRef<Promise<unknown> | undefined>(undefined);
  const ask = async <T,>(request: Promise<T>): Promise<T | { failed: string }> => {
    const answer = request.catch(failed);
    pendingRef.current = answer;
    try { return await answer; } finally { pendingRef.current = undefined; }
  };
  // A link's outcome: its row is the room's to write.
  const apply = (res: Linked, title: string): void => {
    if (!("linked" in res)) return;
    const view = res.linked;
    bindingRef.current = { generation: view.generation };
    setLinked({ ...linkedOf(view), title: view.title || title });
    on.made();
  };
  return {
    bindingRef, frozenRef, pendingRef, linked, reconnectable, setReconnectable,
    /** The room's word on it. */
    take: (b: RoomMeta["binding"]): void => {
      if (b?.delivery.state === "owner-changed") {
        if (frozenRef.current === b.generation) return;
        bindingRef.current = undefined;
        frozenRef.current = b.generation;
        setLinked(linkedOf(b));
        return;
      }
      frozenRef.current = undefined;
      bindingRef.current = b && { generation: b.generation };
      const had = linkedRef.current;
      if (b ? !had || !sameDelivery(had.delivery, b.delivery) || had.conversationId !== b.conversationId : had) setLinked(b && linkedOf(b));
    },
    /** Links the chat to a new thread. Returns why it couldn't, or undefined. */
    link: async (channelId: string, title: string): Promise<string | undefined> => {
      if (pendingRef.current) return "Already continuing.";
      // Rechecked at submission: a queued turn may have started while the picker was open.
      if (on.busy()) return "Wait for the current turn to finish.";
      const threadAgent = on.agent();
      const res = await ask(window.bean.deskContinueLink({ channelId, title, ...(threadAgent ? { threadAgent } : {}) }, on.mountId));
      if ("failed" in res) return res.failed;
      if ("refused" in res) return continueRefusal(res.refused);
      apply(res, title);
      return undefined;
    },
    // Unlink (#1580), confirmed in the chip menu: the host ends the binding, and the room keeps the
    // thread's context. A refusal means the link already ended (a `/new`).
    unlink: async (): Promise<void> => {
      const b = bindingRef.current;
      const frozen = b ? undefined : frozenRef.current;
      const generation = b?.generation ?? frozen;
      if (!generation) return;
      try {
        await window.bean.chatUnbind(generation, on.mountId);
      } catch (err) {
        on.say(`Couldn't unlink: ${failed(err).failed}`);
        return;
      }
      // Owner changed (#1581): the link is over either way; nothing of the thread comes back.
      if (frozen !== undefined ? frozenRef.current !== frozen : bindingRef.current !== b) return;
      frozenRef.current = bindingRef.current = undefined;
      setLinked(undefined);
    },
    // Reconnect here (#1581): an older plain Continue's chat links back to its thread. The room drops the pointer.
    reconnect: async (): Promise<void> => {
      const pointer = on.pointer();
      if (!pointer || pendingRef.current || bindingRef.current) return;
      const res = await ask(window.bean.chatReconnect(pointer.conversationId, on.mountId));
      if (on.gone()) return;
      setReconnectable(false);
      if ("failed" in res) { on.say(res.failed); return; }
      apply(res, pointer.title);
      on.relinked(); // the sidebar's listing learns the binding now
    },
    /** A link row's Retry link / Check again. */
    again: async (): Promise<void> => {
      if (pendingRef.current) return;
      const res = await ask(window.bean.deskContinueRelink(on.mountId));
      // A refusal leaves the host's kept thread in place: Retry link stays. A failure dropped it.
      if ("refused" in res) { on.say(continueRefusal(res.refused)); return; }
      if ("failed" in res) { on.say(res.failed); return; }
      apply(res, linkedRef.current?.title ?? on.title());
    },
  };
}
