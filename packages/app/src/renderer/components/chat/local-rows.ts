import { useRef, useState } from "preact/hooks";
import type { ChatItem } from "../../shared/chat-types.js";

// Rows only this window shows (#1890): a hint about a refused tap or send, a card it offers before anything runs. They are
// never in the chat's items, so nothing saves them, sends them to Bean or shows them on another device.

/** `after` = the row it came after (undefined = the chat was empty). */
export interface LocalRow { after?: string; row: ChatItem }

/** Where a row added now goes: under the last row that stays. */
export const localRow = (items: readonly ChatItem[], row: ChatItem): LocalRow => {
  const last = items.findLast((it) => it.kind !== "working");
  return { ...(last ? { after: last.id } : {}), row };
};

/** The line above a card this window offers: it goes when the chat has the card, which brings its own. */
export const leadOf = (cardId: string): string => `${cardId}:lead`;

/** What the chat shows: `items`, each local row under its own; the end when that one is gone. A local row whose id is in `items`
 * by now is the chat's. */
export function withLocalRows(items: ChatItem[], local: readonly LocalRow[]): ChatItem[] {
  if (local.length === 0) return items;
  const ids = new Set(items.map((it) => it.id));
  const mine = local.filter((l) => !ids.has(l.row.id) && !items.some((it) => l.row.id === leadOf(it.id)));
  const under = (id: string | undefined): ChatItem[] => mine.filter((l) => l.after === id).map((l) => l.row);
  return [...under(undefined), ...items.flatMap((it) => [it, ...under(it.id)]), ...mine.filter((l) => l.after !== undefined && !ids.has(l.after)).map((l) => l.row)];
}

/** This window's own rows, placed among the chat's `items`. */
export function useLocalRows(items: { readonly current: readonly ChatItem[] }) {
  const [local, setState] = useState<readonly LocalRow[]>([]);
  const localRef = useRef<readonly LocalRow[]>([]);
  const set = (rows: readonly LocalRow[]): void => { localRef.current = rows; setState(rows); };
  return {
    local, localRef,
    addLocal: (row: ChatItem): void => set([...localRef.current.filter((l) => l.row.id !== row.id), localRow(items.current, row)]),
    patchLocal: (id: string, row: Partial<ChatItem>): void => set(localRef.current.map((l) => (l.row.id === id ? { ...l, row: { ...l.row, ...row } as ChatItem } : l))),
    dropLocal: (id: string | undefined): void => { if (localRef.current.some((l) => l.row.id === id)) set(localRef.current.filter((l) => l.row.id !== id)); },
  };
}
