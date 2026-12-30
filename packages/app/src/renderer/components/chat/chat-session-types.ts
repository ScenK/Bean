import type { AvailableModel, CliName, DesktopChatListing, ImageAttachment, LiveCli, TaskContext } from "@bean/core";
import type { BoundDelivery, DelegateEvent, LiveEvent, PlanStateEvent, RoomDeleted, RoomPush, SproutPush } from "@bean/host";
import type { ChatDrop } from "../../../channels.js";
import type { InterruptedRunNotice } from "../../../ipc.js";
import type { ChatQuote, PinnedPdf } from "../../shared/chat-types.js";
import type { TabShortcut } from "./TerminalPane.js";

// What the chat window (ChatWindow) and one chat in it (ChatSession) know of each other.

/** The header chip's thread (#1579) and its delivery (#1581). */
export interface LinkedThread { title: string; conversationId: string; delivery: BoundDelivery }

/** Running tasks in one chat, for the window-close card. `terminal` is the command running in each
 * busy tab's foreground (main's fresh check), set only while one runs — idle shells close silently. */
export interface ChatTasks { delegates: number; live?: LiveCli[]; terminal?: string[]; queued?: number; plan?: true }

/** A prompt pushed from outside the chat window: Notes' Continue in chat, a Dashboard ask, a Plan run. */
export interface ChatPrompt { prompt: string; label: string; noteSlug?: string; here?: boolean }

/** Home's Open as task (#1329): the quote the new task chat stages, the persona name its status row
 * says, and the context gather Home started (on Home's mount). */
export interface SpinOff { quote: ChatQuote; name: string; gather: Promise<TaskContext> }

/** What was typed or attached and not sent. */
export interface ChatDraft { text: string; images?: ImageAttachment[]; quote?: ChatQuote; pdf?: PinnedPdf }

/** What the window shell (ChatWindow) routes to a mounted chat: the preload's `on*` bridges can't
 * unsubscribe, so the shell registers them once and calls the chat an event is tagged with (or the
 * shown one). */
export interface ChatSessionApi {
  mountId: string;
  delegateEvent: (e: DelegateEvent) => void;
  /** A sprout run this chat started has ended. */
  sproutEvent: (e: SproutPush) => void;
  liveEvent: (e: LiveEvent) => void;
  /** A plan in this chat moved (#1456). */
  planState: (e: PlanStateEvent) => void;
  /** The thread this chat writes, once it has one. */
  threadId: () => string | undefined;
  /** It holds Home (#960). */
  home: () => boolean;
  /** Its thread was renamed in the sidebar: the stored title, for Continue in Discord. */
  renamed: (title: string) => void;
  /** An automatic memory receipt for this chat — only an older core (before #1214) still pushes one. */
  memoryUpdated: (saved: Array<{ id: string; text: string; category?: string }>) => void;
  imageProgress: () => void;
  /** A bot wrote the main log (#1000): Home pulls the owner's DM rows. */
  mainChanged: () => void;
  /** A remote core (re)attached: Home re-opens on it (a restarted core lost its pin), then pulls. */
  reattached: () => void;
  runPrompt: (p: ChatPrompt) => void;
  /** Nothing said, staged or saved yet: a pushed prompt can start here instead of in a new chat. */
  blank: () => boolean;
  /** Not continued in Discord (that leaves the chat read-only). */
  writable: () => boolean;
  notices: (notices: InterruptedRunNotice[]) => void;
  /** A sidebar pick ("new" or a thread id) while this chat is shown. */
  open: (target: string) => void;
  /** Its final save or leave check is in flight: `open` is a no-op until it lands. */
  switching: () => boolean;
  /** An error row in this chat (a failed sidebar delete). */
  error: (text: string) => void;
  /** Its running delegates, live session and terminal command (the window-close count). */
  tasks: () => Promise<ChatTasks>;
  /** Stop them (window close's Stop & close). */
  stopTasks: () => Promise<void>;
  /** Window close: the final save. `dropQueued` = closing for real: messages still queued are dropped. */
  closeOut: (dropQueued?: boolean) => Promise<void>;
  /** What's on screen is what the last landed write holds (or there's nothing to write). */
  saved: () => boolean;
  /** Close-time memory, once main has committed to the close (after `closeOut`). */
  remember: () => void;
  /** Cmd+W hides the window instead of closing it: work, an unsent draft (any chat's, unsaved or off the
   * record), a card waiting on you, or a terminal still starting. */
  shouldTuck: () => boolean;
  /** A switch elsewhere: a hidden chat with nothing running evicts itself (onEvicted). */
  sweep: () => void;
  /** Control+` while this chat is shown: fold/unfold its terminal pane. */
  toggleTerminal: () => void;
  /** A terminal tab shortcut while this chat is shown. */
  terminalShortcut: (s: TabShortcut) => void;
  /** Home (#1329): a task chat it spun off saved for the first time — its pointer row goes in. */
  taskLinked: (threadId: string, title: string) => void;
  /** Home: a task chat it spun off was discarded unsent — no pointer. */
  taskDropped: () => void;
  /** Its core-owned room changed (#1890). */
  roomPush: (m: RoomPush) => void;
  /** Its chat was deleted, or went off the record on another device: gives up what it holds, and returns the unsent draft. */
  roomGone: (e: RoomDeleted) => ChatDraft | undefined;
  /** A draft from a chat that is gone, with a line saying why. */
  takeDraft: (draft: ChatDraft | undefined, notice: string) => void;
}

