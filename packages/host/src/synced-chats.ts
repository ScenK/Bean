import { mapSyncedTranscript, MAX_DESK_TEXT, type ChatTurn, type ChatopsConversation, type ChatopsSurface, type ConversationKind, type DeskAckResult, type DeviceKind, type LiveCli, type SyncedChatRow } from "@bean/core";

// Synced chats: the owner's Discord/Teams conversations (core chatops/catalog.ts) shown in the
// desktop chat sidebar — a read view over `chatops_turns`, plus desk turns sent through the bot
// (see .memory/project-desktop-chat-history.md → "Synced chats"). Never written to desktop_chats.
// Host-side since #1331, so a remote shell reaches the same owner-scoped view over REMOTE_OPS.

/** A sidebar row. `live` = a bot reported a live session running there right now. */
export interface SyncedChatListing {
  surface: ChatopsSurface;
  conversationId: string;
  kind: ConversationKind;
  title: string;
  updatedAt: string;
  live: boolean;
  /** The CLI of the last live session bound here, if any. */
  liveCli?: LiveCli;
  /** That session's id is recorded, so Continue live can reopen it (the id itself stays in main). */
  resumable: boolean;
  /** An archive of earlier history `/new` left behind: read-only, never sent to or resumed. */
  archived: boolean;
  /** The conversation an archive came from — the live row it sits beside. */
  archivedFrom?: string;
  /** #1588: the owner's Discord thread with a live session, not archived — it opens as a desk chat (chatAdopt). */
  adoptable: boolean;
  /** The desk chat it's linked to now (an active binding under this owner): the sidebar shows that row instead. */
  boundDesktopId?: string;
}

/** What a desk turn came back with: the bot's ack, or why it never got one. */
export type SyncedSendResult = DeskAckResult | { failed: string };

export interface SyncedChatHandlerDeps {
  dbFile: string;
  owners: () => Promise<Array<{ surface: ChatopsSurface; ownerId: string; ownerName: string }>>;
  listConversations: (file: string, owners: { surface: ChatopsSurface; ownerId: string }[]) => ChatopsConversation[];
  conversationTurns: (file: string, conversationId: string) => ChatTurn[];
  /** Conversation ids with a running live session, per surface (from the bots' `live` activity). */
  liveIds: (surface: ChatopsSurface) => ReadonlySet<string>;
  deskTurn: (surface: ChatopsSurface, conversationId: string, text: string, device?: DeviceKind) => Promise<DeskAckResult>;
  deskResume: (surface: ChatopsSurface, conversationId: string) => Promise<DeskAckResult>;
  /** The desk chat bound to a Discord conversation under `ownerId` (#1588); absent = bindings aren't wired. */
  boundDesktop?: (conversationId: string, ownerId: string) => string | undefined;
}

/** Handlers behind the synced-chat IPC. Every read and send goes through the current owner's
 * listing, so the renderer can only ever name a conversation the sidebar would show. */
export function buildSyncedChatHandlers(deps: SyncedChatHandlerDeps) {
  const listed = async (): Promise<{ rows: ChatopsConversation[]; owners: Awaited<ReturnType<typeof deps.owners>> }> => {
    const owners = await deps.owners();
    return { rows: deps.listConversations(deps.dbFile, owners), owners };
  };
  const find = async (surface: unknown, conversationId: unknown) => {
    if (typeof conversationId !== "string" || (surface !== "discord" && surface !== "teams")) throw new Error("malformed synced chat id");
    const { rows, owners } = await listed();
    const row = rows.find((r) => r.surface === surface && r.conversationId === conversationId);
    if (!row) throw new Error("not a synced chat");
    return { row, ownerName: owners.find((o) => o.surface === surface)?.ownerName ?? "the owner" };
  };
  return {
    list: async (): Promise<SyncedChatListing[]> => {
      const { rows, owners } = await listed();
      const discordOwner = owners.find((o) => o.surface === "discord")?.ownerId;
      return rows.map((r) => {
        // The listing is already the current owner's: a thread with a live session, not an archive, adopts.
        const adoptable = r.surface === "discord" && r.kind === "thread" && !!r.liveCli && !r.archivedFrom && !!deps.boundDesktop;
        // Any linked Discord conversation (a Continue in Discord too), not only an adoptable one, lists as its desk chat.
        const bound = r.surface === "discord" && !r.archivedFrom && discordOwner !== undefined ? deps.boundDesktop?.(r.conversationId, discordOwner) : undefined;
        return {
          surface: r.surface, conversationId: r.conversationId, kind: r.kind, title: r.title, updatedAt: r.updatedAt,
          live: deps.liveIds(r.surface).has(r.conversationId), ...(r.liveCli ? { liveCli: r.liveCli } : {}),
          resumable: !!r.liveSessionId, archived: !!r.archivedFrom, ...(r.archivedFrom ? { archivedFrom: r.archivedFrom } : {}),
          adoptable, ...(bound ? { boundDesktopId: bound } : {}),
        };
      });
    },
    get: async (surface: unknown, conversationId: unknown): Promise<SyncedChatRow[]> => {
      const { row, ownerName } = await find(surface, conversationId);
      return mapSyncedTranscript(deps.conversationTurns(deps.dbFile, row.conversationId), row, ownerName);
    },
    send: async (surface: unknown, conversationId: unknown, text: unknown, device?: DeviceKind): Promise<SyncedSendResult> => {
      if (typeof text !== "string" || !text.trim()) throw new Error("empty message");
      if (text.length > MAX_DESK_TEXT) return { refused: "too-long" };
      const { row } = await find(surface, conversationId);
      if (row.archivedFrom) return { refused: "no-record" };
      try {
        return await deps.deskTurn(row.surface, row.conversationId, text, device);
      } catch (err) {
        return { failed: err instanceof Error ? err.message : String(err) };
      }
    },
    /** Continue live: only the conversation id goes to the bot, which re-derives the session. */
    resume: async (surface: unknown, conversationId: unknown): Promise<SyncedSendResult> => {
      const { row } = await find(surface, conversationId);
      if (!row.liveSessionId || row.archivedFrom) return { refused: "no-record" };
      try {
        return await deps.deskResume(row.surface, row.conversationId);
      } catch (err) {
        return { failed: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
