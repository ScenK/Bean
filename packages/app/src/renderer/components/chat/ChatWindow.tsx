import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { ChatSession, commandList, type ChatPrompt, type ChatSessionApi, type ChatTasks, type SpinOff } from "./ChatSession.js";
import type { ChatQuote } from "../../shared/chat-types.js";
import type { TaskContext } from "@bean/core";
import { adoptTarget, ADOPT_PREFIX, ChatSidebar, cleanGroupName, SIDEBAR_INLINE_MIN, SIDEBAR_OPEN_KEY, type ThreadsProblem } from "./ChatSidebar.js";
import { useCliAvailability } from "../../shared/cli-availability.js";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { ListFoldToggle } from "../../shared/ListFold.js";
import { isSyncedKey, SyncedChat, syncedKey } from "./SyncedChat.js";
import { isTerminalToggle, tabShortcut } from "./TerminalPane.js";
import type { DesktopChatListing } from "@bean/core";
import type { ChatDrop } from "../../../channels.js";
import type { RoomActivity, RoomDeleted, RoomListChange, SyncedChatListing } from "@bean/host";
import type { ChatCloseHost, ChatCloseRequest, CoreStatus } from "../../../channels.js";
import { coreStatusNow, useCoreStatus } from "../../shared/core-status.js";
import { coreTooOld, isRemoteUnsupported, stripIpcPrefix, unsupportedCopy } from "../../shared/remote-refusal.js";
import { modKey } from "../../shared/mod-key.js";
import { useNewShortcut } from "../../shared/new-shortcut.js";
import { HOME_THREAD_ID } from "./chat-thread.js";
import type { ChatDraft } from "./chat-session-types.js";
import { forgetRoomMount, mountOfRoom } from "./room-view.js";
import { takeKeptDraft, type KeptDraft } from "./staged-images.js";
import { goneText } from "./RoomNotices.js";
import { activityMarks, markRead, patchThreads, unreadRoom } from "./room-list.js";
import { FindBar } from "./FindBar.js";
import { focusComposer } from "./focus-composer.js";

/** A remote core's bar over the chat (#811): reconnecting (the composer is read-only meanwhile), and why it
 * can't yet. Nothing for a local core or an attached remote one; a version mismatch is the blocking card instead. */
export function CoreBar({ status }: { status: CoreStatus }) {
  if (status.kind !== "remote" || status.state === "attached" || status.state === "mismatch") return null;
  return (
    <div class="bean-core-bar" role="status">
      <span class="bean-core-bar-text">
        {status.state === "connecting" ? "Connecting" : "Reconnecting"} to {status.host}…
        {status.message ? <span class="bean-core-bar-detail"> {status.message}</span> : null}
        {status.command ? <span class="bean-core-bar-detail"> Run once in Terminal: <code>{status.command}</code></span> : null}
      </span>
    </div>
  );
}

/** The saved chat on screen, for the next chat window: a renderer-only view pref (convention-renderer-view-prefs-in-localstorage). */
export const LAST_CHAT_KEY = "bean.chat.last";
/** A switch target that's a mounted chat with no saved thread yet (an avatar bubble's click). */
const MOUNT_TARGET = "mount:";
export const mountTarget = (mountId: string): string => `${MOUNT_TARGET}${mountId}`;
const mountOf = (target: string): string | undefined => (target.startsWith(MOUNT_TARGET) ? target.slice(MOUNT_TARGET.length) : undefined);

/** The window-close card for what ends with this window: running terminal commands, and off-the-record chats' work (one entry per chat). `host` = the remote core this window detaches from. */
export function closeCard(busy: ChatTasks[], host?: string): { title: string; stop: string } {
  const card = stopCard(busy);
  // What isn't counted runs on there (#1951).
  return host !== undefined ? { ...card, title: `${card.title} Bean's other work continues on ${host}.` } : card;
}
const andList = (names: readonly string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "");
/** The card for leaving the local core: what stops there and what it means for other devices, plus this window's `terminals` — the chats' other work is in `host.items` already. */
export function switchCard({ items, to }: ChatCloseHost, terminals: number): { title: string; stop: string } {
  const counts = new Map<string, number>();
  const add = (what: string, n: number): void => { counts.set(what, (counts.get(what) ?? 0) + n); };
  const named = (kind: string): string[] => items.filter((b) => b.kind === kind).map((b) => b.name);
  const privates = named("private");
  const on = [...new Set(privates)];
  const devices = [...new Set(named("device"))].filter((d) => !on.includes(d)); // a private chat's end says it already
  const ends = privates.length > 0 ? `ends ${privates.length === 1 ? "a private chat" : `${privates.length} private chats`} on ${andList(on)}` : undefined;
  for (const b of items) {
    if (b.kind === "device" || b.kind === "private") continue;
    if (b.kind === "plan") add(/waiting/.test(b.name) ? "waiting plan" : "running plan", b.ids.length);
    else add(["live", "delegate", "routine", "run", "chat", "message"].includes(b.kind) ? b.kind : "other", b.ids.length);
  }
  if (terminals > 0) add("terminal", terminals);
  const s = (n: number): string => (n === 1 ? "" : "s");
  const parts = ([
    ["live", (n) => `agent${s(n)}`], ["delegate", (n) => `delegate${s(n)}`], ["running plan", (n) => `running plan${s(n)}`],
    ["waiting plan", (n) => `plan${s(n)} waiting for approval`], ["routine", (n) => `sprout${s(n)}`], ["run", (n) => `run${s(n)}`],
    ["chat", (n) => (n === 1 ? "reply" : "replies")], ["message", (n) => `queued message${s(n)}`], ["other", (n) => `other task${s(n)}`],
    ["terminal", (n) => `terminal command${s(n)}`],
  ] satisfies Array<[string, (n: number) => string]>).flatMap(([what, label]) => {
    const n = counts.get(what);
    return n ? [`${n} ${label(n)}`] : [];
  });
  if (parts.length === 0 && !ends) {
    return { title: `${andList(devices)} ${devices.length === 1 ? "is" : "are"} connected to this Mac. Switching disconnects ${devices.length === 1 ? "it" : "them"}.`, stop: "Switch anyway" };
  }
  const does = [...(parts.length > 0 ? [`stops ${andList(parts)} on this Mac`] : []), ...(ends ? [ends] : [])].join(" and ");
  return {
    title: `Switching to ${to} ${does}.${devices.length > 0 ? ` Also disconnects ${andList(devices)}.` : ""}`,
    stop: parts.length > 0 ? "Stop & switch" : "End & switch",
  };
}
function stopCard(busy: ChatTasks[]): { title: string; stop: string } {
  const queued = busy.reduce((n, t) => n + (t.queued ?? 0), 0);
  const plans = busy.filter((t) => t.plan).length;
  const turns = busy.filter((t) => t.turn).length;
  const count = busy.reduce((n, t) => n + t.delegates + (t.live?.length ?? 0) + (t.terminal?.length ?? 0), 0) + queued + plans + turns;
  if (turns === 1 && count === 1) return { title: "Bean is still answering in this chat — closing stops it.", stop: "Stop & close" };
  if (plans === 1 && count === 1) return { title: "A plan is still running in this chat — closing stops it.", stop: "Stop & close" };
  if (queued === count) return { title: queued === 1 ? "A message you queued hasn't been sent yet — closing drops it." : `${queued} messages you queued haven't been sent yet — closing drops them.`, stop: "Close anyway" };
  const only = busy.length === 1 ? busy[0] : undefined;
  const cmds = only?.terminal ?? [];
  if (cmds.length === 1 && count === 1) return { title: `${cmds[0]} is still running in the terminal — closing stops it.`, stop: "Stop & close" };
  if (cmds.length > 1 && count === cmds.length) return { title: `${commandList(cmds)} are still running in this chat's terminals — closing stops them.`, stop: "Stop & close" };
  const name = only?.live?.length === 1 && !only.terminal ? AGENT_NAMES[only.live[0]!] : undefined;
  if (only && name && only.delegates === 0 && count === 1) return { title: `${name} is still running — closing ends the session.`, stop: `End ${name} session & close` };
  if (only && name && only.delegates === 1 && count === 2) return { title: `A delegated task and a ${name} session are still running — closing stops both.`, stop: "Stop & close" };
  if (count === 1) return { title: "A delegated task is still running — closing will stop it.", stop: "Stop & close" };
  return { title: `Closing stops ${count} tasks in ${busy.length} chat${busy.length === 1 ? "" : "s"}.`, stop: "Stop & close" };
}


