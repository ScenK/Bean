import { describe, expect, it, vi } from "vitest";
import { MAX_DESK_TEXT, type ChatopsConversation } from "@bean/core";
import { buildSyncedChatHandlers, createChatSessions, type HostHandlers } from "@bean/host";
import { registerIpc, type RegisterDeps } from "../src/ipc.js";
import { IPC } from "../src/channels.js";
import { MAX_DESK_TEXT as RENDERER_MAX } from "../src/renderer/components/chat/SyncedChat.js";

// The handlers and their guards are the host's (host/__test__/synced-chats.test.ts, #1331); this checks
// the local IPC delegates to them with the sender and mount.
const ROWS: ChatopsConversation[] = [
  { conversationId: "d1", surface: "discord", kind: "dm", title: "DM", ownerId: "u1", updatedAt: "2026-10-30T10:00:00.000Z" },
];

describe("synced chat IPC", () => {
  const A = "a0000000-0000-4000-8000-000000000001";
  const B = "b0000000-0000-4000-8000-000000000002";

  it("the renderer's text cap matches core's", () => {
    expect(RENDERER_MAX).toBe(MAX_DESK_TEXT);
  });

  it("needs the chat window, and a mount attached to it for a transcript or a send", async () => {
    const handles = new Map<string, (e: unknown, ...args: unknown[]) => unknown>();
    const ons = new Map<string, (e: unknown, ...args: unknown[]) => unknown>();
    const ipcMain = {
      handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => { handles.set(ch, fn); },
      on: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => { ons.set(ch, fn); },
    };
    const deskTurn = vi.fn(async () => ({ ok: true as const }));
    const synced = buildSyncedChatHandlers({
      dbFile: "/db", owners: async () => [{ surface: "discord", ownerId: "u1", ownerName: "Scen" }],
      listConversations: () => ROWS, conversationTurns: () => [], liveIds: () => new Set(), deskTurn, deskResume: vi.fn(),
    });
    const chat = { id: 1 }, other = { id: 2 };
    const isChatClient = (id: number): boolean => id === chat.id;
    // Every dep the test doesn't give is a no-op: registration only stores handlers.
    const fallback = <T extends object>(given: Partial<T>): T =>
      new Proxy(given, { get: (t, k) => (k in t ? t[k as keyof typeof t] : vi.fn()) }) as T;
    const chats = createChatSessions(fallback<Parameters<typeof createChatSessions>[0]>({ isChatClient, synced, memory: { open: vi.fn() } as never }));
    const host = fallback<HostHandlers>({ chat: chats });
    registerIpc(ipcMain as never, fallback<RegisterDeps>({ host, isChatClient }));
    const invoke = (ch: string, sender: unknown, ...args: unknown[]): unknown => handles.get(ch)!({ sender }, ...args);
    ons.get(IPC.chatAttach)!({ sender: chat }, A);

    expect(() => invoke(IPC.syncedChatList, other)).toThrow(/chat window/);
    await expect(invoke(IPC.syncedChatList, chat)).resolves.toHaveLength(1);
    expect(() => invoke(IPC.syncedChatGet, other, "discord", "d1", A)).toThrow(/chat window/);
    expect(() => invoke(IPC.syncedChatSend, chat, "discord", "d1", "hi", B)).toThrow(/unknown chat session/);
    expect(deskTurn).not.toHaveBeenCalled();
    await expect(invoke(IPC.syncedChatGet, chat, "discord", "d1", A)).resolves.toEqual([]);
    await expect(invoke(IPC.syncedChatSend, chat, "discord", "d1", "hi", A)).resolves.toEqual({ ok: true });
    await expect(invoke(IPC.syncedChatResume, chat, "discord", "d1", A)).resolves.toEqual({ refused: "no-record" });
  });
});
