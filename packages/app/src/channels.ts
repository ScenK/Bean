import type { RunKey } from "@bean/core";

export type Theme = "hearth" | "graphite";

/** Open chat from anywhere (#1733): the saved combination (an Electron accelerator; null = Off) and
 * whether Bean holds one right now. */
export interface ChatShortcutState { choice: string | null; registered: boolean }
/** `refused`: the new combination couldn't be registered, so the saved one stays. */
export type ChatShortcutResult = ChatShortcutState & { refused?: true };
/** "Allow my phone to connect": `problem` = it's on but the socket couldn't open; `options` = the
 * authorized_keys options that go before the phone's key. */
export interface PhoneAttachState { on: boolean; problem?: string; options: string }
export type ComponentKind = "chat" | "skills" | "persona" | "projects" | "notes" | "settings" | "about" | "routines" | "dashboard" | "cores";
/** Windows that need no core: with none attached, every other kind opens the Add a core panel instead. */
export const SHELL_ONLY_KINDS: readonly ComponentKind[] = ["about", "cores"];

/** The one error every core operation rejects with while no core is attached (#810). Electron wraps an
 * invoke's error ("Error invoking remote method …: Error: <message>"), so renderers match it with
 * `isNoCore`, not equality. */
export const NO_CORE = "No core attached";
export const isNoCore = (err: unknown): boolean => err instanceof Error && err.message.includes(NO_CORE);

/** Which core the shell is attached to, and how that attachment is doing (#811). Remote states:
 * `connecting` (first attach), `attached`, `reconnecting` (lost; retrying — the composer is read-only),
 * `revoked` (another machine took the core over; no automatic reconnect), `busy` (another machine is using
 * it, so this safe attach didn't take it — `working` = it has work running, `activeAt` = when its user was
 * last active (ms), `staleTakeover` = a Take over named a machine that has since changed; no automatic
 * reconnect), `mismatch` (contract version differs; blocking). `message` is the last ssh error; `command` the one-time setup to run in a terminal
 * (on a mismatch: the core's own update). `cli` runs a `bean-core` subcommand on the core's machine
 * from a terminal here (`ssh me@box`), for the About window's recovery hints (#838). */
export type CoreStatus =
  | { kind: "local" }
  | { kind: "none" }
  | {
    kind: "remote"; host: string; state: "connecting" | "attached" | "reconnecting" | "revoked" | "busy" | "mismatch";
    message?: string; command?: string; cli?: string; working?: boolean; activeAt?: number; staleTakeover?: boolean;
    /** The ssh target (#1534): what a "Copy as ssh command" runs through (renderer `sshCommand`). */
    target?: { host: string; container?: string };
  };
/** How a core switch ended: the app restarts, or the panel can offer the cores again. */
export type CoreSwitchOutcome = "restarting" | "kept" | "refused" | "failed";
/** How the chat window is being closed (chat-close.ts). `tuck` = Cmd+W / the close button: hidden when
 * any chat has work or unsaved state, closed otherwise. `review` = a core switch or a remote quit: busy
 * work gets the Keep/Stop card. `quit` = a local-core quit: close, no card. */
