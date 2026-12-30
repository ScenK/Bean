import {
  SIGNAL_KEY_RE, SIGNAL_TOKEN_RE, launchInTerminal, scratchDir, availableModels, pickModel, resolveWireModel,
  type Project, type LaunchRequest, type LaunchSpawnFn, type CliName, type Memory, type NoteDraft,
  type Persona, type Routine, type RoutineSave, type CliModels, type RoutineBrief, type RoutineWatch, type ChatRequest, type OwnerSignalMutation, type GroupHoldMutation, type WorkAction, type WorkListFilter,
} from "@bean/core";
import {
  buildConfigHandlers, roomsOf, type BoardQuery, type ConfigUpdate, type DelegateStartRequest, type Handshake, type HostHandlers, type LiveRef, type RoomCursor, type RoomIntentRequest, type RoomKey, type RoomRef, type RoomSubscribe, type ShellOps,
} from "@bean/host";
import { isTextDocument } from "@bean/core/text-document";
import { execFile } from "node:child_process";
import { mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { IPC, type Theme, type ChatShortcutState, type ChatShortcutResult, type ComponentKind, type DashboardTarget, type SproutsTarget, type SproutTarget, type ChatDrop, type DroppedImage, type AppInfo, type UpdateStatus, type InstallUpdateResult, type CoreListing, type CoreStatus, type CoreSwitchOutcome } from "./channels.js";
import { terminalLink, type TerminalTasks } from "./terminal-tasks.js";
import { chatPathTarget, openChatPath } from "./chat-open-path.js";
import type { ChatopsBot, ChatopsState } from "@bean/host";
import type { UpdateCheckOutcome } from "./updater.js";
import type { Push } from "./push.js";
import { guardIpc, type IpcLike } from "./channel-contract.js";

const execFileAsync = promisify(execFile);

export { IPC };

// Drop-race fix for a URL dropped on the avatar and routed to chat: the push (IPC.componentDroppedUrl) can arrive before a fresh chat window's renderer has
// mounted and subscribed, and gets silently dropped. The renderer pulls this on mount in
// addition to subscribing to the push, so an already-open window still gets the live update.
// get() consumes the value so a reopened window can't replay a stale drop.
export function buildDroppedUrlStore(): { set: (drop: ChatDrop) => void; get: () => ChatDrop | undefined } {
  let pending: ChatDrop | undefined;
  return {
    set: (url) => { pending = url; },
    get: () => { const u = pending; pending = undefined; return u; },
  };
}

// A Dashboard target crosses from a renderer (bubble click) or a notification's `meta` — both
// untrusted shapes. Keep only a work's id or a run (its id, or a routine name and an ISO `startedAt`);
// a present-but-invalid part rejects the whole target rather than being coerced.
export function parseDashboardTarget(v: unknown): DashboardTarget | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const { work, run } = v as Record<string, unknown>;
  if (work !== undefined) return typeof work === "string" && work ? { work } : undefined;
  if (typeof run !== "object" || run === null) return undefined;
  const { runId, routine, startedAt } = run as Record<string, unknown>;
  if (runId !== undefined) return typeof runId === "string" && runId ? { run: { runId } } : undefined;
  if (typeof routine !== "string" || !routine) return undefined;
  const iso = typeof startedAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(startedAt) && !Number.isNaN(Date.parse(startedAt));
  return iso ? { run: { routine, startedAt } } : undefined;
}

const SPROUT_TABS = ["recipe", "queue", "history", "settings"] as const;

/** A Sprouts target from a renderer (a sprout, a run, or the Signals view and a signal's key), held to the same rule: any
 * invalid part rejects it all. */
export function parseSproutsTarget(v: unknown): SproutsTarget | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const { view, signal, run, noWork } = v as Record<string, unknown>;
  if (view === "signals") {
    if (signal === undefined) return { view };
    return typeof signal === "string" && SIGNAL_KEY_RE.test(signal) ? { view, signal } : undefined;
  }
  if (run !== undefined) {
    const target = parseDashboardTarget({ run });
    return target && "run" in target ? { ...target, ...(noWork === true ? { noWork } : {}) } : undefined;
  }
  const { routine, tab: rawTab, prefillWrite: w } = v as Record<string, unknown>;
  if (typeof routine !== "string" || !routine) return undefined;
  const tab = SPROUT_TABS.find((t) => t === rawTab);
  if (rawTab !== undefined && !tab) return undefined;
  const target: SproutTarget = { routine, ...(tab ? { tab } : {}) };
  if (w === undefined) return target;
  if (typeof w !== "object" || w === null) return undefined;
  const { key, value, sourceKind, stepId } = w as Record<string, unknown>;
  if (typeof key !== "string" || !SIGNAL_KEY_RE.test(key) || typeof value !== "string" || !SIGNAL_TOKEN_RE.test(value)) return undefined;
  if ((sourceKind !== "poll" && sourceKind !== "step") || (stepId !== undefined && (typeof stepId !== "string" || !stepId))) return undefined;
  return { ...target, prefillWrite: { key, value, sourceKind, ...(stepId !== undefined ? { stepId } : {}) } };
}

/** What `openComponent` can carry, already checked for its window's kind. */
export type ComponentPayload = ChatDrop | DashboardTarget | SproutsTarget;

/** Deep-link targets by window kind: pushed to an open window, and kept for one that is fresh or still
 * loading to pull on mount. A mounted window's is never kept — a later reopen would jump to it again. */
export function buildTargetDelivery(): {
  deliver: (kind: ComponentKind, target: ComponentPayload | undefined, open?: { loading: boolean; push: (channel: typeof IPC.dashboardTarget | typeof IPC.sproutsTarget, target: ComponentPayload) => void }) => void;
  takeDashboard: () => DashboardTarget | undefined;
  takeSprouts: () => SproutsTarget | undefined;
} {
  const pending = new Map<ComponentKind, ComponentPayload>();
  const take = (kind: ComponentKind): ComponentPayload | undefined => { const t = pending.get(kind); pending.delete(kind); return t; };
  return {
    deliver: (kind, target, open) => {
      if (target === undefined || (kind !== "dashboard" && kind !== "routines")) return;
      if (!open || open.loading) pending.set(kind, target);
      open?.push(kind === "dashboard" ? IPC.dashboardTarget : IPC.sproutsTarget, target);
    },
    takeDashboard: () => take("dashboard") as DashboardTarget | undefined,
    takeSprouts: () => take("routines") as SproutsTarget | undefined,
  };
}

