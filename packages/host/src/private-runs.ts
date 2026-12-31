import type { DelegateRunRow } from "@bean/core";

/** The CLI sessions off-the-record chats ran (#1971): what `delegate_runs` is for every other chat, in memory only and gone with
 * the chat, so its Continue live works without a trace on disk. By chat, never searched across them: only the shell that owns
 * the chat reaches it. */
export function createPrivateRuns() {
  const chats = new Map<string, Map<string, DelegateRunRow>>();
  return {
    add(chatId: string, rows: readonly DelegateRunRow[]): void {
      if (rows.length === 0) return;
      const mine = chats.get(chatId) ?? new Map<string, DelegateRunRow>();
      chats.set(chatId, mine);
      for (const r of rows) mine.set(r.sessionId, { ...r, instruction: "" });
    },
    find: (chatId: string, sessionId: string): DelegateRunRow | undefined => chats.get(chatId)?.get(sessionId),
    drop: (chatId: string): void => { chats.delete(chatId); },
  };
}
export type PrivateRuns = ReturnType<typeof createPrivateRuns>;
