import { contextBridge, ipcRenderer, webUtils } from "electron";
import { IPC, type Theme, type ChatShortcutState, type ChatShortcutResult, type ComponentKind, type DashboardTarget, type SproutsTarget, type ChatDrop, type AvatarMode, type ConfigView, type ConfigUpdate, type AppInfo, type UpdateStatus, type InstallUpdateResult, type CoreListing, type CoreStatus, type CoreSwitchOutcome, type CoreUpdateStatus, type RemoteUpdateResult, type ChatCloseRequest } from "./channels.js";
import type {
  ChatRequest, ConverseResult, Skill, Project, Persona, LaunchRequest, CliName,
  Memory, ChatTurn, DreamDigest, Note, NoteDraft, AvailableModel, Routine, RoutineSave, TodoItem, ImageAttachment,
  RoutineBrief, RoutineWatch, WatchItem, ProposalOutcome, MindItem, DismissReason, ReminderShiftResult, ReminderView,
  TaskAnchor, TaskContext, WorkAction, WorkActResult, WorkDetail, WorkFileData, WorkListFilter, WorkPage,
} from "@bean/core";
import type { Handshake, DelegateEvent, DelegateStartRequest, HandoffItem, LiveBoundSnapshot, LiveEvent, ThreadAgent, LiveResumeResult, LiveSendResult, LiveStartRequest, LiveStartResult, TaskJob, ChatThreadSaveRequest, ChatThreadAck, PendingChatThread, MainPull, BoundPull, UnbindReply, ReconnectReply, SproutPush, TodoDispatchAnswer, ChatReactRequest, ThreadDeleteReply, LiveRef, RoomCursor, RoomDeleted, RoomIntentReply, RoomIntentRequest, RoomKey, RoomListChange, RoomPage, RoomPush, RoomRef, RoomSubscribe, RoomSubscribed } from "@bean/host";
import type { TerminalEvent, TerminalStartResult } from "./terminal-tasks.js";
import type { ChatopsBot, ChatopsEvent, ChatopsState } from "@bean/host";
import type { InterruptedRunNotice } from "./ipc.js";
import type { BoardPage, BoardQuery, BoardSetResult, GroupHoldAnswer, SkillProposalView, StepAttemptView, Admission, RoutineStateView, SinkRecipients, BriefDraft, MemoryBatch, CloseTurn, RoutineBuildView, DestinationView, ChannelScopeView, NameRawResult, SendResult, RoutineDraftResult } from "@bean/host";
import type { SyncedChatRow } from "@bean/core";
import type { SyncedChatEvent, SyncedChatListing, SyncedSendResult } from "@bean/host";
import type { DeskContinueLinkRequest, DeskContinueReply, DeskContinueRequest, DeskLinkReply } from "@bean/host";
import type { PlanAnswer, PlanControl, PlanStateEvent } from "@bean/host";
import type { InteractivePlan, LiveCli } from "@bean/core";
import type { AliasResult, ReactionOutcome } from "@bean/core";
import type { CoordinationAnswer, GuardRefusal, DesktopChatHit, DesktopChatListing, GroupHoldMutation, OwnerSignalMutation, SproutPauseRequest, SproutPauseResult, SproutRunOnceRequest, SproutRunOnceResult, WatchCheckResult } from "@bean/core";

/** Optional trailing arguments, only as far as one is given: an older core refuses extra ones, and its wire has no undefined. */
const given = (...args: unknown[]): unknown[] => args.slice(0, args.findLastIndex((a) => a !== undefined) + 1);
/** `ref` after an optional argument: with one, the other goes as its `empty` value, since JSON makes a gap null, which the core refuses. */
const withRef = (value: unknown, empty: unknown, ref: unknown): unknown[] => (ref === undefined ? given(value) : [value ?? empty, ref]);

