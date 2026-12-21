import type { DesktopChatHit, DesktopChatListing } from "@bean/core";
import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { AgentAvatar, AGENT_NAMES } from "../../shared/AgentAvatar.js";
import type { AgentId, ChatItem } from "../../shared/chat-types.js";
import type { ChatThreadAck } from "@bean/host";
import { agoText } from "../routines/watch-status.js";
import type { SyncedChatListing } from "@bean/host";
import { kindChip, SURFACE_NAMES, syncedKey } from "./SyncedChat.js";
import { MOD_LABEL, modKey } from "../../shared/mod-key.js";
import { usePersonaName } from "../../shared/persona-name.js";
import { homeSubLabel, useSeeds } from "./seeds.js";
import { ReadFailed } from "../../shared/ReadFailed.js";

/** Below this window width the sidebar is an overlay (always opening collapsed). */
export const SIDEBAR_INLINE_MIN = 640;
/** Inline mode's remembered collapse toggle ("0" = collapsed). */
export const SIDEBAR_OPEN_KEY = "bean.chat.sidebarOpen";

/** Today, then the two most recent earlier days with activity ("Nov 2", "Oct 31"), then Earlier —
 * by local calendar day, in listed (newest-first) order; empty groups dropped. */
export function groupThreads<T extends { updatedAt: string }>(threads: T[], now: Date): Array<{ label: string; threads: T[] }> {
  const groups: Array<{ label: string; threads: T[] }> = [];
  const earlier: T[] = [];
  let days = 0;
  for (const t of threads) {
    const d = new Date(t.updatedAt);
    const label = d.toDateString() === now.toDateString() ? "Today" : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    const last = groups[groups.length - 1];
    if (last?.label === label) last.threads.push(t);
    else if (label === "Today" || days < 2) { groups.push({ label, threads: [t] }); if (label !== "Today") days++; }
    else earlier.push(t);
  }
  return earlier.length > 0 ? [...groups, { label: "Earlier", threads: earlier }] : groups;
}

/** The list after a save ack: the active thread moves to the top with its new title, time and agents.
 * No push channel — this ack is the only live update. */
export function withSaveAck(threads: DesktopChatListing[], ack: ChatThreadAck, items: ChatItem[]): DesktopChatListing[] {
  const agents = [...new Set(items.flatMap((it) => (it.kind === "reply" && it.agent && it.agent !== "bean" ? [it.agent] : [])))];
  const { home: _home, linkedTo: _linked, ...old } = threads.find((t) => t.id === ack.id) ?? {};
  // `home` and `linkedTo` (#1580: a link made, ended or reset in this window) follow the ack only.
  return [{ starred: false, groupName: null, ...old, ...ack, agents }, ...threads.filter((t) => t.id !== ack.id)];
}

/** A restore target that adopts an owner's Discord live thread (#1588): `adopt:<conversationId>`. */
export const ADOPT_PREFIX = "adopt:";
export const adoptTarget = (conversationId: string): string => `${ADOPT_PREFIX}${conversationId}`;
/** An adoptable Discord row's ⇄ tooltip (#1588). */
export const ADOPT_TIP = "Opens as a desk chat linked to this thread";

/** One sidebar list: desktop threads and synced (Discord/Teams) chats, newest first. Stable, so
 * desktop threads keep their listed order among equal times. */
export type SidebarRow = { synced: false; key: string; updatedAt: string; thread: DesktopChatListing }
  | { synced: true; key: string; updatedAt: string; chat: SyncedChatListing };
