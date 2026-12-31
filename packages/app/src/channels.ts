import type { DashboardTarget, RunKey } from "@bean/core";
import type { BusyItem, DeviceKind } from "@bean/host";

export type Theme = "hearth" | "graphite";

/** Open chat from anywhere (#1733): the saved combination (an Electron accelerator; null = Off) and
 * whether Bean holds one right now. */
export interface ChatShortcutState { choice: string | null; registered: boolean }
/** `refused`: the new combination couldn't be registered, so the saved one stays. */
export type ChatShortcutResult = ChatShortcutState & { refused?: true };
export type ComponentKind = "chat" | "skills" | "persona" | "projects" | "notes" | "settings" | "about" | "routines" | "dashboard" | "cores";
/** Windows that need no core: with none attached, every other kind opens the Add a core panel instead. */
export const SHELL_ONLY_KINDS: readonly ComponentKind[] = ["about", "cores"];

/** The one error every core operation rejects with while no core is attached (#810). Electron wraps an
 * invoke's error ("Error invoking remote method …: Error: <message>"), so renderers match it with
 * `isNoCore`, not equality. */
export const NO_CORE = "No core attached";
export const isNoCore = (err: unknown): boolean => err instanceof Error && err.message.includes(NO_CORE);

/** What to say when a remote core can't do something because it is the Mac app, which only updates itself there (#1977). */
export const APP_CORE = "This core is Bean's Mac app. Update Bean on that Mac.";

/** What another device is called on this Mac. */
export const DEVICE_NAMES: Record<DeviceKind, string> = { ios: "iPhone", ipad: "iPad", mac: "Mac", windows: "Windows PC" };
export const deviceName = (kind: DeviceKind | undefined): string => (kind ? DEVICE_NAMES[kind] : "another device");

/** Settings → Other devices on this Mac's own core (#1977). */
export interface DeviceAccess {
  enabled: boolean;
  /** Another Bean holds this data directory, so the switch does nothing here. */
  blocked?: "bean-core" | "other";
  /** Why devices can't connect though it is on. */
  problem?: string;
  /** The devices here since Bean started. `leftAt` = ms, when it last left. */
  devices: { name: string; connected: boolean; leftAt?: number }[];
  /** The devices with an off-the-record chat open, which ends when this is turned off. */
  privateOn: string[];
  /** Whether this Mac's SSH answers. */
  remoteLogin: "on" | "off" | "unknown";
  /** Its host key, as a device shows it on its first connection. */
  fingerprint?: string;
  host: string;
  user: string;
}

/** Which core the shell is attached to, and how that attachment is doing (#811). Remote states:
 * `connecting` (first attach), `attached`, `reconnecting` (lost; retrying — the composer is read-only),
 * `mismatch` (contract version differs, or an older core another machine is using; blocking). `message` is the last ssh error, or why the
 * core refused; `command` the one-time setup to run in a terminal
 * (on a mismatch: the core's own update, unless this shell is the older side). `cli` runs a `bean-core` subcommand on the core's machine
 * from a terminal here (`ssh me@box`), for the About window's recovery hints (#838). */
export type CoreStatus =
  | { kind: "local" }
  | { kind: "none" }
  | {
    kind: "remote"; host: string; state: "connecting" | "attached" | "reconnecting" | "mismatch";
    message?: string; command?: string; cli?: string;
    /** The core is Bean's Mac app, so `bean-core` updates don't apply; not set while this shell is the older side. */
    app?: true;
    /** The ssh target (#1534): what a "Copy as ssh command" runs through (renderer `sshCommand`). */
    target?: { host: string; container?: string };
  };
/** How a core switch ended: the app restarts, or the panel can offer the cores again. */
export type CoreSwitchOutcome = "restarting" | "kept" | "refused" | "failed";
/** How the chat window is being closed (chat-close.ts). `tuck` = Cmd+W / the close button: hidden when
 * any chat has work or unsaved state, closed otherwise. `review` = a core switch or a remote quit: busy
 * work gets the Keep/Stop card. `quit` = a local-core quit: close, no card. */
export type ChatCloseMode = "tuck" | "review" | "quit";
/** Leaving the local core: what stops with it, and the core switched to. Counts the chats' own agents, plans, delegates and turns too. */
export interface ChatCloseHost { items: BusyItem[]; to: string }
export interface ChatCloseRequest { mode: ChatCloseMode; requestId: number; host?: ChatCloseHost }
/** The Cores panel's list: the saved remote cores, which one is selected, and whether this machine can
 * run its own core. */
