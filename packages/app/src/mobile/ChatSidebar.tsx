import { useLayoutEffect, useRef } from "preact/hooks";
import type { ComponentProps } from "preact";
import { mergeRows, rowMatches, rowTime, sidebarGroups, STARRED_ORDER_KEY, type ChatSidebar as RealSidebar, type SidebarRow } from "../renderer/components/chat/ChatSidebar.js";
import { kindChip, SURFACE_NAMES } from "../renderer/components/chat/SyncedChat.js";
import { usePersonaName } from "../renderer/shared/persona-name.js";
import { answer, post } from "./native.js";
import { same } from "./screen.js";
import type { ChatList, ChatListRow } from "./wire.js";

// ChatSidebar's stand-in for a page nobody sees: SwiftUI draws the chat list.
export * from "../renderer/components/chat/ChatSidebar.js";
/** Never an overlay: the list must stay mounted at a phone's width. */
export const SIDEBAR_INLINE_MIN = 0;

type Props = ComponentProps<typeof RealSidebar>;

const titleOf = (r: SidebarRow): string => (r.synced ? kindChip(r.chat) : r.thread.title || "Untitled chat");

function starredOrder(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(STARRED_ORDER_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
  } catch { return []; }
}

export function listOf(p: Props, now: Date): ChatList {
  const homeId = p.threads.find((t) => t.home)?.id;
  const rowOf = (r: SidebarRow): ChatListRow => ({
    id: r.key, title: titleOf(r), time: rowTime(r.updatedAt, now),
    ...(r.synced ? { via: SURFACE_NAMES[r.chat.surface] } : r.thread.groupName ? { group: r.thread.groupName } : {}),
    starred: !r.synced && r.thread.starred, active: r.key === p.activeId && !p.homeActive, unread: p.unread.has(r.key), working: p.working.has(r.key),
    awaiting: p.awaiting?.has(r.key) === true, live: r.synced ? r.chat.live : p.live.has(r.key), editable: !r.synced,
  });
  const problem = p.threadsProblem;
  return {
    sections: sidebarGroups(mergeRows(p.threads.filter((t) => !t.home), p.synced), now, starredOrder())
      .filter((s) => s.threads.length > 0).map((s) => ({ key: s.key, label: s.label, rows: s.threads.map(rowOf) })),
    groups: [...new Set(p.threads.flatMap((t) => t.groupName ?? []))].sort((a, b) => a.localeCompare(b)),
    homeActive: p.homeActive,
    homeUnread: p.homePending === true || (homeId !== undefined && !p.working.has(homeId) && !p.awaiting?.has(homeId) && p.unread.has(homeId)),
    ...(problem ? { problem: problem.kind === "loading" ? "Loading chats…" : problem.kind === "error" ? `Couldn't load saved chats: ${problem.message}` : problem.message } : {}),
  };
}

export function ChatSidebar(props: Props) {
  const beanName = usePersonaName();
  const now = useRef({ ...props, beanName });
  now.current = { ...props, beanName };
  const sent = useRef<ChatList | undefined>(undefined);
  useLayoutEffect(() => {
    const list = listOf(props, new Date());
    if (same(list, sent.current)) return;
    sent.current = list;
    post(JSON.parse(JSON.stringify({ type: "chats", list })));
  });
  useLayoutEffect(() => {
    /** Rows wait while the shown chat's last save runs, as on the desktop. */
    const go = (open: () => void): void => {
      if (now.current.busy) throw new Error(`${now.current.beanName} is still switching chats — try again in a moment.`);
      open();
    };
    answer("openHome", () => go(() => now.current.onOpen("home")));
    answer("openChat", ({ id }) => go(() => now.current.onOpen(id)));
    answer("newChat", () => go(() => now.current.onNew()));
    answer("searchChats", async ({ query }) => {
      const p = now.current;
      const q = query.trim();
      if (!q) return [];
      const found = new Map((await p.onSearch?.(q).catch(() => []) ?? []).map((h) => [h.id, h.excerpt]));
      const homeId = p.threads.find((t) => t.home)?.id;
      const home = homeId === undefined ? undefined : found.get(homeId);
      return [
        ...(home !== undefined ? [{ id: "home", title: p.beanName, snippet: home }] : []),
        ...mergeRows(p.threads.filter((t) => !t.home), p.synced)
          .filter((r) => rowMatches(r, q.toLowerCase()) || (!r.synced && found.has(r.key)))
          .map((r) => ({ id: r.key, title: titleOf(r), snippet: found.get(r.key) ?? "" })),
      ];
    });
    answer("starChat", ({ id, on }) => now.current.onStar(id, on));
    answer("renameChat", ({ id, title }) => { if (title.trim()) return now.current.onRename(id, title.trim()); });
    answer("groupChat", async ({ id, group }) => await now.current.onGroup([id], group?.trim() || null) ?? null);
    answer("deleteChat", ({ id }) => {
      const p = now.current;
      if (id === p.activeId) throw new Error("This chat is open — switch to another one, then delete it.");
      if (p.threads.some((t) => t.id === id && t.starred)) throw new Error("Starred chats can't be deleted — unstar it first.");
      p.onDelete(id);
    });
  }, []);
  return null;
}