export function mergeRows(threads: DesktopChatListing[], synced: SyncedChatListing[]): SidebarRow[] {
  return [
    ...threads.map((t): SidebarRow => ({ synced: false, key: t.id, updatedAt: t.updatedAt, thread: t })),
    // A conversation linked to a desk chat (#1588) shows only as that chat's row.
    ...synced.filter((c) => !c.boundDesktopId).map((c): SidebarRow => ({ synced: true, key: syncedKey(c), updatedAt: c.updatedAt, chat: c })),
  ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** The saved-chats read when it hasn't answered (#1533): said instead of "No saved chats yet." */
export type ThreadsProblem = { kind: "loading" } | { kind: "unsupported"; message: string } | { kind: "error"; message: string; retry: () => void };

interface Props {
  threads: DesktopChatListing[];
  threadsProblem?: ThreadsProblem;
  /** The owner's Discord/Teams conversations — opened read/continue, never deleted from here. */
  synced: SyncedChatListing[];
  activeId: string | undefined;
  /** The shown chat's switch-away save in flight: rows and New chat wait. */
  busy: boolean;
  /** Threads with work in flight (a spinner) and with a reply that landed while hidden (a dot). */
  working: Set<string>;
  unread: Set<string>;
  /** Threads whose latest card waits for your answer (#1402): a hollow ring, under the spinner. */
  awaiting?: Set<string>;
  /** Threads with an open agent (live) session: a green wash and a breathing dot before the title. */
  live: Set<string>;
  /** Threads whose chat holds a live terminal shell: a calm `>_` (a dev server never finishes, so no spinner). */
  terminal: Set<string>;
  overlay: boolean;
  /** The shown chat is Home (#960). */
  homeActive: boolean;
  /** Home posts are waiting (#961): the Home row's unread dot. */
  homePending?: boolean;
  /** An unsaved new chat's draft held hidden (#1197): + New task chat goes back to it. `terminal` = its
   * shell is still alive. */
  parked?: { preview: string; terminal: boolean };
  onNew: () => void;
  /** `find`: open with the find bar filled with it (a message search hit, #1352) — also on the shown chat. */
  onOpen: (id: string, find?: string) => void;
  /** Message search over saved chats (#1352); rejects on a remote core, which keeps title search. */
  onSearch?: (query: string) => Promise<DesktopChatHit[]>;
  onDelete: (id: string) => void;
  /** Settles (never rejects) once the list reflects the result; focus then returns to the row's ★. */
  onStar: (id: string, starred: boolean) => Promise<void>;
  /** Settles (never rejects) once the list reflects the result; focus then returns to the row's ✎. */
  onRename: (id: string, title: string) => Promise<void>;
  /** Puts threads in a group (`null` = out of it). Settles (never rejects) once the list reflects the
   * result: the error message on failure, else undefined. */
  onGroup: (ids: string[], name: string | null) => Promise<string | undefined>;
  /** Renames a group (onto an existing name, they merge). Settles once the list reflects the result. */
  onRenameGroup: (from: string, to: string) => Promise<void>;
}

/** Where focus goes after an edit: a row's control (or, folded away, its section's header), or a header. */
type Refocus = { id: string; control: "star" | "rename" | "group" } | { section: string };

/** One sidebar section. `key` never collides with a user's group name (kind-prefixed); `count` is
 * the header's number (Starred counts its groups' members too). */
export interface SidebarSection { kind: "starred" | "group" | "date" | "earlier"; key: string; label: string; count: number; threads: SidebarRow[] }

/** Hand-dragged order: keys not in `order` keep their given order, ahead of the placed ones. */
const byOrder = <T,>(items: T[], key: (item: T) => string, order: string[]): T[] =>
  [...items].sort((a, b) => order.indexOf(key(a)) - order.indexOf(key(b)));

/** `order` after dropping `moved` beside `target` in the list shown as `ids`: that whole list is
 * pinned as shown; keys of other lists stay.
 * shortcut: keys of deleted chats and groups are never pruned, prune if the stored list gets slow. */
export function reorder(order: string[], ids: string[], moved: string, target: string, after: boolean): string[] {
  if (moved === target || !ids.includes(target)) return order;
  const next = ids.filter((id) => id !== moved);
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, moved);
  return [...order.filter((id) => !next.includes(id)), ...next];
}

/** Starred desktop threads first — the ungrouped ones under "Starred", then its named groups in
 * alphabetical order (members newest first), both overridden by the hand-dragged orders — then the
 * date sections over everything else. Synced chats are never starred. */
export function sidebarGroups(rows: SidebarRow[], now: Date, chatOrder: string[] = [], groupOrder: string[] = []): SidebarSection[] {
  const isStarred = (r: SidebarRow): boolean => !r.synced && r.thread.starred;
  const loose: SidebarRow[] = [];
  const named = new Map<string, SidebarRow[]>();
  for (const r of byOrder(rows.filter(isStarred), (r) => r.key, chatOrder)) {
    const name = r.synced ? null : r.thread.groupName;
    if (name) named.set(name, [...(named.get(name) ?? []), r]);
    else loose.push(r);
  }
  const groups = byOrder([...named].sort(([a], [b]) => a.localeCompare(b)), ([name]) => name, groupOrder)
    .map(([name, threads]): SidebarSection => ({ kind: "group", key: `group:${name}`, label: name, count: threads.length, threads }));
  const total = loose.length + groups.reduce((n, g) => n + g.count, 0);
  const dates = groupThreads(rows.filter((r) => !isStarred(r)), now).map((g): SidebarSection => (g.label === "Earlier"
    ? { kind: "earlier", key: "earlier", label: g.label, count: g.threads.length, threads: g.threads }
    : { kind: "date", key: `date:${g.label}`, label: g.label, count: g.threads.length, threads: g.threads }));
  return [...(total > 0 ? [{ kind: "starred" as const, key: "starred", label: "Starred", count: total, threads: loose }] : []), ...groups, ...dates];
}

/** The sidebar search: a lowercased, trimmed query hits a desktop row's title or starred group, or a
 * synced row's surface and chip text. */
export function rowMatches(r: SidebarRow, q: string): boolean {
  const text = r.synced ? `${SURFACE_NAMES[r.chat.surface]} ${kindChip(r.chat)}` : `${r.thread.title || "Untitled chat"}\n${r.thread.groupName ?? ""}`;
  return text.toLowerCase().includes(q);
}

/** Typing pause before the message search runs (title matches are instant). */
export const SEARCH_DEBOUNCE_MS = 250;
const NO_HITS: ReadonlyMap<string, string> = new Map();

/** Palette size: theme.css defines `--bean-group-1…N` in each theme. */
export const GROUP_COLORS = 6;
/** Each group's palette entry (1-based), for names in listed order: a stable hash of the name, bumped
 * to the next entry when it equals the group directly above, so neighbours always differ.
 * ponytail: nothing stored — past GROUP_COLORS groups non-neighbours repeat, and a rename can change
 * a colour; persist per group (a groups table) if that proves confusing. */
export function groupColors(names: string[]): number[] {
  const out: number[] = [];
  for (const name of names) {
    let h = 0;
    for (const ch of name) h = (Math.imul(h, 31) + ch.codePointAt(0)!) >>> 0;
    let i = (h % GROUP_COLORS) + 1;
    if (i === out[out.length - 1]) i = (i % GROUP_COLORS) + 1;
    out.push(i);
  }
  return out;
}

/** Folded starred groups, by name (absent = unfolded). */
export const GROUP_FOLD_KEY = "bean.chat.foldedGroups";
/** Hand-dragged order of starred chats (thread ids, all sections in one list) and of their groups (names). */
export const CHAT_ORDER_KEY = "bean.chat.starredOrder";
export const GROUP_ORDER_KEY = "bean.chat.groupOrder";
/** Renderer copy of core's DESKTOP_CHAT_TITLE_MAX (node-free bundle rule) — keep in step. */
export const GROUP_NAME_MAX = 80;
/** Core's `desktopChatName` cleaning, so the renderer can patch rows with the stored group name. */
export const cleanGroupName = (name: string): string => name.replace(/\s+/g, " ").trim().slice(0, GROUP_NAME_MAX).trim();
/** The fold list after renaming group `from` to `to`: the entry moves, but onto an existing group
 * (a merge) the target's state wins. */
export function foldedAfterRename(folded: string[], from: string, to: string, names: string[]): string[] {
  const rest = folded.filter((n) => n !== from);
  return names.includes(to) || !folded.includes(from) ? rest : [...rest, to];
}
/** The group order after renaming `from` to `to`: `to` takes its place (a merge keeps the target's).
 * `from` stays listed, so a failed rename keeps its place too. */
export const orderAfterRename = (order: string[], from: string, to: string, names: string[]): string[] =>
  names.includes(to) ? order : order.filter((n) => n !== to).flatMap((n) => (n === from ? [to, from] : [n]));
function readList(key: string): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v.filter((n): n is string => typeof n === "string") : [];
  } catch { return []; }
}
/** A string list kept in localStorage. Set by updaters, so a closure from an older render (the fold
 * prune effect) can't undo a newer change (a rename's fold move). */