/** The chat window: the history sidebar plus the chat it shows. A switch or New chat shows the pick
 * — the BrowserWindow itself stays. The chat left behind is evicted unless it holds something only this window has; then it stays
 * mounted, hidden, until it's idle at a later switch (#517); a pick already mounted is just shown.
 * The preload's `on*` bridges can't unsubscribe, so they're registered here once and routed by the
 * event's mount id (or to the shown chat), along with the one-time pulled data. */
export function ChatWindow() {
  const sessions = useRef(new Map<string, ChatSessionApi>()).current;
  const [mounts, setMounts] = useState<Array<{ mountId: string; restoreId?: string; prompt?: ChatPrompt; incognito?: true; spinOff?: SpinOff; handover?: { draft?: ChatDraft; notice: string }; kept?: KeptDraft }>>(() => {
    const kept = takeKeptDraft(); // from before a reload
    return [{ mountId: kept?.mountId ?? crypto.randomUUID(), ...(kept ? { kept } : {}) }];
  });
  const [shown, setShownState] = useState(() => mounts[0]!.mountId);
  const shownRef = useRef(shown);
  const setShown = (id: string): void => { shownRef.current = id; setShownState(id); };
  const shownApi = (): ChatSessionApi | undefined => sessions.get(shownRef.current);
  // Sidebar state, keyed by thread: what each mounted chat says of itself (the core's rows say it of the others, `activityMarks`),
  // and threads with a reply or live turn that landed while hidden.
  const [working, setWorking] = useState<Record<string, string>>({});
  const [unread, setUnread] = useState<Set<string>>(new Set());
  const [live, setLive] = useState<Record<string, string>>({}); // mount → thread with an open agent session
  const [awaiting, setAwaiting] = useState<Record<string, string>>({}); // mount → thread whose latest card waits on you
  const [viewed, setViewed] = useState<Record<string, string>>({}); // mount → the room it views
  const [shells, setShells] = useState<Set<string>>(new Set()); // mounts with a live terminal shell
  // Other computers have the chat open: deleting it closes it there, so ask first (#1890).
  const [deleting, setDeleting] = useState<{ id: string; openOn: string[] } | null>(null);
  const [closing, setClosing] = useState<{ title: string; stop: string; stopping?: true } | null>(null);
  // main is answering whether the window may close (finish): the chat is inert meanwhile.
  const [claiming, setClaiming] = useState(false);
  const [find, setFind] = useState(0); // Cmd/Ctrl+F presses while the find bar is open; 0 = closed
  // A sidebar message hit's query for the find bar (#1352); `n` remounts the bar for each hit opened.
  const [findInit, setFindInit] = useState<{ query: string; n: number } | undefined>(undefined);
  const pendingFindRef = useRef<{ target: string; query: string } | undefined>(undefined);
  const coreStatus = useCoreStatus();
  // A remote core (re)attached (#1000): every chat is viewed afresh. A window opened while connecting
  // (#1095) had its mount-time pulls refused, so the sidebar lists and each chat's pulls run again.
  const attached = coreStatus.kind === "remote" && coreStatus.state === "attached";
  useEffect(() => {
    if (!attached) return;
    pullLists();
    for (const s of sessions.values()) s.reattached();
  }, [attached]);
  const [droppedUrl, setDroppedUrl] = useState<ChatDrop | undefined>(undefined);
  const evictedRef = useRef(new Map<string, string>()); // evicted mount id → its thread id
  // Settings invalidates this catalog, so an already-open card immediately stops offering a
  // CLI the user just disabled.
  const { clis, models: runModels } = useCliAvailability();
  // History sidebar: the list loads on mount; the core pushes each row that changes.
  const [threads, setThreads] = useState<DesktopChatListing[]>([]);
  const [threadsProblem, setThreadsProblem] = useState<ThreadsProblem | undefined>({ kind: "loading" });
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const [lastShown] = useState(() => localStorage.getItem(LAST_CHAT_KEY)); // before this window shows anything
  const [homeActive, setHomeActive] = useState(false);
  // Home posts waiting (#961): the avatar's Home bubble, from the job feed every window gets.
  const [homePending, setHomePending] = useState(false);
  // Synced chats (Discord/Teams, SyncedChat.tsx): shown over the current desktop chat, which stays
  // mounted (hidden) underneath — picking a desktop row or New chat goes back through it.
  const [synced, setSynced] = useState<SyncedChatListing[]>([]);
  const [syncedShown, setSyncedShownState] = useState<string | undefined>(undefined);
  const syncedRef = useRef<string | undefined>(undefined);
  // An adopt the core refused (#1588): the thread's read-only view says so.
  const [syncedNotice, setSyncedNotice] = useState<{ key: string; text: string } | undefined>(undefined);
  const setSyncedShown = (key: string | undefined): void => {
    syncedRef.current = key;
    setSyncedShownState(key);
    setSyncedNotice((n) => (n?.key === key ? n : undefined));
  };
  // Unsent synced-chat replies (#1197), by synced key, for this window's lifetime.
  const syncedDraftsRef = useRef(new Map<string, string>());
  const adoptedRef = useRef(new Set<string>()); // adopt mounts whose lists were re-pulled
  // The one unsaved new chat whose draft is held hidden behind + New task chat (#1197), until its first
  // save gives it a sidebar row. Off-the-record chats never take it.
  const [draftSlot, setDraftSlotState] = useState<{ mountId: string; preview: string } | undefined>(undefined);
  const draftSlotRef = useRef(draftSlot);
  const setDraftSlot = (slot: { mountId: string; preview: string } | undefined): void => { draftSlotRef.current = slot; setDraftSlotState(slot); };
  const [syncedVersion, setSyncedVersion] = useState(0);
  const [syncedWorking, setSyncedWorking] = useState<string | undefined>(undefined);
  const [bots, setBots] = useState<Record<string, boolean>>({});
  // A remote core too old to answer chatopsStatus (#1330): Continue in Discord asks for a core update.
  const [botsRefused, setBotsRefused] = useState(false);
  const syncedListing = synced.find((c) => syncedKey(c) === syncedShown);
  const [narrow, setNarrow] = useState(() => window.innerWidth < SIDEBAR_INLINE_MIN);
  const [inlineOpen, setInlineOpen] = useState(() => localStorage.getItem(SIDEBAR_OPEN_KEY) !== "0");
  const [overlayOpen, setOverlayOpen] = useState(false);
  const sidebarOpen = narrow ? overlayOpen : inlineOpen;
  const toggleSidebar = (): void => {
    if (narrow) { setOverlayOpen(!overlayOpen); return; }
    localStorage.setItem(SIDEBAR_OPEN_KEY, inlineOpen ? "0" : "1");
    setInlineOpen(!inlineOpen);
  };

  useEffect(() => {
    let was = window.innerWidth < SIDEBAR_INLINE_MIN;
    const onResize = (): void => {
      const now = window.innerWidth < SIDEBAR_INLINE_MIN;
      if (now === was) return;
      was = now;
      setNarrow(now);
      setOverlayOpen(false);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // Layout effect: listening as soon as the overlay renders (a passive effect can lag a frame).
  useLayoutEffect(() => {
    if (!narrow || !overlayOpen) return;
    // The composer's own Escape (slash menu) prevents default first.
    const onKey = (e: KeyboardEvent): void => { if (e.key === "Escape" && !e.defaultPrevented) setOverlayOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [narrow, overlayOpen]);

  // Layout effect: main's first close is cancelled and only completes through this hand-off, so the
  // listener must exist by the first commit — a passive effect lags it, and a close in that gap is lost.
  useLayoutEffect(() => {
    window.bean.onReviewBeforeClose((req) => { closeReqRef.current = req; void onCloseRef.current(req); });
    window.bean.claimPendingReview();
  }, []);

  // A prompt pushed from outside (Notes' Continue in chat, a Dashboard ask, a Plan run) starts its own
  // chat — never lands in the conversation on screen. An empty shown chat just takes it, and so does
  // any shown chat that can still talk for Notes' Add to current chat (`here`) — one continued in
  // Discord is read-only. Otherwise it waits here for the fresh-chat switch ("task", which may first
  // ask about an incognito chat, running work or a draft the leave would discard).
  const pendingPromptRef = useRef<ChatPrompt | undefined>(undefined);
  // A drop starts a new task chat (#1001) — unless the shown one is an unused task chat with an empty
  // composer — and lands in it once the switch does (switchTo). Never into the main conversation, nor
  // into another task. The chat it leaves keeps its draft the way any switch does (#1197).
  const pendingDropRef = useRef<ChatDrop | undefined>(undefined);
  const takeDrop = (u: ChatDrop): void => {
    setSyncedShown(undefined);
    const api = shownApi();
    if (!api || (!api.home() && api.blank())) { setDroppedUrl(u); return; }
    if (api.switching()) { api.error("Bean is still switching chats — try again in a moment."); return; }
    pendingPromptRef.current = undefined; // a pushed prompt whose switch was refused or cancelled
    pendingDropRef.current = u;
    api.open("task");
  };
  // Home's Open as task (#1329): a fresh task chat with the quote staged, its context gathered from
  // Home's mount meanwhile. `spinsRef` = task chat mount → the Home mount it links back to, until its
  // first save lands (the pointer row) or it's dropped unsent (none). Home stays mounted until then.
  const pendingSpinRef = useRef<{ quote: ChatQuote; name: string; start: () => Promise<TaskContext>; home: string } | undefined>(undefined);
  const spinsRef = useRef(new Map<string, string>());
  const spinOff = (from: string, s: { quote: ChatQuote; name: string; start: () => Promise<TaskContext> }): boolean => {
    const api = sessions.get(from);
    if (!api || from !== shownRef.current) return false;
    if (api.switching()) { api.error("Bean is still switching chats — try again in a moment."); return false; }
    pendingPromptRef.current = undefined;
    pendingDropRef.current = undefined;
    pendingSpinRef.current = { ...s, home: from };
    setSyncedShown(undefined);
    api.open("task");
    // Home always keeps itself mounted for a spin (its pending link is work), so the switch ran now;
    // one that didn't leaves nothing behind for a later task chat to pick up.
    const taken = pendingSpinRef.current === undefined;
    pendingSpinRef.current = undefined;
    return taken;
  };
  const runPushedPrompt = (pushed: ChatPrompt): void => {
    // A Discord/Teams chat on screen can't take it: the desktop chat under it isn't "current", so
    // Add to current chat falls back to Continue in chat's rule.
    const p = syncedRef.current !== undefined ? { ...pushed, here: false } : pushed;
    setSyncedShown(undefined);
    const api = shownApi();
    // Never into the main conversation (#1001): it's the avatar's default, not where a pushed task goes.
    const onMain = api?.home() === true;
    if (!api || (!onMain && ((p.here && api.writable()) || api.blank()))) { api?.runPrompt(p); return; }
    // Mid-switch, `open` is a no-op and the switch would land with this prompt in place of the one
    // it's for: refused, not queued (same rule as Add to current chat while Bean is answering).
    if (api.switching()) { api.error(`Bean is still switching chats — send "${p.label}" again in a moment.`); return; }
    pendingDropRef.current = undefined; // a drop whose switch was refused or cancelled (Keep working)
    pendingPromptRef.current = p;
    api.open("task");
  };

  // The sidebar's lists and the Home count: pulled at mount and again on every attach (#1095).
  // A listing that loaded drops the reply drafts of chats no longer in it; a failed one keeps them.
  const takeSynced = (c: SyncedChatListing[]): void => {
    setSynced(c);
    for (const key of syncedDraftsRef.current.keys()) if (!c.some((r) => syncedKey(r) === key)) syncedDraftsRef.current.delete(key);
  };
  const refreshSynced = (): void => { window.bean.syncedChatList().then((c) => takeSynced(c ?? []), () => {}); };
  const pullLists = (): Promise<DesktopChatListing[]> => {
    const list = window.bean.chatThreadList().then((t) => { setThreads(t ?? []); setThreadsProblem(undefined); return t ?? []; }, (err: unknown) => {
      // The last list stays; a never-loaded one says why instead of "No saved chats yet." (#1533).
      const core = coreStatusNow();
      setThreadsProblem(isRemoteUnsupported(err)
        ? { kind: "unsupported", message: unsupportedCopy({ coreBehind: coreTooOld(err), app: core.kind === "remote" && core.app === true }) }
        : { kind: "error", message: stripIpcPrefix(err), retry: pullLists });
      return [];
    });
    refreshSynced();
    window.bean.chatopsStatus().then((st) => {
      setBotsRefused(false);
      if (st) setBots({ discord: st.discord.running, teams: st.teams.running });
    }, (err: unknown) => {
      // An older core refusing it.
      if (coreTooOld(err)) setBotsRefused(true);
    });
    window.bean.homePending().then((n) => setHomePending(n > 0), () => {});
    return list;
  };

  useEffect(() => {
    const setTheme = (theme: string): void => {
      document.documentElement.dataset.theme = theme;
    };
    const to = shownApi;
    // Tagged with the chat that started it — hidden or shown; untagged = the shown one.
    const route = (mountId: string | undefined): ChatSessionApi | undefined => (mountId === undefined ? shownApi() : sessions.get(mountId));
    window.bean.getTheme().then(setTheme);
    window.bean.onThemeChanged(setTheme);
    const listed = pullLists();
    window.bean.onChatopsEvent((e) => setBots((prev) => ({ ...prev, [e.bot]: e.running })));
    window.bean.onSyncedChatEvent((e) => {
      refreshSynced();
      const shownKey = syncedRef.current;
      const key = e.conversationId === undefined ? undefined : syncedKey({ surface: e.surface, conversationId: e.conversationId });
      if (e.saved && key !== undefined && key !== shownKey) setUnread((prev) => new Set(prev).add(key));
      if (shownKey !== undefined && (key === shownKey || (key === undefined && shownKey.startsWith(`${e.surface}:`)))) {
        setSyncedVersion((v) => v + 1);
      }
    });
    // Pull any URL dropped before this window's renderer finished mounting — the push below
    // (onComponentDroppedUrl) can arrive first and gets silently dropped.
    const drop = window.bean.getPendingDroppedUrl().then((u) => { if (u) takeDrop(u); return u !== undefined; });
    window.bean.onComponentDroppedUrl(takeDrop);
    // A pushed prompt (Dashboard, Notes). main stores it and also pushes it; both paths claim
    // the one stored copy, so a prompt this window already ran can't replay at its next open.
    const claimPrompt = (): Promise<boolean> => window.bean.getPendingChatPrompt().then((p) => { if (p) runPushedPrompt(p); return p !== undefined; }, () => false);
    const prompt = claimPrompt();
    window.bean.onChatPrompt(claimPrompt);
    // A delegate run that was still going when Bean last quit — pull + push, same race fix.
    window.bean.getPendingInterruptedRunNotices().then((n) => { if (n?.length) to()?.notices(n); });
    window.bean.onInterruptedRunNotice((n) => to()?.notices(n));
    window.bean.onDelegateEvent((e) => route(e.mountId)?.delegateEvent(e));
    // A sprout's result goes only to the chat that holds its thread — never the shown one instead.
    window.bean.onRoomChanged((m) => { for (const s of sessions.values()) s.roomPush(m); });
    window.bean.onRoomListChanged((e) => onListChangeRef.current(e));
    window.bean.onRoomDeleted((e) => onRoomGoneRef.current(e));
    window.bean.onTaskStatus((jobs) => setHomePending(jobs.some((j) => j.kind === "home")));
    // The Home bubble, the avatar with posts pending, or a sprout banner: show Home.
    const home = window.bean.getPendingChatHome().then((h) => { if (h === true || (h && lastShown === null)) { openThreadRef.current("home"); return true; } return h; }, () => false);
    window.bean.onChatShowHome(() => openThreadRef.current("home"));
    window.bean.onChatFocusComposer(focusComposer);
    // An avatar bubble's click: show the chat that owns that task, the way a sidebar pick would.
    const showMount = (mountId: string): void => {
      // An idle owner may be evicted by now (a finished task's bubble outlives it): its thread reopens.
      // A mounted owner with no thread yet (a fresh runPrompt or off-the-record chat) is switched to by
      // its mount, through the same leave checks.
      const thread = sessions.get(mountId)?.threadId() ?? evictedRef.current.get(mountId);
      if (thread !== undefined) openThreadRef.current(thread);
      else if (mountId === draftSlotRef.current?.mountId) openThreadRef.current("new"); // its parked draft
      else if (mountId === shownRef.current) { setOverlayOpen(false); setSyncedShown(undefined); } // not saved yet, but on screen
      else if (sessions.has(mountId)) openThreadRef.current(mountTarget(mountId));
    };
    // A bot live session's bubble: show that Discord/Teams conversation.
    // Mount and push both claim the one stored target, so it opens exactly once whichever runs first.
    const claimSynced = (): Promise<boolean> =>
      window.bean.getPendingChatSynced().then((t) => {
        if (t?.surface === "desktop") {
          // A task's own chat (#1887): as mounted while this window holds it, else its saved thread.
          if (t.mountId !== undefined && sessions.has(t.mountId)) showMount(t.mountId);
          else openThreadRef.current(t.conversationId === HOME_THREAD_ID ? "home" : t.conversationId);
        }
        else if (t) openSyncedRef.current(t.conversationId, t.surface, true);
        return t !== undefined;
      }, () => false);
    const target = claimSynced();
    window.bean.onChatShowSynced(claimSynced);
    window.bean.onShowChatMount(showMount);
    // Opened for nothing in particular after a close: back to the chat it showed last, while something goes on there (#1951).
    void Promise.all([listed, home, drop, prompt, target]).then(([rows, start, ...sent]) => {
      if (start === true || sent.some(Boolean) || shownRef.current !== mounts[0]!.mountId || syncedRef.current !== undefined || !shownApi()?.blank()) return;
      const last = rows.find((t) => t.id === lastShown) as (DesktopChatListing & { activity?: RoomActivity }) | undefined;
      if (last?.activity?.working || last?.activity?.live || last?.activity?.awaiting) openThreadRef.current(last.id);
      else if (start === "default") openThreadRef.current("home");
    }, () => {});
  }, []);
  // A new, off-the-record or Home chat on screen leaves none to go back to.
  useEffect(() => {
    if (activeId !== undefined && !homeActive && threads.some((t) => t.id === activeId)) localStorage.setItem(LAST_CHAT_KEY, activeId);
    else if (threadsProblem === undefined) localStorage.removeItem(LAST_CHAT_KEY);
  }, [activeId, homeActive, threads]);

  // ChatPanel's prefill effect fires on a change to `droppedUrl` — flipping it back to
  // undefined right after handoff means a later drop of that exact same path is still a real
  // undefined→value transition (and so still prefills), not a no-op repeat of an unchanged prop.
  useEffect(() => {
    if (droppedUrl === undefined) return;
    const t = setTimeout(() => setDroppedUrl(undefined), 0);
    return () => clearTimeout(t);
  }, [droppedUrl]);

  // Window close (main's request, chat-close.ts). Only the newest request is answered: main supersedes
  // tuck → review → quit, and a re-summon calls off a tuck, so an older flow that finds it's been
  // superseded just stops.
  const closeReqRef = useRef<ChatCloseRequest | undefined>(undefined);
  const current = (requestId: number): boolean => closeReqRef.current?.requestId === requestId;
  const shouldTuck = (): boolean => syncedDraftsRef.current.size > 0 || [...sessions.values()].some((s) => s.shouldTuck());
  const settleAll = async (): Promise<void> => { await Promise.all([...sessions.values()].map((s) => s.closeOut())); };
  // The chat is inert while main answers (a re-summon may still keep the window open), so nothing starts
  // that the close would then discard.
  const finish = async (requestId: number): Promise<void> => {
    setClaiming(true);
    const claimed = await window.bean.claimChatClose(requestId).catch(() => false);
    if (!claimed) { setClaiming(false); return; }
    window.bean.allowChatClose(requestId);
  };
  // Closing for real. Runs once at a time; it answers the newest
  // request (a quit that superseded the review it started for).
  const closingAllRef = useRef(false);
  const closeAll = async (): Promise<void> => {
    setClosing((c) => (c?.stopping ? c : null)); // Stop & close keeps its card up through the save and approval
    if (closingAllRef.current) return;
    closingAllRef.current = true;
    try { await settleAll(); } finally { closingAllRef.current = false; }
    const req = closeReqRef.current;
    if (req) await finish(req.requestId);
  };
  // Cmd+W: hidden, no card, when closing would lose something only this window has; otherwise closed — unless
  // that arrived meanwhile or some chat couldn't be saved, which hides it after all — checked right before
  // the claim, nothing in between.
  const tuck = async (requestId: number): Promise<void> => {
    if (shouldTuck()) { window.bean.hideChat(requestId); return; }
    await settleAll().catch(() => undefined);
    if (!current(requestId)) return;
    if (shouldTuck() || ![...sessions.values()].every((s) => s.saved())) { window.bean.hideChat(requestId); return; }
    await finish(requestId);
  };
  // A core switch or a remote quit: one card for what ends with this window (shown for it).
  // Leaving the local core (`host`), main says what stops there; only the terminals are this window's to add.
  const review = async (requestId: number, host?: ChatCloseHost): Promise<void> => {
    const all = await Promise.all([...sessions.values()].map((s) => s.tasks()));
    if (!current(requestId)) return;
    const busy = host ? all.flatMap((t): ChatTasks[] => (t.terminal ? [{ delegates: 0, terminal: t.terminal }] : []))
      : all.filter((t) => t.delegates > 0 || t.live || t.terminal || t.queued || t.plan || t.turn);
    if (busy.length === 0 && !host?.items.length) { void closeAll(); return; }
    setClosing(host?.items.length ? switchCard(host, busy.reduce((n, t) => n + (t.terminal?.length ?? 0), 0))
      : closeCard(busy, coreStatus.kind === "remote" ? coreStatus.host : undefined));
    window.bean.showChatForReview(requestId);
  };
  const onClose = async ({ mode, requestId, host }: ChatCloseRequest): Promise<void> => {
    if (mode === "tuck") await tuck(requestId);
    else if (mode === "review") await review(requestId, host);
    else await closeAll();
  };
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // The card stays up, both actions off, while the work stops (nothing can be started or typed meanwhile),
  // and a stop that a newer close superseded never answers it — that one runs its own flow.
  const stopAndClose = async (): Promise<void> => {
    const req = closeReqRef.current;
    if (!req) return;
    setClosing((c) => c && { ...c, stopping: true });
    (document.activeElement as HTMLElement | null)?.blur();
    try {
      // The user chose: a remote quit no longer waits on the card, and a core switch saves its pick — or says stop nothing.
      if ((await window.bean.chatCloseStopping(req.requestId)) === false) return;
      await Promise.all([...sessions.values()].map((s) => s.stopTasks()));
      if (current(req.requestId)) await closeAll();
    } finally {
      setClosing((c) => (c?.stopping ? null : c)); // closed, or main kept the window: either way the card is done
    }
  };
  // While Stop & close runs, the chat under its card is inert and every key but Cmd+Q is swallowed
  // (window capture runs before the document shortcuts), so nothing can be started or typed that
  // the close would then discard.
  const rootRef = useRef<HTMLDivElement>(null);
  const stopping = closing?.stopping === true || claiming;
  useLayoutEffect(() => {
    const under = stopping ? [...(rootRef.current?.children ?? [])].filter((el): el is HTMLElement => el instanceof HTMLElement && !el.classList.contains("bean-memory-review")) : [];
    if (under.length === 0) return;
    for (const el of under) el.inert = true;
    const swallow = (e: KeyboardEvent): void => {
      if (modKey(e) && e.key.toLowerCase() === "q") return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", swallow, true);
    return () => {
      window.removeEventListener("keydown", swallow, true);
      for (const el of under) el.inert = false;
    };
  }, [stopping]);

  // The sidebar's rows, as the core pushes them (#1890): each patched in place, so a rename, a drag or a selection goes on.
  const viewing = (id: string): boolean => syncedRef.current === undefined && shownApi()?.threadId() === id && document.visibilityState === "visible";
  const onListChange = (e: RoomListChange): void => {
    if (e.kind === "refresh") { pullLists(); return; }
    setThreads((prev) => patchThreads(prev, e));
    if (e.kind === "delete") { markRead(e.id); return; }
    const { id, newestConversationalId: newest } = e.row;
    if (viewing(id)) markRead(id, newest);
    else if (unreadRoom(id, newest)) setUnread((prev) => new Set(prev).add(id));
  };
  const onListChangeRef = useRef(onListChange);
  onListChangeRef.current = onListChange;
  // What a chat is read up to is this device's own: showing it marks its newest message.
  const newestShown = threads.find((t) => t.id === (homeActive ? HOME_THREAD_ID : activeId)) as { id: string; newestConversationalId?: string } | undefined;
  useEffect(() => {
    if (newestShown?.newestConversationalId !== undefined && viewing(newestShown.id)) markRead(newestShown.id, newestShown.newestConversationalId);
  }, [newestShown?.id, newestShown?.newestConversationalId, syncedShown]);
  // The chat on screen, off the record or not, for the core's pushes (#1975); a Discord/Teams chat over it hides it.
  const onScreen = syncedListing ? undefined : viewed[shown];
  useEffect(() => { window.bean.deviceAttention(onScreen === undefined ? {} : { activeChatId: onScreen }); }, [onScreen]);
  // A chat deleted, or taken off the record, on another device: what was typed here moves to a new chat.
  const onRoomGone = (e: RoomDeleted): void => {
    setThreads((prev) => prev.filter((t) => t.id !== e.chatId));
    markRead(e.chatId);
    const api = [...sessions.values()].find((s) => s.threadId() === e.chatId);
    if (!api) return;
    const draft = api.roomGone(e);
    const notice = goneText(e);
    const { mountId } = api;
    const wasShown = mountId === shownRef.current;
    dropMount(mountId);
    evictedRef.current.delete(mountId);
    if (!wasShown && !draft) return;
    const slot = draftSlotRef.current?.mountId;
    if (!wasShown && slot !== undefined) { sessions.get(slot)?.takeDraft(draft, notice); return; }
    const next = crypto.randomUUID();
    setMounts((prev) => [...prev, { mountId: next, handover: { draft, notice } }]);
    if (!wasShown) { setDraftSlot({ mountId: next, preview: draft?.text.split("\n")[0]?.slice(0, 80) ?? "" }); return; }
    setShown(next);
    setActiveId(undefined);
    setHomeActive(false);
  };
  const onRoomGoneRef = useRef(onRoomGone);
  onRoomGoneRef.current = onRoomGone;

  const dropMount = (mountId: string): void => {
    forgetRoomMount(mountId);
    const thread = sessions.get(mountId)?.threadId();
    if (thread !== undefined) evictedRef.current.set(mountId, thread);
    if (draftSlotRef.current?.mountId === mountId) setDraftSlot(undefined);
    const home = spinsRef.current.get(mountId);
    if (home !== undefined) { spinsRef.current.delete(mountId); sessions.get(home)?.spinSettled(); } // left unsent
    setMounts((prev) => prev.filter((m) => m.mountId !== mountId));
    setWorking(({ [mountId]: _, ...rest }) => rest);
    setLive(({ [mountId]: _, ...rest }) => rest);
    setAwaiting(({ [mountId]: _, ...rest }) => rest);
    setShells((prev) => { const s = new Set(prev); s.delete(mountId); return s; });
  };
  // The shown chat left for `target` (kept mounted, or evicted). A pick another mounted chat already
  // holds is shown as is; otherwise it mounts fresh (restoring the thread). Then every other hidden
  // chat that's idle now evicts itself. `home` = Home (#960); `incognito` = a new chat that
  // starts off the record (Home's incognito control — Home itself never goes off the record); `task` =
  // a new chat taking the pending drop or pushed prompt; `draft` = the chat holding the draft slot. A
  // synced key shows that chat over the one left, or over a fresh one when that was discarded.
  const switchTo = (from: string, target: string, keep: boolean): void => {
    if (!keep) dropMount(from);
    const overlay = isSyncedKey(target);
    setUnread((prev) => { const u = new Set(prev); u.delete(target); return u; });
    if (overlay) {
      setSyncedShown(target);
      if (keep) return;
    }
    const slot = target === "draft" ? draftSlotRef.current?.mountId : undefined;
    const mount = mountOf(target);
    const held = slot !== undefined ? sessions.get(slot)
      : mount !== undefined ? (mount !== from ? sessions.get(mount) : undefined)
      : overlay || target === "new" || target === "task" || target === "incognito" || target === "draft" ? undefined
      : [...sessions.values()].find((s) => s.mountId !== from && (target === "home" ? s.home() : s.threadId() === target));
    const restore = overlay || held || mount !== undefined || ["new", "task", "incognito", "draft"].includes(target) ? undefined : target;
    const prompt = target === "task" ? pendingPromptRef.current : undefined;
    pendingPromptRef.current = undefined;
    const spin = target === "task" ? pendingSpinRef.current : undefined;
    pendingSpinRef.current = undefined;
    if (target === "task" && pendingDropRef.current !== undefined) setDroppedUrl(pendingDropRef.current);
    pendingDropRef.current = undefined;
    const kept = restore !== undefined ? mountOfRoom(restore === "home" ? HOME_THREAD_ID : restore) : undefined; // from before a reload
    const next = held?.mountId ?? (kept !== undefined && !sessions.has(kept) ? kept : crypto.randomUUID());
    const spun: SpinOff | undefined = spin && { quote: spin.quote, name: spin.name, gather: spin.start() };
    if (spin) spinsRef.current.set(next, spin.home);
    if (!held) {
      setMounts((prev) => [...prev, {
        mountId: next, ...(restore !== undefined ? { restoreId: restore } : target === "incognito" ? { incognito: true as const } : { prompt }),
        ...(spun ? { spinOff: spun } : {}),
      }]);
    }
    setShown(next);
    setActiveId(target === "home" ? held?.threadId() : restore ?? held?.threadId());
    setHomeActive(target === "home" || held?.home() === true);
    for (const s of sessions.values()) if (s.mountId !== next && s.mountId !== from) s.sweep();
  };

  const openThread = (target: string): void => {
    pendingPromptRef.current = undefined; // a pushed prompt waiting on a leave card the user cancelled
    pendingDropRef.current = undefined;
    setOverlayOpen(false);
    const api = shownApi();
    const row = synced.find((c) => syncedKey(c) === target);
    // An owner's Discord live thread (#1588) opens as a desk chat: its linked one, or a new one (chatAdopt).
    if (row?.boundDesktopId) { openThread(row.boundDesktopId); return; }
    if (row?.adoptable) { openThread(adoptTarget(row.conversationId)); return; }
    if (row) {
      // From another synced chat the desktop chat under it was already left; otherwise it decides.
      if (syncedRef.current === undefined && api) { api.open(target); return; }
      setSyncedShown(target);
      setUnread((prev) => { const u = new Set(prev); u.delete(target); return u; });
      return;
    }
    const fromSynced = syncedRef.current !== undefined;
    setSyncedShown(undefined);
    // + New task chat with an unsaved draft parked: back to it — already on screen, nothing to do.
    const slot = draftSlotRef.current?.mountId;
    if (target === "new" && slot === shownRef.current) return;
    const to = target === "new" && slot !== undefined ? "draft" : target;
    // The desktop chat under a synced one is already the pick — just show it again.
    if (fromSynced && to !== "new" && to === activeId) return;
    api?.open(to);
  };
  // Continue in Discord's switch (and a continued chat's Open thread): the thread's catalog row may be
  // newer than the sidebar list, so it's re-read first. A row the listing doesn't have (the owner
  // changed, or the bot hasn't catalogued it) leaves the desktop chat shown.
  // `fromBubble`: a bot live session's bubble. After the main-conversation cutover the owner's DM
  // isn't a sidebar row — its turns are Home's — so an unlisted one opens Home instead of an error.
  const openSynced = (conversationId: string, surface: "discord" | "teams" = "discord", fromBubble = false): void => {
    const key = syncedKey({ surface, conversationId });
    window.bean.syncedChatList().then((c) => {
      takeSynced(c ?? []);
      if (!(c ?? []).some((r) => syncedKey(r) === key)) {
        if (fromBubble) { openThreadRef.current("home"); return; }
        shownApi()?.error("That Discord thread isn't in the sidebar — check that the Discord bot's owner is still you.");
        return;
      }
      // A bound conversation's bubble (#1588) opens its desk chat, mounting it if it isn't open.
      const bound = fromBubble ? (c ?? []).find((r) => syncedKey(r) === key)?.boundDesktopId : undefined;
      if (bound !== undefined) { openThreadRef.current(bound); return; }
      setOverlayOpen(false);
      setSyncedShown(key);
      setUnread((prev) => { const u = new Set(prev); u.delete(key); return u; });
    }, () => {});
  };
  // A refused adopt (#1588): the empty chat it mounted stays under the thread's read-only view.
  const adoptFailed = (conversationId: string): void => {
    const row = synced.find((c) => c.surface === "discord" && c.conversationId === conversationId);
    const key = syncedKey({ surface: "discord", conversationId });
    setSyncedShown(key);
    setSyncedNotice({ key, text: `Couldn't open #${row?.title ?? "that thread"} here — showing it read-only.` });
    setActiveId(undefined); // a later Open here leaves the empty chat for a fresh try
  };
  // Its first save landed (#1197): the parked chat has a sidebar row now, so the slot frees up.
  useEffect(() => {
    const slot = draftSlotRef.current;
    const thread = slot && sessions.get(slot.mountId)?.threadId();
    if (thread !== undefined && threads.some((t) => t.id === thread)) setDraftSlot(undefined);
  }, [threads]);
  // The mount-once listeners above need the current render's openThread (it reads synced/activeId).
  const openThreadRef = useRef(openThread);
  openThreadRef.current = openThread;
  const openSyncedRef = useRef(openSynced);
  openSyncedRef.current = openSynced;
  useNewShortcut(() => openThreadRef.current("new"));
  // Control+` folds/unfolds the shown chat's terminal, Cmd+T / Cmd+1…4 / Cmd+Shift+[ ] drive its
  // tabs, Cmd/Ctrl+F opens (or refocuses) find — capture phase, so they win over the shell's own
  // keydown (xterm would send NUL) and work from the composer or the terminal alike.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing) return;
      if (modKey(e) && !(e.metaKey && e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) setFind((n) => n + 1);
        return;
      }
      const tab = tabShortcut(e);
      if (!tab && !isTerminalToggle(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat || syncedRef.current !== undefined) return;
      if (tab) shownApi()?.terminalShortcut(tab);
      else shownApi()?.toggleTerminal();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);
  const openFind = (query: string): void => {
    setFindInit((f) => ({ query, n: (f?.n ?? 0) + 1 }));
    setFind((n) => n + 1);
  };
  // A sidebar pick; `find` (a message hit) opens the find bar on it once it's shown — at once if it is.
  const openFromSidebar = (target: string, find?: string): void => {
    pendingFindRef.current = undefined;
    const here = syncedRef.current === undefined && (target === "home" ? homeActive : target === activeId);
    if (find !== undefined && here) { openFind(find); return; }
    if (find !== undefined) pendingFindRef.current = { target, query: find };
    openThread(target);
  };
  // Switching chats closes find — unless the switch is a message hit's, which opens it pre-filled.
  useEffect(() => {
    const want = pendingFindRef.current;
    pendingFindRef.current = undefined;
    if (want && syncedShown === undefined && (want.target === "home" ? homeActive : want.target === activeId)) { openFind(want.query); return; }
    setFind(0);
    setFindInit(undefined);
  }, [shown, syncedShown]);
  const deleteThread = (id: string, force?: true): void => {
    window.bean.chatThreadDelete(id, ...(force ? [{ force }] : [])).then(
      (r) => {
        if (r && "openOn" in r) setDeleting({ id, openOn: r.openOn });
        else if (r && "running" in r) shownApi()?.error(`Couldn't delete that chat: ${r.reason}`);
        else setThreads((prev) => prev.filter((t) => t.id !== id));
      },
      (err: unknown) => shownApi()?.error(`Couldn't delete that chat: ${err instanceof Error ? err.message : String(err)}`),
    );
  };
  // Never re-inserts: a row dropped meanwhile (deleted) stays dropped; undefined = the thread is gone.
  const starThread = (id: string, starred: boolean): Promise<void> => window.bean.chatThreadStar(id, starred).then(
    (updatedAt) => setThreads((prev) => (updatedAt === undefined
      ? prev.filter((t) => t.id !== id)
      : prev.map((t) => (t.id === id ? { ...t, starred, updatedAt, groupName: starred ? t.groupName : null } : t)))),
    (err: unknown) => shownApi()?.error(`Couldn't ${starred ? "star" : "unstar"} that chat: ${err instanceof Error ? err.message : String(err)}`),
  );
  // Same shape as ★. The mounted chat holding the thread (shown or hidden) takes the stored title too,
  // so Continue in Discord proposes it without a reopen.
  const renameThread = (id: string, title: string): Promise<void> => window.bean.chatThreadRename(id, title).then(
    (stored) => {
      if (stored !== undefined) [...sessions.values()].find((s) => s.threadId() === id)?.renamed(stored);
      setThreads((prev) => (stored === undefined
        ? prev.filter((t) => t.id !== id)
        : prev.map((t) => (t.id === id ? { ...t, title: stored } : t))));
    },
    (err: unknown) => shownApi()?.error(`Couldn't rename that chat: ${err instanceof Error ? err.message : String(err)}`),
  );
  // Patches the returned rows; an asked-for row not returned is gone, so it's dropped. Settles with the
  // error message on failure (select mode shows it in its bar too).
  const groupThread = (ids: string[], name: string | null): Promise<string | undefined> => window.bean.chatThreadGroup(ids, name).then(
    (done) => {
      const groupName = name === null ? null : cleanGroupName(name);
      setThreads((prev) => prev.flatMap((t) => (!ids.includes(t.id) ? [t]
        : done.includes(t.id) ? [{ ...t, groupName, starred: name === null ? t.starred : true }] : [])));
      return undefined;
    },
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      shownApi()?.error(`Couldn't ${name === null ? "ungroup" : "group"} ${ids.length === 1 ? "that chat" : "those chats"}: ${msg}`);
      return msg;
    },
  );
  // Same, over the group's members: moved ones take the new name, the rest are gone.
  const renameGroup = (from: string, to: string): Promise<void> => window.bean.chatThreadGroupRename(from, to).then(
    (moved) => {
      const groupName = cleanGroupName(to);
      setThreads((prev) => prev.flatMap((t) => (t.groupName !== from ? [t] : moved.includes(t.id) ? [{ ...t, groupName }] : [])));
    },
    (err: unknown) => shownApi()?.error(`Couldn't rename that group: ${err instanceof Error ? err.message : String(err)}`),
  );

  const mounted = new Set([...sessions.values()].flatMap((s) => s.threadId() ?? []));
  return (
    <div ref={rootRef} class="bean-dashboard bean-chat-window">
      <ListFoldToggle folded={!sidebarOpen} onToggle={toggleSidebar} listId="bean-chat-sidebar" name="chat history" />
      {sidebarOpen ? (
        <ChatSidebar
          threads={threads}
          threadsProblem={threadsProblem}
          synced={synced}
          activeId={syncedListing ? syncedShown : activeId}
          homeActive={homeActive && !syncedListing}
          homePending={homePending}
          parked={draftSlot && (draftSlot.mountId !== shown || syncedListing) ? { preview: draftSlot.preview, terminal: shells.has(draftSlot.mountId) } : undefined}
          working={activityMarks(threads, "working", mounted, [...Object.values(working), ...(syncedWorking ? [syncedWorking] : [])])}
          unread={unread}
          live={activityMarks(threads, "live", mounted, Object.values(live))}
          awaiting={activityMarks(threads, "awaiting", mounted, Object.values(awaiting))}
          terminal={new Set([...shells].map((m) => sessions.get(m)?.threadId()).filter((t): t is string => t !== undefined))}
          overlay={narrow}
          onNew={() => openThread("new")}
          onOpen={openFromSidebar}
          onSearch={(q) => window.bean.chatThreadSearch(q)}
          onDelete={(id) => deleteThread(id)}
          onStar={starThread}
          onRename={renameThread}
          onGroup={groupThread}
          onRenameGroup={renameGroup}
        />
      ) : null}
      {mounts.map(({ mountId, restoreId, prompt, incognito, spinOff: spun, handover, kept }) => (
        <ChatSession
          key={mountId}
          mountId={mountId}
          restoreId={restoreId}
          prompt={prompt}
          startIncognito={incognito === true}
          spinOff={spun}
          handover={handover}
          kept={kept}
          onSpinOff={(s) => spinOff(mountId, s)}
          onFirstSave={() => {
            const home = spinsRef.current.get(mountId);
            if (home === undefined) return;
            spinsRef.current.delete(mountId);
            sessions.get(home)?.spinSettled();
          }}
          onOpenThread={(id) => openThreadRef.current(id)}
          onRelinked={refreshSynced}
          onAdoptFailed={restoreId?.startsWith(ADOPT_PREFIX) ? () => { if (mountId === shownRef.current) adoptFailed(restoreId.slice(ADOPT_PREFIX.length)); } : undefined}
          sessions={sessions}
          hidden={mountId !== shown || syncedListing !== undefined}
          homePending={homePending}
          clis={clis}
          runModels={runModels}
          prefillUrl={mountId === shown ? droppedUrl : undefined}
          setThreads={setThreads}
          onActive={(id, home) => {
            // An adopted thread's first restore (#1588): its desk row exists now, and its synced row hides.
            if (id !== undefined && restoreId?.startsWith(ADOPT_PREFIX) && !adoptedRef.current.has(mountId)) { adoptedRef.current.add(mountId); pullLists(); }
            if (mountId !== shownRef.current) return;
            setActiveId(id);
            setHomeActive(home === true);
          }}
          onRoom={(id) => setViewed(({ [mountId]: _, ...rest }) => (id === undefined ? rest : { ...rest, [mountId]: id }))}
          onWorking={(thread) => setWorking(({ [mountId]: _, ...rest }) => (thread === undefined ? rest : { ...rest, [mountId]: thread }))}
          onLive={(thread) => setLive(({ [mountId]: _, ...rest }) => (thread === undefined ? rest : { ...rest, [mountId]: thread }))}
          onAwaiting={(thread) => setAwaiting(({ [mountId]: _, ...rest }) => (thread === undefined ? rest : { ...rest, [mountId]: thread }))}
          onTerminal={(alive) => setShells((prev) => { const s = new Set(prev); if (alive) s.add(mountId); else s.delete(mountId); return s; })}
          onUnread={() => {
            const thread = sessions.get(mountId)?.threadId();
            if (thread !== undefined && (mountId !== shownRef.current || syncedRef.current !== undefined)) setUnread((prev) => new Set(prev).add(thread));
          }}
          discordBot={bots.discord === true}
          outdatedCore={botsRefused && coreStatus.kind === "remote" ? coreStatus.host : undefined}
          onOpenSynced={openSynced}
          onSwitch={(target, keep) => switchTo(mountId, target, keep)}
          onEvicted={() => dropMount(mountId)}
          draftSlot={() => draftSlotRef.current?.mountId}
          onDraftSlot={(preview) => {
            if (preview !== undefined) setDraftSlot({ mountId, preview });
            else if (draftSlotRef.current?.mountId === mountId) setDraftSlot(undefined);
          }}
        />
      ))}
      {syncedListing ? (
        <SyncedChat
          key={syncedShown}
          listing={syncedListing}
          botRunning={bots[syncedListing.surface] === true}
          version={syncedVersion}
          hasArchive={synced.some((c) => c.surface === syncedListing.surface && c.archivedFrom === syncedListing.conversationId)}
          notice={syncedNotice && syncedNotice.key === syncedShown ? syncedNotice.text : undefined}
          onOpenHere={() => openThread(syncedKey(syncedListing))}
          draft={syncedDraftsRef.current.get(syncedKey(syncedListing))}
          onDraft={(text) => {
            const key = syncedKey(syncedListing);
            if (text === "") syncedDraftsRef.current.delete(key);
            else syncedDraftsRef.current.set(key, text);
          }}
          onWorking={(w) => {
            const key = syncedKey(syncedListing);
            setSyncedWorking((prev) => (w ? key : prev === key ? undefined : prev));
          }}
        />
      ) : null}
      {closing ? (
        <div class="bean-memory-review">
          <div class="bean-memory-review-card">
            <div class="bean-memory-review-title">{closing.title}</div>
            <div class="bean-card-actions">
              <button type="button" class="bean-btn" disabled={closing.stopping} onClick={() => {
                setClosing(null);
                const req = closeReqRef.current;
                if (req) window.bean.chatCloseKept(req.requestId);
              }}>Keep working</button>
              <button type="button" class="bean-btn bean-btn--ghost" disabled={closing.stopping} onClick={() => void stopAndClose()}>
                {closing.stopping ? "Stopping…" : closing.stop}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {deleting ? (
        <div class="bean-memory-review" role="alertdialog" aria-label="Delete this chat?">
          <div class="bean-memory-review-card">
            <div class="bean-memory-review-title">Also open on {deleting.openOn.join(", ")} — delete it there too?</div>
            <div class="bean-card-actions">
              <button type="button" class="bean-btn" autoFocus onClick={() => setDeleting(null)}>Cancel</button>
              <button type="button" class="bean-btn bean-btn--ghost" onClick={() => { setDeleting(null); deleteThread(deleting.id, true); }}>Delete</button>
            </div>
          </div>
        </div>
      ) : null}
      {find ? <FindBar key={findInit?.n ?? 0} seq={find} initial={findInit?.query} onClose={() => { setFind(0); setFindInit(undefined); }} /> : null}
      <CoreBar status={coreStatus} />
      {coreStatus.kind === "remote" && coreStatus.state === "mismatch" ? (
        <div class="bean-memory-review" role="alertdialog">
          <div class="bean-memory-review-card">
            <div class="bean-memory-review-title">Bean can't talk to {coreStatus.host}</div>
            <p class="bean-core-mismatch">{coreStatus.message}</p>
            {coreStatus.command ? <p class="bean-core-mismatch">Update the core from a terminal: <code class="bean-cores-command">{coreStatus.command}</code></p> : null}
            <div class="bean-card-actions">
              <button type="button" class="bean-btn" onClick={() => void window.bean.openComponent("cores")}>Switch core</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