export type ChatCloseMode = "tuck" | "review" | "quit";
export interface ChatCloseRequest { mode: ChatCloseMode; requestId: number }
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
/** What to open in the Dashboard: a work, or what a run worked on (#1795). */
export type DashboardTarget = { work: string } | { run: DashboardRunTarget };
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
  delegateStart: "bean:delegate-start",
  delegateCancel: "bean:delegate-cancel",
  delegateRevoke: "bean:delegate-revoke",
  delegateEvent: "bean:delegate-event",
  chatSproutRun: "bean:chat-sprout-run",
  chatTodoDispatch: "bean:chat-todo-dispatch",
  sproutEvent: "bean:sprout-event",
  liveStart: "bean:live-start",
  liveSend: "bean:live-send",
  liveStop: "bean:live-stop",
  liveInterrupt: "bean:live-interrupt",
  liveBotSteer: "bean:live-bot-steer",
  liveResume: "bean:live-resume",
  liveBoundAttach: "bean:live-bound-attach",
  liveBoundSelect: "bean:live-bound-select",
  liveEvent: "bean:live-event",
  // chat window ⇄ main: an interactive plan (#1455, plan-tasks.ts) — host-run, mount-tagged state pushes.
  planStart: "bean:plan-start",
  planControl: "bean:plan-control",
  planReassign: "bean:plan-reassign",
  planGraduate: "bean:plan-graduate",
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
  chat: "bean:chat",
  // chat window → main: Stop / Esc Esc for Bean's own running turn (that mount + turnId only).
  chatStop: "bean:chat-stop",
  chatImageProgress: "bean:chat-image-progress",
  chatStageImage: "bean:chat-stage-image",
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
  getPhoneAttach: "bean:get-phone-attach",
  setPhoneAttach: "bean:set-phone-attach",
  chatFocusComposer: "bean:chat-focus-composer",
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
  rememberOnClose: "bean:remember-on-close",
  // main → chat window: a per-turn capture saved these facts (the Undo receipt row).
  memoryUpdated: "bean:memory-updated",
  // chat window → main: a chat session (mount id) starts/ends inside the window; per-chat requests
  // name an attached mount (ipc.ts buildChatMounts).
  chatAttach: "bean:chat-attach",
  chatRelease: "bean:chat-release",
  // chat window → main: its 🕶 chip changed (gates per-turn capture already in flight).
  chatIncognito: "bean:chat-incognito",
  // chat window → main: write-through of a chat's transcript (desktop chat history), and the thread
  // a chat picked in the sidebar restores.
  chatThreadSave: "bean:chat-thread-save",
  chatThreadGet: "bean:chat-thread-get",
  // One chat on two devices: `chatThreadTake` opens it here, `chatHandover` asks the chat (mount) that has it
  // to let it go, and `chatYield` is that chat's answer.
  chatThreadTake: "bean:chat-thread-take",
  chatHandover: "bean:chat-handover",
  // The end of a Bean turn, beside `chat`'s own answer, which a dropped connection loses.
  chatReply: "bean:chat-reply",
  chatYield: "bean:chat-yield",
  // Home on the main log (#1000): the owner's DM rows past a cursor; main pushes `chatMainChanged`
  // (the mount id, never text) when a bot wrote the log.
  chatMainSince: "bean:chat-main-since",
  // A desk chat bound to a Discord thread (#1576): its thread rows past a cursor, for one binding generation.
  chatBoundSince: "bean:chat-bound-since",
  chatUnbind: "bean:chat-unbind",
  chatReconnect: "bean:chat-reconnect",
  chatAdopt: "bean:chat-adopt",
  chatGatherContext: "bean:chat-gather-context",
  chatReact: "bean:chat-react",
  chatMainChanged: "bean:chat-main-changed",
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
  // chat window → main: Continue in Discord (desk-continue.ts) — open a thread and move this chat there.
  deskContinue: "bean:desk-continue",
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
  sendToDestination: "bean:send-to-destination",
  routineDraftSave: "bean:routine-draft-save",
  // A signal / group-pause card (#1673): its id confirms, `{ cancel: id }` cancels; the host keeps the change.
  chatBoardConfirm: "bean:chat-board-confirm",
  chatGroupPauseConfirm: "bean:chat-group-pause-confirm",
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
  // The attachment's state (host badge, reconnect bar, takeover and version banners), pulled + pushed.
  coreStatus: "bean:core-status",
  coreStatusChanged: "bean:core-status-changed",
  // Main → avatar: the surfaces with the owner's away mode on (local core; bean.db polled by main).
  awayChanged: "bean:away-changed",
  // A remote core's own update from About (#838): its version + a newer release + busy work, then apply.
  coreUpdateStatus: "bean:core-update-status",
  coreUpdateApply: "bean:core-update-apply",
  // "Take back" after another machine took the core over.
  coreTakeBack: "bean:core-take-back",
  // "Take over" a core another machine is using (a `busy` attach), once, for the generation it named.
  coreTakeOver: "bean:core-take-over",
  // Chat → main: the Keep/Stop card's "Keep working" — a close waiting on it (a core switch, a quit) is off.
  chatCloseKept: "bean:chat-close-kept",
  // The user chose Stop & close on the Keep/Stop card (#1440): a remote quit's deadline runs from here.
  chatCloseStopping: "bean:chat-close-stopping",
} as const;