function useStoredList(key: string): [string[], (update: (list: string[]) => string[]) => void] {
  const [list, setList] = useState(() => readList(key));
  return [list, (update) => setList((l) => {
    const next = update(l);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* forgotten next launch */ }
    return next;
  })];
}
/** A dragged starred row's id. Custom type only (no `text/plain`), so text fields ignore the drag. */
export const CHAT_DRAG_TYPE = "application/x-bean-chat";
/** A dragged group's name. */
export const GROUP_DRAG_TYPE = "application/x-bean-chat-group";
/** Drop-highlight silence timeout: Chromium re-fires dragover ~every 350ms over a target, so this
 * long without one means the drag's terminal events were lost (safety-drag-mode-needs-watchdog). */
const DROP_WATCHDOG_MS = 800;
/** Angle of the Home nameplate's sheen band; shared.css's 110deg gradients must match. */
const SHEEN_DEG = 110;
/** The Group control's "New group…" value — whitespace only, so never a stored group name. */
const NEW_GROUP = "\n";

/** Most chats one Group call takes — main's chatThreadGroup refuses more. */
export const GROUP_SELECT_MAX = 100;

/** Row time: "now"/"3h" today, "Oct 28" before that. */
export function rowTime(iso: string, now: Date): string {
  if (new Date(iso).toDateString() !== now.toDateString()) {
    return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  return agoText(iso, now).replace("just now", "now").replace(" ago", "");
}

export function ChatSidebar({ threads, threadsProblem, synced, activeId, busy, working, unread, awaiting = new Set(), live, terminal, overlay, homeActive, homePending = false, parked, onNew, onOpen, onSearch, onDelete, onStar, onRename, onGroup, onRenameGroup }: Props) {
  const now = new Date();
  const beanName = usePersonaName(); // the main conversation's name (#1001)
  const seeds = useSeeds(); // the Home row's "Watching N seeds" (#1159)
  // Home is the pinned row, never a dated one (the old daily Home threads, pre-#976, are plain history).
  // Filtered here, not into `threads`: effects key on that prop's identity.
  const homeId = threads.find((t) => t.home)?.id;
  const rows = mergeRows(threads.filter((t) => !t.home), synced);
  const [chatOrder, setChatOrder] = useStoredList(CHAT_ORDER_KEY);
  const [groupOrder, setGroupOrder] = useStoredList(GROUP_ORDER_KEY);
  const all = sidebarGroups(rows, now, chatOrder, groupOrder);
  const allRef = useRef(all);
  allRef.current = all;
  /** A chat that changes section drops its hand-dragged place, so it lands on top of a pinned list. */
  const unplace = (ids: string[]): void => setChatOrder((o) => o.filter((id) => !ids.includes(id)));
  // Search filters every listed chat (pruned ones are already gone); groups, colours and folds stay
  // keyed on the full list, so a query never prunes a fold or recolours a group.
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  // Message hits (thread id → excerpt) join after a typing pause; a reply to an older query is dropped.
  const [found, setFound] = useState<{ query: string; hits: ReadonlyMap<string, string> }>({ query: "", hits: NO_HITS });
  useEffect(() => {
    const asked = query.trim();
    if (!asked || !onSearch) return;
    let current = true;
    const timer = setTimeout(() => {
      onSearch(asked).then((hits) => { if (current) setFound({ query: asked, hits: new Map(hits.map((h) => [h.id, h.excerpt])) }); }, () => {});
    }, SEARCH_DEBOUNCE_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [query.trim()]);
  const hits = q && found.query === query.trim() ? found.hits : NO_HITS;
  // A hit opens with the query for the find bar; anything else opens as before.
  const open = (target: string, id: string | undefined): void => {
    if (id !== undefined && hits.has(id)) onOpen(target, query.trim());
    else onOpen(target);
  };
  const homeHit = homeId === undefined ? undefined : hits.get(homeId);
  const sections = q ? sidebarGroups(rows.filter((r) => rowMatches(r, q) || (!r.synced && hits.has(r.key))), now, chatOrder, groupOrder) : all;
  const groupNames = all.flatMap((s) => (s.kind === "group" ? [s.label] : []));
  const colors = groupColors(groupNames);
  // Earlier starts folded each time the sidebar mounts; the open chat stays visible inside it.
  const [earlierOpen, setEarlierOpen] = useState(false);
  // Starred groups' folds persist (localStorage); vanished names are pruned once the list has loaded.
  const [folded, setFolded] = useStoredList(GROUP_FOLD_KEY);
  useEffect(() => {
    if (threads.length > 0 && folded.some((n) => !groupNames.includes(n))) setFolded((f) => f.filter((n) => groupNames.includes(n)));
  }, [threads]);
  // A live query opens every section with a hit; the stored folds return when it clears.
  const isFolded = (s: SidebarSection): boolean => !q && (s.kind === "earlier" ? !earlierOpen : s.kind === "group" && folded.includes(s.label));
  const toggleFold = (s: SidebarSection): void => {
    if (s.kind === "earlier") setEarlierOpen(!earlierOpen);
    else setFolded((f) => (f.includes(s.label) ? f.filter((n) => n !== s.label) : [...f, s.label]));
  };
  // A row that moved (a save ack lifts its thread to the top) slides from where it was (FLIP).
  const listRef = useRef<HTMLDivElement>(null);
  const tops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const els = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === false; // false in jsdom (no matchMedia)
    const next = new Map(els.map((el) => [el.dataset.row!, el.offsetTop]));
    for (const el of els) {
      const was = tops.current.get(el.dataset.row!);
      const dy = was === undefined ? 0 : was - el.offsetTop;
      if (motion && dy !== 0) el.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 260, easing: "cubic-bezier(0.2, 0, 0, 1)" });
    }
    tops.current = next;
  });
  // After a star, rename or group move the row may have changed section (remounted): put focus back
  // on its control, or on its section's fold when it's folded away (gone: the first fold).
  const [refocus, setRefocus] = useState<Refocus | undefined>(undefined);
  useLayoutEffect(() => {
    if (!refocus) return;
    const list = listRef.current;
    const header = (key: string | undefined) => [...(list?.querySelectorAll<HTMLElement>("[data-section]") ?? [])].find((el) => el.dataset.section === key);
    if ("section" in refocus) { header(refocus.section)?.focus(); return; }
    // Unstarred into a folded Earlier (judged on the acked row: an old chat's unstar may move it to
    // Today): unfold it, or the row sits alone under ▸ Earlier and reads as outside it. Re-run to focus.
    if (refocus.control === "star" && !q && !earlierOpen && all.some((s) => s.kind === "earlier" && s.threads.some((r) => r.key === refocus.id))) {
      setEarlierOpen(true);
      setRefocus({ ...refocus });
      return;
    }
    (list?.querySelector<HTMLElement>(`[data-row="${refocus.id}"] .bean-chat-sidebar-row-${refocus.control}`)
      ?? header(sections.find((s) => s.threads.some((r) => r.key === refocus.id))?.key)
      ?? list?.querySelector<HTMLElement>(".bean-chat-sidebar-group--fold"))?.focus();
  }, [refocus]);
  // Inline edit drafts — `title:<id>`, `group:<id>` (New group…), `header:<name>` — so a save ack (a new
  // title, a moved row) mid-edit doesn't lose one.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const startEdit = (key: string, value: string): void => setDrafts((d) => ({ ...d, [key]: value }));
  const endEdit = (key: string): void => setDrafts(({ [key]: _, ...rest }) => rest);
  // Enter or blur: an empty or unchanged value just ends the edit (focus `back(current)`). The ref
  // guards Enter's later blur.
  const saveEdit = (key: string, current: string, clean: (v: string) => string, commit: (v: string) => Promise<unknown>, back: (v: string) => Refocus): void => {
    const { [key]: draft, ...rest } = draftsRef.current;
    if (draft === undefined) return;
    draftsRef.current = rest;
    const value = clean(draft);
    endEdit(key);
    if (!value || value === current) { setRefocus(back(current)); return; }
    void commit(value).then(() => setRefocus(back(value)));
  };
  const cancelEdit = (key: string, back: Refocus): void => { endEdit(key); setRefocus(back); };
  const renameGroup = (from: string, to: string): Promise<void> => {
    // Moved up front: a prune between the list update and a later move would drop `from` first.
    // ponytail: a failed rename then loses the group's fold (it unfolds) — an error row says why.
    setFolded((f) => foldedAfterRename(f, from, to, groupNames));
    setGroupOrder((o) => orderAfterRename(o, from, to, groupNames));
    const done = onRenameGroup(from, to);
    if (groupNames.includes(to)) void done.then(() => unplace(threads.flatMap((t) => (t.groupName === from ? [t.id] : []))));
    return done;
  };
  const regroup = (ids: string[], name: string | null): Promise<string | undefined> => {
    const moved = ids.filter((id) => !threads.some((t) => t.id === id && t.starred && (t.groupName ?? null) === name));
    const done = onGroup(ids, name);
    void done.then((err) => { if (err === undefined) unplace(moved); });
    return done;
  };
  // Drag a starred row onto a group header (move), the Starred header (ungroup) or beside a starred
  // row (that place in its section); drag a group header to reorder the groups. `over` is only a
  // highlight — a header's section key, or "before|after <row id or group key>" for a line: clearing
  // it never commits a move, and nothing reads it to block clicks.
  const [over, setOver] = useState<string | undefined>(undefined);
  const overTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearOver = (): void => { clearTimeout(overTimer.current); setOver(undefined); };
  useEffect(() => {
    // A save ack can remount the dragged row, losing its own dragend; the document still hears these.
    // (clearOver only touches the ref and the state setter, so this first render's copy stays valid.)
    document.addEventListener("dragend", clearOver, true);
    document.addEventListener("drop", clearOver, true);
    return () => {
      document.removeEventListener("dragend", clearOver, true);
      document.removeEventListener("drop", clearOver, true);
      clearTimeout(overTimer.current);
    };
  }, []);
  const showOver = (e: DragEvent, key: string): void => {
    e.preventDefault();
    e.dataTransfer!.dropEffect = "move";
    setOver(key);
    clearTimeout(overTimer.current);
    overTimer.current = setTimeout(() => setOver(undefined), DROP_WATCHDOG_MS);
  };
  const onDragLeave = (e: DragEvent): void => {
    if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) clearOver();
  };
  const isPast = (e: DragEvent, el: Element): boolean => {
    const r = el.getBoundingClientRect();
    return e.clientY >= r.top + r.height / 2;
  };
  /** A section's header, or with `rowId` one of its rows, as a target for a dragged chat. */
  const dropTarget = (g: SidebarSection, rowId?: string) => (g.kind !== "starred" && g.kind !== "group" ? {} : {
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes(CHAT_DRAG_TYPE)) return;
      showOver(e, rowId === undefined ? g.key : `${isPast(e, e.currentTarget as Element) ? "after" : "before"} ${rowId}`);
    },
    onDragLeave,
    onDrop: (e: DragEvent) => {
      const id = e.dataTransfer?.getData(CHAT_DRAG_TYPE);
      if (!id) return;
      e.preventDefault();
      clearOver();
      const t = threads.find((x) => x.id === id);
      if (!t?.starred) return;
      const name = g.kind === "group" ? g.label : null;
      const moves = (t.groupName ?? null) !== name;
      if (rowId === undefined) { if (moves) void regroup([id], name); return; }
      const after = isPast(e, e.currentTarget as Element);
      // The full section, not the searched or folded one on screen; read when placing, as another drop
      // may land while a move is on its way.
      const place = (): void => {
        const ids = allRef.current.find((s) => s.key === g.key)?.threads.map((r) => r.key) ?? [];
        setChatOrder((o) => reorder(o, ids, id, rowId, after));
      };
      if (moves) void onGroup([id], name).then((err) => { if (err === undefined) place(); });
      else place();
    },
  });
  // A dragged group lands before the first group whose middle is below the pointer, else last. On the
  // whole list, so the gaps between groups take the drop too.
  const groupSpot = (e: DragEvent): { name: string; after: boolean } | undefined => {
    const sets = [...(listRef.current?.querySelectorAll(".bean-chat-sidebar-set") ?? [])];
    const i = sets.findIndex((el) => !isPast(e, el));
    const name = groupNames[i === -1 ? groupNames.length - 1 : i];
    return name === undefined ? undefined : { name, after: i === -1 };
  };
  const groupDrop = {
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes(GROUP_DRAG_TYPE)) return;
      const spot = groupSpot(e);
      if (spot) showOver(e, `${spot.after ? "after" : "before"} group:${spot.name}`);
    },
    onDragLeave,
    onDrop: (e: DragEvent) => {
      const name = e.dataTransfer?.getData(GROUP_DRAG_TYPE);
      if (!name) return;
      e.preventDefault();
      clearOver();
      const spot = groupSpot(e);
      if (spot && groupNames.includes(name)) setGroupOrder((o) => reorder(o, groupNames, name, spot.name, spot.after));
    },
  };
  // ⌘-click selection: a set of thread ids (never positions — a save ack reorders rows), only the
  // listed ones counted, so a deleted or pruned row drops out on its own. Any selection swaps New
  // chat for the group bar.
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [newGroup, setNewGroup] = useState("");
  const [selectError, setSelectError] = useState<string | undefined>(undefined);
  const [grouping, setGrouping] = useState(false);
  const newRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLFormElement>(null);
  const chosen = [...selected].filter((id) => threads.some((t) => t.id === id));
  const selecting = chosen.length > 0;
  // Focus inside the bar would be lost with it: it goes to New chat, which takes the bar's place.
  const focusNew = useRef(false);
  const endSelect = (): void => {
    focusNew.current = barRef.current?.contains(document.activeElement) ?? false;
    setSelected(new Set());
  };
  useLayoutEffect(() => {
    if (selecting) return;
    setNewGroup("");
    setSelectError(undefined);
    if (focusNew.current) newRef.current?.focus();
    focusNew.current = false;
  }, [selecting]);
  // The open chat's row already reads as selected, so a new selection starts with it (as in Finder);
  // ⌘-click it to leave it out. Not when it isn't on screen (a search) or can't be grouped (Home, synced).
  const openRow = sections.flatMap((s) => s.threads).find((r) => r.key === activeId && !r.synced)?.key;
  const toggleSelected = (id: string): void => setSelected((s) => {
    const starting = ![...s].some((x) => threads.some((t) => t.id === x));
    const next = new Set(starting && openRow !== undefined && openRow !== id ? [openRow] : s);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const groupSelected = (): void => {
    const name = cleanGroupName(newGroup);
    if (!name || chosen.length === 0 || grouping) return;
    if (chosen.length > GROUP_SELECT_MAX) { setSelectError(`Group at most ${GROUP_SELECT_MAX} chats at a time.`); return; }
    setGrouping(true);
    setSelectError(undefined);
    void regroup(chosen, name).then((err) => {
      setGrouping(false);
      if (err !== undefined) { setSelectError(`Couldn't group those chats: ${err}`); return; }
      setSelected(new Set()); // not endSelect: focus goes to the new group's header, below
      setFolded((f) => f.filter((n) => n !== name));
      setRefocus({ section: `group:${name}` });
    });
  };
  const dropClass = (g: SidebarSection): string => (over === g.key ? " bean-chat-sidebar-group--drop" : "");
  const dropLine = (key: string): string => (over === `before ${key}` ? " bean-chat-sidebar-drop--before" : over === `after ${key}` ? " bean-chat-sidebar-drop--after" : "");
  const marker = (key: string) => (working.has(key)
    ? <span class="bean-chat-sidebar-spinner" role="img" aria-label="Working" />
    : awaiting.has(key) ? <span class="bean-chat-sidebar-awaiting" role="img" aria-label="Awaiting your OK" title="Awaiting your OK" />
    : unread.has(key) ? <span class="bean-chat-sidebar-dot" role="img" aria-label="New reply" /> : null);
  return (
    <nav
      id="bean-chat-sidebar"
      class={`bean-chat-sidebar${overlay ? " bean-chat-sidebar--overlay" : ""}`}
      aria-label="Chat history"
      // Escape drops the selection — also from the name input, so the bar needs no Cancel button.
      // Default-prevented, so the overlay sidebar stays open.
      onKeyDown={selecting ? (e) => {
        if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
        e.preventDefault();
        endSelect();
      } : undefined}
    >
      <div class="bean-chat-sidebar-head">
        <span>All chats · {rows.length}</span>
      </div>
      <div
        class={`bean-chat-sidebar-home${homeActive ? " bean-chat-sidebar-home--active" : ""}`}
        // The nameplate sheen follows the pointer: a diagonal band at SHEEN_DEG, placed where the
        // pointer projects onto the CSS gradient line (which runs corner to corner through the center).
        onPointerMove={(e) => {
          const el = e.currentTarget;
          const r = el.getBoundingClientRect();
          const sin = Math.sin(SHEEN_DEG * Math.PI / 180), cos = Math.cos(SHEEN_DEG * Math.PI / 180);
          const along = (e.clientX - r.left - r.width / 2) * sin - (e.clientY - r.top - r.height / 2) * cos;
          const line = Math.abs(r.width * sin) + Math.abs(r.height * cos);
          el.style.setProperty("--bean-home-sheen", `${along + line / 2}px`);
        }}
      >
        <button
          type="button"
          class="bean-chat-sidebar-open"
          disabled={busy}
          aria-current={homeActive ? "true" : undefined}
          title={`Your chat with ${beanName} — sprouts set to post to it land here`}
          onClick={() => { if (!homeActive || homeHit !== undefined) open("home", homeId); }}
        >
          <span class="bean-chat-sidebar-line">
            <span class="bean-dash-orb bean-chat-sidebar-home-orb" aria-hidden="true" />
            <span class="bean-chat-sidebar-home-text">
              <span class="bean-chat-sidebar-home-title">{beanName}</span>
              <span class="bean-chat-sidebar-home-sub">{homeSubLabel(seeds)}</span>
              {homeHit !== undefined ? <span class="bean-chat-sidebar-excerpt">{homeHit}</span> : null}
            </span>
            {homeId !== undefined && (working.has(homeId) || awaiting.has(homeId)) ? marker(homeId) : null}
            {/* Pending posts show even beside a running Home turn's spinner (#961). */}
            {homePending || (homeId !== undefined && !working.has(homeId) && !awaiting.has(homeId) && unread.has(homeId))
              ? <span class="bean-chat-sidebar-dot" role="img" aria-label={homePending ? "New posts" : "New reply"} /> : null}
          </span>
        </button>
      </div>
      <div class="bean-skills-search bean-chat-sidebar-search">
        <input
          type="text"
          class="bean-skills-search-input"
          placeholder="Search chats"
          aria-label="Search chats"
          value={query}
          onInput={(e) => setQuery(e.currentTarget.value)}
          // Escape clears a query (default-prevented, so the overlay sidebar stays open).
          onKeyDown={(e) => {
            if (e.key !== "Escape" || e.isComposing || !query) return;
            e.preventDefault();
            setQuery("");
          }}
        />
      </div>
      <div class="bean-chat-sidebar-list" ref={listRef} {...groupDrop}>
        {threadsProblem?.kind === "error" ? <ReadFailed message={`Couldn't load saved chats: ${threadsProblem.message}`} retry={threadsProblem.retry} />
          : rows.length === 0 && threadsProblem ? <div class="bean-chat-sidebar-empty">{threadsProblem.kind === "loading" ? "Loading chats…" : threadsProblem.message}</div>
          : rows.length === 0 ? <div class="bean-chat-sidebar-empty">No saved chats yet.</div>
          : sections.length === 0 && homeHit === undefined ? <div class="bean-chat-sidebar-empty">No chats match "{query.trim()}".</div> : null}
        {sections.map((g) => {
          const header = drafts[`header:${g.label}`];
          const named = g.kind === "group" ? " bean-chat-sidebar-group--named" : "";
          const inner = <>
            {g.kind === "group" && header !== undefined ? (
              <div class={`bean-chat-sidebar-group${named}${dropClass(g)}`} data-section={g.key} {...dropTarget(g)}>
                <RenameInput
                  value={header}
                  label={`Rename group "${g.label}"`}
                  onInput={(v) => setDrafts((d) => (`header:${g.label}` in d ? { ...d, [`header:${g.label}`]: v } : d))}
                  onSave={() => saveEdit(`header:${g.label}`, g.label, cleanGroupName, (to) => renameGroup(g.label, to), (v) => ({ section: `group:${v}` }))}
                  onCancel={() => cancelEdit(`header:${g.label}`, { section: g.key })}
                />
                <span>{g.count}</span>
              </div>
            ) : g.kind === "earlier" || g.kind === "group" ? (
              <button
                type="button"
                class={`bean-chat-sidebar-group bean-chat-sidebar-group--fold${named}${dropClass(g)}`}
                data-section={g.key}
                {...dropTarget(g)}
                aria-expanded={!isFolded(g)}
                disabled={!!q}
                title={q ? "Clear the search to fold sections" : g.kind === "group" ? "Fold group (drag to reorder, double-click or F2 to rename)" : undefined}
                draggable={g.kind === "group" && !q}
                onDragStart={g.kind === "group" ? (e) => {
                  if (!e.dataTransfer) return;
                  e.dataTransfer.setData(GROUP_DRAG_TYPE, g.label);
                  e.dataTransfer.effectAllowed = "move";
                } : undefined}
                onClick={() => toggleFold(g)}
                onDblClick={g.kind === "group" ? () => startEdit(`header:${g.label}`, g.label) : undefined}
                onKeyDown={g.kind === "group" ? (e) => {
                  if (e.key !== "F2") return;
                  e.preventDefault();
                  startEdit(`header:${g.label}`, g.label);
                } : undefined}
              >
                <span><span class="bean-chat-sidebar-chevron" aria-hidden="true">{isFolded(g) ? "▸" : "▾"}</span> {g.label}</span><span>{g.count}</span>
              </button>
            ) : <div class={`bean-chat-sidebar-group${dropClass(g)}`} data-section={g.key} {...dropTarget(g)}><span>{g.label}</span><span>{g.count}</span></div>}
            {(isFolded(g) ? g.threads.filter((row) => row.key === activeId) : g.threads).map((row) => {
              if (row.synced) {
                const active = row.key === activeId;
                const surface = SURFACE_NAMES[row.chat.surface];
                // An owner's live thread opens as a desk chat (#1588); "Opening…" while its adopt restores.
                const opening = row.chat.adoptable && activeId === adoptTarget(row.chat.conversationId);
                return (
                  <div key={row.key} data-row={row.key} class={`bean-chat-sidebar-row${active ? " bean-chat-sidebar-row--active" : ""}`}>
                    <button
                      type="button"
                      class="bean-chat-sidebar-open"
                      disabled={busy}
                      aria-current={active ? "true" : undefined}
                      onClick={() => { if (!active) onOpen(row.key); }}
                    >
                      <span class="bean-chat-sidebar-line">
                        <span class="bean-chat-sidebar-badge">{surface}</span>
                        <span class="bean-chat-sidebar-title">{opening ? `Opening #${row.chat.title}…` : kindChip(row.chat)}</span>
                        {row.chat.adoptable ? <span class="bean-chat-sidebar-link" title={ADOPT_TIP}>⇄</span> : null}
                        {marker(row.key)}
                        <span class="bean-chat-sidebar-time">{rowTime(row.updatedAt, now)}</span>
                      </span>
                    </button>
                  </div>
                );
              }
              const t = row.thread;
              const active = t.id === activeId;
              const title = t.title || "Untitled chat";
              const agents = t.agents.filter((a): a is AgentId => a in AGENT_NAMES);
              // The row's inline edit: its title (✎ / F2) or a new group's name (Group → New group…).
              const editKey = `title:${t.id}` in drafts ? `title:${t.id}` : `group:${t.id}` in drafts ? `group:${t.id}` : undefined;
              const draft = editKey === undefined ? undefined : drafts[editKey];
              return (
                <div
                  key={t.id}
                  data-row={t.id}
                  class={`bean-chat-sidebar-row${active ? " bean-chat-sidebar-row--active" : ""}${live.has(t.id) ? " bean-chat-sidebar-row--live" : ""}${selected.has(t.id) ? " bean-chat-sidebar-row--selected" : ""}${dropLine(t.id)}`}
                  {...dropTarget(g, t.id)}
                  draggable={t.starred && draft === undefined}
                  onDragStart={t.starred && draft === undefined ? (e) => {
                    if (!e.dataTransfer) return;
                    e.dataTransfer.setData(CHAT_DRAG_TYPE, t.id);
                    e.dataTransfer.effectAllowed = "move";
                  } : undefined}
                  onDragEnd={clearOver}
                  onKeyDown={(e) => {
                    if (e.key !== "F2" || draft !== undefined) return;
                    e.preventDefault();
                    startEdit(`title:${t.id}`, t.title);
                  }}
                >
                  {editKey !== undefined && draft !== undefined ? (
                    <RenameInput
                      value={draft}
                      label={editKey.startsWith("title:") ? `Rename "${title}"` : `New group for "${title}"`}
                      onInput={(v) => setDrafts((d) => (editKey in d ? { ...d, [editKey]: v } : d))}
                      onSave={() => (editKey.startsWith("title:")
                        ? saveEdit(editKey, t.title, (v) => v.trim(), (v) => onRename(t.id, v), () => ({ id: t.id, control: "rename" }))
                        : saveEdit(editKey, "", cleanGroupName, (v) => regroup([t.id], v), () => ({ id: t.id, control: "group" })))}
                      onCancel={() => cancelEdit(editKey, { id: t.id, control: editKey.startsWith("title:") ? "rename" : "group" })}
                    />
                  ) : <button
                    type="button"
                    class="bean-chat-sidebar-open"
                    disabled={busy}
                    aria-current={active ? "true" : undefined}
                    aria-pressed={selecting ? selected.has(t.id) : undefined}
                    // ⌘-click (or ⌘-Enter on the focused row — Chromium sends no click for it) picks rows
                    // to group; a plain click drops the selection and opens as usual.
                    onKeyDown={(e) => {
                      if (!modKey(e) || e.key !== "Enter") return;
                      e.preventDefault();
                      toggleSelected(t.id);
                    }}
                    onClick={(e) => {
                      if (modKey(e)) { toggleSelected(t.id); return; }
                      if (selecting) endSelect();
                      if (!active || hits.has(t.id)) open(t.id, t.id);
                    }}
                  >
                    <span class="bean-chat-sidebar-line">
                      {live.has(t.id) ? <span class="bean-chat-sidebar-live" role="img" aria-label="Agent session running" /> : null}
                      <span class="bean-chat-sidebar-title">{title}</span>
                      {t.linkedTo !== undefined ? <span class="bean-chat-sidebar-link" title={`Linked to #${t.linkedTo} in Discord`}>⇄</span> : null}
                      {active ? null : agents.map((a) => <AgentAvatar agent={a} size={12} />)}
                      {terminal.has(t.id) ? <span class="bean-chat-sidebar-term" role="img" aria-label="Terminal open">&gt;_</span> : null}
                      {marker(t.id)}
                      <span class="bean-chat-sidebar-time">{rowTime(t.updatedAt, now)}</span>
                    </span>
                    {hits.has(t.id) ? <span class="bean-chat-sidebar-excerpt">{hits.get(t.id)}</span> : null}
                    {active ? (
                      <span class="bean-chat-sidebar-meta">
                        <AgentAvatar agent="bean" size={12} />
                        {agents.map((a) => <AgentAvatar agent={a} size={12} />)}
                        <span class="bean-chat-sidebar-meta-names">{[beanName, ...agents.map((a) => AGENT_NAMES[a])].join(" · ")}</span>
                      </span>
                    ) : null}
                  </button>}
                  {draft !== undefined ? null : (
                    <button
                      type="button"
                      class="bean-chat-sidebar-row-rename"
                      aria-label={`Rename "${title}"`}
                      title="Rename (F2)"
                      onClick={() => startEdit(`title:${t.id}`, t.title)}
                    >
                      ✎
                    </button>
                  )}
                  {t.starred ? (
                    // A native menu (keyboard and VoiceOver for free) under a hover-revealed glyph.
                    <span class="bean-chat-sidebar-row-grouping" title="Move to a group">
                      <span aria-hidden="true">⋯</span>
                      <select
                        class="bean-chat-sidebar-row-group"
                        aria-label={`Group "${title}"`}
                        value={t.groupName ?? ""}
                        onChange={(e) => {
                          const v = e.currentTarget.value;
                          e.currentTarget.value = t.groupName ?? "";
                          if (v === NEW_GROUP) startEdit(`group:${t.id}`, "");
                          else void regroup([t.id], v || null).then(() => setRefocus({ id: t.id, control: "group" }));
                        }}
                      >
                        <option value="">{t.groupName ? "Remove from group" : "No group"}</option>
                        {groupNames.map((n) => <option value={n}>{n}</option>)}
                        <option value={NEW_GROUP}>New group…</option>
                      </select>
                    </span>
                  ) : null}
                  <button
                    type="button"
                    class={`bean-notes-star bean-chat-sidebar-row-star${t.starred ? " bean-notes-star--on" : ""}`}
                    aria-pressed={t.starred}
                    aria-label={`${t.starred ? "Unstar" : "Star"} "${title}"`}
                    title={t.starred ? "Unstar chat (starred chats can't be deleted)" : "Star chat"}
                    onClick={() => { void onStar(t.id, !t.starred).then(() => { unplace([t.id]); setRefocus({ id: t.id, control: "star" }); }); }}
                  >
                    {"\u2605"}
                  </button>
                  {active || t.starred ? null : (
                    <button type="button" class="bean-chat-sidebar-row-delete" aria-label={`Delete "${title}"`} title="Delete"
                      onClick={() => {
                        // A linked chat (#1580) says what deleting it does to the link; the Discord thread stays.
                        if (t.linkedTo !== undefined && !confirm(`Delete this desk chat? It unlinks from #${t.linkedTo}; the Discord thread stays.`)) return;
                        onDelete(t.id);
                      }}>✕</button>
                  )}
                </div>
              );
            })}
          </>;
          // A named group's colour fills its header and runs as a line beside its rows.
          return g.kind === "group"
            ? <div key={g.key} class={`bean-chat-sidebar-set${dropLine(g.key)}`} style={`--bean-group-color: var(--bean-group-${colors[groupNames.indexOf(g.label)] ?? 1})`}>{inner}</div>
            : <Fragment key={g.key}>{inner}</Fragment>;
        })}
      </div>
      {selecting ? (
        <form ref={barRef} class="bean-chat-sidebar-bar" onSubmit={(e) => { e.preventDefault(); groupSelected(); }}>
          <div class="bean-chat-sidebar-bar-count" aria-live="polite">{chosen.length} selected</div>
          <input
            class="bean-chat-sidebar-rename"
            value={newGroup}
            list="bean-chat-sidebar-groups"
            placeholder="Group name"
            aria-label="Group name"
            maxLength={GROUP_NAME_MAX}
            onInput={(e) => setNewGroup(e.currentTarget.value)}
          />
          {/* Suggestions: an existing group's name adds to that group. */}
          <datalist id="bean-chat-sidebar-groups">{groupNames.map((n) => <option value={n} />)}</datalist>
          {selectError ? <div class="bean-chat-sidebar-bar-error" role="alert">{selectError}</div> : null}
          <div class="bean-chat-sidebar-bar-actions">
            <button type="submit" class="bean-btn" disabled={grouping || !cleanGroupName(newGroup)}>{groupNames.includes(cleanGroupName(newGroup)) ? "Add to group" : "Create group"}</button>
          </div>
        </form>
      ) : <button ref={newRef} type="button" class="bean-btn bean-chat-sidebar-new" disabled={busy} onClick={onNew}
        title={parked ? "Back to your unsent draft" : `Separate from your chat with ${beanName}`}>
        + New task chat
        {parked ? (
          <span class="bean-chat-sidebar-new-draft">
            <span class="bean-chat-sidebar-badge">{parked.terminal ? "Draft · >_" : "Draft"}</span>
            {parked.preview ? <span class="bean-chat-sidebar-new-preview">{parked.preview}</span> : null}
          </span>
        ) : null}
      </button>}
      <div class="bean-chat-sidebar-foot">Kept 90 days unless starred · incognito chats never kept · {MOD_LABEL}-click chats to group them</div>
    </nav>
  );
}

/** A desktop row's title editor: focused and selected on mount (again if its row remounts). Escape is
 * default-prevented so the overlay sidebar stays open. */
function RenameInput({ value, label, onInput, onSave, onCancel }: {
  value: string; label: string; onInput: (v: string) => void; onSave: () => void; onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  return (
    <input
      ref={ref}
      class="bean-chat-sidebar-rename"
      value={value}
      aria-label={label}
      onInput={(e) => onInput(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.isComposing) return;
        if (e.key === "Enter") { e.preventDefault(); onSave(); }
        else if (e.key === "Escape") { e.preventDefault(); onCancel(); }
      }}
      // A remount (the row changed group) blurs a detached node — that's not the user leaving.
      onBlur={(e) => { if (e.currentTarget.isConnected) onSave(); }}
    />
  );
}