export interface CoreListing {
  selected: string | null;
  cores: Array<{ id: string; label: string }>;
  canUseLocal: boolean;
}
export type AvatarMode = "normal" | "hover" | "menu" | "drag";
/** A run by its record's id, else by its sprout and the record's `startedAt`. */
export type DashboardRunTarget = RunKey;
export type { DashboardTarget };
/** A run to show in its sprout's History (#1797). `noWork` = the Dashboard looked it up and it has none: said on the run. */
export type SproutRunTarget = { run: DashboardRunTarget; noWork?: true };
/** The Signals view of the Sprouts window (#1668), on one signal's key if named. */
export type SignalsTarget = { view: "signals"; signal?: string };
/** A sprout to open in the Sprouts panel (#1668). `prefillWrite` = a refused signal write to offer as
 * a new declared one, in the draft only. */
export interface SproutTarget {
  routine: string;
  tab?: "recipe" | "queue" | "history" | "settings";
  prefillWrite?: { key: string; value: string; sourceKind: "poll" | "step"; stepId?: string };
}
export type SproutsTarget = SproutTarget | SproutRunTarget | SignalsTarget;
/** An image, PDF or text file dropped on the avatar, forwarded to chat. `data` (base64) is absent when the
 * avatar didn't read it — unattachable, so the chat only needs type/size to say why. `name` = a document with
 * no file on disk (a sprout report, #1715): `path` is then empty, and only Bean can take it. */
export interface DroppedImage { path: string; name?: string; mimeType: string; size: number; data?: string }
/** A skill to open in a new chat as `/skill:<slug> [param] ` in the composer (avatar petal drop, the
 * Skills panel's Open in new chat). */
export interface SkillDrop { kind: "skill"; skill: string; param?: string }
/** What a drop on the avatar hands the chat: a path/URL as text, image/PDF/text files to attach, or a skill. */
export type ChatDrop = string | DroppedImage[] | SkillDrop;

export type { ChatFileLineRange, ChatFilePreview, ConfigView, ConfigUpdate, CoreUpdateStatus, RemoteUpdateResult } from "@bean/host";
export interface AppInfo {
  version: string;
  author: string;
  description: string;
  isPackaged: boolean;
  /** Bean can download and install its own updates (macOS, Windows); elsewhere About only links the releases page. */
  selfUpdate: boolean;
}

export type UpdateStatus =
  | { status: "up-to-date" }
  | { status: "available"; version: string; notes: string }
  | { status: "error"; message: string };

export interface InstallUpdateResult { status: "error"; message: string }