const isDroppedImage = (v: unknown): v is DroppedImage => {
  if (typeof v !== "object" || v === null) return false;
  const { path, name, mimeType, size, data } = v as Record<string, unknown>;
  // `size` is what the chat guards on, so it must match the bytes actually carried.
  return typeof path === "string" && (name === undefined || (typeof name === "string" && /^[^/\\]+$/.test(name) && isTextDocument(name) && path === ""))
    && typeof mimeType === "string" && typeof size === "number" && Number.isSafeInteger(size) && size >= 0
    && (data === undefined || (typeof data === "string" && data.length === Math.ceil(size / 3) * 4));
};

/** `openComponent`'s second argument, by kind: a dropped URL, images or a skill only for chat, a work or
 * run target only for the dashboard, a sprout, run or signals one only for Sprouts; anything else is dropped. */
export function openComponentPayload(kind: ComponentKind, payload: unknown): ComponentPayload | undefined {
  if (kind === "chat") {
    if (typeof payload === "string") return payload;
    if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
      const { kind: k, skill, param } = payload as Record<string, unknown>;
      if (k !== "skill" || typeof skill !== "string" || !skill.trim()) return undefined;
      if (param === undefined) return { kind: "skill", skill };
      return typeof param === "string" ? { kind: "skill", skill, param } : undefined;
    }
    return Array.isArray(payload) && payload.length > 0 && payload.every(isDroppedImage) ? payload : undefined;
  }
  if (kind === "dashboard") return parseDashboardTarget(payload);
  if (kind === "routines") return parseSproutsTarget(payload);
  return undefined;
}

/** The window to open and what to open in it. Signals was a view of the Dashboard (#1796): its old target goes to Sprouts. */
export function componentToOpen(kind: ComponentKind, payload: unknown): { kind: ComponentKind; target?: ComponentPayload } {
  const signals = kind === "dashboard" ? parseSproutsTarget(payload) : undefined;
  if (signals && "view" in signals) return { kind: "routines", target: signals };
  const target = openComponentPayload(kind, payload);
  return target !== undefined ? { kind, target } : { kind };
}

/** Where a desktop notification's click lands, from its `meta`: a routine digest opens what its run
 * worked on in the Dashboard (or Home, when it also posted there — #961), a watch alarm the Routines panel,
 * a reminder (#1344) Home too, anything else Chat. */
export function notificationOpens(meta: Record<string, unknown> | undefined): { kind: ComponentKind; target?: ComponentPayload; home?: true } {
  if (meta?.open === "routines") return { kind: "routines" };
  if (meta?.open === "home") return { kind: "chat", home: true };
  if (meta?.open === "dashboard") return componentToOpen("dashboard", meta.target);
  return { kind: "chat" };
}

// A prompt pushed to chat (Dashboard, Notes): the prompt to auto-send in
// the chat window, plus a short label the transcript shows instead of the full prompt.
// noteSlug present = "Continue in chat" from a note: the chat links to that note (header chip;
// saving defaults to updating it in place). here = "Add to current chat": the chat on screen takes it
// (whoever it's talking to); otherwise a used chat on screen leaves for a new one.
export interface ChatPromptPayload { prompt: string; label: string; noteSlug?: string; here?: boolean; }

// Same drop-race fix as buildDroppedUrlStore, for the prompt handed to a chat
// window that may not have mounted yet: pull-on-mount + consume-on-get.
export function buildChatPromptStore(): { set: (p: ChatPromptPayload) => void; get: () => ChatPromptPayload | undefined } {
  let pending: ChatPromptPayload | undefined;
  return {
    set: (p) => { pending = p; },
    get: () => { const p = pending; pending = undefined; return p; },
  };
}

// `text` is the full notice (instruction included) — fed into chat history so a later "retry"
// has context; `display` is the short version actually shown in the chat bubble.
export interface InterruptedRunNotice { text: string; display: string; }

// Same drop-race fix as the stores above, for the "your run was interrupted" notices claimed
// from the outbox at startup (main.ts): the chat window may not be mounted yet when they're
// found, so they're pulled on mount as well as pushed to an already-open window.
export function buildInterruptedRunStore(): {
  set: (notices: InterruptedRunNotice[]) => void;
  get: () => InterruptedRunNotice[] | undefined;
} {
  let pending: InterruptedRunNotice[] | undefined;
  return {
    set: (notices) => { pending = notices; },
    get: () => { const n = pending; pending = undefined; return n; },
  };
}

// Bridges the two-step manual update flow (check-and-download, then a separate confirmed
// install) across two IPC calls. Unlike the drop-race stores above, there's no push/pull
// race here — just a plain slot passing the extracted bundle's path from one invoke to the
// next in the same About-panel session. Not consumed on get: a failed install can be retried
// against the same already-downloaded bundle without re-checking.
export function buildPendingUpdateStore(): { set: (path: string) => void; get: () => string | undefined } {
  let pending: string | undefined;
  return {
    set: (path) => { pending = path; },
    get: () => pending,
  };
}

export interface UpdateHandlerDeps {
  currentVersion: string;
  // Real check/install IO must be unreachable through this handler layer when running as
  // `electron dist/main.js` (no packaged .app) — see .memory and the design spec's dev-build gate.
  isPackaged: boolean;
  checkAndDownloadUpdate: (currentVersion: string) => Promise<UpdateCheckOutcome>;
  installUpdate: (stagedUpdatePath: string) => Promise<void>;
  pendingUpdateStore: ReturnType<typeof buildPendingUpdateStore>;
  openReleasesPage: () => void;
  // Removes a previously-downloaded, not-yet-installed update's temp dir when a later check
  // supersedes it with a new one — otherwise each repeated "Check for Updates" orphans the
  // prior download (~125MB bundle or installer) forever. See updater.ts's cleanupStagedUpdate.
  cleanupStagedUpdate: (stagedUpdatePath: string) => Promise<void>;
}

const DEV_BUILD_MESSAGE = "Updates aren't available in a dev build.";

