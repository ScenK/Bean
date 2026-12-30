import { chatForMemory, commitEpisode, episodeOf, hydrateTranscript, isTypedItem, rememberableChats, type ChatItem } from "@bean/core";
import { randomUUID } from "node:crypto";
import { episodeIdleMs, type buildMemoryHandlers } from "./memory.js";

// When a core-owned room's chat is written to memory (#1888): once it has been quiet for `episodeIdleMs`, when the core
// quits, and at boot for what a crash left. All of it is read from the saved chat and its cursor, so it doesn't matter
// whether the room is open. Built only with HostDeps.chatRooms (off until #1891). See .memory/project-chat-rooms.md.

/** How long a quit waits for the last episodes. What doesn't make it is picked up at the next boot. */
export const QUIT_EPISODES_MS = 5_000;

export interface MemoryEpisodesDeps {
  dbFile: string;
  remember: ReturnType<typeof buildMemoryHandlers>["rememberEpisode"];
  idleMs?: number;
}

export function createMemoryEpisodes({ dbFile, remember, idleMs = episodeIdleMs() }: MemoryEpisodesDeps) {
  /** The chats with something new, each until it goes quiet. */
  const waiting = new Map<string, ReturnType<typeof setTimeout>>();
  /** Episodes under way, one at a time per chat. */
  const running = new Map<string, Promise<void>>();
  /** Chats that went off the record: never reviewed again, even should their saved row still be there. */
  const forgotten = new Set<string>();
  let quitting = false;

  const read = (chatId: string): { items: ChatItem[]; cursor: string } | undefined => {
    const chat = chatForMemory(dbFile, chatId);
    const saved = chat && hydrateTranscript(chat.itemsJson, randomUUID);
    return saved?.ok ? { items: saved.items, cursor: chat!.cursor } : undefined;
  };
  const review = async (chatId: string): Promise<void> => {
    const chat = forgotten.has(chatId) ? undefined : read(chatId);
    const episode = chat && episodeOf(chat.items, chat.cursor);
    if (!episode) return;
    await remember(episode.turns, episode.known, (memories) => {
      if (forgotten.has(chatId)) return false;
      // The user went on meanwhile, maybe to say "forget that": the next quiet spell reviews it all.
      const now = read(chatId)?.items ?? [];
      if (now.slice(now.findIndex((it) => it.id === episode.through) + 1).some(isTypedItem)) return false;
      return commitEpisode(dbFile, { chatId, from: chat.cursor, through: episode.through, memories });
    });
  };
  /** A failure moves no cursor: the chat's next episode, or the next boot, covers it. */
  const run = (chatId: string): Promise<void> => {
    const p = (running.get(chatId) ?? Promise.resolve()).then(() => review(chatId))
      .catch((err: unknown) => console.error("memory episode failed:", chatId, err))
      .finally(() => { if (running.get(chatId) === p) running.delete(chatId); });
    running.set(chatId, p);
    return p;
  };

  return {
    /** A chat's conversation went on. Only the user's own words start the wait; anything said restarts it. */
    talked: (chatId: string, typed: boolean): void => {
      if (!typed && !waiting.has(chatId)) return;
      clearTimeout(waiting.get(chatId));
      const timer = setTimeout(() => { waiting.delete(chatId); void run(chatId); }, idleMs);
      timer.unref?.();
      waiting.set(chatId, timer);
    },
    /** The chat went off the record: what waits is dropped, and what is being read now saves nothing. */
    forget: (chatId: string): void => {
      forgotten.add(chatId);
      clearTimeout(waiting.get(chatId));
      waiting.delete(chatId);
    },
    /** Boot: what the last run saved but didn't get to review. */
    recover: async (): Promise<void> => {
      for (const id of rememberableChats(dbFile)) {
        if (quitting) return;
        await run(id);
        await new Promise((r) => setImmediate(r)); // reading a long chat must not hold up the boot
      }
    },
    /** The core quits: reviews what is still waiting, for at most QUIT_EPISODES_MS. */
    quit: async (): Promise<void> => {
      quitting = true;
      for (const [id, timer] of waiting) { clearTimeout(timer); void run(id); }
      waiting.clear();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((r) => { timer = setTimeout(r, QUIT_EPISODES_MS); });
      await Promise.race([Promise.all(running.values()), deadline]);
      clearTimeout(timer);
    },
  };
}
