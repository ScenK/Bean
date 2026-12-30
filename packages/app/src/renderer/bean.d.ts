import type {
  ChatRequest, ConverseResult, Skill, Project, Persona, LaunchRequest, CliName,
  Memory, ChatTurn, DreamDigest, Note, NoteDraft, AvailableModel, Routine, RoutineSave, TodoItem, ImageAttachment,
  RoutineBrief, RoutineWatch, WatchItem, ProposalOutcome, MindItem, DismissReason, ReminderShiftResult, ReminderView,
  TaskAnchor, TaskContext, SproutPauseRequest, SproutPauseResult, SproutRunOnceRequest, SproutRunOnceResult,
  WorkAction, WorkActResult, WorkDetail, WorkFileData, WorkListFilter, WorkPage,
} from "@bean/core";
import type { Theme, ChatShortcutState, ChatShortcutResult, ComponentKind, DashboardTarget, SproutsTarget, ChatDrop, AvatarMode, ConfigView, ConfigUpdate, AppInfo, UpdateStatus, InstallUpdateResult, CoreListing, CoreStatus, CoreSwitchOutcome, CoreUpdateStatus, RemoteUpdateResult, ChatCloseRequest } from "../channels.js";
import type { Handshake, DelegateEvent, DelegateStartRequest, HandoffItem, LiveBoundSnapshot, LiveEvent, ThreadAgent, LiveResumeResult, LiveSendResult, LiveStartRequest, LiveStartResult, TaskJob, ChatThreadSaveRequest, ChatThreadAck, PendingChatThread, MainPull, BoundPull, UnbindReply, ReconnectReply, SproutPush, TodoDispatchAnswer, ChatReactRequest, ThreadDeleteReply, LiveRef, RoomCursor, RoomDeleted, RoomIntentReply, RoomIntentRequest, RoomKey, RoomListChange, RoomPage, RoomPush, RoomRef, RoomSubscribe, RoomSubscribed } from "@bean/host";
import type { TerminalEvent, TerminalStartResult } from "../terminal-tasks.js";
import type { ChatopsBot, ChatopsEvent, ChatopsState } from "@bean/host";
import type { InterruptedRunNotice } from "../ipc.js";
import type { BoardPage, BoardQuery, BoardSetResult, GroupHoldAnswer, SkillProposalView, StepAttemptView, Admission, RoutineStateView, SinkRecipients, BriefDraft, MemoryBatch, CloseTurn, RoutineBuildView, DestinationView, ChannelScopeView, NameRawResult, SendResult, RoutineDraftResult } from "@bean/host";
import type { SyncedChatRow } from "@bean/core";
import type { SyncedChatEvent, SyncedChatListing, SyncedSendResult } from "@bean/host";
import type { DeskContinueLinkRequest, DeskContinueReply, DeskContinueRequest, DeskLinkReply } from "@bean/host";
import type { PlanAnswer, PlanControl, PlanStateEvent } from "@bean/host";
import type { InteractivePlan, LiveCli } from "@bean/core";
import type { AliasResult, ReactionOutcome } from "@bean/core";
import type { CoordinationAnswer, GuardRefusal, DesktopChatHit, DesktopChatListing, GroupHoldMutation, OwnerSignalMutation, WatchCheckResult } from "@bean/core";