export function buildUpdateHandlers(deps: UpdateHandlerDeps) {
  return {
    check: async (): Promise<UpdateStatus> => {
      if (!deps.isPackaged) return { status: "error", message: DEV_BUILD_MESSAGE };
      const outcome = await deps.checkAndDownloadUpdate(deps.currentVersion);
      if (outcome.result.status === "available") {
        if (outcome.stagedUpdatePath) {
          const previous = deps.pendingUpdateStore.get();
          if (previous && previous !== outcome.stagedUpdatePath) {
            await deps.cleanupStagedUpdate(previous);
          }
          deps.pendingUpdateStore.set(outcome.stagedUpdatePath);
        }
        return { status: "available", version: outcome.result.version, notes: outcome.result.notes };
      }
      return outcome.result;
    },
    install: async (): Promise<InstallUpdateResult | undefined> => {
      if (!deps.isPackaged) return { status: "error", message: DEV_BUILD_MESSAGE };
      const stagedUpdatePath = deps.pendingUpdateStore.get();
      if (!stagedUpdatePath) return { status: "error", message: "No update is ready to install — check for updates again." };
      try {
        await deps.installUpdate(stagedUpdatePath);
        return undefined; // unreachable in practice: installUpdate exits the process on success
      } catch (err) {
        return { status: "error", message: err instanceof Error ? err.message : String(err) };
      }
    },
    openReleasesPage: (): void => deps.openReleasesPage(),
  };
}

export interface LaunchHandlerDeps {
  spawnLaunch?: LaunchSpawnFn;
  getTerminalApp?: () => string;
  getEditorApp?: () => string;
  onLaunchError?: (req: LaunchRequest, err: Error) => void;
  /** Live Settings-filtered CLIs/models. Optional only for narrow launcher unit seams; main
   * always supplies both, making this the stale-renderer defense boundary. */
  getAvailableClis?: () => CliName[];
  getCliModels?: () => CliModels[];
  // Resolve a "" (no-project) run into a real (bare, always-empty) scratch dir before
  // launchCommand ever sees it. Injectable so tests don't hit the filesystem.
  beanDirPath?: string;
  ensureDir?: (dir: string) => Promise<void>;
}

async function resolveProjectPath(req: LaunchRequest, deps: LaunchHandlerDeps): Promise<string> {
  if (req.projectPath) return req.projectPath;
  const dir = scratchDir(deps.beanDirPath ?? "");
  const ensureDir = deps.ensureDir ?? ((d: string) => mkdir(d, { recursive: true }).then(() => {}));
  await ensureDir(dir);
  return dir;
}

export function buildLaunchHandler(deps: LaunchHandlerDeps) {
  return (req: LaunchRequest): void => {
    const onError = deps.onLaunchError ? (err: Error) => deps.onLaunchError!(req, err) : ((err: Error) => { console.error("bean: launch failed", err); });
    let checked = req;
    if (req.mode !== "open" && deps.getAvailableClis) {
      const enabled = deps.getAvailableClis();
      if (!enabled.includes(req.mode)) {
        onError(new Error(`CLI "${req.mode}" is disabled or unavailable — enable it in Settings.`));
        return;
      }
      if ((req.model || req.effort) && deps.getCliModels) {
        const cliModels = deps.getCliModels();
        const model = req.model ? pickModel(availableModels(cliModels, enabled), req.mode, req.model) : undefined;
        const wire = resolveWireModel(cliModels, req.mode, model, req.effort);
        checked = {
          ...req,
          model: wire.model,
          effort: wire.effort,
        };
      }
    }
    const fire = (resolved: LaunchRequest): void => {
      launchInTerminal(resolved, deps.spawnLaunch, undefined, deps.getTerminalApp?.(), deps.getEditorApp?.(), onError);
    };
    // A real projectPath (or "open" mode, which never uses one) launches synchronously exactly
    // like before this feature — only a "" (no-project) run needs the async scratch-workspace
    // detour, so existing callers/tests see no behavior change.
    if (checked.projectPath || checked.mode === "open") {
      fire(checked);
      return;
    }
    void resolveProjectPath(checked, deps).then(
      (projectPath) => fire({ ...checked, projectPath }),
      (err: unknown) => onError(err instanceof Error ? err : new Error(String(err))),
    );
  };
}

export interface ThemeHandlerDeps {
  getCurrentTheme: () => Theme;
  setCurrentTheme: (theme: Theme) => Promise<void>;
}

export function buildThemeHandlers(deps: ThemeHandlerDeps) {
  return {
    get: (): Theme => deps.getCurrentTheme(),
    set: async (theme: Theme): Promise<void> => { await deps.setCurrentTheme(theme); },
  };
}

export interface ChatopsHandlerDeps {
  chatopsStatus: () => Record<ChatopsBot, ChatopsState>;
  chatopsStart: (bot: ChatopsBot) => Promise<void>;
  chatopsStop: (bot: ChatopsBot) => Promise<void>;
}

export function buildChatopsHandlers(deps: ChatopsHandlerDeps) {
  return {
    status: (): Record<ChatopsBot, ChatopsState> => deps.chatopsStatus(),
    start: (bot: ChatopsBot): Promise<void> => deps.chatopsStart(bot),
    stop: (bot: ChatopsBot): Promise<void> => deps.chatopsStop(bot),
  };
}

/** The shell's own channels (theme, updates, windows and their pull-on-mount stores, About): they work
 * with or without a core attached. */
export interface ShellIpcDeps extends ThemeHandlerDeps, UpdateHandlerDeps {
  push: Push;
  /** Dialogs, Finder, the browser and window sizing — Electron, injected (app/src/shell-ops.ts). */
  shell: ShellOps;
  /** Open chat from anywhere (#1733); `set` checks its unchecked argument. */
  chatShortcut: { state: () => ChatShortcutState; set: (next: unknown) => ChatShortcutResult; release: () => void; restore: () => void };
  openComponent: (kind: ComponentKind, payload?: ComponentPayload) => void;
  getPendingDroppedUrl: () => ChatDrop | undefined;
  getPendingDashboardTarget: () => DashboardTarget | undefined;
  getPendingSproutsTarget: () => SproutsTarget | undefined;
  /** The chat window on Home (#961), and whether a mounting one should start there. */
  openChatHome: () => void;
  getPendingChatHome: () => boolean;
  runInChat: (payload: ChatPromptPayload) => void;
  getPendingChatPrompt: () => ChatPromptPayload | undefined;
  getPendingInterruptedRunNotices: () => InterruptedRunNotice[] | undefined;
  getAppInfo: () => AppInfo;
  /** The core list and the attachment's state (#811) — main.ts; every argument is unchecked here. */
  cores: {
    list: () => Promise<CoreListing>;
    add: (host: unknown, container: unknown) => Promise<{ id: string } | { error: string }>;
    remove: (id: unknown) => Promise<void>;
    /** Saves the pick and restarts Bean, once the chat window's Keep/Stop review lets it close.
     * "kept" = Keep working called it off; "refused" = not a core to switch to; "failed" = the save failed. */
    switchTo: (id: unknown) => Promise<CoreSwitchOutcome>;
    status: () => CoreStatus;
    takeBack: () => void;
    takeOver: () => void;
    /** The Keep/Stop card's "Keep working": whatever was waiting on the chat closing is off. */
    closeKept: (senderId: number, requestId: unknown) => void;
  };
}