contextBridge.exposeInMainWorld("bean", {
  handshake: (): Promise<Handshake> => ipcRenderer.invoke(IPC.handshake),
  launch: (req: LaunchRequest): void => ipcRenderer.send(IPC.launch, req),
  delegateStart: (req: DelegateStartRequest, mountId: string): Promise<string> => ipcRenderer.invoke(IPC.delegateStart, req, mountId),
  delegateCancel: (taskId: string): void => ipcRenderer.send(IPC.delegateCancel, taskId),
  delegateRevoke: (mountId: string): void => ipcRenderer.send(IPC.delegateRevoke, mountId),
  onDelegateEvent: (cb: (e: DelegateEvent) => void) =>
    ipcRenderer.on(IPC.delegateEvent, (_e, ev: DelegateEvent) => cb(ev)),
  // `force` is sent only when set: an older core refuses the extra argument.
  chatSproutRun: (name: string, thread: string, mountId: string, force?: boolean, cardId?: string): Promise<{ jobId?: string; reason?: string; blocked?: GuardRefusal }> =>
    ipcRenderer.invoke(IPC.chatSproutRun, name, thread, mountId, ...withRef(force === true ? true : undefined, false, cardId)),
  chatTodoDispatch: (routine: string, text: string, mode: "run" | "queue", thread: string, mountId: string, force?: boolean | string, cardId?: string): Promise<TodoDispatchAnswer | { reason: string }> =>
    ipcRenderer.invoke(IPC.chatTodoDispatch, routine, text, mode, thread, mountId, ...withRef(force || undefined, false, cardId)),
  onSproutEvent: (cb: (e: SproutPush) => void) => ipcRenderer.on(IPC.sproutEvent, (_e, ev: SproutPush) => cb(ev)),
  liveStart: (req: LiveStartRequest & LiveRef, mountId: string): Promise<LiveStartResult> => ipcRenderer.invoke(IPC.liveStart, req, mountId),
  // An absent delta is omitted, not sent as undefined: a remote core's JSON wire would make it null.
  liveSend: (sessionId: string, text: string, mountId: string, delta?: HandoffItem[], ref?: LiveRef): Promise<LiveSendResult> => ipcRenderer.invoke(IPC.liveSend, sessionId, text, mountId, ...withRef(delta, [], ref)),
  liveStop: (sessionId: string, mountId: string): void => ipcRenderer.send(IPC.liveStop, sessionId, mountId),
  liveInterrupt: (sessionId: string, mountId: string, turns: number): Promise<boolean> => ipcRenderer.invoke(IPC.liveInterrupt, sessionId, mountId, turns),
  liveBotSteer: (text: string, mountId: string): Promise<{ ok: true } | { error: string }> => ipcRenderer.invoke(IPC.liveBotSteer, text, mountId),
  liveResume: (sessionId: string, mountId: string, delta?: HandoffItem[]): Promise<LiveResumeResult> => ipcRenderer.invoke(IPC.liveResume, sessionId, mountId, ...(delta ? [delta] : [])),
  liveBoundAttach: (mountId: string): Promise<LiveBoundSnapshot> => ipcRenderer.invoke(IPC.liveBoundAttach, mountId),
  liveBoundSelect: (sessionId: string, generation: string, mountId: string): Promise<{ threadAgent: ThreadAgent } | { error: string }> =>
    ipcRenderer.invoke(IPC.liveBoundSelect, sessionId, generation, mountId),
  onLiveEvent: (cb: (e: LiveEvent) => void) =>
    ipcRenderer.on(IPC.liveEvent, (_e, ev: LiveEvent) => cb(ev)),
  planStart: (plan: InteractivePlan, mountId: string, cardId?: string): Promise<{ planId: string } | { error: string }> => ipcRenderer.invoke(IPC.planStart, ...given(plan, mountId, cardId)),
  // `stepId` = the checkpoint an approve names ("" otherwise); `generation` = the plan-state the user saw.
  planControl: (planId: string, action: PlanControl, generation: number, stepId: string, mountId: string): Promise<PlanAnswer> =>
    ipcRenderer.invoke(IPC.planControl, planId, action, generation, stepId, mountId),
  planReassign: (planId: string, stepId: string, cli: LiveCli, generation: number, mountId: string): Promise<PlanAnswer> =>
    ipcRenderer.invoke(IPC.planReassign, planId, stepId, cli, generation, mountId),
  planGraduate: (planId: string, name: string, mountId: string): Promise<PlanAnswer> => ipcRenderer.invoke(IPC.planGraduate, planId, name, mountId),
  onPlanState: (cb: (e: PlanStateEvent) => void) => ipcRenderer.on(IPC.planState, (_e, ev: PlanStateEvent) => cb(ev)),
  terminalStart: (projectPath: string, cols: number, rows: number, mountId: string, tabId: string): Promise<TerminalStartResult> =>
    ipcRenderer.invoke(IPC.terminalStart, projectPath, cols, rows, mountId, tabId),
  terminalWrite: (data: string, mountId: string, tabId: string): void => ipcRenderer.send(IPC.terminalWrite, data, mountId, tabId),
  terminalResize: (cols: number, rows: number, mountId: string, tabId: string): void => ipcRenderer.send(IPC.terminalResize, cols, rows, mountId, tabId),
  terminalAck: (chars: number, mountId: string, tabId: string): void => ipcRenderer.send(IPC.terminalAck, chars, mountId, tabId),
  terminalStop: (mountId: string, tabId?: string): Promise<void> => ipcRenderer.invoke(IPC.terminalStop, mountId, tabId),
  terminalRunning: (mountId: string, tabId?: string): Promise<string[]> => ipcRenderer.invoke(IPC.terminalRunning, mountId, tabId),
  terminalOpenLink: (url: string, mountId: string): void => ipcRenderer.send(IPC.terminalOpenLink, url, mountId),
  chatOpenPath: (raw: string, mountId: string, inEditor?: boolean): void => ipcRenderer.send(IPC.chatOpenPath, raw, mountId, inEditor),
  reportOpenPath: (raw: string): void => ipcRenderer.send(IPC.reportOpenPath, raw),
  chatPreviewFile: (raw: string, mountId: string): Promise<import("./channels.js").ChatFilePreview> =>
    ipcRenderer.invoke(IPC.chatPreviewFile, raw, mountId),
  onTerminalEvent: (cb: (e: TerminalEvent) => void) =>
    ipcRenderer.on(IPC.terminalEvent, (_e, ev: TerminalEvent) => cb(ev)),
  availableClis: (): Promise<CliName[]> => ipcRenderer.invoke(IPC.availableClis),
  detectedClis: (): Promise<CliName[]> => ipcRenderer.invoke(IPC.detectedClis),
  availableModels: (): Promise<AvailableModel[]> => ipcRenderer.invoke(IPC.availableModels),
  onCliAvailabilityChanged: (cb: () => void) =>
    ipcRenderer.on(IPC.cliAvailabilityChanged, () => cb()),
  getModelMemory: (skillName: string): Promise<string | undefined> => ipcRenderer.invoke(IPC.getModelMemory, skillName),
  setModelMemory: (skillName: string, modelId: string): Promise<void> =>
    ipcRenderer.invoke(IPC.setModelMemory, skillName, modelId),
  chatAttach: (mountId: string): void => ipcRenderer.send(IPC.chatAttach, mountId),
  chatRelease: (mountId: string): void => ipcRenderer.send(IPC.chatRelease, mountId),
  chat: (req: ChatRequest, mountId: string): Promise<ConverseResult> => ipcRenderer.invoke(IPC.chat, req, mountId),
  chatStop: (mountId: string, turnId: string): void => ipcRenderer.send(IPC.chatStop, mountId, turnId),
  chatStageImage: (data: string, mime: string, mountId: string): Promise<string> => ipcRenderer.invoke(IPC.chatStageImage, data, mime, mountId),
  onChatImageProgress: (cb: (mountId: string) => void) => ipcRenderer.on(IPC.chatImageProgress, (_e, mountId: string) => cb(mountId)),
  getModel: (): Promise<string> => ipcRenderer.invoke(IPC.getModel),
  // File/folder drags (Finder) populate dataTransfer.files, not text/uri-list — this is the
  // only way to recover an absolute path from a dropped File since Electron 32 (File.path was
  // removed). Runs entirely in the preload context, no IPC round-trip needed.
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  getTheme: (): Promise<Theme> => ipcRenderer.invoke(IPC.getTheme),
  setTheme: (t: Theme): Promise<void> => ipcRenderer.invoke(IPC.setTheme, t),
  onThemeChanged: (cb: (t: Theme) => void) =>
    ipcRenderer.on(IPC.themeChanged, (_e, t: Theme) => cb(t)),
  getChatShortcut: (): Promise<ChatShortcutState> => ipcRenderer.invoke(IPC.getChatShortcut),
  setChatShortcut: (next: string | null): Promise<ChatShortcutResult> => ipcRenderer.invoke(IPC.setChatShortcut, next),
  recordChatShortcut: (on: boolean): void => ipcRenderer.send(IPC.recordChatShortcut, on),
  onChatFocusComposer: (cb: () => void) => ipcRenderer.on(IPC.chatFocusComposer, () => cb()),
  openComponent: (kind: ComponentKind, payload?: ChatDrop | DashboardTarget | SproutsTarget): Promise<void> =>
    ipcRenderer.invoke(IPC.openComponent, kind, payload),
  onComponentDroppedUrl: (cb: (drop: ChatDrop) => void) =>
    ipcRenderer.on(IPC.componentDroppedUrl, (_e, drop: ChatDrop) => cb(drop)),
  getPendingDroppedUrl: (): Promise<ChatDrop | undefined> => ipcRenderer.invoke(IPC.getPendingDroppedUrl),
  onDashboardTarget: (cb: (t: DashboardTarget) => void) =>
    ipcRenderer.on(IPC.dashboardTarget, (_e, t: DashboardTarget) => cb(t)),
  getPendingDashboardTarget: (): Promise<DashboardTarget | undefined> => ipcRenderer.invoke(IPC.getPendingDashboardTarget),
  onSproutsTarget: (cb: (t: SproutsTarget) => void) =>
    ipcRenderer.on(IPC.sproutsTarget, (_e, t: SproutsTarget) => cb(t)),
  getPendingSproutsTarget: (): Promise<SproutsTarget | undefined> => ipcRenderer.invoke(IPC.getPendingSproutsTarget),
  moveWindowBy: (dx: number, dy: number): void => ipcRenderer.send(IPC.moveWindowBy, dx, dy),
  resizeWindowToContent: (height: number): void => ipcRenderer.send(IPC.resizeWindowToContent, height),
  setAvatarMode: (mode: AvatarMode): void => ipcRenderer.send(IPC.setAvatarMode, mode),
  onAvatarReset: (cb: () => void) => ipcRenderer.on(IPC.avatarReset, () => cb()),
  onAvatarFoldMenu: (cb: () => void) =>
    ipcRenderer.on(IPC.avatarFoldMenu, () => cb()),
  onAvatarDragLayout: (cb: (p: { x: number; y: number; tilesAbove?: boolean; bubblesBelow?: boolean; stackMax?: number }) => void) =>
    ipcRenderer.on(IPC.avatarDragLayout, (_e, p: { x: number; y: number; tilesAbove?: boolean; bubblesBelow?: boolean; stackMax?: number }) => cb(p)),
  setAvatarStatusHeight: (height: number): void => ipcRenderer.send(IPC.setAvatarStatusHeight, height),
  onTaskStatus: (cb: (jobs: TaskJob[]) => void) =>
    ipcRenderer.on(IPC.taskStatus, (_e, jobs: TaskJob[]) => cb(jobs)),
  dismissTask: (id: string): void => ipcRenderer.send(IPC.dismissTask, id),
  openChatMount: (mountId: string, chatId?: string): void => ipcRenderer.send(IPC.openChatMount, mountId, chatId),
  onShowChatMount: (cb: (mountId: string) => void) =>
    ipcRenderer.on(IPC.showChatMount, (_e, mountId: string) => cb(mountId)),
  openChatHome: (): void => ipcRenderer.send(IPC.openChatHome),
  homePending: (): Promise<number> => ipcRenderer.invoke(IPC.homePending),
  translate: (text: string): Promise<string> => ipcRenderer.invoke(IPC.translate, text),
  onChatShowHome: (cb: () => void) => ipcRenderer.on(IPC.chatShowHome, () => cb()),
  getPendingChatHome: (): Promise<boolean> => ipcRenderer.invoke(IPC.getPendingChatHome),
  openChatSynced: (surface: string, conversationId: string): void => ipcRenderer.send(IPC.openChatSynced, surface, conversationId),
  onChatShowSynced: (cb: () => void) => ipcRenderer.on(IPC.chatShowSynced, () => cb()),
  getPendingChatSynced: (): Promise<{ surface: string; conversationId: string; mountId?: string } | undefined> => ipcRenderer.invoke(IPC.getPendingChatSynced),
  runInChat: (prompt: string, label: string, noteSlug?: string, here?: boolean): void =>
    ipcRenderer.send(IPC.runInChat, { prompt, label, noteSlug, here }),
  getPendingChatPrompt: (): Promise<{ prompt: string; label: string; noteSlug?: string; here?: boolean } | undefined> =>
    ipcRenderer.invoke(IPC.getPendingChatPrompt),
  onChatPrompt: (cb: (p: { prompt: string; label: string; noteSlug?: string; here?: boolean }) => void) =>
    ipcRenderer.on(IPC.chatPrompt, (_e, p: { prompt: string; label: string; noteSlug?: string; here?: boolean }) => cb(p)),
  getPendingInterruptedRunNotices: (): Promise<InterruptedRunNotice[] | undefined> =>
    ipcRenderer.invoke(IPC.getPendingInterruptedRunNotices),
  onInterruptedRunNotice: (cb: (notices: InterruptedRunNotice[]) => void) =>
    ipcRenderer.on(IPC.interruptedRunNotice, (_e, notices: InterruptedRunNotice[]) => cb(notices)),
  listSkills: (): Promise<Skill[]> => ipcRenderer.invoke(IPC.listSkills),
  listProjects: (): Promise<Project[]> => ipcRenderer.invoke(IPC.listProjects),
  saveProjects: (projects: Project[]): Promise<void> => ipcRenderer.invoke(IPC.saveProjects, projects),
  pickProjectFolder: (): Promise<string | undefined> => ipcRenderer.invoke(IPC.pickProjectFolder),
  pickTerminalApp: (): Promise<string | undefined> => ipcRenderer.invoke(IPC.pickTerminalApp),
  pickEditorApp: (): Promise<string | undefined> => ipcRenderer.invoke(IPC.pickEditorApp),
  revealInFinder: (path: string): void => ipcRenderer.send(IPC.revealInFinder, path),
  saveSkill: (name: string, body: string, ref?: RoomRef): Promise<void> => ipcRenderer.invoke(IPC.saveSkill, name, body, ...given(ref)),
  deleteSkill: (name: string): Promise<void> => ipcRenderer.invoke(IPC.deleteSkill, name),
  getPersona: (): Promise<Persona> => ipcRenderer.invoke(IPC.getPersona),
  savePersona: (p: Persona): Promise<void> => ipcRenderer.invoke(IPC.savePersona, p),
  onPersonaChanged: (cb: (name: string) => void): (() => void) => {
    const h = (_e: unknown, name: string) => cb(name);
    ipcRenderer.on(IPC.personaChanged, h);
    return () => { ipcRenderer.removeListener(IPC.personaChanged, h); };
  },
  getConfig: (): Promise<ConfigView> => ipcRenderer.invoke(IPC.getConfig),
  saveConfig: (update: ConfigUpdate): Promise<void> => ipcRenderer.invoke(IPC.saveConfig, update),
  getAppInfo: (): Promise<AppInfo> => ipcRenderer.invoke(IPC.getAppInfo),
  quitApp: (): void => ipcRenderer.send(IPC.quit),
  checkForUpdate: (): Promise<UpdateStatus> => ipcRenderer.invoke(IPC.checkForUpdate),
  installUpdate: (): Promise<InstallUpdateResult | undefined> => ipcRenderer.invoke(IPC.installUpdate),
  openUpdateReleasePage: (): void => ipcRenderer.send(IPC.openUpdateReleasePage),
  coreList: (): Promise<CoreListing> => ipcRenderer.invoke(IPC.coreList),
  coreAdd: (host: string, container?: string): Promise<{ id: string } | { error: string }> => ipcRenderer.invoke(IPC.coreAdd, host, container),
  coreRemove: (id: string): Promise<void> => ipcRenderer.invoke(IPC.coreRemove, id),
  coreSwitch: (id: string): Promise<CoreSwitchOutcome> => ipcRenderer.invoke(IPC.coreSwitch, id),
  coreStatus: (): Promise<CoreStatus> => ipcRenderer.invoke(IPC.coreStatus),
  onCoreStatus: (cb: (s: CoreStatus) => void) => ipcRenderer.on(IPC.coreStatusChanged, (_e, s: CoreStatus) => cb(s)),
  onAwayChanged: (cb: (bots: ChatopsBot[]) => void) => ipcRenderer.on(IPC.awayChanged, (_e, bots: ChatopsBot[]) => cb(bots)),
  coreTakeBack: (): void => ipcRenderer.send(IPC.coreTakeBack),
  coreTakeOver: (): void => ipcRenderer.send(IPC.coreTakeOver),
  coreUpdateStatus: (): Promise<CoreUpdateStatus> => ipcRenderer.invoke(IPC.coreUpdateStatus),
  coreUpdateApply: (force: boolean): Promise<RemoteUpdateResult> => ipcRenderer.invoke(IPC.coreUpdateApply, force),
  chatCloseKept: (requestId: number): void => ipcRenderer.send(IPC.chatCloseKept, requestId),
  chatCloseStopping: (requestId: number): void => ipcRenderer.send(IPC.chatCloseStopping, requestId),
  listNotes: (opts?: { includeArchived?: boolean }): Promise<Note[]> => ipcRenderer.invoke(IPC.listNotes, opts),
  saveNote: (draft: NoteDraft, images?: ImageAttachment[], ref?: RoomRef): Promise<string> => ipcRenderer.invoke(IPC.saveNote, draft, ...withRef(images, [], ref)),
  saveNoteImage: (bytes: Uint8Array): Promise<string> => ipcRenderer.invoke(IPC.saveNoteImage, bytes),
  noteImage: (id: string): Promise<string | undefined> => ipcRenderer.invoke(IPC.noteImage, id),
  archiveNote: (slug: string): Promise<void> => ipcRenderer.invoke(IPC.archiveNote, slug),
  restoreNote: (slug: string): Promise<void> => ipcRenderer.invoke(IPC.restoreNote, slug),
  purgeNote: (slug: string): Promise<void> => ipcRenderer.invoke(IPC.purgeNote, slug),
  starNote: (slug: string, starred: boolean): Promise<void> => ipcRenderer.invoke(IPC.starNote, slug, starred),
  noteHistory: (slug: string): Promise<Note[]> => ipcRenderer.invoke(IPC.noteHistory, slug),
  skillProposalsList: (): Promise<{ pending: SkillProposalView[]; applied: SkillProposalView[] }> => ipcRenderer.invoke(IPC.skillProposalsList),
  skillProposalsApprove: (id: string): Promise<ProposalOutcome> => ipcRenderer.invoke(IPC.skillProposalsApprove, id),
  skillProposalsReject: (id: string): Promise<ProposalOutcome> => ipcRenderer.invoke(IPC.skillProposalsReject, id),
  skillProposalsUndo: (id: string): Promise<ProposalOutcome> => ipcRenderer.invoke(IPC.skillProposalsUndo, id),
  routinesList: (): Promise<Routine[]> => ipcRenderer.invoke(IPC.routinesList),
  routinesSave: (routine: RoutineSave): Promise<void> => ipcRenderer.invoke(IPC.routinesSave, routine),
  routinesDelete: (name: string): Promise<void> => ipcRenderer.invoke(IPC.routinesDelete, name),
  routinesState: (): Promise<Record<string, RoutineStateView>> => ipcRenderer.invoke(IPC.routinesState),
  routinesAttempts: (runId: string): Promise<StepAttemptView[]> => ipcRenderer.invoke(IPC.routinesAttempts, runId),
  boardList: (query: BoardQuery): Promise<BoardPage> => ipcRenderer.invoke(IPC.boardList, query),
  boardSet: (change: OwnerSignalMutation): Promise<BoardSetResult> => ipcRenderer.invoke(IPC.boardSet, change),
  groupHold: (change: GroupHoldMutation): Promise<GroupHoldAnswer> => ipcRenderer.invoke(IPC.groupHold, change),
  workList: (filter: WorkListFilter, cursor?: string): Promise<WorkPage> => ipcRenderer.invoke(IPC.workList, filter, cursor),
  workGet: (id: string): Promise<WorkDetail> => ipcRenderer.invoke(IPC.workGet, id),
  workAct: (id: string, action: WorkAction): Promise<WorkActResult> => ipcRenderer.invoke(IPC.workAct, id, action),
  workFile: (id: string, fileId: string): Promise<WorkFileData> => ipcRenderer.invoke(IPC.workFile, id, fileId),
  workFileReveal: (id: string, fileId: string): Promise<boolean> => ipcRenderer.invoke(IPC.workFileReveal, id, fileId),
  routinesDropHeld: (name: string, slotAt: string): Promise<boolean> => ipcRenderer.invoke(IPC.routinesDropHeld, name, slotAt),
  // `force` rides only when exactly true: an older core refuses the extra argument.
  routinesRunNow: (name: string, force?: boolean): Promise<Admission> => ipcRenderer.invoke(IPC.routinesRunNow, name, ...(force === true ? [true] : [])),
  routinesRetryLast: (name: string, runId: string, force?: boolean): Promise<Admission> => ipcRenderer.invoke(IPC.routinesRetryLast, name, runId, ...(force === true ? [true] : [])),
  routinesPause: (name: string, opts: SproutPauseRequest): Promise<SproutPauseResult> => ipcRenderer.invoke(IPC.routinesPause, name, opts),
  routinesRunOnce: (name: string, request: SproutRunOnceRequest, ref?: RoomRef): Promise<SproutRunOnceResult> => ipcRenderer.invoke(IPC.routinesRunOnce, name, request, ...given(ref)),
  routineStop: (name: string, run?: string): Promise<void> => ipcRenderer.invoke(IPC.routineStop, name, ...(run === undefined ? [] : [run])),
  routinesCheckNow: (name: string, force?: boolean, ref?: RoomRef): Promise<WatchCheckResult> => ipcRenderer.invoke(IPC.routinesCheckNow, name, ...withRef(force === true ? true : undefined, false, ref)),
  routinesPreviewWatch: (watch: RoutineWatch): Promise<WatchItem[]> => ipcRenderer.invoke(IPC.routinesPreviewWatch, watch),
  routinesEnableWatch: (name: string, queueExisting: boolean): Promise<{ count: number; alreadyEnabled?: true }> => ipcRenderer.invoke(IPC.routinesEnableWatch, name, queueExisting),
  routinesSinkRecipients: (): Promise<SinkRecipients> => ipcRenderer.invoke(IPC.routinesSinkRecipients),
  routinesDraftBrief: (sentence: string, previous?: RoutineBrief): Promise<BriefDraft> => ipcRenderer.invoke(IPC.routinesDraftBrief, sentence, previous),
  routinesBuild: (brief: RoutineBrief): Promise<void> => ipcRenderer.invoke(IPC.routinesBuild, brief),
  routinesBuilds: (): Promise<RoutineBuildView[]> => ipcRenderer.invoke(IPC.routinesBuilds),
  routinesCancelBuild: (name: string): Promise<void> => ipcRenderer.invoke(IPC.routinesCancelBuild, name),
  routinesDismissBuild: (name: string): Promise<void> => ipcRenderer.invoke(IPC.routinesDismissBuild, name),
  todosList: (routine: string): Promise<TodoItem[]> => ipcRenderer.invoke(IPC.todosList, routine),
  todosListAll: (): Promise<TodoItem[]> => ipcRenderer.invoke(IPC.todosListAll),
  todosAdd: (routine: string, text: string): Promise<TodoItem> => ipcRenderer.invoke(IPC.todosAdd, routine, text),
  todosEdit: (id: string, text: string): Promise<void> => ipcRenderer.invoke(IPC.todosEdit, id, text),
  todosDelete: (id: string): Promise<void> => ipcRenderer.invoke(IPC.todosDelete, id),
  todosReorder: (id: string, newOrder: number): Promise<void> => ipcRenderer.invoke(IPC.todosReorder, id, newOrder),
  todosClearFinished: (routine: string): Promise<void> => ipcRenderer.invoke(IPC.todosClearFinished, routine),
  todosRetry: (id: string): Promise<void> => ipcRenderer.invoke(IPC.todosRetry, id),
  listSeeds: (): Promise<MindItem[]> => ipcRenderer.invoke(IPC.listSeeds),
  resolveSeed: (id: string, status: "done" | "dismissed", version: number, reason?: DismissReason): Promise<MindItem | undefined> =>
    ipcRenderer.invoke(IPC.resolveSeed, id, status, version, reason),
  undoSeed: (id: string, version: number): Promise<MindItem | undefined> => ipcRenderer.invoke(IPC.undoSeed, id, version),
  editSeed: (id: string, text: string, version: number): Promise<MindItem | undefined> => ipcRenderer.invoke(IPC.editSeed, id, text, version),
  snoozeSeed: (id: string, action: "tomorrow" | "next-week" | "wake", version: number): Promise<MindItem | undefined> => ipcRenderer.invoke(IPC.snoozeSeed, id, action, version),
  listReminders: (): Promise<ReminderView[]> => ipcRenderer.invoke(IPC.listReminders),
  cancelReminder: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.cancelReminder, id),
  shiftReminder: (id: string, action: "skip" | "resume", at: string): Promise<ReminderShiftResult> => ipcRenderer.invoke(IPC.shiftReminder, id, action, at),
  listMemories: (): Promise<Memory[]> => ipcRenderer.invoke(IPC.listMemories),
  appendMemories: (additions: Memory[]): Promise<void> => ipcRenderer.invoke(IPC.appendMemories, additions),
  updateMemory: (id: string, text: string): Promise<void> => ipcRenderer.invoke(IPC.updateMemory, id, text),
  deleteMemories: (ids: string[]): Promise<number> => ipcRenderer.invoke(IPC.deleteMemories, ids),
  updateMemoryCategory: (id: string, category: string | null): Promise<void> => ipcRenderer.invoke(IPC.updateMemoryCategory, id, category),
  renameMemoryCategory: (from: string, to: string): Promise<number> => ipcRenderer.invoke(IPC.renameMemoryCategory, from, to),
  memoryOwnerIds: (): Promise<string[]> => ipcRenderer.invoke(IPC.memoryOwnerIds),
  rememberOnClose: (transcript: CloseTurn[], opts: { incognito: boolean; rejected: string[]; mountId: string }): void =>
    ipcRenderer.send(IPC.rememberOnClose, transcript, opts),
  setChatIncognito: (on: boolean, mountId: string): void => ipcRenderer.send(IPC.chatIncognito, on, mountId),
  chatThreadSave: (req: ChatThreadSaveRequest, mountId: string): Promise<ChatThreadAck | undefined> =>
    ipcRenderer.invoke(IPC.chatThreadSave, req, mountId),
  chatThreadGet: (id: string, mountId: string): Promise<PendingChatThread> => ipcRenderer.invoke(IPC.chatThreadGet, id, mountId),
  chatMainSince: (cursor: number, mountId: string): Promise<MainPull> => ipcRenderer.invoke(IPC.chatMainSince, cursor, mountId),
  chatBoundSince: (cursor: number, generation: string, mountId: string): Promise<BoundPull> =>
    ipcRenderer.invoke(IPC.chatBoundSince, cursor, generation, mountId),
  chatUnbind: (generation: string, mountId: string): Promise<UnbindReply> => ipcRenderer.invoke(IPC.chatUnbind, generation, mountId),
  chatReconnect: (conversationId: string, mountId: string): Promise<ReconnectReply> => ipcRenderer.invoke(IPC.chatReconnect, conversationId, mountId),
  chatAdopt: (conversationId: string, mountId: string): Promise<PendingChatThread> => ipcRenderer.invoke(IPC.chatAdopt, conversationId, mountId),
  chatGatherContext: (anchor: TaskAnchor, mountId: string): Promise<TaskContext> => ipcRenderer.invoke(IPC.chatGatherContext, anchor, mountId),
  chatReact: (req: ChatReactRequest, mountId: string): Promise<ReactionOutcome> => ipcRenderer.invoke(IPC.chatReact, req, mountId),
  onChatMainChanged: (cb: (mountId: string) => void) => ipcRenderer.on(IPC.chatMainChanged, (_e, mountId: string) => cb(mountId)),
  roomSubscribe: (chatId: string, opts: RoomSubscribe): Promise<RoomSubscribed> => ipcRenderer.invoke(IPC.roomSubscribe, chatId, opts),
  roomLoadOlder: (cursor: RoomCursor, beforeItemId: string, limit: number): Promise<RoomPage> => ipcRenderer.invoke(IPC.roomLoadOlder, cursor, beforeItemId, limit),
  roomUnsubscribe: (key: RoomKey, mountId: string): Promise<{ ok: true }> => ipcRenderer.invoke(IPC.roomUnsubscribe, key, mountId),
  roomIntent: (req: RoomIntentRequest): Promise<RoomIntentReply> => ipcRenderer.invoke(IPC.roomIntent, req),
  homeMarkSeen: (upToPostId: string): Promise<{ pending: number }> => ipcRenderer.invoke(IPC.homeMarkSeen, upToPostId),
  onRoomChanged: (cb: (m: RoomPush) => void) => ipcRenderer.on(IPC.roomChanged, (_e, m: RoomPush) => cb(m)),
  onRoomListChanged: (cb: (e: RoomListChange) => void) => ipcRenderer.on(IPC.roomListChanged, (_e, ev: RoomListChange) => cb(ev)),
  onRoomDeleted: (cb: (e: RoomDeleted) => void) => ipcRenderer.on(IPC.roomDeleted, (_e, ev: RoomDeleted) => cb(ev)),
  chatThreadList: (): Promise<DesktopChatListing[]> => ipcRenderer.invoke(IPC.chatThreadList),
  chatThreadSearch: (query: string): Promise<DesktopChatHit[]> => ipcRenderer.invoke(IPC.chatThreadSearch, query),
  chatThreadDelete: (id: string, opts?: { force?: boolean }): Promise<ThreadDeleteReply> => ipcRenderer.invoke(IPC.chatThreadDelete, id, ...(opts ? [opts] : [])),
  chatThreadStar: (id: string, starred: boolean): Promise<string | undefined> => ipcRenderer.invoke(IPC.chatThreadStar, id, starred),
  chatThreadRename: (id: string, title: string): Promise<string | undefined> => ipcRenderer.invoke(IPC.chatThreadRename, id, title),
  chatThreadGroup: (ids: string[], name: string | null): Promise<string[]> => ipcRenderer.invoke(IPC.chatThreadGroup, ids, name),
  chatThreadGroupRename: (from: string, to: string): Promise<string[]> => ipcRenderer.invoke(IPC.chatThreadGroupRename, from, to),
  syncedChatList: (): Promise<SyncedChatListing[]> => ipcRenderer.invoke(IPC.syncedChatList),
  syncedChatGet: (surface: string, conversationId: string, mountId: string): Promise<SyncedChatRow[]> =>
    ipcRenderer.invoke(IPC.syncedChatGet, surface, conversationId, mountId),
  syncedChatSend: (surface: string, conversationId: string, text: string, mountId: string): Promise<SyncedSendResult> =>
    ipcRenderer.invoke(IPC.syncedChatSend, surface, conversationId, text, mountId),
  syncedChatResume: (surface: string, conversationId: string, mountId: string): Promise<SyncedSendResult> =>
    ipcRenderer.invoke(IPC.syncedChatResume, surface, conversationId, mountId),
  deskContinue: (req: DeskContinueRequest, mountId: string): Promise<DeskContinueReply> =>
    ipcRenderer.invoke(IPC.deskContinue, req, mountId),
  deskContinueLink: (req: DeskContinueLinkRequest, mountId: string): Promise<DeskLinkReply> =>
    ipcRenderer.invoke(IPC.deskContinueLink, req, mountId),
  deskContinueRelink: (mountId: string): Promise<DeskLinkReply> => ipcRenderer.invoke(IPC.deskContinueRelink, mountId),
  onSyncedChatEvent: (cb: (e: SyncedChatEvent) => void) =>
    ipcRenderer.on(IPC.syncedChatEvent, (_e, ev: SyncedChatEvent) => cb(ev)),
  onMemoryUpdated: (cb: (saved: Array<{ id: string; text: string; category?: string }>, mountId: string) => void) =>
    ipcRenderer.on(IPC.memoryUpdated, (_e, p: { saved: Array<{ id: string; text: string; category?: string }>; mountId: string }) => cb(p.saved, p.mountId)),
  getMemoryBatch: (): Promise<MemoryBatch | undefined> => ipcRenderer.invoke(IPC.getMemoryBatch),
  undoMemoryBatch: (): Promise<number> => ipcRenderer.invoke(IPC.undoMemoryBatch),
  getLastDream: (): Promise<DreamDigest | undefined> => ipcRenderer.invoke(IPC.getLastDream),
  undoLastDream: (): Promise<{ restored: number; skipped: number }> => ipcRenderer.invoke(IPC.undoLastDream),
  dreamDetails: (): Promise<{ before: string[]; after?: string }[]> => ipcRenderer.invoke(IPC.dreamDetails),
  onReviewBeforeClose: (cb: (req: ChatCloseRequest) => void) => ipcRenderer.on(IPC.reviewBeforeClose, (_e, req: ChatCloseRequest) => cb(req)),
  allowChatClose: (requestId: number): void => ipcRenderer.send(IPC.allowChatClose, requestId),
  hideChat: (requestId: number): void => ipcRenderer.send(IPC.hideChat, requestId),
  claimChatClose: (requestId: number): Promise<boolean> => ipcRenderer.invoke(IPC.claimChatClose, requestId),
  showChatForReview: (requestId: number): void => ipcRenderer.send(IPC.showChatForReview, requestId),
  chatopsStatus: (): Promise<Record<ChatopsBot, ChatopsState>> => ipcRenderer.invoke(IPC.chatopsStatus),
  destinationsList: (): Promise<DestinationView[]> => ipcRenderer.invoke(IPC.destinationsList),
  destinationsName: (surface: string, conversationId: string, alias: string): Promise<AliasResult> =>
    ipcRenderer.invoke(IPC.destinationsName, surface, conversationId, alias),
  destinationsClear: (surface: string, conversationId: string): Promise<AliasResult> =>
    ipcRenderer.invoke(IPC.destinationsClear, surface, conversationId),
  destinationsRetarget: (alias: string, surface: string, conversationId: string): Promise<AliasResult> =>
    ipcRenderer.invoke(IPC.destinationsRetarget, alias, surface, conversationId),
  destinationsNameRaw: (surface: string, conversationId: string, alias: string): Promise<NameRawResult> =>
    ipcRenderer.invoke(IPC.destinationsNameRaw, surface, conversationId, alias),
  channelProjectsList: (): Promise<ChannelScopeView[]> => ipcRenderer.invoke(IPC.channelProjectsList),
  channelProjectsSet: (surface: "discord" | "teams", scopeId: string, projectPaths: string[]): Promise<ChannelScopeView[]> =>
    ipcRenderer.invoke(IPC.channelProjectsSet, surface, scopeId, projectPaths),
  sendToDestination: (proposalId: string, optionId: string, mountId: string): Promise<SendResult> =>
    ipcRenderer.invoke(IPC.sendToDestination, proposalId, optionId, mountId),
  routineDraftSave: (id: string, mountId: string): Promise<RoutineDraftResult> => ipcRenderer.invoke(IPC.routineDraftSave, id, mountId),
  chatBoardConfirm: (answer: string | { cancel: string }, mountId: string): Promise<CoordinationAnswer> => ipcRenderer.invoke(IPC.chatBoardConfirm, answer, mountId),
  chatGroupPauseConfirm: (answer: string | { cancel: string }, mountId: string): Promise<CoordinationAnswer> => ipcRenderer.invoke(IPC.chatGroupPauseConfirm, answer, mountId),
  chatopsStart: (bot: ChatopsBot): Promise<void> => ipcRenderer.invoke(IPC.chatopsStart, bot),
  chatopsStop: (bot: ChatopsBot): Promise<void> => ipcRenderer.invoke(IPC.chatopsStop, bot),
  onChatopsEvent: (cb: (e: ChatopsEvent) => void) =>
    ipcRenderer.on(IPC.chatopsEvent, (_e, ev: ChatopsEvent) => cb(ev)),
});