export const IPC = {
  // The service contract (channel-contract.ts): contract version, core version, platform, capabilities.
  handshake: "bean:handshake",
  launch: "bean:launch",
  delegateEvent: "bean:delegate-event",
  liveEvent: "bean:live-event",
  // main → chat window: an interactive plan (#1455, plan-tasks.ts) moved.
  planState: "bean:plan-state",
  // chat window ⇄ main: the chat's own terminal (terminal-tasks.ts), mount-tagged both ways.
  terminalStart: "bean:terminal-start",
  terminalWrite: "bean:terminal-write",
  terminalResize: "bean:terminal-resize",
  terminalAck: "bean:terminal-ack",
  terminalStop: "bean:terminal-stop",
  terminalRunning: "bean:terminal-running",
  terminalOpenLink: "bean:terminal-open-link",
  chatOpenPath: "bean:chat-open-path",
  reportOpenPath: "bean:report-open-path",
  chatPreviewFile: "bean:chat-preview-file",
  terminalEvent: "bean:terminal-event",
  availableClis: "bean:available-clis",
  detectedClis: "bean:detected-clis",
  availableModels: "bean:available-models",
  cliAvailabilityChanged: "bean:cli-availability-changed",
  getModelMemory: "bean:get-model-memory",
  setModelMemory: "bean:set-model-memory",
  listSkills: "bean:list-skills",
  listProjects: "bean:list-projects",
  saveProjects: "bean:save-projects",
  pickProjectFolder: "bean:pick-project-folder",
  pickTerminalApp: "bean:pick-terminal-app",
  pickEditorApp: "bean:pick-editor-app",
  revealInFinder: "bean:reveal-in-finder",
  saveSkill: "bean:save-skill",
  deleteSkill: "bean:delete-skill",
  getPersona: "bean:get-persona",
  savePersona: "bean:save-persona",
  personaChanged: "bean:persona-changed",
  getModel: "bean:get-model",
  getTheme: "bean:get-theme",
  setTheme: "bean:set-theme",
  themeChanged: "bean:theme-changed",
  // Open chat from anywhere (#1733): the shell's system-wide shortcut, let go while Settings records one.
  getChatShortcut: "bean:get-chat-shortcut",
  setChatShortcut: "bean:set-chat-shortcut",
  recordChatShortcut: "bean:record-chat-shortcut",
  chatFocusComposer: "bean:chat-focus-composer",
  // The chat or sprout report a window shows (#1975); main adds whether anyone can see it (device-attention.ts).
  deviceAttention: "bean:device-attention",
  openComponent: "bean:open-component",
  componentDroppedUrl: "bean:component-dropped-url",
  getPendingDroppedUrl: "bean:get-pending-dropped-url",
  dashboardTarget: "bean:dashboard-target",
  getPendingDashboardTarget: "bean:get-pending-dashboard-target",
  sproutsTarget: "bean:sprouts-target",
  getPendingSproutsTarget: "bean:get-pending-sprouts-target",
  moveWindowBy: "bean:move-window-by",
  resizeWindowToContent: "bean:resize-window-to-content",
  setAvatarMode: "bean:set-avatar-mode",
  avatarFoldMenu: "bean:avatar-fold-menu",
  avatarReset: "bean:avatar-reset",
  avatarDragLayout: "bean:avatar-drag-layout",
  setAvatarStatusHeight: "bean:set-avatar-status-height",
  taskStatus: "bean:task-status",
  dismissTask: "bean:dismiss-task",
  openChatMount: "bean:open-chat-mount",
  showChatMount: "bean:show-chat-mount",
  // Home (#961): the pending count (a remote shell polls it), and "open the chat window on Home"
  // (bubble, avatar, notification) — pushed to an open window, pulled by one still mounting.
  homePending: "bean:home-pending",
  // A chat bubble's in-place Translate (#1321): stateless, so remote shells reach it too.
  translate: "bean:translate",
  openChatHome: "bean:open-chat-home",
  chatShowHome: "bean:chat-show-home",
  getPendingChatHome: "bean:get-pending-chat-home",
  // A bot live session's bubble: open the chat window on that Discord/Teams synced chat (same push + pull as Home).
  openChatSynced: "bean:open-chat-synced",
  chatShowSynced: "bean:chat-show-synced",
  getPendingChatSynced: "bean:get-pending-chat-synced",
  getConfig: "bean:get-config",
  saveConfig: "bean:save-config",
  getAppInfo: "bean:get-app-info",
  quit: "bean:quit",
  runInChat: "bean:run-in-chat",
  chatPrompt: "bean:chat-prompt",
  getPendingChatPrompt: "bean:get-pending-chat-prompt",
  interruptedRunNotice: "bean:interrupted-run-notice",
  getPendingInterruptedRunNotices: "bean:get-pending-interrupted-run-notices",
  listNotes: "bean:list-notes",
  saveNote: "bean:save-note",
  archiveNote: "bean:archive-note",
  restoreNote: "bean:restore-note",
  purgeNote: "bean:purge-note",
  starNote: "bean:star-note",
  noteHistory: "bean:note-history",
  saveNoteImage: "bean:save-note-image",
  noteImage: "bean:note-image",
  listMemories: "bean:list-memories",
  appendMemories: "bean:append-memories",
  updateMemory: "bean:update-memory",
  deleteMemories: "bean:delete-memories",
  updateMemoryCategory: "bean:update-memory-category",
  renameMemoryCategory: "bean:rename-memory-category",
  memoryOwnerIds: "bean:memory-owner-ids",
  // chat window → main: a chat session (mount id) starts/ends inside the window; per-chat requests
  // name an attached mount (ipc.ts buildChatMounts).
  chatAttach: "bean:chat-attach",
  chatRelease: "bean:chat-release",
  // chat window → main: what a saved chat's row says before its room opens (a thread it can link back to).
  chatThreadGet: "bean:chat-thread-get",
  chatUnbind: "bean:chat-unbind",
  chatReconnect: "bean:chat-reconnect",
  chatAdopt: "bean:chat-adopt",
  chatGatherContext: "bean:chat-gather-context",
  chatReact: "bean:chat-react",
  // chat window → main: a core-owned chat room (#1890), read and changed by its views; main pushes its changes, its sidebar
  // row's, and that it is gone.
  roomSubscribe: "bean:room-subscribe",
  roomLoadOlder: "bean:room-load-older",
  roomUnsubscribe: "bean:room-unsubscribe",
  roomIntent: "bean:room-intent",
  roomSend: "bean:room-send",
  roomStop: "bean:room-stop",
  roomQueue: "bean:room-queue",
  roomDocument: "bean:room-document",
  roomStageImage: "bean:room-stage-image",
  roomLive: "bean:room-live",
  roomRelay: "bean:room-relay",
  roomPlan: "bean:room-plan",
  roomAgentSend: "bean:room-agent-send",
  roomCard: "bean:room-card",
  homeMarkSeen: "bean:home-mark-seen",
  roomChanged: "bean:room-changed",
  roomListChanged: "bean:room-list-changed",
  roomDeleted: "bean:room-deleted",
  // chat window's history sidebar → main: list/delete/star/rename/group saved threads.
  chatThreadList: "bean:chat-thread-list",
  chatThreadSearch: "bean:chat-thread-search",
  chatThreadDelete: "bean:chat-thread-delete",
  chatThreadStar: "bean:chat-thread-star",
  chatThreadRename: "bean:chat-thread-rename",
  chatThreadGroup: "bean:chat-thread-group",
  chatThreadGroupRename: "bean:chat-thread-group-rename",
  // chat window ⇄ main: the owner's Discord/Teams conversations in the sidebar (synced-chats.ts) —
  // list, one transcript, a desk turn, Continue live; main pushes `syncedChatEvent` when one changes.
  syncedChatList: "bean:synced-chat-list",
  syncedChatGet: "bean:synced-chat-get",
  syncedChatSend: "bean:synced-chat-send",
  syncedChatResume: "bean:synced-chat-resume",
  syncedChatEvent: "bean:synced-chat-event",
  // chat window → main: Continue in Discord from a plain chat (#1579) — link it to a thread, then retry.
  deskContinueLink: "bean:desk-continue-link",
  deskContinueRelink: "bean:desk-continue-relink",
  getMemoryBatch: "bean:get-memory-batch",
  undoMemoryBatch: "bean:undo-memory-batch",
  getLastDream: "bean:get-last-dream",
  undoLastDream: "bean:undo-last-dream",
  dreamDetails: "bean:dream-details",
  reviewBeforeClose: "bean:review-before-close",
  allowChatClose: "bean:allow-chat-close",
  // chat window → main: a `tuck` close hides the window (work or unsaved state in some chat); a `review`
  // close with busy work shows a tucked window for its Keep/Stop card (chat-close.ts).
  hideChat: "bean:hide-chat",
  // chat window → main: about to send close-time memory and close — true = committed (chat-close.ts).
  claimChatClose: "bean:claim-chat-close",
  showChatForReview: "bean:show-chat-for-review",
  // chat window → main: mounted and listening — hand over the core-switch review waiting for it (core-switch.ts).
  claimPendingReview: "bean:claim-pending-review",
  chatopsStatus: "bean:chatops-status",
  chatopsStart: "bean:chatops-start",
  chatopsStop: "bean:chatops-stop",
  chatopsEvent: "bean:chatops-event",
  // Settings → ChatOps → Destinations (destinations.ts): list seen conversations, name/clear/retarget aliases.
  destinationsList: "bean:destinations-list",
  destinationsName: "bean:destinations-name",
  destinationsClear: "bean:destinations-clear",
  destinationsRetarget: "bean:destinations-retarget",
  destinationsNameRaw: "bean:destinations-name-raw",
  // Settings → ChatOps → channel projects (#1255): the projects each channel exposes to its admins.
  channelProjectsList: "bean:channel-projects-list",
  channelProjectsSet: "bean:channel-projects-set",
  // propose_send card (#688): the proposal id + the picked option id; main holds the body and rows.
  // A signal / group-pause card (#1673): its id confirms, `{ cancel: id }` cancels; the host keeps the change.
  skillProposalsList: "bean:skill-proposals-list",
  skillProposalsApprove: "bean:skill-proposals-approve",
  skillProposalsReject: "bean:skill-proposals-reject",
  skillProposalsUndo: "bean:skill-proposals-undo",
  routinesList: "bean:routines-list",
  routinesSave: "bean:routines-save",
  routinesDelete: "bean:routines-delete",
  boardList: "bean:board-list",
  boardSet: "bean:board-set",
  groupHold: "bean:group-hold",
  // Works (#1784): one page, one work, the owner's action on it, one of its files.
  workList: "bean:work-list",
  workGet: "bean:work-get",
  workAct: "bean:work-act",
  workFile: "bean:work-file",
  workFileReveal: "bean:work-file-reveal",
  routinesDropHeld: "bean:routines-drop-held",
  routinesRunNow: "bean:routines-run-now",
  routinesRetryLast: "bean:routines-retry-last",
  routinesPause: "bean:routines-pause",
  routinesRunOnce: "bean:routines-run-once",
  routineStop: "bean:routine-stop",
  routinesState: "bean:routines-state",
  routinesAttempts: "bean:routines-attempts",
  routinesCheckNow: "bean:routines-check-now",
  routinesPreviewWatch: "bean:routines-preview-watch",
  routinesEnableWatch: "bean:routines-enable-watch",
  routinesSinkRecipients: "bean:routines-sink-recipients",
  routinesDraftBrief: "bean:routines-draft-brief",
  routinesBuild: "bean:routines-build",
  routinesBuilds: "bean:routines-builds",
  routinesCancelBuild: "bean:routines-cancel-build",
  routinesDismissBuild: "bean:routines-dismiss-build",
  todosList: "bean:todos-list",
  todosListAll: "bean:todos-list-all",
  todosAdd: "bean:todos-add",
  todosEdit: "bean:todos-edit",
  todosDelete: "bean:todos-delete",
  todosReorder: "bean:todos-reorder",
  todosClearFinished: "bean:todos-clear-finished",
  todosRetry: "bean:todos-retry",
  // Seeds (#1158): Bean's own working list — the owner's list, Done / Let it go, Undo, Edit, and Snooze / Wake (#1655).
  listSeeds: "bean:list-seeds",
  resolveSeed: "bean:resolve-seed",
  undoSeed: "bean:undo-seed",
  editSeed: "bean:edit-seed",
  snoozeSeed: "bean:snooze-seed",
  // Home's Reminders chip (#1364): the owner's pending reminders, one-click cancel, and skip / resume of a series (#1631).
  listReminders: "bean:list-reminders",
  cancelReminder: "bean:cancel-reminder",
  shiftReminder: "bean:shift-reminder",
  checkForUpdate: "bean:check-for-update",
  installUpdate: "bean:install-update",
  openUpdateReleasePage: "bean:open-update-release-page",
  // Cores panel / tray (#811): the saved cores, add/remove one, and switch (saved to userData, then Bean
  // restarts — after the chat window's Keep/Stop review). "local" = the core on this Mac.
  coreList: "bean:core-list",
  coreAdd: "bean:core-add",
  coreRemove: "bean:core-remove",
  coreSwitch: "bean:core-switch",
  // The attachment's state (host badge, reconnect bar, version banner), pulled + pushed.
  coreStatus: "bean:core-status",
  coreStatusChanged: "bean:core-status-changed",
  // Main → avatar: the surfaces with the owner's away mode on (local core; bean.db polled by main).
  awayChanged: "bean:away-changed",
  // A remote core's own update from About (#838): its version + a newer release + busy work, then apply.
  coreUpdateStatus: "bean:core-update-status",
  coreUpdateApply: "bean:core-update-apply",
  // Chat → main: the Keep/Stop card's "Keep working" — a close waiting on it (a core switch, a quit) is off.
  chatCloseKept: "bean:chat-close-kept",
  // The user chose Stop on the Keep/Stop card (#1440): a remote quit's deadline runs from here. False = stop nothing
  // (a core switch has newer work to review, or its save failed).
  chatCloseStopping: "bean:chat-close-stopping",
  // Settings → Other devices (#1977): only the Settings window on a Mac running its own core.
  deviceAccessStatus: "bean:device-access-status",
  deviceAccessSet: "bean:device-access-set",
  devicePairingCommand: "bean:device-pairing-command",
  // Phone push (#1978). The first two are a phone's own, over its attachment: no window here may call them, so the preload has neither.
  pushRegister: "bean:push-register",
  pushUnregister: "bean:push-unregister",
  pushStatus: "bean:push-status",
  pushTest: "bean:push-test",
} as const;