export interface RegisterDeps extends ChatopsHandlerDeps {
  /** The Electron-free host's handlers (`@bean/host` createHost): chats, registries, stores. */
  host: HostHandlers;
  push: Push;
  /** What this host offers (contract version, core version, platform, capabilities); its capabilities
   * gate the host-bound channels. */
  handshake: Handshake;
  /** Dialogs, Finder, the browser and window sizing — Electron, injected (app/src/shell-ops.ts). */
  shell: ShellOps;
  spawnLaunch?: LaunchSpawnFn;
  getTerminalApp: () => string;
  getEditorApp: () => string;
  getAvailableClis: () => CliName[];
  getCliModels: () => CliModels[];
  beanDirPath: string;
  onLaunchError?: (req: LaunchRequest, err: Error) => void;
  /** The chat's pty terminals — shell-owned (node-pty), keyed by the host's chat mounts. */
  terminalTasks: Pick<TerminalTasks, "start" | "write" | "resize" | "ack" | "stop" | "stopMount" | "runningCommand">;
  /** Whether a client is the chat window. */
  isChatClient: (clientId: number) => boolean;
  /** The Sprouts or the Dashboard window: the only senders that may open a report's local link. */
  isReportClient: (clientId: number) => boolean;
}

/** The Electron IPC adapter for a local core: every core and host-bound channel (channels.ts) to its host
 * handler, with the sender's webContents id as the client id. Each call passes the contract
 * (channel-contract.ts) first. Per-chat state and its checks live in the host (`host.chat`). The shell's
 * own channels are `registerShellIpc`'s. */
