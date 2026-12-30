import { randomUUID } from "node:crypto";
import {
  addUnseenHomePosts, bindingFor, drainHomePosts, getBinding, HOME_THREAD_ID, homeMainCursor, listPendingHomePosts, mainCutover, mainSince,
  removeBinding, setCursor, setHomeMainCursor, type TranscriptAction,
} from "@bean/core";
import { cutoverLine, type buildChatThreadHandlers } from "./chat.js";
import type { ChatRoom, ChatRoomStore } from "./chat-rooms.js";

// What reaches a chat's core-owned room from outside it (#1887): sprout posts, check-ins, fired reminders and the owner's
// DMs into Home, a linked Discord thread's rows into its chat. Each is taken from its source in the transaction that
// saves it (`room.commit`), so none is lost or added twice. Built only with HostDeps.chatRooms (off until #1891).
// See .memory/project-chat-rooms.md.

export interface RoomIngestDeps {
  rooms: ChatRoomStore;
  dbFile: string;
  threads: Pick<ReturnType<typeof buildChatThreadHandlers>, "boundOf" | "boundView" | "endedOf">;
  beanName: () => string;
  now?: () => Date;
}

export function createRoomIngest({ rooms, dbFile, threads, beanName, now = () => new Date() }: RoomIngestDeps) {
  /** Where each linked room's pull stands: `dedupe` = the generation its rows carry (plus a token once the log restarted). */
  const pulls = new WeakMap<ChatRoom, { generation: string; dedupe: string; cursor: number }>();
  /** A failure takes nothing from its source, so the next event brings it again. */
  const attempt = (what: string, run: () => void): void => {
    try { run(); } catch (err) { console.error(`bean: ${what} failed`, err); }
  };

  const ended = (room: ChatRoom): void => {
    const e = threads.endedOf(room.chatId);
    if (e) {
      room.commit([{ type: "bindingEnded", id: randomUUID(), end: e.end, fallbackTitle: room.title }], () => {
        if (!removeBinding(dbFile, room.chatId, e.generation)) throw new Error("that link's end was taken already");
      });
    }
    room.setBinding(undefined);
  };
  const pullThread = (room: ChatRoom, awayId?: string): void => {
    if (room.chatId === HOME_THREAD_ID || room.ephemeral) return;
    const link = threads.boundOf(room.chatId);
    if (!link) { ended(room); return; }
    const { generation } = link.binding;
    let more = !link.ownerChanged; // another owner's thread now: nothing of it is read
    while (more) {
      const was = pulls.get(room);
      const from = was?.generation === generation ? was : { generation, dedupe: generation, cursor: link.binding.cursor };
      const pull = mainSince(dbFile, from.cursor, link.ref);
      const dedupe = pull.reset ? `${generation}~${randomUUID()}` : from.dedupe;
      if (pull.reset || pull.cursor !== from.cursor) {
        const r = room.commit([{ type: "boundPull", id: randomUUID(), pull, gen: dedupe, reset: pull.reset === true, ...(awayId ? { awayId } : {}) }], () => {
          // The bot may have ended the link since the read.
          const b = getBinding(dbFile, room.chatId);
          if (!b || b.ended || b.generation !== generation) throw new Error("the link ended meanwhile");
          setCursor(dbFile, room.chatId, generation, pull.cursor);
        });
        if (!r.ok) return;
      }
      pulls.set(room, { generation, dedupe, cursor: pull.cursor });
      more = pull.hasMore === true;
    }
    const at = threads.boundOf(room.chatId);
    if (at) room.setBinding(threads.boundView(at));
  };

  return {
    /** Everything waiting for Home, whether or not anyone has it open. */
    home: (): void => attempt("bringing Home up to date", () => {
      const posts = listPendingHomePosts(dbFile, now);
      const mainLog = mainCutover(dbFile);
      const from = homeMainCursor(dbFile);
      const pull = mainLog ? mainSince(dbFile, from) : undefined;
      if (posts.length === 0 && (!pull || pull.cursor === from)) return;
      const actions: TranscriptAction[] = [
        ...(posts.length > 0 ? [{ type: "homePosts" as const, id: randomUUID(), posts }] : []),
        ...(pull ? [{ type: "mainPull" as const, id: randomUUID(), pull: { ...pull, ...(pull.cutoverAt ? { cutover: cutoverLine(beanName()) } : {}) } }] : []),
      ];
      rooms.open(HOME_THREAD_ID)!.commit(actions, () => {
        addUnseenHomePosts(dbFile, drainHomePosts(dbFile, posts.map((p) => p.id), now(), { mainLog }));
        if (pull) setHomeMainCursor(dbFile, pull.cursor);
      });
      rooms.evict(HOME_THREAD_ID); // stays while anyone views it
    }),
    /** A chat just opened: what its thread got meanwhile goes under one "While you were away" row. */
    opened: (room: ChatRoom): void => attempt("catching up with a linked thread", () => pullThread(room, randomUUID())),
    /** The bot wrote to a Discord conversation. A chat that isn't open catches up when it opens. */
    saved: (conversationId: string): void => attempt("pulling a linked thread", () => {
      const room = rooms.peek(bindingFor(dbFile, "discord", conversationId)?.desktopId ?? "");
      if (room) pullThread(room);
    }),
    /** A link ended, or the bot's reach changed: every open chat re-reads its own. */
    relink: (): void => {
      for (const id of rooms.activeIds()) attempt("re-reading a chat's link", () => { const room = rooms.peek(id); if (room) pullThread(room); });
    },
  };
}

export type RoomIngest = ReturnType<typeof createRoomIngest>;