declare global {
  interface Window {
    bean: {
      /** The host's contract version, core version, platform and capabilities (channel-contract.ts). */
      handshake(): Promise<Handshake>;
      launch(req: LaunchRequest): void;
      delegateStart(req: DelegateStartRequest, mountId: string): Promise<string>;
      delegateCancel(taskId: string): void;
      /** Dismiss / End: this chat's task grant ends (follow-ups get a card again). */
      delegateRevoke(mountId: string): void;
      onDelegateEvent(cb: (e: DelegateEvent) => void): void;
      /** A sprout card's Run (#921): resolves at admission — `jobId`, or `reason` it didn't start (`blocked` = a
       * hold's own words). `force` (#1673) = past a hold, once: only for a core that supports `chatBoardConfirm`. */
      chatSproutRun(name: string, thread: string, mountId: string, force?: boolean, cardId?: string): Promise<{ jobId?: string; reason?: string; blocked?: GuardRefusal }>;
      /** A todo card's Run now / Queue (#923): `jobId` names the dispatch its result returns under.
       * `force` as in `chatSproutRun`; it runs the task a held Run now queued, not a second one. */
      chatTodoDispatch(routine: string, text: string, mode: "run" | "queue", thread: string, mountId: string, force?: boolean | string, cardId?: string): Promise<TodoDispatchAnswer | { reason: string }>;
      /** A sprout run this chat started has ended (its result turn's text). */
      onSproutEvent(cb: (e: SproutPush) => void): void;
      /** Start an agent session in this chat (mount); history is handed over as quoted context. */
      liveStart(req: LiveStartRequest & LiveRef, mountId: string): Promise<LiveStartResult>;
      /** Undefined = sent; otherwise why it wasn't (e.g. the next-turn queue is full). */
      liveSend(sessionId: string, text: string, mountId: string, delta?: HandoffItem[], ref?: LiveRef): Promise<LiveSendResult>;
      liveStop(sessionId: string, mountId: string): void;
      /** Stop the running turn, keep the session. `turns` = the `turn` events this chat has seen, so a
       * press that lands after that turn already ended is dropped. False = nothing was stopped. */
      liveInterrupt(sessionId: string, mountId: string, turns: number): Promise<boolean>;
      /** #1589: a message (or `stop`) to the session the Discord bot holds in this chat's adopted thread. */
      liveBotSteer(text: string, mountId: string): Promise<{ ok: true } | { error: string }>;
      /** Continue live from a finished delegate card: only the receipt's session id goes over. */
      liveResume(sessionId: string, mountId: string, delta?: HandoffItem[]): Promise<LiveResumeResult>;
      /** A linked chat's mount takes back its detached agent sessions (#1582). */
      liveBoundAttach(mountId: string): Promise<LiveBoundSnapshot>;
      /** Steer from Discord (#1583): which of a linked chat's sessions Discord steers. */
      liveBoundSelect(sessionId: string, generation: string, mountId: string): Promise<{ threadAgent: ThreadAgent } | { error: string }>;
      onLiveEvent(cb: (e: LiveEvent) => void): void;
      /** A confirmed PlanCard (#1455): the host re-validates it (never in Home) and runs it. */
      planStart(plan: InteractivePlan, mountId: string, cardId?: string): Promise<{ planId: string } | { error: string }>;
      /** Pause / Resume / Retry / Skip / Stop / Approve (a push checkpoint, `stepId`) / Undo the note, on plan `planId`. */
      planControl(planId: string, action: PlanControl, generation: number, stepId: string, mountId: string): Promise<PlanAnswer>;
      /** Give the paused step `stepId`, whose agent failed, to `cli` (#1849): the plan goes on under a new id (`replaces`). */
      planReassign(planId: string, stepId: string, cli: LiveCli, generation: number, mountId: string): Promise<PlanAnswer>;
      /** Save a finished plan as a disabled, schedule-pending Sprout. */
      planGraduate(planId: string, name: string, mountId: string): Promise<PlanAnswer>;
      onPlanState(cb: (e: PlanStateEvent) => void): void;
      /** A login shell in one of this chat's tabs (tabId: a renderer-made UUID; at most 4 per chat):
       * "" = Bean's scratch workspace; a project no longer configured opens there too. */
      terminalStart(projectPath: string, cols: number, rows: number, mountId: string, tabId: string): Promise<TerminalStartResult>;
      terminalWrite(data: string, mountId: string, tabId: string): void;
      terminalResize(cols: number, rows: number, mountId: string, tabId: string): void;
      /** Output chars the tab has rendered — main pauses its shell past a watermark until acked. */
      terminalAck(chars: number, mountId: string, tabId: string): void;
      /** One tab, or every tab of the chat when none is named; resolves once the shells and their jobs are gone. */
      terminalStop(mountId: string, tabId?: string): Promise<void>;
      /** The commands in this chat's terminals' (or one tab's) foreground right now (main re-checks); idle shells left out. */
      terminalRunning(mountId: string, tabId?: string): Promise<string[]>;
      /** http(s) only; anything else is ignored. */
      terminalOpenLink(url: string, mountId: string): void;
      /** A Cmd+clicked path from the chat: main validates and resolves it, then opens a directory in
       * Finder, HTML and video in their default app, any other file in the configured editor, or
       * reveals it. Invalid or missing = ignored. `inEditor` = the editor for HTML and video too. */
      chatOpenPath(raw: string, mountId: string, inEditor?: boolean): void;
      /** The same open for a local link in a sprout report; relative paths are ignored. */
      reportOpenPath(raw: string): void;
      /** Read-only preview for a clicked `file://` or path link in the chat (works on remote cores too). */
      chatPreviewFile(raw: string, mountId: string): Promise<import("../channels.js").ChatFilePreview>;
      onTerminalEvent(cb: (e: TerminalEvent) => void): void;
      availableClis(): Promise<CliName[]>;
      detectedClis(): Promise<CliName[]>;
      availableModels(): Promise<AvailableModel[]>;
      onCliAvailabilityChanged(cb: () => void): void;
      getModelMemory(skillName: string): Promise<string | undefined>;
      setModelMemory(skillName: string, modelId: string): Promise<void>;
      /** A chat session (mount id, a UUID) starts / ends in this window; every per-chat request names one. */
      chatAttach(mountId: string): void;
      chatRelease(mountId: string): void;
      chat(req: ChatRequest, mountId: string): Promise<ConverseResult>;
      /** Stop that chat's running Bean turn — ignored unless `turnId` is the one running; its `chat()` then resolves `stopped`. */
      chatStop(mountId: string, turnId: string): void;
      onChatImageProgress(cb: (mountId: string) => void): void;
      /** Writes a pasted/dragged image (base64) to a private temp file for an agent to read; its path. */
      chatStageImage(data: string, mime: string, mountId: string): Promise<string>;
      getModel(): Promise<string>;
      getPathForFile(file: File): string;
      getTheme(): Promise<Theme>;
      setTheme(t: Theme): Promise<void>;
      onThemeChanged(cb: (t: Theme) => void): void;
      getChatShortcut(): Promise<ChatShortcutState>;
      /** null = Off. Rejects an invalid combination or a failed save. */
      setChatShortcut(next: string | null): Promise<ChatShortcutResult>;
      /** Recording started (Bean lets go of its shortcut) or was cancelled (it takes it back). */
      recordChatShortcut(on: boolean): void;
      onChatFocusComposer(cb: () => void): void;
      openComponent(kind: ComponentKind, payload?: ChatDrop | DashboardTarget | SproutsTarget): Promise<void>;
      onComponentDroppedUrl(cb: (drop: ChatDrop) => void): void;
      getPendingDroppedUrl(): Promise<ChatDrop | undefined>;
      onDashboardTarget(cb: (t: DashboardTarget) => void): void;
      getPendingDashboardTarget(): Promise<DashboardTarget | undefined>;
      onSproutsTarget(cb: (t: SproutsTarget) => void): void;
      getPendingSproutsTarget(): Promise<SproutsTarget | undefined>;
      moveWindowBy(dx: number, dy: number): void;
      resizeWindowToContent(height: number): void;
      setAvatarMode(mode: AvatarMode): void;
      onAvatarReset(cb: () => void): void;
      onAvatarFoldMenu(cb: () => void): void;
      onAvatarDragLayout(cb: (p: { x: number; y: number; tilesAbove?: boolean; bubblesBelow?: boolean; stackMax?: number }) => void): void;
      setAvatarStatusHeight(height: number): void;
      onTaskStatus(cb: (jobs: TaskJob[]) => void): void;
      dismissTask(id: string): void;
      /** Focus the chat window and show the chat (mount) that owns a bubble's task. */
      openChatMount(mountId: string, chatId?: string): void;
      onShowChatMount(cb: (mountId: string) => void): void;
      /** Open the chat window on Home (the Home bubble's click). */
      openChatHome(): void;
      /** How many Home posts are pending (the job feed keeps it current after this first read). */
      homePending(): Promise<number>;
      /** A message translated Chinese ↔ English on Bean's model (#1321); rejects over 20,000 chars. */
      translate(text: string): Promise<string>;
      onChatShowHome(cb: () => void): void;
      /** Whether this (just opened) chat window should start on Home; consumed by the call. */
      getPendingChatHome(): Promise<boolean>;
      /** Open the chat window on a Discord/Teams synced chat (a bot live session bubble's click), or on a saved
       * `desktop` chat by its id (a work's Open chat). */
      openChatSynced(surface: "discord" | "teams" | "desktop", conversationId: string): void;
      /** A synced chat is pending for this window: claim it with getPendingChatSynced. */
      onChatShowSynced(cb: () => void): void;
      /** The synced chat this (just opened) chat window should start on; consumed by the call. */
      getPendingChatSynced(): Promise<{ surface: "discord" | "teams" | "desktop"; conversationId: string; mountId?: string } | undefined>;
      runInChat(prompt: string, label: string, noteSlug?: string, here?: boolean): void;
      getPendingChatPrompt(): Promise<{ prompt: string; label: string; noteSlug?: string; here?: boolean } | undefined>;
      onChatPrompt(cb: (p: { prompt: string; label: string; noteSlug?: string; here?: boolean }) => void): void;
      getPendingInterruptedRunNotices(): Promise<InterruptedRunNotice[] | undefined>;
      onInterruptedRunNotice(cb: (notices: InterruptedRunNotice[]) => void): void;
      listSkills(): Promise<Skill[]>;
      listProjects(): Promise<Project[]>;
      saveProjects(projects: Project[]): Promise<void>;
      pickProjectFolder(): Promise<string | undefined>;
      pickTerminalApp(): Promise<string | undefined>;
      pickEditorApp(): Promise<string | undefined>;
      revealInFinder(path: string): void;
      saveSkill(name: string, body: string, ref?: RoomRef): Promise<void>;
      deleteSkill(name: string): Promise<void>;
      getPersona(): Promise<Persona>;
      savePersona(p: Persona): Promise<void>;
      onPersonaChanged(cb: (name: string) => void): () => void;
      getConfig(): Promise<ConfigView>;
      saveConfig(update: ConfigUpdate): Promise<void>;
      getAppInfo(): Promise<AppInfo>;
      quitApp(): void;
      checkForUpdate(): Promise<UpdateStatus>;
      installUpdate(): Promise<InstallUpdateResult | undefined>;
      openUpdateReleasePage(): void;
      /** Cores panel (#811): the saved cores and which one is selected. */
      coreList(): Promise<CoreListing>;
      /** Saves a remote core (`user@host`, optional Docker container); doesn't switch to it. */
      coreAdd(host: string, container?: string): Promise<{ id: string } | { error: string }>;
      coreRemove(id: string): Promise<void>;
      /** Switch to a core ("local" = this Mac): the chat window's Keep/Stop review, then Bean restarts. */
      coreSwitch(id: string): Promise<CoreSwitchOutcome>;
      /** The attachment's state: host badge, reconnect bar, takeover and version banners. */
      coreStatus(): Promise<CoreStatus>;
      onCoreStatus(cb: (s: CoreStatus) => void): void;
      /** The surfaces with the owner's away mode on (local core only) — the avatar's away pills. */
      onAwayChanged(cb: (bots: ChatopsBot[]) => void): void;
      /** Revoked or busy: attach again, only if the other machine is free (Take back / Check again). */
      coreTakeBack(): void;
      /** Busy: take the core from the other machine anyway, once (Take over). */
      coreTakeOver(): void;
      /** A remote core (#838): its version, a newer release if any, and what an update would stop. */
      coreUpdateStatus(): Promise<CoreUpdateStatus>;
      /** Update the remote core; `force` stops its busy work. "updated" = it's restarting. */
      coreUpdateApply(force: boolean): Promise<RemoteUpdateResult>;
      /** Live notes; `includeArchived` adds archived ones (each with `archivedAt`). */
      listNotes(opts?: { includeArchived?: boolean }): Promise<Note[]>;
      saveNote(draft: NoteDraft, images?: ImageAttachment[], ref?: RoomRef): Promise<string>;
      saveNoteImage(bytes: Uint8Array): Promise<string>;
      noteImage(id: string): Promise<string | undefined>;
      archiveNote(slug: string): Promise<void>;
      restoreNote(slug: string): Promise<void>;
      /** Permanently deletes an archived note and its history. */
      purgeNote(slug: string): Promise<void>;
      starNote(slug: string, starred: boolean): Promise<void>;
      noteHistory(slug: string): Promise<Note[]>;
      skillProposalsList(): Promise<{ pending: SkillProposalView[]; applied: SkillProposalView[] }>;
      skillProposalsApprove(id: string): Promise<ProposalOutcome>;
      skillProposalsReject(id: string): Promise<ProposalOutcome>;
      skillProposalsUndo(id: string): Promise<ProposalOutcome>;
      routinesList(): Promise<Routine[]>;
      routinesSave(routine: RoutineSave): Promise<void>;
      routinesDelete(name: string): Promise<void>;
      routinesState(): Promise<Record<string, RoutineStateView>>;
      routinesAttempts(runId: string): Promise<StepAttemptView[]>;
      boardList(query: BoardQuery): Promise<BoardPage>;
      boardSet(change: OwnerSignalMutation): Promise<BoardSetResult>;
      /** Call it only when `support("groupHold")` is "yes". */
      groupHold(change: GroupHoldMutation): Promise<GroupHoldAnswer>;
      /** Works: call these only when `support("workList")` is "yes". `cursor` = the last page's `next`. */
      workList(filter: WorkListFilter, cursor?: string): Promise<WorkPage>;
      workGet(id: string): Promise<WorkDetail>;
      workAct(id: string, action: WorkAction): Promise<WorkActResult>;
      workFile(id: string, fileId: string): Promise<WorkFileData>;
      /** Shows Bean's copy in Finder (`has("pathOpen")` only). False = the file is gone. */
      workFileReveal(id: string, fileId: string): Promise<boolean>;
      routinesDropHeld(name: string, slotAt: string): Promise<boolean>;
      /** `force` = past its guards, once: pass it only when `support("boardList")` is "yes". */
      routinesRunNow(name: string, force?: boolean): Promise<Admission>;
      routinesRetryLast(name: string, runId: string, force?: boolean): Promise<Admission>;
      routinesPause(name: string, opts: SproutPauseRequest): Promise<SproutPauseResult>;
      /** Sets or cancels its one pending one-time run. Call it only when `support("routinesRunOnce")` is "yes". */
      routinesRunOnce(name: string, request: SproutRunOnceRequest, ref?: RoomRef): Promise<SproutRunOnceResult>;
      /** `run` = one run's bubble id (`TaskJob.id`); absent = every live run. */
      routineStop(name: string, run?: string): Promise<void>;
      routinesCheckNow(name: string, force?: boolean, ref?: RoomRef): Promise<WatchCheckResult>;
      routinesPreviewWatch(watch: RoutineWatch): Promise<WatchItem[]>;
      routinesEnableWatch(name: string, queueExisting: boolean): Promise<{ count: number; alreadyEnabled?: true }>;
      routinesSinkRecipients(): Promise<SinkRecipients>;
      routinesDraftBrief(sentence: string, previous?: RoutineBrief): Promise<BriefDraft>;
      routinesBuild(brief: RoutineBrief): Promise<void>;
      routinesBuilds(): Promise<RoutineBuildView[]>;
      routinesCancelBuild(name: string): Promise<void>;
      routinesDismissBuild(name: string): Promise<void>;
      todosList(routine: string): Promise<TodoItem[]>;
      todosListAll(): Promise<TodoItem[]>;
      todosAdd(routine: string, text: string): Promise<TodoItem>;
      todosEdit(id: string, text: string): Promise<void>;
      todosDelete(id: string): Promise<void>;
      todosReorder(id: string, newOrder: number): Promise<void>;
      todosClearFinished(routine: string): Promise<void>;
      todosRetry(id: string): Promise<void>;
      /** Seeds (#1158): active ones plus the ones closed in the last week. */
      listSeeds(): Promise<MindItem[]>;
      /** Throws when the seed changed since `version`; undefined = it wasn't active. */
      resolveSeed(id: string, status: "done" | "dismissed", version: number, reason?: DismissReason): Promise<MindItem | undefined>;
      undoSeed(id: string, version: number): Promise<MindItem | undefined>;
      /** New wording (#1372); throws when the seed changed since `version`; undefined = it wasn't active. */
      editSeed(id: string, text: string, version: number): Promise<MindItem | undefined>;
      /** Snooze until a day the core works out, or wake (#1655); throws when the seed changed since `version`; undefined = it wasn't active. */
      snoozeSeed(id: string, action: "tomorrow" | "next-week" | "wake", version: number): Promise<MindItem | undefined>;
      /** Home's Reminders chip (#1364): the owner's pending untargeted reminders, soonest first. */
      listReminders(): Promise<ReminderView[]>;
      /** One click, no confirm; a series stops as a whole. False = it was no longer pending (or not the owner's). */
      cancelReminder(id: string): Promise<boolean>;
      /** Skip a series' next time, or put it back on schedule (#1631). `at` = the next time the row showed. */
      shiftReminder(id: string, action: "skip" | "resume", at: string): Promise<ReminderShiftResult>;
      listMemories(): Promise<Memory[]>;
      appendMemories(additions: Memory[]): Promise<void>;
      updateMemory(id: string, text: string): Promise<void>;
      deleteMemories(ids: string[]): Promise<number>;
      /** Per-row recategorize; null/empty uncategorizes. */
      updateMemoryCategory(id: string, category: string | null): Promise<void>;
      /** Renames a category on every row; returns rows changed. */
      renameMemoryCategory(from: string, to: string): Promise<number>;
      /** The owner's chatops ids, so Persona files owner-DM rows under the owner's sections. */
      memoryOwnerIds(): Promise<string[]>;
      /** Fire-and-forget at chat close: main extracts + saves in the background. */
      rememberOnClose(transcript: CloseTurn[], opts: { incognito: boolean; rejected: string[]; mountId: string }): void;
      setChatIncognito(on: boolean, mountId: string): void;
      /** Write-through of this chat's transcript; undefined = refused (the chat went incognito). */
      chatThreadSave(req: ChatThreadSaveRequest, mountId: string): Promise<ChatThreadAck | undefined>;
      /** A saved thread for this chat (mount) to restore; refused if another open chat holds it. */
      chatThreadGet(id: string, mountId: string): Promise<PendingChatThread>;
      /** Home on the main log (#1000): the owner's DM rows past `cursor`; refused for any other chat. */
      chatMainSince(cursor: number, mountId: string): Promise<MainPull>;
      /** A desk chat bound to a Discord thread (#1576): its thread rows past `cursor`, for `generation` only. */
      chatBoundSince(cursor: number, generation: string, mountId: string): Promise<BoundPull>;
      chatUnbind(generation: string, mountId: string): Promise<UnbindReply>;
      /** Reconnect here (#1581): bind a chat an older plain Continue left read-only back to its thread. */
      chatReconnect(conversationId: string, mountId: string): Promise<ReconnectReply>;
      chatAdopt(conversationId: string, mountId: string): Promise<PendingChatThread>;
      /** Home's context for a task chat spun off `anchor` (#1328): Home only; an older remote core refuses it. */
      chatGatherContext(anchor: TaskAnchor, mountId: string): Promise<TaskContext>;
      /** A reaction on a Bean message in this chat (#1286); resolves ignored when it doesn't apply. */
      chatReact(req: ChatReactRequest, mountId: string): Promise<ReactionOutcome>;
      /** A bot wrote the main log: the chat (mount) holding Home should pull. */
      onChatMainChanged(cb: (mountId: string) => void): void;
      /** A core-owned chat room (#1890): the whole room, or what changed since `sinceRev`. One mount views one chat. */
      roomSubscribe(chatId: string, opts: RoomSubscribe): Promise<RoomSubscribed>;
      roomLoadOlder(cursor: RoomCursor, beforeItemId: string, limit: number): Promise<RoomPage>;
      roomUnsubscribe(key: RoomKey, mountId: string): Promise<{ ok: true }>;
      /** The user's own change to a room no other call covers; `accepted: false` comes with a sentence for the user. */
      roomIntent(req: RoomIntentRequest): Promise<RoomIntentReply>;
      /** Home was shown up to this post. */
      homeMarkSeen(upToPostId: string): Promise<{ pending: number }>;
      onRoomChanged(cb: (m: RoomPush) => void): void;
      /** A saved chat's sidebar row changed, on any device. */
      onRoomListChanged(cb: (e: RoomListChange) => void): void;
      onRoomDeleted(cb: (e: RoomDeleted) => void): void;
      /** Core-owned rooms are on (`roomsOn`). No preload sets it until the cutover (#1891), which removes it. */
      roomBacked?: true;
      /** Saved threads, newest first (main prunes past 90 days on each list). */
      chatThreadList(): Promise<DesktopChatListing[]>;
      chatThreadSearch(query: string): Promise<DesktopChatHit[]>;
      /** Refused for a thread any open chat holds; a core with core-owned rooms (#1889) answers why it didn't instead
       * (nothing from an older core = deleted). */
      chatThreadDelete(id: string, opts?: { force?: boolean }): Promise<ThreadDeleteReply | undefined>;
      /** Sets a thread's star: its resulting `updatedAt`, or undefined when the thread is gone. */
      chatThreadStar(id: string, starred: boolean): Promise<string | undefined>;
      /** Renames a thread (later saves keep it): the stored title, or undefined when the thread is gone. Refused for an empty title. */
      chatThreadRename(id: string, title: string): Promise<string | undefined>;
      /** Puts 1–100 threads in a named group, starring them; `null` ungroups them and keeps the star. The ids updated (gone ones skipped). Refused for an empty name. */
      chatThreadGroup(ids: string[], name: string | null): Promise<string[]>;
      /** Renames a group (onto an existing name, they merge): the moved ids. */
      chatThreadGroupRename(from: string, to: string): Promise<string[]>;
      /** The owner's Discord/Teams conversations, newest first. */
      syncedChatList(): Promise<SyncedChatListing[]>;
      /** One listed conversation's transcript, mapped for display. */
      syncedChatGet(surface: string, conversationId: string, mountId: string): Promise<SyncedChatRow[]>;
      /** A desk turn into a listed conversation: the bot's ack, or why there was none. */
      syncedChatSend(surface: string, conversationId: string, text: string, mountId: string): Promise<SyncedSendResult>;
      /** Continue live: asks the bot to reopen the conversation's ended live session. */
      syncedChatResume(surface: string, conversationId: string, mountId: string): Promise<SyncedSendResult>;
      onSyncedChatEvent(cb: (e: SyncedChatEvent) => void): void;
      /** Continue in Discord: opens a thread under a Discord channel and carries this chat (or its
       * agent session) over. The bot's ack, or why there was none. */
      deskContinue(req: DeskContinueRequest, mountId: string): Promise<DeskContinueReply>;
      /** Continue in Discord from a plain chat (#1579): link it to a thread; it stays here. */
      deskContinueLink(req: DeskContinueLinkRequest, mountId: string): Promise<DeskLinkReply>;
      /** Retry link / Check again (#1579). */
      deskContinueRelink(mountId: string): Promise<DeskLinkReply>;
      /** Tagged with the chat (mount) whose turn it captured. */
      onMemoryUpdated(cb: (saved: Array<{ id: string; text: string; category?: string }>, mountId: string) => void): void;
      getMemoryBatch(): Promise<MemoryBatch | undefined>;
      undoMemoryBatch(): Promise<number>;
      getLastDream(): Promise<DreamDigest | undefined>;
      /** Restores the last dream run; `skipped` groups were edited since and kept. */
      undoLastDream(): Promise<{ restored: number; skipped: number }>;
      dreamDetails(): Promise<{ before: string[]; after?: string }[]>;
      /** Main holds the window's close for this answer (chat-close.ts): `tuck` = Cmd+W (hide when any
       * chat has work or unsaved state), `review` = a core switch or remote quit (Keep/Stop card for busy
       * work), `quit` = a local-core quit (close, no card). Every reply carries the request's id. */
      onReviewBeforeClose(cb: (req: ChatCloseRequest) => void): void;
      allowChatClose(requestId: number): void;
      hideChat(requestId: number): void;
      /** Before close-time memory: true = the close is committed (a re-summon can't call it off). */
      claimChatClose(requestId: number): Promise<boolean>;
      showChatForReview(requestId: number): void;
      /** The Keep/Stop card's "Keep working": a switch or quit waiting on the close is called off. */
      chatCloseKept(requestId: number): void;
      chatCloseStopping(requestId: number): void;
      chatopsStatus(): Promise<Record<ChatopsBot, ChatopsState>>;
      /** Settings → ChatOps → Destinations: every conversation the bots have seen. */
      destinationsList(): Promise<DestinationView[]>;
      /** Name or rename a row; refused (ok: false) for a referenced alias or a taken name. */
      destinationsName(surface: string, conversationId: string, alias: string): Promise<AliasResult>;
      destinationsClear(surface: string, conversationId: string): Promise<AliasResult>;
      /** Move `alias` to another row of the same platform. */
      destinationsRetarget(alias: string, surface: string, conversationId: string): Promise<AliasResult>;
      /** "Name it" on a raw-id sink: name that conversation, rewrite the id to the alias in every sprout using it. */
      destinationsNameRaw(surface: string, conversationId: string, alias: string): Promise<NameRawResult>;
      /** Channel scopes (channels / group chats the bots have seen or that have admins) and the projects each exposes (#1255). */
      channelProjectsList(): Promise<ChannelScopeView[]>;
      /** Replaces one channel's exposed projects (registry paths); returns the refreshed list. */
      channelProjectsSet(surface: "discord" | "teams", scopeId: string, projectPaths: string[]): Promise<ChannelScopeView[]>;
      /** Confirms a propose_send card: queues its frozen body to the picked option. Only the chat (mount) whose turn built it. */
      sendToDestination(proposalId: string, optionId: string, mountId: string): Promise<SendResult>;
      /** Saves a propose_routine card's draft, switched on (#982). Only the chat (mount) whose turn built it. */
      routineDraftSave(id: string, mountId: string): Promise<RoutineDraftResult>;
      /** A signal card's answer (#1673): its id confirms, `{ cancel }` cancels. `changed` = nothing was applied. */
      chatBoardConfirm(answer: string | { cancel: string }, mountId: string): Promise<CoordinationAnswer>;
      /** The same for a group-pause card. */
      chatGroupPauseConfirm(answer: string | { cancel: string }, mountId: string): Promise<CoordinationAnswer>;
      chatopsStart(bot: ChatopsBot): Promise<void>;
      chatopsStop(bot: ChatopsBot): Promise<void>;
      onChatopsEvent(cb: (e: ChatopsEvent) => void): void;
    };
  }
}

export {};