export function registerIpc(electronIpc: IpcLike, deps: RegisterDeps): void {
  const { host } = deps;
  const ipcMain = guardIpc(electronIpc, deps.handshake.capabilities);
  ipcMain.handle(IPC.handshake, () => deps.handshake);
  const chats = host.chat;
  ipcMain.on(IPC.chatAttach, (e, mountId: unknown) => chats.attach(e.sender.id, mountId));
  ipcMain.on(IPC.chatRelease, (e, mountId: unknown) => chats.release(e.sender.id, mountId));
  ipcMain.handle(IPC.chat, (e, req: ChatRequest, mountId: unknown) => chats.chat(e.sender.id, mountId, req));
  ipcMain.on(IPC.chatStop, (e, mountId: unknown, turnId: unknown) => chats.stop(e.sender.id, mountId, turnId));
  ipcMain.handle(IPC.chatStageImage, (e, data: unknown, mime: unknown, mountId: unknown) => chats.stageImage(e.sender.id, mountId, data, mime));
  ipcMain.handle(IPC.getModel, () => host.getModel());
  ipcMain.on(IPC.dismissTask, (_e, id: unknown) => { if (typeof id === "string") host.dismissTask(id); });
  ipcMain.handle(IPC.homePending, () => host.homePending());
  ipcMain.handle(IPC.translate, (_e, text: string) => host.translate(text));

  ipcMain.handle(IPC.listSkills, () => host.listSkills());
  ipcMain.handle(IPC.listProjects, () => host.listProjects());
  ipcMain.handle(IPC.saveProjects, (_e, projects: Project[]) => host.saveProjects(projects));

  // Native pickers (Settings' Terminal/Editor App fields, "add project") and Finder reveal.
  ipcMain.handle(IPC.pickProjectFolder, (e) => deps.shell.pickFolder(e.sender.id));
  ipcMain.handle(IPC.pickTerminalApp, (e) => deps.shell.pickApp(e.sender.id));
  ipcMain.handle(IPC.pickEditorApp, (e) => deps.shell.pickApp(e.sender.id));
  ipcMain.on(IPC.revealInFinder, (_e, path: string) => deps.shell.reveal(path));

  ipcMain.handle(IPC.saveSkill, (e, name: string, body: string, ref?: RoomRef) => host.saveSkill(name, body, ref, e.sender.id));
  ipcMain.handle(IPC.deleteSkill, (_e, name: string) => host.deleteSkill(name));

  const launchHandler = buildLaunchHandler(deps);
  ipcMain.on(IPC.launch, (_e, req: LaunchRequest) => launchHandler(req));
  ipcMain.handle(IPC.delegateStart, (e, req: DelegateStartRequest, mountId: unknown) => chats.delegateStart(e.sender.id, mountId, req));
  ipcMain.on(IPC.delegateCancel, (_e, taskId: string) => host.cancelDelegate(taskId));
  ipcMain.on(IPC.delegateRevoke, (e, mountId: unknown) => chats.revokeGrant(e.sender.id, mountId));
  ipcMain.handle(IPC.chatSproutRun, (e, name: unknown, thread: unknown, mountId: unknown, force: unknown, cardId: unknown) => chats.sproutRun(e.sender.id, mountId, name, thread, force, cardId));
  ipcMain.handle(IPC.chatTodoDispatch, (e, routine: unknown, text: unknown, mode: unknown, thread: unknown, mountId: unknown, force: unknown, cardId: unknown) =>
    chats.todoDispatch(e.sender.id, mountId, routine, text, mode, thread, force, cardId));
  ipcMain.handle(IPC.liveStart, (e, req: unknown, mountId: unknown) => chats.liveStart(e.sender.id, mountId, req));
  ipcMain.handle(IPC.liveSend, (e, sessionId: unknown, text: unknown, mountId: unknown, delta: unknown, ref?: LiveRef) => chats.liveSend(e.sender.id, mountId, sessionId, text, delta, ref));
  ipcMain.on(IPC.liveStop, (e, sessionId: unknown, mountId: unknown) => chats.liveStop(e.sender.id, mountId, sessionId));
  ipcMain.handle(IPC.liveInterrupt, (e, sessionId: unknown, mountId: unknown, turns: unknown) => chats.liveInterrupt(e.sender.id, mountId, sessionId, turns));
  ipcMain.handle(IPC.liveBotSteer, (e, text: unknown, mountId: unknown) => chats.liveBotSteer(e.sender.id, mountId, text));
  ipcMain.handle(IPC.liveResume, (e, sessionId: unknown, mountId: unknown, delta: unknown) => chats.liveResume(e.sender.id, mountId, sessionId, delta));
  ipcMain.handle(IPC.liveBoundAttach, (e, mountId: unknown) => chats.liveBoundAttach(e.sender.id, mountId));
  ipcMain.handle(IPC.liveBoundSelect, (e, sessionId: unknown, generation: unknown, mountId: unknown) => chats.liveBoundSelect(e.sender.id, mountId, sessionId, generation));
  // Interactive plans (#1455): the host validates the plan, holds its grant and runs it.
  ipcMain.handle(IPC.planStart, (e, plan: unknown, mountId: unknown, cardId?: string) => chats.planStart(e.sender.id, mountId, plan, cardId));
  ipcMain.handle(IPC.planControl, (e, planId: unknown, action: unknown, generation: unknown, stepId: unknown, mountId: unknown) =>
    chats.planControl(e.sender.id, mountId, planId, action, generation, stepId));
  ipcMain.handle(IPC.planReassign, (e, planId: unknown, stepId: unknown, cli: unknown, generation: unknown, mountId: unknown) =>
    chats.planReassign(e.sender.id, mountId, planId, stepId, cli, generation));
  ipcMain.handle(IPC.planGraduate, (e, planId: unknown, name: unknown, mountId: unknown) => chats.planGraduate(e.sender.id, mountId, planId, name));
  // A chat's terminals: every call names an attached mount of the chat window, plus the tab;
  // payloads and tab ids are validated in terminal-tasks. Refused fire-and-forget calls are dropped.
  ipcMain.handle(IPC.terminalStart, (e, projectPath: unknown, cols: unknown, rows: unknown, mountId: unknown, tabId: unknown) => {
    const key = chats.tryKey(e.sender.id, mountId);
    return key === undefined
      ? { error: "Terminals run from the chat window." }
      : deps.terminalTasks.start({ clientId: e.sender.id, mountId: key }, tabId, projectPath, cols, rows);
  });
  ipcMain.on(IPC.terminalWrite, (e, data: unknown, mountId: unknown, tabId: unknown) => {
    const key = chats.tryKey(e.sender.id, mountId);
    if (key !== undefined) deps.terminalTasks.write(key, tabId, data);
  });
  ipcMain.on(IPC.terminalResize, (e, cols: unknown, rows: unknown, mountId: unknown, tabId: unknown) => {
    const key = chats.tryKey(e.sender.id, mountId);
    if (key !== undefined) deps.terminalTasks.resize(key, tabId, cols, rows);
  });
  ipcMain.on(IPC.terminalAck, (e, chars: unknown, mountId: unknown, tabId: unknown) => {
    const key = chats.tryKey(e.sender.id, mountId);
    if (key !== undefined) deps.terminalTasks.ack(key, tabId, chars);
  });
  // No tab = every tab of the chat.
  ipcMain.handle(IPC.terminalStop, async (e, mountId: unknown, tabId?: unknown) => {
    const key = chats.tryKey(e.sender.id, mountId);
    if (key === undefined) return;
    await (tabId === undefined ? deps.terminalTasks.stopMount(key) : deps.terminalTasks.stop(key, tabId));
  });
  // The close cards' fresh check: what runs in this chat's terminals (or one tab's) right now.
  ipcMain.handle(IPC.terminalRunning, (e, mountId: unknown, tabId?: unknown) => {
    const key = chats.tryKey(e.sender.id, mountId);
    return key === undefined ? [] : deps.terminalTasks.runningCommand(key, tabId);
  });
  ipcMain.on(IPC.terminalOpenLink, (e, url: unknown, mountId: unknown) => {
    const href = chats.tryKey(e.sender.id, mountId) === undefined ? undefined : terminalLink(url);
    if (href) deps.shell.openExternal(href).catch((err: unknown) => console.error("terminal link failed:", err));
  });
  // Clicked local paths (#779, #1771): validated and resolved here, never by the renderer.
  const openLocal = (raw: unknown, project: string | undefined, inEditor = false): void => {
    const abs = chatPathTarget(raw, project, homedir());
    if (!abs) return;
    void openChatPath(abs, {
      realpath,
      stat,
      editorApp: deps.getEditorApp(),
      terminalApp: deps.getTerminalApp(),
      openDir: deps.shell.openPath,
      openDefault: deps.shell.openPath,
      reveal: deps.shell.reveal,
      openInEditor: (app, p) => execFileAsync("/usr/bin/open", ["-a", app, p]),
    }, inEditor);
  };
  ipcMain.on(IPC.chatOpenPath, (e, raw: unknown, mountId: unknown, inEditor?: unknown) => {
    const key = chats.tryKey(e.sender.id, mountId);
    if (key !== undefined) openLocal(raw, host.liveProjectOf(key), inEditor === true);
  });
  // A report has no project, so a relative path is refused.
  ipcMain.on(IPC.reportOpenPath, (e, raw: unknown) => {
    if (deps.isReportClient(e.sender.id)) openLocal(raw, undefined);
  });
  ipcMain.handle(IPC.chatPreviewFile, (e, raw: unknown, mountId: unknown) => host.chat.previewFile(e.sender.id, mountId, raw));
  ipcMain.handle(IPC.availableClis, () => host.availableClis());
  ipcMain.handle(IPC.detectedClis, () => host.detectedClis());
  ipcMain.handle(IPC.availableModels, () => host.models());
  ipcMain.handle(IPC.getModelMemory, (_e, skillName: string) => host.modelMemory.get(skillName));
  ipcMain.handle(IPC.setModelMemory, (_e, skillName: string, modelId: string) => host.modelMemory.set(skillName, modelId));

  ipcMain.handle(IPC.getPersona, () => host.persona.get());
  ipcMain.handle(IPC.savePersona, async (_e, p: Persona) => {
    await host.persona.save(p);
    deps.push.broadcast(IPC.personaChanged, p.name.trim() || "Bean");
  });

  const memory = host.memory;
  ipcMain.handle(IPC.listMemories, () => memory.list());
  ipcMain.handle(IPC.appendMemories, (_e, additions: Memory[]) => memory.append(additions));
  ipcMain.handle(IPC.updateMemory, (_e, id: string, text: string) => memory.update(id, text));
  ipcMain.handle(IPC.deleteMemories, (_e, ids: string[]) => memory.delete(ids));
  ipcMain.handle(IPC.updateMemoryCategory, (_e, id: string, category: string | null) => memory.updateCategory(id, category));
  ipcMain.handle(IPC.renameMemoryCategory, (_e, from: string, to: string) => memory.renameCategory(from, to));
  ipcMain.handle(IPC.memoryOwnerIds, () => memory.ownerIds());
  ipcMain.on(IPC.chatIncognito, (e, on: unknown, mountId: unknown) => chats.incognito(e.sender.id, mountId, on));
  ipcMain.handle(IPC.chatThreadSave, (e, req: unknown, mountId: unknown) => chats.threadSave(e.sender.id, mountId, req));
  ipcMain.handle(IPC.chatThreadGet, (e, id: unknown, mountId: unknown) => chats.threadGet(e.sender.id, mountId, id));
  ipcMain.handle(IPC.chatMainSince, (e, cursor: unknown, mountId: unknown) => chats.mainSince(e.sender.id, mountId, cursor));
  ipcMain.handle(IPC.chatBoundSince, (e, cursor: unknown, generation: unknown, mountId: unknown) =>
    chats.boundSince(e.sender.id, mountId, cursor, generation));
  ipcMain.handle(IPC.chatUnbind, (e, generation: unknown, mountId: unknown) => chats.unbind(e.sender.id, mountId, generation));
  ipcMain.handle(IPC.chatReconnect, (e, conversationId: unknown, mountId: unknown) => chats.reconnect(e.sender.id, mountId, conversationId));
  ipcMain.handle(IPC.chatAdopt, (e, conversationId: unknown, mountId: unknown) => chats.adopt(e.sender.id, mountId, conversationId));
  ipcMain.handle(IPC.chatGatherContext, (e, anchor: unknown, mountId: unknown) => chats.gatherContext(e.sender.id, mountId, anchor));
  ipcMain.handle(IPC.chatReact, (e, req: unknown, mountId: unknown) => chats.react(e.sender.id, mountId, req));
  // Core-owned chat rooms (#1890): the host checks the chat window and the mount.
  ipcMain.handle(IPC.roomSubscribe, (e, chatId: string, opts: RoomSubscribe) => roomsOf(host).subscribe(e.sender.id, chatId, opts));
  ipcMain.handle(IPC.roomLoadOlder, (e, cursor: RoomCursor, beforeItemId: string, limit: number) => roomsOf(host).loadOlder(e.sender.id, cursor, beforeItemId, limit));
  ipcMain.handle(IPC.roomUnsubscribe, (e, key: RoomKey, mountId: string) => roomsOf(host).unsubscribe(e.sender.id, key, mountId));
  ipcMain.handle(IPC.roomIntent, (e, req: RoomIntentRequest) => roomsOf(host).intent(e.sender.id, req));
  ipcMain.handle(IPC.homeMarkSeen, (e, upToPostId: unknown) => {
    if (!deps.isChatClient(e.sender.id)) throw new Error("Home is seen in the chat window.");
    return host.homeMarkSeen(upToPostId);
  });
  // The history sidebar: the host refuses any client but the chat window (same path as over SSH, #1539).
  ipcMain.handle(IPC.chatThreadList, (e) => chats.history(e.sender.id).list());
  ipcMain.handle(IPC.chatThreadSearch, (e, query: unknown) => chats.history(e.sender.id).search(query));
  ipcMain.handle(IPC.chatThreadDelete, (e, id: unknown, opts?: { force?: boolean }) => chats.history(e.sender.id).delete(id, opts));
  ipcMain.handle(IPC.chatThreadStar, (e, id: unknown, starred: unknown) => chats.history(e.sender.id).star(id, starred));
  ipcMain.handle(IPC.chatThreadRename, (e, id: unknown, title: unknown) => chats.history(e.sender.id).rename(id, title));
  ipcMain.handle(IPC.chatThreadGroup, (e, ids: unknown, name: unknown) => chats.history(e.sender.id).group(ids, name));
  ipcMain.handle(IPC.chatThreadGroupRename, (e, from: unknown, to: unknown) => chats.history(e.sender.id).groupRename(from, to));
  // Synced chats: the host checks the chat window / mount and the owner's catalog (same as over SSH).
  ipcMain.handle(IPC.syncedChatList, (e) => chats.syncedList(e.sender.id));
  ipcMain.handle(IPC.syncedChatGet, (e, surface: unknown, conversationId: unknown, mountId: unknown) =>
    chats.syncedGet(e.sender.id, mountId, surface, conversationId));
  ipcMain.handle(IPC.syncedChatSend, (e, surface: unknown, conversationId: unknown, text: unknown, mountId: unknown) =>
    chats.syncedSend(e.sender.id, mountId, surface, conversationId, text));
  ipcMain.handle(IPC.syncedChatResume, (e, surface: unknown, conversationId: unknown, mountId: unknown) =>
    chats.syncedResume(e.sender.id, mountId, surface, conversationId));
  // Continue in Discord: the host checks the chat, Home and its incognito latch (same as over SSH).
  ipcMain.handle(IPC.deskContinue, (e, req: unknown, mountId: unknown) => chats.deskContinue(e.sender.id, mountId, req));
  ipcMain.handle(IPC.deskContinueLink, (e, req: unknown, mountId: unknown) => chats.deskContinueLink(e.sender.id, mountId, req));
  ipcMain.handle(IPC.deskContinueRelink, (e, mountId: unknown) => chats.deskContinueRelink(e.sender.id, mountId));
  // Fire-and-forget: the chat window is already closing. A failure already raised its bubble
  // (onMemoryFailure); this only logs it.
  ipcMain.on(IPC.rememberOnClose, (e, transcript: unknown, opts: unknown) => chats.rememberOnClose(e.sender.id, transcript, opts));
  ipcMain.handle(IPC.getMemoryBatch, () => memory.batch());
  ipcMain.handle(IPC.undoMemoryBatch, () => memory.undoBatch());
  ipcMain.handle(IPC.getLastDream, () => memory.lastDream());
  ipcMain.handle(IPC.undoLastDream, () => memory.undoLastDream());
  ipcMain.handle(IPC.dreamDetails, () => memory.dreamDetails());

  const notes = host.notes;
  ipcMain.handle(IPC.listNotes, (_e, opts?: unknown) => notes.list(opts));
  ipcMain.handle(IPC.saveNote, (e, draft: NoteDraft, images?: unknown, ref?: RoomRef) => notes.save(draft, images, ref, e.sender.id));
  ipcMain.handle(IPC.saveNoteImage, (_e, bytes: unknown) => notes.saveImage(bytes));
  ipcMain.handle(IPC.noteImage, (_e, id: unknown) => notes.image(id));
  ipcMain.handle(IPC.archiveNote, (_e, slug: unknown) => notes.archive(slug));
  ipcMain.handle(IPC.restoreNote, (_e, slug: unknown) => notes.restore(slug));
  ipcMain.handle(IPC.purgeNote, (_e, slug: unknown) => notes.purge(slug));
  // === true, not a cast: the renderer's types are erased by the time a value crosses IPC,
  // and every truthy payload ("false" included) would otherwise star the note.
  ipcMain.handle(IPC.starNote, (_e, slug: string, starred: unknown) => notes.star(slug, starred === true));
  ipcMain.handle(IPC.noteHistory, (_e, slug: string) => notes.history(slug));

  const configHandlers = buildConfigHandlers({
    getConfig: host.getConfig,
    applyConfig: host.applyConfig,
    onApplied: () => deps.push.broadcast(IPC.cliAvailabilityChanged, undefined),
  });
  ipcMain.handle(IPC.getConfig, () => configHandlers.get());
  ipcMain.handle(IPC.saveConfig, (_e, update: ConfigUpdate) => configHandlers.save(update));

  const chatopsHandlers = buildChatopsHandlers(deps);
  ipcMain.handle(IPC.chatopsStatus, () => chatopsHandlers.status());
  ipcMain.handle(IPC.chatopsStart, (_e, bot: ChatopsBot) => chatopsHandlers.start(bot));
  ipcMain.handle(IPC.chatopsStop, (_e, bot: ChatopsBot) => chatopsHandlers.stop(bot));
  const destinations = host.destinations;
  ipcMain.handle(IPC.destinationsList, () => destinations.list());
  ipcMain.handle(IPC.destinationsName, (_e, surface: unknown, conversationId: unknown, alias: unknown) =>
    destinations.name(surface, conversationId, alias));
  ipcMain.handle(IPC.destinationsClear, (_e, surface: unknown, conversationId: unknown) =>
    destinations.clear(surface, conversationId));
  ipcMain.handle(IPC.destinationsNameRaw, (_e, surface: unknown, conversationId: unknown, alias: unknown) =>
    destinations.nameRaw(surface, conversationId, alias));
  ipcMain.handle(IPC.channelProjectsList, () => host.channelProjects.list());
  ipcMain.handle(IPC.channelProjectsSet, (_e, surface: unknown, scopeId: unknown, projectPaths: unknown) =>
    host.channelProjects.set(surface, scopeId, projectPaths));
  // Mount-owned cards (#1539): the host checks the chat window, the mount and the card's owning chat.
  ipcMain.handle(IPC.sendToDestination, (e, proposalId: unknown, optionId: unknown, mountId: unknown) =>
    chats.sendToDestination(e.sender.id, mountId, proposalId, optionId));
  ipcMain.handle(IPC.routineDraftSave, (e, id: unknown, mountId: unknown) => chats.routineDraftSave(e.sender.id, mountId, id));
  ipcMain.handle(IPC.chatBoardConfirm, (e, answer: unknown, mountId: unknown) => chats.coordinationAnswer(e.sender.id, mountId, "signal", answer));
  ipcMain.handle(IPC.chatGroupPauseConfirm, (e, answer: unknown, mountId: unknown) => chats.coordinationAnswer(e.sender.id, mountId, "group", answer));
  ipcMain.handle(IPC.destinationsRetarget, (_e, alias: unknown, surface: unknown, conversationId: unknown) =>
    destinations.retarget(alias, surface, conversationId));


  const proposals = host.skillProposals;
  ipcMain.handle(IPC.skillProposalsList, () => proposals.list());
  ipcMain.handle(IPC.skillProposalsApprove, (_e, id: string) => proposals.approve(id));
  ipcMain.handle(IPC.skillProposalsReject, (_e, id: string) => proposals.reject(id));
  ipcMain.handle(IPC.skillProposalsUndo, (_e, id: string) => proposals.undo(id));
  const routines = host.routines;
  ipcMain.handle(IPC.routinesList, () => routines.list());
  ipcMain.handle(IPC.routinesSave, (_e, routine: RoutineSave) => routines.save(routine));
  ipcMain.handle(IPC.routinesDelete, (_e, name: string) => routines.remove(name));
  ipcMain.handle(IPC.routinesState, () => routines.state());
  ipcMain.handle(IPC.routinesRunNow, (_e, name: string, force?: boolean) => routines.runNow(name, force));
  ipcMain.handle(IPC.routinesRetryLast, (_e, name: string, runId: string, force?: boolean) => routines.retryLast(name, runId, force));
  ipcMain.handle(IPC.routinesDropHeld, (_e, name: string, slotAt: string) => routines.dropHeld(name, slotAt));
  ipcMain.handle(IPC.boardList, (_e, query: BoardQuery) => host.board.list(query));
  ipcMain.handle(IPC.boardSet, (_e, change: OwnerSignalMutation) => host.board.set(change));
  ipcMain.handle(IPC.workList, (_e, filter: WorkListFilter, cursor?: string) => host.work.list(filter, cursor));
  ipcMain.handle(IPC.workGet, (_e, id: string) => host.work.get(id));
  ipcMain.handle(IPC.workAct, (_e, id: string, action: WorkAction) => host.work.act(id, action));
  ipcMain.handle(IPC.workFile, (_e, id: string, fileId: string) => host.work.file(id, fileId));
  // The path stays here: the renderer names the work and the file, and hears only whether it is there.
  ipcMain.handle(IPC.workFileReveal, (_e, id: string, fileId: string) => {
    const path = host.work.locate(id, fileId);
    if (path !== undefined) deps.shell.reveal(path);
    return path !== undefined;
  });
  ipcMain.handle(IPC.groupHold, (_e, change: GroupHoldMutation) => host.board.hold(change));
  ipcMain.handle(IPC.routinesPause, (_e, name: unknown, opts: unknown) => routines.pause(name, opts));
  ipcMain.handle(IPC.routinesRunOnce, (e, name: unknown, request: unknown, ref?: RoomRef) => routines.runOnce(name, request, { surface: "desktop" }, ref, e.sender.id));
  ipcMain.handle(IPC.routineStop, (_e, name: unknown, run: unknown) => routines.stop(name, run));
  ipcMain.handle(IPC.routinesAttempts, (_e, runId: string) => routines.attempts(runId));
  ipcMain.handle(IPC.routinesCheckNow, (e, name: string, force?: boolean, ref?: RoomRef) => routines.checkNow(name, force, ref, e.sender.id));
  ipcMain.handle(IPC.routinesPreviewWatch, (_e, w: RoutineWatch) => routines.previewWatch(w));
  ipcMain.handle(IPC.routinesEnableWatch, (_e, name: string, queueExisting: boolean) => routines.enableWatch(name, queueExisting));
  ipcMain.handle(IPC.routinesSinkRecipients, () => routines.sinkRecipients());
  ipcMain.handle(IPC.routinesDraftBrief, (_e, sentence: string, previous?: RoutineBrief) => routines.draftBrief(sentence, previous));
  ipcMain.handle(IPC.routinesBuild, (_e, brief: RoutineBrief) => routines.build(brief));
  ipcMain.handle(IPC.routinesBuilds, () => routines.builds());
  ipcMain.handle(IPC.routinesCancelBuild, (_e, name: string) => routines.cancelBuild(name));
  ipcMain.handle(IPC.routinesDismissBuild, (_e, name: string) => routines.dismissBuild(name));

  const todos = host.todos;
  ipcMain.handle(IPC.todosList, (_e, routine: string) => todos.list(routine));
  ipcMain.handle(IPC.todosListAll, () => todos.listAll());
  ipcMain.handle(IPC.todosAdd, (_e, routine: string, text: string) => todos.add(routine, text));
  ipcMain.handle(IPC.todosEdit, (_e, id: string, text: string) => todos.edit(id, text));
  ipcMain.handle(IPC.todosDelete, (_e, id: string) => todos.remove(id));
  ipcMain.handle(IPC.todosReorder, (_e, id: string, newOrder: number) => todos.reorder(id, newOrder));
  ipcMain.handle(IPC.todosClearFinished, (_e, routine: string) => todos.clearFinished(routine));
  ipcMain.handle(IPC.todosRetry, (_e, id: string) => todos.retry(id));
  // The host handler re-checks every argument (the renderer is untrusted) and the version the owner saw.
  const seeds = host.seeds;
  ipcMain.handle(IPC.listSeeds, () => seeds.list());
  ipcMain.handle(IPC.resolveSeed, (_e, id: unknown, status: unknown, version: unknown, reason?: unknown) => seeds.resolve(id, status, version, reason));
  ipcMain.handle(IPC.undoSeed, (_e, id: unknown, version: unknown) => seeds.undo(id, version));
  ipcMain.handle(IPC.editSeed, (_e, id: unknown, text: unknown, version: unknown) => seeds.edit(id, text, version));
  ipcMain.handle(IPC.snoozeSeed, (_e, id: unknown, action: unknown, version: unknown) => seeds.snooze(id, action, version));
  ipcMain.handle(IPC.listReminders, () => host.reminders.list());
  ipcMain.handle(IPC.cancelReminder, (_e, id: unknown) => host.reminders.cancel(id));
  ipcMain.handle(IPC.shiftReminder, (_e, id: unknown, action: unknown, at: unknown) => host.reminders.shift(id, action, at));

}