export interface ChatSessionProps {
  /** This chat's key in main (ipc.ts buildChatMounts) — a fresh UUID per mount. */
  mountId: string;
  /** A saved thread to restore on mount ("home" = Home, #960); undefined = a new chat. */
  restoreId?: string;
  /** A new chat that takes over from one that is gone (#1890): its draft, and what became of it. */
  handover?: { draft?: ChatDraft; notice: string };
  /** A new chat that starts off the record (Home's incognito control opens one). */
  startIncognito?: boolean;
  /** A pushed prompt (runInChat) this new chat starts with. */
  prompt?: ChatPrompt;
  /** The shell's registry: this chat puts its api here on each render, removed at unmount. */
  sessions: Map<string, ChatSessionApi>;
  /** Mounted but not shown — it has work in flight (#517). */
  hidden: boolean;
  /** Home posts are pending (#961): a shown Home offers them on the jump-down pill. */
  homePending?: boolean;
  clis: CliName[];
  runModels: AvailableModel[];
  prefillUrl?: ChatDrop;
  setThreads: (update: (prev: DesktopChatListing[]) => DesktopChatListing[]) => void;
  onActive: (id: string | undefined, home?: boolean) => void;
  /** Its switch-away save is in flight (the sidebar waits). */
  onBusy: (busy: boolean) => void;
  /** Its thread while it has work in flight (the sidebar spinner), undefined once idle. */
  onWorking: (threadId: string | undefined) => void;
  /** Its thread while an agent (live) session is open — the sidebar's green bar; undefined = none. */
  onLive: (threadId: string | undefined) => void;
  /** Its thread while its latest card waits for your answer — the sidebar's "awaiting your OK" mark. */
  onAwaiting: (threadId: string | undefined) => void;
  /** Its terminal has a live shell (the sidebar's `>_`), or no longer does. */
  onTerminal: (alive: boolean) => void;
  /** A reply or live turn landed while hidden (the sidebar dot). */
  onUnread: () => void;
  /** This shown chat is leaving for the pick: `keep` = it stays mounted, hidden (work in flight);
   * otherwise it's evicted (saved, memory handed off) and the shell unmounts it. */
  onSwitch: (target: string, keep: boolean) => void;
  /** A hidden chat evicted itself (sweep): the shell unmounts it. */
  onEvicted: () => void;
  /** The mount holding the window's one unsaved-draft slot (#1197), if any. */
  draftSlot: () => string | undefined;
  /** This chat parks its unsaved draft in that slot (+ New task chat's preview), or, undefined,
   * gives the slot up if it holds it. */
  onDraftSlot: (preview: string | undefined) => void;
  /** Receipts that landed after this thread's chat was switched away — shown again on restore. */
  takeLateReceipts: (threadId: string) => Array<Array<{ id: string; text: string; category?: string }>>;
  /** The app-spawned Discord bot is running (Continue in Discord needs it). */
  discordBot: boolean;
  /** The remote core's host when it's too old to say whether its bots run (#1330). */
  outdatedCore?: string;
  /** Show a Discord thread's synced view (after Continue in Discord, or Open thread). */
  onOpenSynced: (conversationId: string) => void;
  /** This new task chat was spun off Home (#1329). */
  spinOff?: SpinOff;
  /** Home's Open as task: the shell opens the task chat and calls `start` (the gather); false = refused. */
  onSpinOff?: (s: { quote: ChatQuote; name: string; start: () => Promise<TaskContext> }) => boolean;
  /** A spun-off chat's first landed save: its thread id and stored title. */
  onFirstSave?: (threadId: string, title: string) => void;
  /** Show a desktop thread, as a sidebar pick would (Home's task-link rows). */
  onOpenThread?: (threadId: string) => void;
  /** #1588: for this chat's thread, the CLI of a session the Discord bot still runs in its linked thread —
   * the agent pill is read-only meanwhile. */
  botHeldOf?: (threadId: string | undefined) => LiveCli | undefined;
  /** #1589: Reconnect here linked this chat — the synced listing (which drives the bot-held pill) re-reads. */
  onRelinked?: () => void;
  /** An `adoptTarget` restore the core refused: the shell shows the thread's read-only view instead. */
  onAdoptFailed?: () => void;
}
