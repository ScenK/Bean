import type { DesktopChatListing } from "@bean/core";
import type { RoomActivity, RoomListChange } from "@bean/host";
import type { AgentId } from "../../shared/chat-types.js";

// The sidebar's side of core-owned chats (#1890).

/** The list after a pushed change: a known chat's row stays where it is, a new one goes first. The sidebar sorts by time, and
 * holds its rename, drag and selection by chat id, so none of them ends here. */
export function patchThreads(threads: DesktopChatListing[], e: Exclude<RoomListChange, { kind: "refresh" }>): DesktopChatListing[] {
  if (e.kind === "delete") return threads.filter((t) => t.id !== e.id);
  const { row } = e;
  const old = threads.find((t) => t.id === row.id) as typeof row | undefined;
  if (!old) return [row, ...threads];
  const newest = row.newestConversationalId ?? old.newestConversationalId; // none pushed = the core doesn't know it
  return threads.map((t) => (t === old ? { ...row, ...(newest !== undefined ? { newestConversationalId: newest } : {}) } : t));
}

/** The chats the sidebar marks `mark`: a chat open in this window by what it shows (`own`; a private or unsaved one has no row),
 * every other by its row's activity, which the core keeps (#1943). */
export function activityMarks(threads: readonly (DesktopChatListing & { activity?: RoomActivity })[], mark: keyof RoomActivity, mounted: ReadonlySet<string>, own: readonly string[]): Set<string> {
  return new Set([...threads.flatMap((t) => (t.activity?.[mark] && !mounted.has(t.id) ? [t.id] : [])), ...own]);
}

const READ_KEY = "bean.chat.read"; // chat id → the newest message shown on this device
const marks = (): Record<string, string> => {
  try { return JSON.parse(localStorage.getItem(READ_KEY) ?? "{}") as Record<string, string>; } catch { return {}; }
};
/** Read up to `newest`; without one the chat is gone, and so is its mark. */
export function markRead(id: string, newest?: string): void {
  const { [id]: was, ...rest } = marks();
  if (was !== newest) localStorage.setItem(READ_KEY, JSON.stringify(newest === undefined ? rest : { ...rest, [id]: newest }));
}
/** A message this device hasn't shown. shortcut: only pushes carry the newest id, so one that lands while the window is closed
 * shows no dot; put it in the listing if that is missed. */
export const unreadRoom = (id: string, newest: string | undefined): boolean => newest !== undefined && marks()[id] !== newest;

const ADDRESSEE_KEY = "bean.chat.addressee"; // chat id → the agent last talked to there, on this device
const ADDRESSEES_KEPT = 200;
const addressees = (): Record<string, AgentId> => {
  try { return JSON.parse(localStorage.getItem(ADDRESSEE_KEY) ?? "{}") as Record<string, AgentId>; } catch { return {}; }
};
export const addresseeOf = (id: string): AgentId => addressees()[id] ?? "bean";
/** The newest ones are kept; Bean is who a chat without one talks to. */
export function keepAddressee(id: string, to: AgentId): void {
  const { [id]: was = "bean", ...rest } = addressees();
  if (was === to) return;
  localStorage.setItem(ADDRESSEE_KEY, JSON.stringify(Object.fromEntries([...Object.entries(rest), ...(to === "bean" ? [] : [[id, to]])].slice(-ADDRESSEES_KEPT))));
}