/** The shell's own channels: theme, updates, About, opening windows and their pull-on-mount stores. */
export function registerShellIpc(electronIpc: IpcLike, deps: ShellIpcDeps): void {
  const ipcMain = guardIpc(electronIpc, []);
  ipcMain.handle(IPC.getAppInfo, () => deps.getAppInfo());

  const theme = buildThemeHandlers(deps);
  ipcMain.handle(IPC.getTheme, () => theme.get());
  ipcMain.handle(IPC.setTheme, async (_e, next: Theme) => {
    await theme.set(next);
    deps.push.broadcast(IPC.themeChanged, next);
  });

  ipcMain.handle(IPC.getChatShortcut, () => deps.chatShortcut.state());
  ipcMain.handle(IPC.setChatShortcut, (_e, next: unknown) => deps.chatShortcut.set(next));
  ipcMain.on(IPC.recordChatShortcut, (_e, on: unknown) => (on === true ? deps.chatShortcut.release() : deps.chatShortcut.restore()));

  const updateHandlers = buildUpdateHandlers(deps);
  ipcMain.handle(IPC.checkForUpdate, () => updateHandlers.check());
  ipcMain.handle(IPC.installUpdate, () => updateHandlers.install());
  ipcMain.on(IPC.openUpdateReleasePage, () => updateHandlers.openReleasesPage());

  ipcMain.handle(IPC.openComponent, (_e, kind: ComponentKind, payload?: unknown) => { const to = componentToOpen(kind, payload); return deps.openComponent(to.kind, to.target); });
  ipcMain.handle(IPC.getPendingDroppedUrl, () => deps.getPendingDroppedUrl());
  ipcMain.handle(IPC.getPendingDashboardTarget, () => deps.getPendingDashboardTarget());
  ipcMain.handle(IPC.getPendingSproutsTarget, () => deps.getPendingSproutsTarget());
  ipcMain.on(IPC.openChatHome, () => deps.openChatHome());
  ipcMain.handle(IPC.getPendingChatHome, () => deps.getPendingChatHome());
  ipcMain.on(IPC.runInChat, (_e, payload: ChatPromptPayload) => deps.runInChat(payload));
  ipcMain.handle(IPC.getPendingChatPrompt, () => deps.getPendingChatPrompt());
  ipcMain.handle(IPC.getPendingInterruptedRunNotices, () => deps.getPendingInterruptedRunNotices());
  ipcMain.handle(IPC.coreList, () => deps.cores.list());
  ipcMain.handle(IPC.coreAdd, (_e, host: unknown, container: unknown) => deps.cores.add(host, container));
  ipcMain.handle(IPC.coreRemove, (_e, id: unknown) => deps.cores.remove(id));
  ipcMain.handle(IPC.coreSwitch, (_e, id: unknown) => deps.cores.switchTo(id));
  ipcMain.handle(IPC.coreStatus, () => deps.cores.status());
  ipcMain.on(IPC.coreTakeBack, () => deps.cores.takeBack());
  ipcMain.on(IPC.coreTakeOver, () => deps.cores.takeOver());
  ipcMain.on(IPC.chatCloseKept, (evt, requestId: unknown) => deps.cores.closeKept(evt.sender.id, requestId));

  // Lets a component window grow to fit its own content (e.g. About growing when an update
  // notice appears) instead of clipping it.
  ipcMain.on(IPC.resizeWindowToContent, (e, height: number) => deps.shell.fitHeight(e.sender.id, height));
}
