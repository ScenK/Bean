import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  chatPlanProgress,
  apnsFile, phonesFile, configFile, projectsFile, skillsDir, personaFile, dbFile, remindersFile, modelMemoryFile, clisFile, routinesDir, routineStateFile, outboxDir,
  scratchDir, buildsDir, imagesDir, isValidSessionId, resumeCommand, pruneStepAttempts, listStepAttempts, retryLastEligible, CLI_NAMES, watchCliModels,
  loadConfig, saveConfig, loadLayeredSkills, loadProjects, loadProjectsStrict, saveProjects, saveSkill, deleteSkill, loadPersona, loadPersonaNameSync, savePersona,
  makeOpenAIConverse, makeOpenAIEmbed, makeRankByMeaning, makeOpenAIImageGen, loadMemories, appendMemories, updateMemory, updateMemoryCategory, renameMemoryCategory,
  deleteMemories, extractMemories, maybeDream, getMemoryMeta, restoreDreamRun, dreamDetails, holdSchedulerLease, DESKTOP_LEASE_LABEL, INSTALLED_CORE_LEASE_LABEL, enqueueOutbox, countOutbox,
  answerRoutineTrigger, answerTodoRun, createCoordinationCards, getDispatch, getTodo, queueTodoDispatch, pendingTodoCount, resolveTodoRoutine, sproutRunFacts, withDispatch, openOfDispatch, enqueueDispatchNotice, threadDispatches, dispatchContext, type Dispatch, loadNotes, saveNote, archiveNote, restoreNote, purgeNote, starNote,
  loadNoteHistory, saveNoteImage, loadNoteImage, detectClis, loginShellPath, resolveCliPath, loadRoutines, saveRoutine,
  applyGroupHold, applyOwnerSignalMutation, listGroupHolds, listHandoffs, listHeldSlots, listSignalRejections, listSignals, unreadableRoutineFiles,
  deleteRoutine, forgetSproutCoordination, handoffProblems, loadRoutineStates, runDelegate, killAllDelegates, killAllCommands, ROUTINE_STEP_TIMEOUT_MS, addTodo, listTodos,
  listAllTodos, editTodoText, deleteTodo, reorderTodo, clearFinishedTodos, retryTodo, sproutWorkProject, deleteTodosForRoutine, sweepDeadRuns, reconcileAuditRuns,
  isWatchSeeded, clearWatch, watchSourceKey, briefMessages, parseBrief, isLiveCli, findDelegateRun, resumableRun, getDesktopChat,
  deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats, renameDesktopChatGroup, listDesktopChats, searchDesktopChats, insertHomePost, countPendingHomePosts, unseenHomePosts, markHomeSeen, MAIN_CONVERSATION_ID, nextHomePostExpiry, detectTools,
  fetchText, createRoutineWiring, startReminderLoop, deliverUntargeted, deliverOwnerNotice, dispatchNotice, runOnceSkipText, sinkRecipients, reachableHomeDms, ownerSubjectIds, chatopsOwnerSync, listDestinations, destinationLabel,
  matchDestination, ambientSpeakers, setAlias, clearAlias, retargetAlias, sinkSaveProblem, coordinationSaveProblem, describeRoutineError, loadChatopsOwners, loadModelMemory, listChatopsConversations, chatopsConversationTurns,
  saveModelMemory, getBinding, bindingFor, ConversationCatalog, turnAt, type BoundLive, type BoundLiveEvent, resolveDelegateSelection, cliOffersModel, resolveWireModel, liveRuns, isSproutStepRun, ConversationStore, mainCutover, runMainCutover, HOME_THREAD_ID,
  activeSeeds, loadPulseSchedule, muteEventTool, plantMindItem, plantSeedTool, resolveMindItemByTopic, resolveSeedTool, runProactivePulse, setEventMuted, snoozeMindItemByTopic, snoozeSeedTool, type Proactivity,
  type SignalEntry, type CliModels, type CliName, type HomePosted, type InterruptedSprout, type MissedSprout, type ChatopsSurface, type DreamDigest, type Reminder, type Routine, type RunOnceOrigin, type RoutineTrigger, type TriggerResult,
  type RoutineTriggerAnswer, type SchedulerAdmission, type Transport, createRoutine, runShellCommand, spawnEnv, evaluatePlanStep, summarizePlanNote,
  type LiveCli, type PlanUpdate, projectForFolder, activePlan,
  type NoteDraft, type SproutRunOnceResult, type WatchCheckResult,
} from "@bean/core";
import { buildActionTools, routineTools } from "./action-tools.js";
import { createAttachments, shellAt } from "./attachments.js";
import { buildChatHandler, buildChatThreadHandlers, buildModelMemoryHandlers, buildModelsHandler, canRunSproutOnce, routeSynced, type HomeMirror, type SproutWork } from "./chat.js";
import { createChatSessions } from "./chat-sessions.js";
import { createBotHeld } from "./bot-held.js";
import { buildChatReact } from "./chat-react.js";
import type { ConfigUpdate, ConfigView } from "./config.js";
import type { ChatopsBot } from "./chatops-servers.js";
import { createDelegateTasks, resolvedPathSpawnFn } from "./delegate-tasks.js";
import { buildChannelProjectHandlers } from "./channel-projects.js";
import { buildDestinationHandlers, buildSendHandlers } from "./destinations.js";
import {
  buildDeleteSkillHandler, buildListProjectsHandler, buildListSkillsHandler, buildSaveProjectsHandler, buildSaveSkillHandler,
  buildPersonaHandlers, buildSkillProposalHandlers, buildTodoHandlers, buildSeedHandlers, buildReminderHandlers,
} from "./handlers.js";
import { createLiveTasks, type LiveOwner } from "./live-tasks.js";
import { answerBoundRequest, answerBoundStart } from "./bound-steer.js";
import { createPlanTasks, type PlanStateEvent, type PlanTasks } from "./plan-tasks.js";
import { buildDeskLinkHandlers, unlinkReceipt } from "./desk-continue.js";
import { buildSyncedChatHandlers } from "./synced-chats.js";
import { buildMemoryHandlers } from "./memory.js";
import { createMemoryEpisodes } from "./memory-episodes.js";
import { buildRoomCardHandler } from "./room-cards.js";
import { buildRoomIntents } from "./room-intents.js";
import { buildTranslate } from "./translate.js";
import { buildGatherContext } from "./task-context.js";
import { startMemoryDigest } from "./memory-digest.js";
import { PULSE_LIVE, startPulse, type PulseHandle } from "./pulse.js";
import { startBots, type HostBotsOptions } from "./bots.js";
import { buildNotesHandlers } from "./notes.js";
import { createRoutineBuilder, sweepStaleBuildDirs } from "./routine-builder.js";
import { buildBoardHandlers } from "./coordination.js";
import { buildWorkHandlers } from "./works.js";
import { createChatWork } from "./chat-work.js";
import { buildRoutineHandlers, type Admission } from "./routines.js";
import { buildRoutineDraftHandlers, canSaveDrafts } from "./routine-drafts.js";
import { createPrivateRuns } from "./private-runs.js";
import { LOCAL_SHELL, NO_CHAT, type ClientId, type HostPush, type TurnOrigin } from "./shell-ops.js";
import { applyBoundLiveJob, applyDelegateJob, applyLiveJob, createRoutineBubbles, createTaskStatus, type JobOwner, type TaskJob } from "./task-status.js";
import { buildRoomImageHandler } from "./room-images.js";
import { buildProjectGate, buildRoomAgentSendHandler } from "./room-agent-send.js";
import { buildRoomLiveHandler } from "./room-live.js";
import { buildRoomPlanHandler } from "./room-plan.js";
import { buildRoomRelayHandler } from "./room-relay.js";
import { createRoomIngest, type RoomIngest } from "./room-ingest.js";
import { createRoomAdapters, type RoomAdapters, type RoomRef } from "./room-adapters.js";
import type { PushRegister, RoomSubscribed, ShellFeature } from "./contract.js";
import { buildRoomTurnHandlers } from "./room-turns.js";
import { buildRoomHandlers, ChatRoomStore, coreName, type ChatRoomDeps } from "./chat-rooms.js";
import { createHomeBubble } from "./home-bubble.js";
import { createPhonePush, pairedPhone, PHONE_ONLY } from "./phones.js";
import { createNotices, cutKey, jobNews, missedKey, runKey } from "./notices.js";
import { createRemoteAccess } from "./remote-access.js";
import { createRuntimeConfig } from "./runtime-config.js";
import { busyWork, LEASE_LOST, UPDATING, type CoreLatch } from "./core-update.js";

export interface HostDeps {
  /** The data directory (`~/.bean`), already created private. */
  dir: string;
  /** The built-in `.bean` (the repo's, or the packaged app's `Resources/builtin`). */
  builtinDir: string;
  /** Mount-tagged pushes; the shell adapter routes them to the client holding the chat. */
  push: HostPush;
  /** Every change of the status list, whole: the shell's keep-awake counts all of it, its bubbles only what `visibleJobs` leaves. */
  onJobs: (jobs: TaskJob[]) => void;
  /** Every move of a chat's plan, whether a window shows the chat or not (the shell's notices and keep-awake). `hidden` = the
   * chat is another shell's off-the-record one: nothing here may tell of it. */
  onPlan?: (chatId: string, event: PlanUpdate, hidden: boolean) => void;
  /** Desktop notifications (reminders, sprout digests and alarms); dropped while unavailable. */
  notification: Transport;
  /** Whether a client is the chat window — the only client that may drive chats and agent sessions. */
  isChatClient: (clientId: ClientId) => boolean;
  /** Registers a synchronous teardown for the shell's quit. */
  onQuit: (fn: () => void) => void;
  /** Shell-owned per-chat state to drop with a released chat (the desktop's terminals). */
  onChatRelease?: (mountId: string) => void;
  /** The Discord and Teams bots, which the host supervises and autostarts (#805). */
  bots: HostBotsOptions;
  /** No desktop shell (`bean-core`, #806): the lease is labelled for it, a lost lease calls this
   * (the service manager restarts the process, which then stands by), and missed sprouts get a
   * notice and are rebased to their next slot — there is no Run-now button to clear them. */
  headless?: {
    onLeaseLost: () => void;
    /** Installed directly on this machine (`isInstalledCore`): takes over at once from one like it that crashed (#1913). */
    installed?: boolean;
  };
  /** This process now holds the scheduler lease, or lost it for good. The first can come before `createHost` returns: ask
   * `schedulerLease.held()` then. */
  onLease?: (held: boolean) => void;
  /** Where this machine's own chat windows hear of their rooms (#1891). Absent = it has none (`bean-core`). */
  chatRooms?: RoomShell;
}

/** Where rooms' pushes go on this machine. */
export interface RoomShell {
  /** A local window's room change, and any chat's sidebar row change; a remote shell gets both over its attachment. */
  push: (mountId: string, m: Parameters<NonNullable<ChatRoomDeps["push"]>>[1]) => void;
  listChanged: NonNullable<ChatRoomDeps["listChanged"]>;
  roomDeleted: NonNullable<ChatRoomDeps["roomDeleted"]>;
}

export const DREAM_FIRST_CHECK_MS = 10 * 60_000;
export const DREAM_CHECK_EVERY_MS = 6 * 3_600_000;
/** The scheduled dream check (#1230), under the scheduler lease: first DREAM_FIRST_CHECK_MS after
 * boot — after the memory digest's first tick has stamped its watermark (so a startup dream's counts
 * aren't swallowed) and clear of boot work — then every DREAM_CHECK_EVERY_MS, which is also the
 * retry backoff after a failed or uncommitted run. Returns the stop. */
export function startDreamChecks(canRun: () => boolean, check: () => Promise<void>): () => void {
  const tick = (): void => {
    if (canRun()) check().catch((err: unknown) => console.error("memory dream failed:", err));
  };
  let every: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => { tick(); every = setInterval(tick, DREAM_CHECK_EVERY_MS); }, DREAM_FIRST_CHECK_MS);
  return () => { clearTimeout(first); clearInterval(every); };
}

export const missedNotice = (missed: MissedSprout[]): string =>
  `Missed while Bean was down (not run — no catch-up): ${missed.map((m) => `"${m.name}"`).join(", ")}. They resume at their next slot.`;

/** Sprouts cut off mid-run when Bean stopped (headless: an owner DM). */
export function interruptedNotice(cut: InterruptedSprout[]): string {
  const names = (of: InterruptedSprout[]): string => of.map((s) => `"${s.name}"`).join(", ");
  const chained = cut.filter((s) => s.chained);
  return `Bean stopped before these sprout runs finished (marked failed, not re-run): ${names(cut)}.${chained.length > 0 ? ` The sprouts after ${names(chained)} weren't started by ${chained.length > 1 ? "those runs" : "that run"}.` : ""}`;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");
/** Local time of `iso`, with its date when that isn't `now`'s day. */
const localSlot = (iso: string, now: Date): string => {
  const at = new Date(iso);
  const time = `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
  return at.toDateString() === now.toDateString() ? time : `${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
};
const andList = (items: string[]): string => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0] ?? "");
/** The desktop's Home post for sprouts that missed a slot while Bean was closed (#1465), in Bean's
 * words. Slot times are local; one on an earlier day than `now` carries its date. */
export function missedHomeNotice(missed: MissedSprout[], now: Date): string {
  const list = andList(missed.map((m) => `**${m.name}** (${localSlot(m.at, now)})`));
  return missed.length === 1
    ? `While I was closed, 1 sprout missed its time: ${list}. I didn't run it. It'll run at its next slot. Use **Run now** in the Sprouts window to catch it up.`
    : `While I was closed, ${missed.length} sprouts missed their time: ${list}. I didn't run them. They'll run at their next slot. Use **Run now** in the Sprouts window to catch one up.`;
}
/** The desktop's Home post for sprouts cut off mid-run (#1699), in Bean's words. */
export function interruptedHomeNotice(cut: InterruptedSprout[], now: Date): string {
  const one = cut.length === 1;
  const list = andList(cut.map((s) => `**${s.name}** (started ${localSlot(s.at, now)})`));
  const chained = cut.filter((s) => s.chained);
  const after = chained.length === 0 ? ""
    : ` The sprouts after ${one ? "it" : andList(chained.map((s) => `**${s.name}**`))} weren't started by ${chained.length > 1 ? "those runs" : "that run"}.`;
  return `I stopped before ${one ? "1 sprout run" : `${cut.length} sprout runs`} finished: ${list}. I marked ${one ? "it" : "them"} failed and didn't run ${one ? "it" : "them"} again.${after} Use **Run now** in the Sprouts window to start ${one ? "it" : "one"} again.`;
}

/** The Electron-free host: the stateful registries (chat mounts and turns, delegates, live sessions,
 * status bubbles, runtime config, routine builder), the scheduler lease, the reminder loop, the
 * sprout scheduler, the Discord and Teams bots, and every handler the shell's IPC adapter wires to a
 * channel. Throws when the config can't load. */
export async function createHost(deps: HostDeps) {
  const { dir, builtinDir: projectDir } = deps;
  const db = dbFile(dir);
  // What Bean is working on, and what failed (design 2a).
  /** The thread a chat (mount) writes, or wrote: what its bubbles and notifications open (#1887). */
  let chatOf: (mountId: string) => string | undefined = () => undefined; // set once `threads` exists
  const taskStatus = createTaskStatus(deps.onJobs, undefined, (mountId) => chatOf(mountId));
  // A core update's admission latch (#837, core-update.ts): closed from its busy check until the
  // process exits (or the update is refused / fails). Closed = no new starts, no scheduled fires.
  let updating = false;
  // The scheduler lease is lost, for good: another Bean may be running this data directory.
  let leaseLost = false;
  const refuseStart = (): string | undefined => (updating ? UPDATING : leaseLost ? LEASE_LOST : undefined);
  // Starts admitted while open whose work isn't a running job yet (async checks before a delegate or
  // live session registers, a sprout run before its bubble, a builder agent that never gets one):
  // busy until they settle, or a latch closed in that gap would read idle.
  const pendingStarts = new Map<string, string | undefined>(); // id → the sprout it runs
  const track = <T>(start: Promise<T>, sprout?: string): Promise<T> => {
    const id = randomUUID();
    pendingStarts.set(id, sprout);
    return start.finally(() => { pendingStarts.delete(id); });
  };
  /** A run-now/retry (#1534): answers on admission, never the run's end (an SSH call would hold its
   * slot for the whole run, then fail on a reconnect). `track` spans admission through the end so a
   * core update waits for it; the background end never rejects unhandled. */
  const admit = async (name: string, start: () => Promise<SchedulerAdmission>): Promise<Admission> => {
    if (updating) return { started: false, reason: UPDATING };
    const admission = start();
    void track(admission.then((a) => (a.started ? a.done : undefined)), name).catch(() => {});
    const a = await admission;
    return a.started ? { started: true } : a;
  };
  // The remote shells' attachments (#808): their chats' pushes are numbered and buffered for a replay, and
  // a lost shell's work waits out the grace. Local windows never attach; their pushes pass through.
  const attachments = createAttachments({
    holder: (id) => sessions.holder(id), clientOf: (id) => sessions.clientOf(id), ofClient: (c) => sessions.ofClient(c),
    expire: (c) => sessions.expireClient(c), release: (c) => sessions.releaseClient(c),
    mayView: (shell, chatId) => (chatRooms.privateOwner(chatId) ?? shell) === shell,
  });
  let roomAdapters: RoomAdapters | undefined;
  let roomIngest: RoomIngest | undefined;
  const pushOut = attachments.push(deps.push);
  const push: HostPush = (mountId, kind, payload) => {
    roomAdapters?.observe(mountId, kind, payload); // the room first: a client that hears of it can already read it
    pushOut(mountId, kind, payload);
  };
  // Pushes to the phones (#1978). `bean-core` serves devices as long as it holds the lease, the Mac app only while its switch is on.
  const phonePush = createPhonePush({
    dir, role: deps.headless ? "headless" : "desktop", allowed: () => (deps.headless ? schedulerLease.held() : remoteAccess.isOpen()),
  });
  deps.onQuit(() => phonePush.stop({ wipe: false }));
  // Here, not beside its use: a sprout may have something to tell while this host still starts.
  const remoteAccess = createRemoteAccess({
    held: () => schedulerLease.held(), attachments, pushController: phonePush,
    endPrivateTurns: () => { for (const { chatId } of chatRooms.remotePrivates()) roomAdapters?.turns.abort(chatId); },
  });
  const notices = createNotices({
    phones: phonePush, view: attachments, privateOwner: (id) => chatRooms.privateOwner(id), job: (id, wasQuiet) => jobNews(db, routineStateFile(dir), id, wasQuiet),
    chat: (id) => {
      const room = chatRooms.peek(id);
      const title = id === HOME_THREAD_ID ? loadPersonaNameSync(personaFile(dir), personaFile(projectDir)) : room?.title;
      if (room) return { title: title!, items: room.state.items };
      const row = isPrivate(id) ? undefined : getDesktopChat(db, id);
      return row && { title: title ?? row.title };
    },
  });
  /** What the start tells the Mac app's phones, once it lets devices in (`openRemote`): the sprouts missed or cut off while it was closed. */
  let atStart: (() => void)[] | undefined = deps.headless ? undefined : [];
  const tellOnceOpen = (go: () => void): void => { if (atStart) atStart.push(go); else go(); };
  /** The phone a call comes from, by its attachment alone; anyone else is refused. */
  const callingPhone = (client: ClientId): NonNullable<ReturnType<typeof pairedPhone>> => {
    attachments.recheck();
    const install = attachments.installOf(client);
    const phone = pairedPhone(install, attachments.deviceOf(install));
    if (!phone) throw new Error(PHONE_ONLY);
    return phone;
  };
  // Off-the-record chats (#1971): what they run is kept in `privateRuns` and told to their own shell only.
  const privateRuns = createPrivateRuns();
  /** `chat` = what `sessions.chatOf` answers. */
  const isPrivate = (chat: string): boolean => {
    if (!chat.startsWith(NO_CHAT)) return chatRooms.privateOwner(chat) !== undefined;
    const mountId = chat.slice(NO_CHAT.length);
    return memory.isIncognito(mountId) || threads.offRecord(mountId);
  };
  const jobOwner = (chat: string, mountId: string | undefined, offRecord = isPrivate(chat)): JobOwner => {
    const shell = chatRooms.privateOwner(chat) ?? (mountId ? attachments.shellOf(mountId) : "");
    return { ...(shell ? { ownerShellId: shell } : {}), ...(offRecord ? { private: true as const } : {}) };
  };
  /** `mountId` is on another shell than the one its off-the-record chat went to. */
  const shutOut = (chatId: string | undefined, mountId: string): boolean => {
    const owner = chatId === undefined ? undefined : chatRooms.privateOwner(chatId);
    return owner !== undefined && attachments.shellOf(mountId) !== owner;
  };
  const isChatClient = (c: ClientId): boolean => deps.isChatClient(c) || attachments.isClient(c);

  // Finder-launched Electron gets a minimal PATH missing whatever the user's shell profile
  // adds (nvm, npm/pnpm global bins, ~/.local/bin, ...) — ask the login shell for its real
  // PATH once. CLI detection is re-scanned per resolution (cheap sync stat) so a CLI
  // installed after boot is picked up without a relaunch.
  const resolvedPath = resolveCliPath(process.env.PATH ?? "", loginShellPath(), homedir());
  const detectedClis = (): CliName[] => detectClis(resolvedPath);
  // Same repo-default + ~/.bean override layering as skills/persona. Live: an edit to
  // ~/.bean/clis.json refills this same array in place, so every holder below sees it.
  const clisWatch = await watchCliModels(clisFile(projectDir), clisFile(dir));
  const cliModels: CliModels[] = clisWatch.cliModels;
  deps.onQuit(clisWatch.stop);

  // Chatops reminders (a `target`) go to the outbox for their bot (Discord / Teams) to deliver; untargeted
  // ones (set in Home or an owner DM) go to the desktop and every reachable owner DM.
  const reminderFailed = (r: Reminder, err: unknown): void => {
    console.error("bean: reminder delivery failed", r.id, err);
    const why = err instanceof Error ? err.message : String(err);
    taskStatus.error("reminder:error", { kind: "reminder", name: "Reminder", line: `Couldn't deliver: ${r.text}`, detail: why });
  };
  // One data directory, one scheduler + reminder loop (#800): a bean-core on this ~/.bean can
  // hold the same bean.db lease. Refused = standby with a notice; this host takes over (and starts
  // the sprout scheduler) once the holder quits or its heartbeat expires. Lost = stop, relaunch.
  let schedulerLeaseHeld = false;
  let episodes: ReturnType<typeof createMemoryEpisodes> | undefined;
  let startScheduler: (() => void) | undefined;
  let stopScheduler: (() => void) | undefined;
  let stopChatWork: (() => void) | undefined; // set once the chats' registries exist
  let chatClosed: ((chatId: string, gone: boolean) => void) | undefined; // set once `sessions` exists
  let grantOf: ((chatId: string) => string | undefined) | undefined; // this too
  let roomLives: Pick<ChatRoomDeps, "liveOf" | "projectOf" | "projectView" | "botHeldOf"> | undefined; // set once `liveTasks` exists
  let unlockRooms: (() => void) | undefined; // set once `chatRooms` exists; a lease won before that finds none open
  const lease = holdSchedulerLease({
    file: db, label: !deps.headless ? DESKTOP_LEASE_LABEL : deps.headless.installed ? INSTALLED_CORE_LEASE_LABEL : "bean-core",
    onAcquired: () => {
      schedulerLeaseHeld = true;
      taskStatus.dismiss("scheduler:lease");
      startScheduler?.();
      unlockRooms?.();
      deps.onLease?.(true);
    },
    onBlocked: (by) => taskStatus.error("scheduler:lease", {
      kind: "routine", name: "Sprouts", line: "Sprouts and reminders paused: another Bean is scheduling",
      detail: `${by.label} runs the scheduler for this data directory. Bean takes over when it stops.`,
    }),
    onLost: (by) => {
      schedulerLeaseHeld = false;
      leaseLost = true;
      deps.onLease?.(false); // first: nothing more comes in
      phonePush.stop({ wipe: false });
      stopScheduler?.();
      stopChatWork?.(); // before the rooms lock
      chatRooms.leaseLost();
      taskStatus.error("scheduler:lease", {
        kind: "routine", name: "Sprouts", line: by ? "Sprouts and reminders stopped: another Bean took over" : "Sprouts and reminders stopped: couldn't renew the scheduler lease",
        detail: by
          ? `${by.label} took over the scheduler for this data directory. Relaunch Bean to resume here.`
          : "Bean couldn't write its scheduler heartbeat to bean.db before it expired. Relaunch Bean to resume.",
      });
      deps.headless?.onLeaseLost();
    },
  });
  const roomShell = deps.chatRooms;
  const chatRooms: ChatRoomStore = new ChatRoomStore({
    dbFile: db, leaseHolder: lease.holderId, opened: (room) => { roomIngest?.opened(room); roomAdapters?.syncLives(room.chatId); }, saved: (room) => { roomIngest?.changed(room); roomAdapters?.saved(room.chatId); }, effects: (room, effects) => roomAdapters?.effects(room, effects), talked: (id, typed) => episodes?.talked(id, typed), homeName: () => loadPersonaNameSync(personaFile(dir), personaFile(projectDir)),
    push: (mountId, m) => {
      const sent = attachments.room(mountId, m);
      if (sent === undefined) roomShell?.push(mountId, m);
      return sent ?? true;
    },
    roomDeleted: (mountId, e) => { if (attachments.room(mountId, { type: "roomDeleted", ...e }) === undefined) roomShell?.roomDeleted(mountId, e); },
    shellOf: attachments.shellOf, deviceOf: attachments.deviceOf, featuresOf: attachments.featuresOf, unmade: (id) => roomAdapters?.images.unmade(id),
    closed: (id, gone) => { if (gone) roomAdapters?.turns.forget(id); roomAdapters?.images.closed(id); chatClosed?.(id, gone); },
    unfrozen: (id) => roomAdapters?.turns.wake(id), grantOf: (id) => grantOf?.(id),
    liveOf: (id, generation) => roomLives?.liveOf?.(id, generation) ?? [], projectOf: (id) => roomLives?.projectOf?.(id),
    projectView: (path) => roomLives?.projectView?.(path) ?? { path, name: path }, botHeldOf: (id) => roomLives?.botHeldOf?.(id), forgot: privateRuns.add,
    listChanged: (e) => {
      roomShell?.listChanged(e);
      attachments.event("threads", e);
    },
  });
  unlockRooms = () => { chatRooms.leaseWon(); roomAdapters?.turns.resume(); };
  // The rooms' last saves need the lease, on every way out (the update relaunch stops it without the quit hooks).
  const schedulerLease = { ...lease, stop: () => { chatRooms.closeAll(); lease.stop(); } };
  deps.onQuit(() => schedulerLease.stop());
  // The avatar's Home bubble (#961); set once the chat threads exist. Declared before the reminder
  // loop, whose Home posts (#1344) recount it; one landing earlier is counted by the bubble's boot refresh.
  let homeBubble: ReturnType<typeof createHomeBubble> | undefined;
  /** What nobody has seen in Home: still to go in, or in it already. */
  const homePending = (): number => countPendingHomePosts(db) + unseenHomePosts(db).length;
  // Lease holder only (the reminder loop's canRun, the scheduler), like Pulse's posts.
  const ownerPost = {
    reach: () => sinkRecipients(dir),
    enqueue: (msg: Parameters<typeof enqueueOutbox>[1]) => enqueueOutbox(outboxDir(dir), msg, randomUUID),
    home: { dbFile: db, name: () => loadPersonaNameSync(personaFile(dir), personaFile(projectDir)), homePosted: (p: HomePosted) => { homeBubble?.refresh(); notices.homePosted(p); } },
  };
  startReminderLoop({
    dir, canRun: schedulerLease.held,
    untargeted: (r) => {
      void deliverUntargeted(r, { ...ownerPost, notification: deps.notification, notificationIsDm: deps.headless !== undefined }).then((outcomes) => {
        for (const o of outcomes) if (!o.ok) reminderFailed(r, `${o.name}: ${o.error instanceof Error ? o.error.message : String(o.error)}`);
      });
    },
    failed: reminderFailed,
  });

  const cfgPath = configFile(dir);
  // ponytail: first launch has no ~/.bean yet — bootstrap an empty-key config so
  // loadConfig (which throws on missing file) has something to read instead of crashing.
  if (!existsSync(cfgPath)) await saveConfig(cfgPath, { openaiApiKey: "", model: "gpt-4o-mini", terminalApp: "", editorApp: "", delegateCli: "", systemControls: false });
  const cfg = await loadConfig(cfgPath, dir);
  const runtime = createRuntimeConfig(
    { openaiApiKey: cfg.openaiApiKey, model: cfg.model, terminalApp: cfg.terminalApp, editorApp: cfg.editorApp, delegateCli: cfg.delegateCli, systemControls: cfg.systemControls, disabledClis: cfg.disabledClis, webSearch: cfg.webSearch, autoMemory: cfg.autoMemory, gitName: cfg.gitName, gitEmail: cfg.gitEmail, proactivity: cfg.proactivity },
    {
      makeConverse: makeOpenAIConverse,
      makeRankByMeaning: (key) => makeRankByMeaning(db, makeOpenAIEmbed(key)),
      saveConfigFile: (update) => saveConfig(cfgPath, update),
    },
  );
  const enabledClis = (): CliName[] => detectedClis().filter((cli) => !runtime.getDisabledClis().includes(cli));
  const actionTools = buildActionTools({ remindersFile: remindersFile(dir), dbFile: db, systemControls: () => runtime.getSystemControls() });

  // A configured project's path or Bean's scratch workspace — the only cwds a chat delegate,
  // live session or terminal may spawn in, whatever path the renderer sent.
  const projectAllowed = async (path: string): Promise<boolean> => {
    if (path === scratchDir(dir)) return true;
    const found = (await loadProjects(projectsFile(dir))).find((p) => p.path === path);
    if (found) projectNames.set(path, found.name);
    return found !== undefined;
  };
  /** What the projects agents were let into are called. shortcut: a rename shows from the next start there; read the registry if that is missed. */
  const projectNames = new Map<string, string>();
  const projectView = (path: string): { path: string; name: string } =>
    (!path || path === scratchDir(dir) ? { path: "", name: "Scratch" } : { path, name: projectNames.get(path) ?? basename(path) });
  const loadSkills = (): ReturnType<typeof loadLayeredSkills> => loadLayeredSkills(skillsDir(projectDir), skillsDir(dir));

  // What chats' agents do, on their works (#1792); `threads` is built below, before any chat.
  const chatWork = createChatWork({
    dbFile: db,
    threadOf: (k) => threads.pinnedOf(k),
    projectName: async (path) => projectForFolder(path, await loadProjects(projectsFile(dir)))?.name,
    isPrivate,
  });
  const delegateTasks = createDelegateTasks({
    resolvedPath,
    dir,
    scratchPath: scratchDir(dir),
    projectAllowed,
    // One resolver for the chat's delegates; routine steps resolve the same preference in core.
    resolveCli: (model, cli, effort) => {
      const picked = resolveDelegateSelection(cliModels, enabledClis(), cli ?? runtime.getDelegateCli(), model, effort);
      if (!picked) return undefined;
      const wire = resolveWireModel(cliModels, picked.cli, picked.model, picked.effort);
      return { cli: picked.cli, ...(wire.model ? { model: wire.model } : {}), ...(wire.effort ? { effort: wire.effort } : {}) };
    },
    skillBrowser: async (name) => (await loadSkills()).find((s) => s.name === name)?.browser === true,
    privateRuns,
    send: (event, { chatId, offRecord }) => {
      applyDelegateJob(taskStatus, event, jobOwner(chatId ?? `${NO_CHAT}${event.mountId ?? ""}`, event.mountId, offRecord));
      // Before the push: the window reads the work on hearing it.
      if (event.type === "started") {
        if (event.chatId && event.cli) chatWork.begin({ runId: event.taskId, agent: event.cli, projectPath: event.projectPath, at: { threadId: event.chatId } });
      } else if (event.type === "done") chatWork.end(event.taskId, { status: "ok", summary: event.result });
      else if (event.type === "failed") chatWork.end(event.taskId, { status: "failed", summary: event.message });
      else if (event.type === "cancelled") chatWork.end(event.taskId, { status: "stopped" });
      if (!event.mountId) return;
      if (shutOut(chatId, event.mountId)) roomAdapters?.observe(event.mountId, "delegate", event);
      else push(event.mountId, "delegate", event);
    },
    onSession: chatWork.session,
    newId: () => randomUUID(),
  });

  // A Discord request's binding (#1585): its binding, catalog row and the configured owner must all name the
  // same owner (chat.ts `ownership`).
  const boundBinding = (conversationId: string): { desktopId: string; generation: string } | undefined => {
    const b = bindingFor(db, "discord", conversationId);
    const owner = chatopsOwnerSync(dir, "discord")?.ownerId;
    const ok = b && owner && b.ownerId === owner && new ConversationCatalog(db, "discord").get(conversationId)?.ownerId === owner;
    return ok ? { desktopId: b.desktopId, generation: b.generation } : undefined;
  };
  // The Discord bot's `bound-live` sink (#1585), set once the bots start (below).
  let boundLive: ((m: BoundLive | BoundLiveEvent) => void) | undefined;
  // #1588: a linked chat's session bubble names its thread and opens through it (applyBoundLiveJob).
  const boundBubble = (sessionId: string, agent: LiveCli, b: { desktopId: string } | undefined): void => {
    const row = b && getBinding(db, b.desktopId);
    const title = row && new ConversationCatalog(db, "discord").get(row.conversationId)?.title;
    if (row && title !== undefined) applyBoundLiveJob(taskStatus, sessionId, agent, title, row.conversationId, coreName());
  };
  /** The CLI whose session the Discord bot runs in a thread now. `botLives` = the bots, which start last (below). */
  let botLives: ReadonlySet<string> | undefined;
  const botHeldOf = (conversationId: string): LiveCli | undefined =>
    (botLives?.has(conversationId) ? new ConversationCatalog(db, "discord").get(conversationId)?.liveCli ?? "claude" : undefined);
  /** A recorded run, whichever surface it ran on: the desktop's own first. */
  const findRun = (sessionId: string): ReturnType<typeof findDelegateRun> => {
    const d = findDelegateRun(db, sessionId, undefined, "desktop");
    return "run" in d ? d : findDelegateRun(db, sessionId);
  };
  /** The same for an off-the-record chat: only what it ran itself. */
  const privateRun = (chatId: string, sessionId: string): ReturnType<typeof findDelegateRun> =>
    resumableRun(privateRuns.find(chatId, sessionId), undefined, "desktop");
  const liveTasks = createLiveTasks({
    resolvedPath,
    dir,
    enabledClis,
    cliModels: () => cliModels,
    scratchPath: scratchDir(dir),
    findResumable: (sessionId, chatId) => (isPrivate(chatId) ? privateRun(chatId, sessionId) : findDelegateRun(db, sessionId, undefined, "desktop")),
    findRun,
    privateRuns,
    modelOffered: (cli, model) => cliOffersModel(cliModels, cli, model),
    projectAllowed,
    newId: () => randomUUID(),
    offRecord: isPrivate,
    onTurnBegin: chatWork.begin,
    onTurnEnd: chatWork.end,
    onTurnSession: chatWork.session,
    onChange: (chatId) => { roomAdapters?.syncLives(chatId); chatRooms.livesChanged(chatId); },
    titleOf: (chatId) => {
      if (isPrivate(chatId)) return undefined;
      return chatId === HOME_THREAD_ID ? loadPersonaNameSync(personaFile(dir), personaFile(projectDir)) : chatRooms.peek(chatId)?.title ?? getDesktopChat(db, chatId)?.title;
    },
    send: (event, chatId) => {
      applyLiveJob(taskStatus, event, chatId, jobOwner(chatId, event.mountId));
      // A linked chat's session (#1588): its bubble names the thread, and a detached one's click opens that chat.
      if (event.type === "started") boundBubble(event.sessionId, event.agent, liveTasks.bindingOfSession(event.sessionId));
      // The room and the plans first, held by a window or not; a detached session (#1582) has none to push to.
      roomAdapters?.observeLive(chatId, event);
      plans?.observe(chatId, event);
      if (event.mountId && !shutOut(chatId, event.mountId)) pushOut(event.mountId, "live", event);
    },
    // The adopted thread's bot-recorded session (#1588), once the bot no longer runs it.
    boundRun: (chatId) => {
      const log = threads.boundOf(chatId);
      if (!log || log.ownerChanged) return undefined;
      const id = log.binding.conversationId;
      const row = new ConversationCatalog(db, "discord").get(id);
      return row?.liveSessionId && !bots.liveIds("discord").has(id) ? row.liveSessionId : undefined;
    },
    // A session linked after it started (Continue in Discord, #1588) gets its thread bubble when its chat lets go.
    onDetached: (id, agent, b) => boundBubble(id, agent, b),
    // The adopted thread's session the Discord bot still runs (#1588): desk starts wait for it.
    botHeld: (chatId) => {
      const log = threads.boundOf(chatId);
      return !log || log.ownerChanged ? undefined : botHeldOf(log.binding.conversationId);
    },
    // A linked chat's sessions belong to its binding (#1582); `threads` is built below, before any release.
    boundOf: (chatId) => {
      const log = threads.boundOf(chatId);
      return log && !log.ownerChanged ? { desktopId: log.binding.desktopId, generation: log.binding.generation } : undefined;
    },
    bindingActive: (b) => {
      const now = getBinding(db, b.desktopId);
      return now !== undefined && !now.ended && now.generation === b.generation;
    },
    logBound: (b, key, content) => threads.appendLive(b.desktopId, b.generation, key, content),
    // Discord hears who its linked thread steers (#1585) — only under the generation it was linked with.
    onThreadAgent: (b, a) => {
      const row = getBinding(db, b.desktopId);
      if (row && row.generation === b.generation) boundLive?.({ type: "bound-live", conversationId: row.conversationId, generation: b.generation, ...a });
    },
    // Its card and replies for the linked thread (#1586) — only while that binding is still active and its owner is
    // the configured and the catalog's one (a detached session runs on after an owner change: it stays silent there).
    onBoundEvent: (b, sessionId, n, event) => {
      const row = getBinding(db, b.desktopId);
      if (row && !row.ended && row.generation === b.generation && boundBinding(row.conversationId)?.generation === b.generation) boundLive?.({ type: "bound-live-event", conversationId: row.conversationId, generation: b.generation, sessionId, n, event });
    },
  });
  roomLives = {
    liveOf: (chatId, generation) => liveTasks.liveOf(chatId, generation === undefined ? undefined : { desktopId: chatId, generation })
      .map((l) => (l.project ? { ...l, projectName: projectView(l.project).name } : l)),
    projectOf: liveTasks.projectOf, projectView, botHeldOf,
  };
  // Interactive plans (#1455): bound below, once the chat threads (the Home check) exist.
  let plans: PlanTasks | undefined;
  // Every child process tree the host spawned, reaped by a normal quit and by the app's update
  // relaunch (which skips before-quit). Synchronous on purpose (see delegate-tasks.ts's
  // interruptAll): no preventDefault-then-requeue.
  const killChildren = (): void => {
    plans?.releaseAll("Bean stopped.");
    delegateTasks.interruptAll();
    // Live agent sessions run permissions-bypassed in their own process groups: SIGKILL every
    // tree now (no outbox notice — the next boot's sweepDeadRuns clears their records silently).
    liveTasks.forceKillAll();
    // Delegates run in their own process group (detached) and would outlive us — routine steps
    // and builder agents included, and so do routine command steps. SIGKILL them now; cancel()'s
    // 5s escalation can't fire after exit.
    killAllDelegates();
    killAllCommands();
  };
  deps.onQuit(killChildren);

  // --- Routines: cron-scheduled multi-step automations (see .memory/project-routines.md). ---
  const routinesPath = routinesDir(dir);
  // Run records a crash left behind (run-queue.ts). Never kills: the bots share runs/.
  sweepDeadRuns(dir);
  // Audit rows those crashed runs left `running` (run-audit.ts).
  reconcileAuditRuns(dir);
  // User-facing saves (editor, builder, desktop drafts) go through sinkSaveProblem (#1221: refused
  // until repaired, except switching a legacy sprout off); internal
  // lifecycle writes (scheduler endings/expiry, nameRaw) use saveRoutine and still work on legacy sprouts.
  const saveKnownSinks = async (r: Routine, models?: CliModels[]): Promise<void> => {
    const ctx = { ownerIds: (await loadChatopsOwners(dir)).map((o) => o.ownerId), destinations: listDestinations(db) };
    const prior = (await loadRoutines(routinesPath)).find((x) => x.name === r.name);
    const problem = sinkSaveProblem(r, prior, ctx) ?? coordinationSaveProblem(r, prior);
    if (problem) throw new Error(problem);
    await saveRoutine(routinesPath, r, models);
  };
  const routineBubbles = createRoutineBubbles(taskStatus);
  // Routine host + scheduler (core routine-wiring.ts), on the same resolved login-shell PATH
  // spawn as delegate-tasks (safety-packaged-app-path-detection).
  let pulseHandle: PulseHandle | undefined;
  /** What a finished run's chat card opens. A card without it still says how the run went. */
  const sproutWork = (d: Dispatch): SproutWork => {
    try {
      const w = openOfDispatch(db, d);
      return w ? { open: w.open, ...(w.asks ? { asks: true as const } : {}) } : {};
    } catch (err) {
      console.error("bean: looking up a sprout run's work failed", err);
      return {};
    }
  };
  const postHomeNotice = (body: string, keys: string[]): void => {
    try {
      const title = loadPersonaNameSync(personaFile(dir), personaFile(projectDir));
      const postId = insertHomePost(db, { sprout: title, body, kind: "reminder" });
      homeBubble?.refresh();
      tellOnceOpen(() => notices.homePosted({ postId, kind: "reminder", title, preview: body }, keys));
    } catch (err) {
      console.error("bean: sprout notice Home post failed", err);
    }
  };
  /** Headless: an owner DM, and the phones. */
  const dmNotice = (body: string, keys: string[]): void => {
    void deps.notification.send({ body });
    notices.owner(keys, loadPersonaNameSync(personaFile(dir), personaFile(projectDir)), body);
  };
  const routines = createRoutineWiring({
    dir,
    liveChatRuns: chatWork.running,
    builtinDir: projectDir,
    converse: runtime.converse,
    rankByMeaning: runtime.rankByMeaning,
    getModel: () => runtime.getModel(),
    // ponytail: briefModel read at boot like imageModel; move into runtime-config if a Settings field ever exists
    getBriefModel: () => cfg.briefModel,
    clis: enabledClis,
    cliModels,
    getDelegateCli: () => runtime.getDelegateCli(),
    // Seeds ride feedBrain sprouts' steps (#1172); undefined while the dial is off (skips planting hint too).
    seeds: async () => (runtime.getProactivity() === "off" ? undefined : activeSeeds(db, runtime.getProactivity())),
    path: resolvedPath,
    spawnFn: resolvedPathSpawnFn(resolvedPath),
    tools: routineTools(actionTools),
    onStatus: routineBubbles.onStatus,
    // Headless, `notification` is an owner DM (ownerNotices): a sprout's notify sink never rides it
    // (#1221) — only the phones hear it (#1979); with none it's skipped and each run records why. Reminders, alarms and missed notices still do.
    onDigest: notices.digest,
    onQuiet: notices.quiet,
    phonesReady: () => phonePush.reachable().length > 0,
    ...(deps.headless ? {} : {
      notify: async ({ target, ...msg }: { title: string; body: string; target?: { runId: string } }) => {
        const meta = target ? { open: "dashboard", target: { run: target } } : undefined;
        if (deps.notification.available()) await deps.notification.send({ ...msg, ...(meta ? { meta } : {}) });
      },
    }),
    onFeedBrainRun: () => pulseHandle?.wake(),
    canSchedule: () => schedulerLease.held() && !updating, // fails closed past the last good renewal
    leaseHolder: schedulerLease.holderId,
    alarm: (routine, error) => {
      notices.alarm(routine.name, error);
      if (deps.notification.available()) {
        void deps.notification.send({ title: `Sprout: ${routine.name}`, body: `Can't check for new items — ${error}`, meta: { open: "routines" } });
      }
    },
    // A dispatch's result goes back where it was asked (#919); a desktop chat's loops back (#921).
    deliverDispatch: async (d) => {
      if (d.surface === "desktop") return deliverDesktopSprout?.(d) ?? false;
      await enqueueDispatchNotice(outboxDir(dir), { ...d, surface: d.surface });
      return true;
    },
    // Sprouts the scheduler just moved past a slot missed while Bean was closed (no catch-up):
    // headless DMs the owner; the desktop says so once in Home, as Bean's own words (a reminder-kind
    // post: outside Pulse's daily cap). The scheduler runs under the lease, so only the holder posts.
    onMissed: deps.headless
      ? (missed) => dmNotice(missedNotice(missed), [missedKey(missed)])
      : (missed) => postHomeNotice(missedHomeNotice(missed, new Date()), [missedKey(missed)]),
    // Runs the last Bean died in the middle of: told the same way, once.
    onInterrupted: deps.headless
      ? (cut) => dmNotice(interruptedNotice(cut), cut.flatMap((c) => [runKey(c.runId), cutKey(c.name)]))
      : (cut) => postHomeNotice(interruptedHomeNotice(cut, new Date()), cut.flatMap((c) => [runKey(c.runId), cutKey(c.name)])),
    runOnce: {
      start: (name, origin) => startSproutOnce(name, origin),
      skipped: (skip) => {
        void deliverOwnerNotice(runOnceSkipText(skip, new Date()), ownerPost).then((outcomes) => {
          for (const o of outcomes) if (!o.ok) console.error(`bean: notice of "${skip.name}"'s skipped run failed (${o.name})`, o.error);
        });
      },
    },
  });
  const routineScheduler = routines.scheduler;
  const SPROUTS_STANDBY = "Sprouts are paused on this Bean — another Bean process runs them for this data directory.";
  // Set once the chat sessions exist; a sweep before then leaves desktop results owed.
  let deliverDesktopSprout: ((d: Dispatch) => boolean) | undefined;
  let threadsOfChat: ((mountKey: string) => string[]) | undefined;
  const triggerSprout = (name: string, action: "run" | "check", opts: Parameters<typeof routineScheduler.trigger>[2], force = false) => {
    if (action !== "run") return routineScheduler.trigger(name, action, {}, force);
    if (updating) return Promise.resolve({ status: "refused" as const, reason: UPDATING });
    // Busy until the admitted run finishes, not just until it is admitted.
    let finished: Promise<unknown> = Promise.resolve();
    const admitted = routineScheduler.trigger(name, action, opts, force).then((t) => { if (t.status === "started") finished = t.done; return t; });
    void track(admitted.then(() => finished), name).catch(() => {});
    return admitted;
  };
  /** A one-time run whose time has come (#1760). Its result also goes to the chat that scheduled it: a bot's
   * owner DM as a recorded dispatch, the desktop as a Home post — no card holds a desktop job by then. */
  const startSproutOnce = async (name: string, origin: RunOnceOrigin): Promise<TriggerResult> => {
    if (origin.surface !== "desktop") {
      const trigger = withDispatch(triggerSprout, { file: db, surface: origin.surface, deliver: routines.deliverDispatches });
      return trigger(name, "run", origin.actor !== undefined ? { actor: origin.actor } : {});
    }
    const t = await triggerSprout(name, "run", { brief: true });
    if (t.status === "started") {
      void t.done.then((o) => {
        const brief = o.perRun[0]?.brief;
        const body = dispatchNotice({ routine: name, status: o.status, ...(brief ? { brief } : {}) });
        const postId = insertHomePost(db, { sprout: name, body, kind: "sprout" });
        homeBubble?.refresh();
        const runs = o.perRun.filter((r) => !r.quiet);
        const runId = runs[0]?.id;
        if (runs.length > 0) notices.homePosted({ postId, kind: "sprout", title: `Sprout: ${name}`, preview: body, ...(runId ? { runId } : {}) });
      }).catch((err: unknown) => console.error(`bean: posting "${name}"'s one-time run in Home failed`, err));
    }
    return t;
  };
  // Run now for one queued todo (#923): busy like a sprout run, until that run ends.
  const runTodoNow = (name: string, todoId: string, force = false): ReturnType<typeof routineScheduler.runTodo> => {
    if (updating) return Promise.resolve({ status: "refused" as const, reason: UPDATING });
    let finished: Promise<unknown> = Promise.resolve();
    const admitted = routineScheduler.runTodo(name, todoId, force).then((t) => { if (t.status === "started") finished = t.done; return t; });
    void track(admitted.then(() => finished), name).catch(() => {});
    return admitted;
  };
  // A bot's sprout-run tap (#637). The host runs the scheduler, so it also records the dispatch and
  // posts the finish reply to the asking conversation, across a restart (#919). Lease holder only.
  const answerSproutTrigger = (bot: ChatopsSurface, req: RoutineTrigger): Promise<RoutineTriggerAnswer> => answerRoutineTrigger(req, {
    load: () => loadRoutines(routinesPath),
    facts: (r) => sproutRunFacts(db, r),
    held: schedulerLease.held,
    trigger: withDispatch(triggerSprout, { file: db, surface: bot, deliver: routines.deliverDispatches }),
    file: db,
    runTodo: runTodoNow,
    extend: (name, until) => handlers.routines.extend(name, until),
    pause: (name, req) => handlers.routines.pause(name, req),
    runOnce: (name, req, actor) => handlers.routines.runOnce(name, req, { surface: bot, ...(actor !== undefined ? { actor } : {}) }),
    replace: (draft, prior) => {
      const problem = describeRoutineError(draft, cliModels);
      if (problem) throw new Error(problem);
      return handlers.routines.replace(draft as Routine, prior);
    },
  });
  // background_work's live counts (#924), for desktop chats and the bots: none on a standby host,
  // whose scheduler isn't the one running sprouts.
  const liveSprouts = (): { name: string; runs: number }[] | undefined => (schedulerLease.held()
    ? routineScheduler.runningNames().map((name) => ({ name, runs: routineScheduler.runningCount(name) }))
    : undefined);
  // A desktop chat's sprout card (#921): the same recorded dispatch, its origin the chat thread.
  const chatSproutTrigger = withDispatch(triggerSprout, { file: db, surface: "desktop", deliver: routines.deliverDispatches });
  const tools = detectTools(resolvedPath);
  const builds = buildsDir(dir);
  const routineBuilder = createRoutineBuilder({
    loadRoutines: () => loadRoutines(routinesPath),
    unreadable: () => unreadableRoutineFiles(routinesPath),
    saveRoutine: (r) => saveKnownSinks(r),
    loadSkills,
    saveSkill: (name, md) => saveSkill(skillsDir(dir), name, md),
    pollWatch: routines.pollWatch,
    fetchText,
    tools: () => tools,
    // Not recorded in delegate_runs: the builder is internal tooling whose scratch session the
    // user never asked to revisit (see .memory/project-delegate-session-receipts.md).
    startAgent: (prompt, brief, onLine) => {
      if (updating) return { done: Promise.reject(new Error(UPDATING)), cancel: () => {} };
      const choice = resolveDelegateSelection(cliModels, enabledClis(), brief.builder?.cli ?? runtime.getDelegateCli(), brief.builder?.model);
      if (!choice) return { done: Promise.reject(new Error("No enabled delegate CLI found — enable one in Settings.")), cancel: () => {} };
      const wire = resolveWireModel(cliModels, choice.cli, choice.model, choice.effort);
      // Its own fresh dir (name validated kebab-case in builder.start): a same-name build elsewhere never shares
      // or removes it, and the boot sweep (sweepStaleBuildDirs) can age it by mtime.
      mkdirSync(builds, { recursive: true, mode: 0o700 });
      const cwd = mkdtempSync(join(builds, `${brief.name}-`));
      let cancel = (): void => {};
      // Busy until the agent's process is gone (no status job of its own) — a cancel never settles `done`.
      let untrack = (): void => {};
      void track(new Promise<void>((r) => { untrack = r; }));
      const done = new Promise<string>((resolve, reject) => {
        const cleanup = (): void => {
          untrack();
          rmSync(cwd, { recursive: true, force: true });
        };
        const handle = runDelegate(
          { cli: choice.cli, projectPath: cwd, prompt, ...(wire.model ? { model: wire.model } : {}), ...(wire.effort ? { effort: wire.effort } : {}) },
          { onOutput: onLine, onDone: (out) => { cleanup(); resolve(out); }, onError: (err) => { cleanup(); reject(err); } },
          resolvedPathSpawnFn(resolvedPath),
          ROUTINE_STEP_TIMEOUT_MS,
        );
        cancel = () => handle.cancel(cleanup);
      });
      return { done, cancel: () => cancel() };
    },
  });
  deps.onQuit(() => routineBuilder.cancelAll());
  // A crash leaves its build dir behind; a live one (any host's) is younger than its agent's timeout.
  sweepStaleBuildDirs(builds, ROUTINE_STEP_TIMEOUT_MS + 10 * 60_000);
  // Started by whichever comes second: this line, or the lease being acquired (standby). Only
  // the lease holder recovers todos: anything stuck `running` was interrupted by the previous
  // holder (quit/crash) — fail it visibly (retryable). A standby host must not touch them: the
  // current holder is still running them.
  // The lease holder also runs the one-conversation cutover (#999): it holds the API key in remote
  // setups. A failure, a source written mid-fold, or a Home in use (mid-turn, #1887) leaves everything dark; the next boot retries.
  const cutover = (): void => {
    if (mainCutover(db)) return;
    void loadChatopsOwners(dir)
      .then((owners) => runMainCutover(db, owners, { chat: runtime.converse, model: runtime.getModel() }, {
        inUse: () => chatRooms.peek(HOME_THREAD_ID)?.hasInFlightTurn() === true,
      }))
      .then((r) => { if (r === "changed") console.warn("bean: main conversation cutover deferred to the next boot: Home was in use or a history changed mid-fold"); })
      .catch((err: unknown) => console.error("bean: main conversation cutover failed", err));
  };
  const recoverEpisodes = (): void => {
    episodes?.recover().catch((err: unknown) => console.error("bean: reading unreviewed chats failed", err));
  };
  startScheduler = () => { void routines.start(); cutover(); recoverEpisodes(); };
  stopScheduler = () => routineScheduler.stop();
  if (schedulerLeaseHeld) startScheduler();
  deps.onQuit(() => routineScheduler.stop());

  // Checked after each auto-save (close batch or per-turn capture) and on the scheduled check below.
  // The digest goes to a bubble + Persona only, never into a transcript (it would be
  // re-extracted as a "fact").
  const checkDream = async (pendingIds: () => string[]): Promise<void> => {
    const dream = await maybeDream({
      dbFile: db, chat: runtime.converse, model: runtime.getModel(), exclude: pendingIds, ownerIds: () => ownerSubjectIds(db, dir),
    });
    if (!dream) return;
    const parts = [
      dream.merged ? `merged ${dream.merged}` : "", dream.rewritten ? `rewrote ${dream.rewritten}` : "",
      dream.removed ? `removed ${dream.removed}` : "",
    ].filter(Boolean).join(", ");
    taskStatus.upsert("memory:dream", { kind: "memory", name: "Memory", startedAt: Date.now(), state: "running" });
    taskStatus.finish("memory:dream", "done", `🌙 Tidied memory: ${parts} · click to review`);
  };
  const sourceLabels = (): Map<string, string> => {
    const rows = listDestinations(db);
    return new Map(rows.flatMap((r): [string, string][] => {
      const label = destinationLabel(r, rows);
      return label ? [[`${r.surface}:${r.conversationId}`, label]] : [];
    }));
  };
  const memory = buildMemoryHandlers({
    loadMemories, appendMemories, updateMemory, updateMemoryCategory, renameMemoryCategory, deleteMemories, extractMemories,
    restoreDreamRun, dreamDetails, loadProjects,
    ownerSubjectIds: () => ownerSubjectIds(db, dir),
    sourceLabels,
    getLastDream: async (file) => (await getMemoryMeta(file, "lastDream")) as DreamDigest | undefined,
    autoMemory: () => runtime.getAutoMemory(),
    converse: runtime.converse,
    getModel: runtime.getModel,
    dbFile: db,
    projectsFile: projectsFile(dir),
    onMemoryBatch: (pendingIds) => {
      checkDream(pendingIds).catch((err) => console.error("memory dream failed:", err));
    },
    onMemoryFailure: () => taskStatus.error("memory:error", { kind: "memory", name: "Memory", line: "Couldn't update memory" }),
  });
  episodes = createMemoryEpisodes({ dbFile: db, remember: memory.rememberEpisode });
  if (schedulerLeaseHeld) recoverEpisodes(); // else once the lease is won

  const sends = buildSendHandlers({
    dbFile: db, listDestinations: (file) => listDestinations(file), destinationLabel, matchDestination,
    enqueue: (msg) => enqueueOutbox(outboxDir(dir), msg, randomUUID), newId: randomUUID,
  });
  // propose_routine's desktop card (#982). Saves go through the Sprouts panel's own save (bound late:
  // `handlers` is built below) so restore, rebase and the per-sprout lane apply the same way.
  const routineDrafts = buildRoutineDraftHandlers({
    loadRoutines: () => loadRoutines(routinesPath),
    unreadable: () => unreadableRoutineFiles(routinesPath),
    save: (r, prior) => handlers.routines.replace(r, prior),
    enableWatch: (name, until) => routineScheduler.enableWatch(name, false, until),
    cliModels: () => cliModels, destinations: () => listDestinations(db), newId: randomUUID,
    personaName: () => loadPersonaNameSync(personaFile(dir), personaFile(projectDir)),
    homeDms: () => reachableHomeDms(dir),
    notify: deps.headless ? "phone" : "desktop", phonesReady: () => phonePush.reachable().length > 0, proactivity: () => runtime.getProactivity(),
  });
  // propose_signal / propose_group_pause (#1673): kept until answered or their chat closes.
  const coordination = createCoordinationCards({ dbFile: db, stateFile: routineStateFile(dir), routines: () => loadRoutines(routinesPath, true) });
  // The running turn per chat (mount id), so image progress can find its bubble.
  const chatTurnIds = new Map<string, string>();
  const paths = {
    loadSkills: loadLayeredSkills, loadProjects, loadPersona, saveProjects, saveSkill, deleteSkill, savePersona,
    projectSkillsDir: skillsDir(projectDir), skillsDir: skillsDir(dir), projectsFile: projectsFile(dir),
    personaFile: personaFile(dir), projectPersonaFile: personaFile(projectDir), dbFile: db,
  };
  // The proactivity dial (#1155): runtime-config's live value, so a Settings change applies at once.
  const proactivity = (): Promise<Proactivity> => Promise.resolve(runtime.getProactivity());
  // The main conversation's log (#997): read per request, so the cutover (#999) switches it on live.
  let mainStore: ConversationStore | undefined;
  const homeMirror: HomeMirror = { reach: () => sinkRecipients(dir), enqueue: (msg) => enqueueOutbox(outboxDir(dir), msg, randomUUID) };
  const mainLog = (): ConversationStore | undefined => {
    if (!mainCutover(db)) return undefined;
    return (mainStore ??= new ConversationStore(db));
  };
  const shows = (clientId: ClientId, feature: ShellFeature, origin?: TurnOrigin): boolean => {
    const at = shellAt(attachments, origin);
    return !at.isClient(clientId) || at.hasFeature(clientId, feature);
  };
  const chat = buildChatHandler({
    ...paths,
    // `threads` is built just below; a turn only runs after both exist.
    mainLog: (mountId) => (mountId !== undefined && threads.turnLogOf(mountId)?.kind === "home" ? mainLog() : undefined),
    // A desk chat bound to a Discord thread (#1576): its turns run on the thread's log.
    boundLog: (mountId) => {
      const l = mountId === undefined ? undefined : threads.turnLogOf(mountId);
      return l?.kind === "bound" ? l : undefined;
    },
    mirror: homeMirror,
    // Seeds (#1157) ride Home's turns only — the main conversation, never a task chat.
    seeds: async (mountId) => (mountId !== undefined && threads.pinnedOf(mountId) === HOME_THREAD_ID ? activeSeeds(db, await proactivity()) : []),
    schedule: async (mountId) => (mountId !== undefined && threads.pinnedOf(mountId) === HOME_THREAD_ID && (await proactivity()) !== "off"
      ? loadPulseSchedule(db).events : undefined),
    seedTools: (mountId) => (mountId !== undefined && threads.pinnedOf(mountId) === HOME_THREAD_ID ? [
      plantSeedTool(async (seed) => ((await proactivity()) === "off" ? "off" : plantMindItem(db, seed))),
      resolveSeedTool(async (key, status) => ((await proactivity()) === "off" ? "off" : resolveMindItemByTopic(db, key, status)),
        () => loadRoutines(routinesPath)),
      snoozeSeedTool(async (key, until) => ((await proactivity()) === "off" ? "off" : snoozeMindItemByTopic(db, key, until))),
      muteEventTool(async (id, muted) => ((await proactivity()) === "off" ? "off" : setEventMuted(db, id, muted))),
    ] : []),
    loadMemories, appendMemories, deleteMemories,
    ownerSubjectIds: () => ownerSubjectIds(db, dir),
    converse: runtime.converse,
    rankByMeaning: runtime.rankByMeaning,
    getModel: runtime.getModel,
    actions: actionTools,
    systemControlHereOnly: !deps.headless,
    remindersFile: remindersFile(dir),
    isHome: (mountId) => mountId !== undefined && threads.pinnedOf(mountId) === HOME_THREAD_ID,
    currentThread: (mountId) => (mountId === undefined ? undefined : threads.pinnedOf(mountId)),
    // set_sprout_enabled (#1234): Home only, through the Sprouts panel's own save (per-sprout lane, restore rules).
    // A new end date (#1236) commits through routines.extend: the scheduler's lane, enableWatch, rebase.
    // A dated pause (#1565) through routines.pause: the same lane and lease check.
    sproutSwitch: (mountId) => (mountId !== undefined && threads.pinnedOf(mountId) === HOME_THREAD_ID
      ? { save: (r) => handlers.routines.save(r), extend: (name, until) => handlers.routines.extend(name, until),
        pause: (name, req) => handlers.routines.pause(name, req) } : undefined),
    beanDirPath: dir,
    delegateAvailable: () => enabledClis().length > 0,
    availableClis: enabledClis,
    // An enabled live CLI this chat could open a session of now (#478, cap #517, one per CLI #1451).
    liveSessionAvailable: (clientId, mountId) => isChatClient(clientId)
      && enabledClis().some((cli) => isLiveCli(cli) && liveTasks.canStart({ chatId: sessions.chatOf(mountId), clientId, mountId }, cli)),
    // propose_plan (#1454, the PlanCard #1456): task chats only, never Home.
    planAvailable: (mountId) => threads.pinnedOf(mountId) !== HOME_THREAD_ID,
    // update_note (#1541): local windows, and remote shells that keep the chat's note link.
    noteLink: (clientId, origin) => shows(clientId, "noteLink", origin),
    webSearch: () => runtime.getWebSearch(),
    loadRoutines: () => loadRoutines(routinesPath),
    sproutFacts: (r) => sproutRunFacts(db, r),
    // A sprout run at a set time (#1762).
    sproutOnce: (clientId, mountId, origin) => (canRunSproutOnce(shellAt(attachments, origin), clientId, threads.pinnedOf(mountId)) ? () => loadRoutineStates(routineStateFile(dir)) : undefined),
    homeDms: () => reachableHomeDms(dir),
    todoAhead: (r) => pendingTodoCount(db, r),
    backgroundWork: { stateFile: routineStateFile(dir), running: liveSprouts, threadsOf: (k) => threadsOfChat?.(k) ?? [] },
    cardOwner: (k) => sessions.chatOf(k),
    proposeSend: sends.propose,
    // Local chats, and remote shells that show these cards.
    coordination: (clientId, origin) => (shows(clientId, "coordinationCards", origin) ? coordination : undefined),
    // Local chats, and remote shells that render the card (#1539): an older v9 shell gets no propose_routine.
    routineDrafts: (clientId, origin) => (canSaveDrafts(shellAt(attachments, origin), clientId) ? routineDrafts : undefined),
    imageGen: {
      generate: (a) => makeOpenAIImageGen(runtime.getApiKey())(a),
      // ponytail: imageModel read at boot; move into runtime-config if a Settings field ever exists
      getModel: () => cfg.imageModel,
      imagesDir: imagesDir(dir),
      saveNoteImage: (bytes) => saveNoteImage(db, bytes),
      onStart: (mountId) => {
        if (mountId !== undefined) roomAdapters?.painting(mountId);
        const turnId = mountId === undefined ? undefined : chatTurnIds.get(mountId);
        if (turnId) taskStatus.upsert(turnId, { line: "Drawing an image…" });
      },
    },
  });
  // Desktop chat history: per-chat thread pins and incognito latches.
  const threads = buildChatThreadHandlers({
    dbFile: db,
    // An off-the-record chat's saved row that couldn't be deleted (the chat says so, and tries again) is in no list or search, and opens nothing.
    getDesktopChat: (file, id) => (isPrivate(id) ? undefined : getDesktopChat(file, id)),
    searchDesktopChats: (file, query) => searchDesktopChats(file, query).filter((h) => !isPrivate(h.id)),
    // Each tells the other viewers' sidebars (#1885).
    starDesktopChat: (file, id, starred) => { const at = starDesktopChat(file, id, starred); if (at !== undefined) chatRooms.listed(id); return at; },
    renameDesktopChat: (file, id, title) => { const name = renameDesktopChat(file, id, title); if (name !== undefined) chatRooms.renamed(id, name); return name; },
    groupDesktopChats: (file, ids, name) => { const moved = groupDesktopChats(file, ids, name); if (moved.length > 0) chatRooms.relisted(); return moved; },
    renameDesktopChatGroup: (file, from, to) => { const moved = renameDesktopChatGroup(file, from, to); if (moved.length > 0) chatRooms.relisted(); return moved; },
    // A delete or the retention prune takes a chat's binding with it: its detached sessions stop (#1582).
    deleteDesktopChat: (file, id, forget) => { deleteDesktopChat(file, id, forget); liveTasks.sweepBound(); chatRooms.deleted(id); },
    blocksDelete: chatRooms.blocksDelete.bind(chatRooms),
    shares: (a, b) => attachments.shellOf(a) !== LOCAL_SHELL || attachments.shellOf(b) !== LOCAL_SHELL,
    listDesktopChats: (file) => { const list = listDesktopChats(file, new Date(), chatRooms.activeIds()); liveTasks.sweepBound(); return list.filter((t) => !isPrivate(t.id)).map((t) => ({ ...t, activity: chatRooms.activityOf(t.id) })); }, // a shell that attaches shows what runs (#1926)
    mainLog,
    mirror: homeMirror,
    discordOwner: () => chatopsOwnerSync(dir, "discord"),
    // `bots` is set further down; until then (and if the read fails) a bound chat reads as reachable.
    discordDelivery: (conversationId) => ({ offline: !bots.status().discord.running, waiting: countOutbox(outboxDir(dir), "discord", conversationId) }),
    personaName: () => loadPersonaNameSync(personaFile(dir), personaFile(projectDir)),
  });
  chatOf = threads.threadOf;
  roomIngest = createRoomIngest({
    rooms: chatRooms, dbFile: db, threads, beanName: () => loadPersonaNameSync(personaFile(dir), personaFile(projectDir)),
    outcomes: (chatId) => threadDispatches(db, chatId).map((d) => (d.status === undefined ? { jobId: d.id } : { jobId: d.id, status: d.status, text: dispatchContext(d), ...sproutWork(d) })),
  });
  const react = buildChatReact({
    dbFile: db, mainLog, remindersFile: remindersFile(dir),
    personaName: () => loadPersonaNameSync(personaFile(dir), personaFile(projectDir)),
    plantSeed: async (seed) => ((await proactivity()) === "off" ? "off" : plantMindItem(db, seed)),
    onError: (err) => console.error(`[reactions] desktop reaction failed: ${err instanceof Error ? err.message : String(err)}`),
  });
  /** The window a chat's new agent session goes to; not one a shell that is gone left behind (#1938), if there is another. */
  const windowOf = (chatId: string): LiveOwner | undefined => {
    const open = threads.holdersOf(chatId);
    const mountId = open.findLast(attachments.connected) ?? open.at(-1);
    const clientId = mountId === undefined ? undefined : sessions.holder(mountId);
    return mountId === undefined || clientId === undefined ? undefined : { chatId, clientId, mountId };
  };
  plans = createPlanTasks({
    live: liveTasks,
    ownerOf: (chatId) => windowOf(chatId) ?? { chatId, clientId: -1, mountId: "" },
    saved: (chatId) => { const room = chatRooms.open(chatId); return room !== undefined && !room.ephemeral; },
    enabledClis,
    projectAllowed,
    scratchPath: scratchDir(dir),
    refuseStart,
    runCommand: (command, o) => runShellCommand(command, { cwd: o.cwd, env: spawnEnv({ PATH: resolvedPath }), timeoutMs: o.timeoutMs, signal: o.signal }),
    evaluate: (grant, output, signal) => evaluatePlanStep({ deps: { chat: runtime.converse, model: runtime.getModel() }, grant, output, signal }),
    summarize: (grant, outputs, signal) => summarizePlanNote({ deps: { chat: runtime.converse, model: runtime.getModel() }, grant, outputs, signal }),
    saveNote: (d) => saveNote(db, { ...d, source: "chat" }),
    archiveNote: (slug, version) => archiveNote(db, slug, undefined, version),
    // Create-only, under the same sink policy as every user-facing sprout save.
    createSprout: async (r) => {
      const ctx = { ownerIds: (await loadChatopsOwners(dir)).map((o) => o.ownerId), destinations: listDestinations(db) };
      const problem = sinkSaveProblem(r, undefined, ctx);
      if (problem) throw new Error(problem);
      await createRoutine(routinesPath, r, cliModels);
    },
    record: chatWork.plan,
    // To the shells only — never `deps.notification` / owner DMs. The room first, as `push` does.
    push: (chatId, event) => {
      roomCalls.observePlan(chatId, event);
      notices.plan(chatId, event);
      for (const mountId of new Set([...roomCalls.mountsOf(chatId), ...threads.holdersOf(chatId)])) {
        if (!shutOut(chatId, mountId)) pushOut(mountId, "plan", { ...event, mountId } satisfies PlanStateEvent);
      }
      deps.onPlan?.(chatId, event, (chatRooms.privateOwner(chatId) ?? LOCAL_SHELL) !== LOCAL_SHELL);
    },
    newId: () => randomUUID(),
  });
  // An adopted thread's session the Discord bot still runs (#1589): desk steering, and the hand-over to this host.
  // `bots` starts last (below); these only run once the host is up.
  const botHeld = createBotHeld({
    boundOf: (chatId) => {
      const log = threads.boundOf(chatId);
      return log && !log.ownerChanged ? { conversationId: log.binding.conversationId, generation: log.binding.generation } : undefined;
    },
    botHolds: (id) => bots.liveIds("discord").has(id),
    sessionOf: (id) => new ConversationCatalog(db, "discord").get(id)?.liveSessionId,
    release: (id, generation) => bots.releaseLive(id, generation),
    isDesktopRun: (cliId) => "run" in findDelegateRun(db, cliId, undefined, "desktop"),
    deskTurn: (id, text, generation, device) => bots.deskTurn("discord", id, text, generation, device),
  });
  const isFolder = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };
  const planOf = (chatId: string): string | undefined => { const items = chatRooms.peek(chatId)?.state.items; return items && activePlan(items)?.plan.projectPath; };
  const gate = buildProjectGate({ sessionsIn: liveTasks.pinnedIn, planIn: planOf, openRefusal: liveTasks.openRefusal, projectAllowed, projectView, isFolder });
  /** A chat just went off the record: what the host holds or shows of it goes, or is its own shell's alone. `sessions.setPrivate`
   * does the same for its delegates and agent sessions next. */
  const forgetChat = (chatId: string): void => {
    episodes?.forget(chatId);
    chatWork.forget(chatId);
    sessions.dropAllowed(chatId);
    const owner = chatRooms.privateOwner(chatId)!;
    const mounts = new Set([...roomCalls.mountsOf(chatId), ...threads.holdersOf(chatId)]);
    const lives = new Set(liveTasks.openIn(chatId).map((s) => `live:${s.sessionId}`)); // a linked one's bubble names no chat
    taskStatus.goPrivate(owner, (j) => j.chatId === chatId || (j.mountId !== undefined && mounts.has(j.mountId)) || lives.has(j.id));
    for (const m of mounts) if (shutOut(chatId, m)) attachments.dropReplay(m);
  };
  // Before anything can start in a chat (#1886).
  const roomCalls = roomAdapters = createRoomAdapters({
    notices, rooms: chatRooms, threads, livesIn: liveTasks.openIn, isIncognito: (k) => memory.isIncognito(k), beanName: () => loadPersonaNameSync(personaFile(dir), personaFile(projectDir)),
    setIncognito: (k, on) => sessions.setPrivate(k, on), forget: forgetChat, relink: () => roomIngest?.relink(), redeliver: () => void routines.deliverDispatches(),
    runner: { run: (...a) => sessions.runTurn(...a), refuse: () => refuseStart(), cancelTask: (id) => delegateTasks.cancel(id) },
    relaySend: (chatId, sessionId, text, delta) => liveTasks.send({ chatId, clientId: -1, mountId: "" }, sessionId, text, delta),
    // Tracked, so a core update waits for one that started.
    cards: {
      note: (draft, images, stored) => track(notes.save(draft, images, stored)), notes: () => notes.list({ includeArchived: true }), skill: (name, body) => track(saveSkillFile(name, body)),
      send: (id, pick, chatId, live) => track(sends.send(id, pick, chatId, live)), routine: (id, chatId, live) => track(routineDrafts.save(id, chatId, live)),
      coordination: (id, kind, chatId) => track(coordination.confirm(id, kind, chatId)),
      terminalSkill: async (name) => (await loadSkills()).find((s) => s.name === name && s.target !== "chat" && s.enabled !== false && !s.hidden),
      delegateRefusal: delegateTasks.refusal, delegate: (k, req) => sessions.runDelegate(k, req),
      offerRefusal: async (chatId, { cli, projectPath, model, effort }) =>
        liveTasks.pickRefusal(cli, model, effort) ?? gate.taken(chatId, projectPath)?.refused ?? (await gate.unusable(projectPath) ?? gate.refusal(chatId, cli, projectPath))?.refused,
      // In the send's own way of starting, so its row and handoff are the same.
      offer: async (client, k, chatId, { cli, projectPath, model, effort }, ask) =>
        sessions.liveStart(client, k, { chatId, row: { text: ask, skill: true }, agent: cli, projectPath, ask, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }),
      sproutRun: (k, chatId, name, keepBrief, force) => track(sessions.runSprout(k, chatId, name, keepBrief, force)), todo: (k, chatId, todo, mode, force) => track(sessions.handTodo(k, chatId, todo, mode, force)),
      plan: (chatId, plan, cardId) => (plans ? track(plans.start(chatId, plan, cardId)) : Promise.resolve({ error: "Plans don't run on this Bean." })), planProgress: (chatId) => chatPlanProgress(db, chatId),
      sproutCheck: (name, force): Promise<WatchCheckResult> => track(handlers.routines.checkNow(name, force)),
      sproutOnce: (name, once): Promise<SproutRunOnceResult> => track(handlers.routines.runOnce(name, once, { surface: "desktop" })),
    },
  });
  // Whoever took over may work in the same folders and chats: nothing of them runs on here, one still starting included.
  stopChatWork = () => {
    plans?.releaseAll(LEASE_LOST);
    roomCalls.relay.stopAll("Let them talk is off: another Bean may be running this data directory.");
    delegateTasks.cancelAll();
    liveTasks.stopAll();
  };
  // After the adapters: this opens Home, and a run that ended while Bean was closed gets its outcome turn there.
  homeBubble = createHomeBubble({
    drain: roomIngest.home,
    count: homePending,
    nextExpiry: () => nextHomePostExpiry(db),
    name: () => loadPersonaNameSync(personaFile(dir), personaFile(projectDir)),
    status: taskStatus,
  });
  homeBubble.refresh(); // boot: posts left pending bring the bubble back
  deps.onQuit(() => homeBubble?.stop());
  const sessions = createChatSessions({
    rooms: roomCalls,
    isChatClient, chat, memory, threads, delegateTasks, liveTasks, push, react, plans, sends, routineDrafts, coordination, botHeld, deviceOf: (k) => chatRooms.deviceOf(k),
    gatherContext: buildGatherContext(runtime),
    // `bots` starts last (below); a Continue only runs once the host is up.
    deskLink: buildDeskLinkHandlers({
      listDestinations: () => listDestinations(db),
      send: (body) => bots.deskContinueLink("discord", body),
      pinned: (k) => threads.pinnedOf(k),
      bound: (k) => threads.bindingOf(k),
      cliIdOf: (k, cli) => liveTasks.cliIdOf(sessions.chatOf(k), cli),
      items: (k) => chatRooms.peek(sessions.chatOf(k))?.state.items ?? [],
    }),
    // Unlink with no session running (#1587): the chat's last session gets a Discord row and is the thread's
    // catalogued session, so the thread's Continue live takes it over (the desk's own receipt refuses it from then).
    onUnlinked: (b) => {
      const cliId = liveTasks.unlinkedReceipt(b);
      if (cliId) unlinkReceipt(db, cliId, b.conversationId);
    },
    // The owner's Discord/Teams chats (#1331): the same owner-scoped view for a local window and a remote shell.
    synced: buildSyncedChatHandlers({
      dbFile: db,
      owners: () => loadChatopsOwners(dir),
      listConversations: listChatopsConversations,
      conversationTurns: chatopsConversationTurns,
      liveIds: (surface) => bots.liveIds(surface),
      deskTurn: (surface, id, text, device) => bots.deskTurn(surface, id, text, undefined, device),
      deskResume: (surface, id) => bots.deskResume(surface, id),
      boundDesktop: (id, ownerId) => {
        const b = bindingFor(db, "discord", id);
        return b?.ownerId === ownerId ? b.desktopId : undefined;
      },
    }),
    secretPaths: [configFile(dir), join(dir, "discord.json"), join(dir, "teams.json"), apnsFile(dir), phonesFile(dir)],
    onReload: (k) => deps.onChatRelease?.(k), onDrop: privateRuns.drop,
    onRelease: (k, chatId) => { chatWork.release(k, chatId); chatRooms.releaseMount(k); deps.onChatRelease?.(k); },
    refuseStart,
    linkedNote: async (slug) => {
      const n = (await loadNotes(db)).find((x) => x.slug === slug);
      return n && { slug: n.slug, title: n.title, version: n.version, body: n.body };
    },
    track,
    // Lease holder only, like a bot's tap: the holder's start closes any other host's open dispatch.
    sproutRun: (name, origin, force) => (schedulerLease.held()
      ? chatSproutTrigger(name, "run", origin, force)
      : Promise.resolve({ status: "refused" as const, reason: SPROUTS_STANDBY })),
    // A todo card's Run now / Queue (#923): queued with its dispatch (any host may — the row follows a
    // pending todo), then Run now asks this host's scheduler, lease holder only.
    todoDispatch: async (todo, mode, origin, force) => {
      const routine = resolveTodoRoutine(await loadRoutines(routinesPath), todo.routine); // throws a user-facing reason
      // A hold's "Run anyway" on a task this chat already queued names its job: that one runs, never a copy or a twin.
      const again = typeof force === "string" ? getDispatch(db, force) : undefined;
      if (typeof force === "string") {
        const task = again?.todoId ? getTodo(db, again.todoId) : undefined;
        if (!again || !task || again.status !== undefined || again.surface !== "desktop" || again.conversation !== origin.channel || again.routine !== todo.routine) {
          return { reason: "That task isn't in the queue any more" };
        }
        if (task.status !== "pending") return { jobId: again.id, outcome: "running" as const };
      }
      const q = again ? { jobId: again.id, ahead: 0 } : queueTodoDispatch(db, { ...todo, project: await sproutWorkProject(dir, todo.routine), ...(mode === "run" ? { front: true } : {}) }, {
        surface: "desktop", conversation: origin.channel,
      });
      if (mode === "queue") return { jobId: q.jobId, outcome: "queued" as const, ahead: q.ahead };
      const a = await answerTodoRun(q.jobId, { file: db, held: schedulerLease.held, runTodo: runTodoNow }, force !== undefined);
      const held = a.status === "refused" && a.reason === "blocked" && routine ? (await sproutRunFacts(db, routine)).held : undefined;
      return a.status === "started" ? { jobId: q.jobId, outcome: "running" as const }
        : a.status === "next" ? { jobId: q.jobId, outcome: "next" as const }
        : { jobId: q.jobId, outcome: "queued" as const, ahead: 0, reason: a.status === "refused" && a.reason === "standby" ? SPROUTS_STANDBY
          : a.status === "refused" && a.reason === "blocked" ? "It's on hold — waiting on a signal" : "It couldn't start now",
          ...(held ? { blocked: held } : {}) };
    },
    sproutWork,
    onChatTurn: (mountId) => {
      const id = `chat:${randomUUID()}`;
      const chatId = sessions.chatOf(mountId);
      chatTurnIds.set(mountId, id);
      taskStatus.upsert(id, { kind: "chat", name: "Chat", line: "Thinking…", startedAt: Date.now(), state: "running", mountId, ...jobOwner(chatId, mountId) });
      return (error) => {
        if (chatTurnIds.get(mountId) === id) chatTurnIds.delete(mountId);
        // The reply is already in the chat window — a done bubble would only echo it.
        taskStatus.dismiss(id);
        // Per chat, so its click opens the chat that failed; repeats there still count up one bubble.
        if (error) taskStatus.error(`chat:error:${mountId}`, { kind: "chat", name: "Chat", line: error, detail: error, mountId, ...jobOwner(chatId, mountId) });
      };
    },
  });

  chatClosed = sessions.chatClosed;
  grantOf = sessions.grantCardOf;
  deps.onQuit(roomCalls.images.dropAll);
  deliverDesktopSprout = sessions.deliverSprout;
  threadsOfChat = sessions.threadsOf;

  const applyConfig = (update: ConfigUpdate): Promise<void> => runtime.apply(update);
  const getConfig = (): ConfigView => ({
    openaiApiKey: runtime.getApiKey(),
    model: runtime.getModel(),
    terminalApp: runtime.getTerminalApp(),
    editorApp: runtime.getEditorApp(),
    delegateCli: runtime.getDelegateCli(),
    systemControls: runtime.getSystemControls(),
    disabledClis: runtime.getDisabledClis(),
    webSearch: runtime.getWebSearch(),
    autoMemory: runtime.getAutoMemory(),
    gitName: runtime.getGitName(),
    gitEmail: runtime.getGitEmail(),
    proactivity: runtime.getProactivity(),
    apiKeySet: runtime.getApiKey() !== "",
    paths: { config: cfgPath, skills: skillsDir(dir), projects: projectsFile(dir), persona: personaFile(dir) },
  });

  const personaHandlers = buildPersonaHandlers(paths);
  const boardSignals = async (): Promise<SignalEntry[]> =>
    listSignals(db, { routines: (await loadRoutines(routinesPath)).map((r) => r.name) });
  const jobOfRun = (runId: string) => taskStatus.list().find((j) => j.runId === runId && j.state === "running");
  const stopRuns = (name: string, run?: string): void => {
    routineBubbles.stopping(name, run);
    routineScheduler.stopRuns(name, run);
  };
  const notes = buildNotesHandlers({ loadNotes, saveNote, archiveNote, restoreNote, purgeNote, starNote, loadNoteHistory, saveNoteImage, loadNoteImage, dbFile: db });
  const saveSkillFile = buildSaveSkillHandler(paths);
  /** The shell a card's tap came from: another one's off-the-record card is refused (#1889). */
  const tapShell = (client: ClientId | undefined): string | undefined => (client === undefined ? undefined : attachments.installOf(client));
  /** `ref` = the chat card a Check now or Schedule is on (#1886). */
  const withRoomCards = (r: ReturnType<typeof buildRoutineHandlers>) => ({
    ...r,
    checkNow: (name: string, force?: unknown, ref?: RoomRef, client?: ClientId) => {
      const run = () => r.checkNow(name, force);
      return roomCalls.sproutCheck(tapShell(client), ref, run);
    },
    runOnce: (name: unknown, request: unknown, origin: RunOnceOrigin, ref?: RoomRef, client?: ClientId) => {
      const run = () => r.runOnce(name, request, origin);
      return roomCalls.sproutOnce(tapShell(client), ref, run);
    },
  });
  const ranIn = (id: string, chatId: string): string | undefined => { const d = isPrivate(chatId) ? privateRun(chatId, id) : findRun(id); return "run" in d ? d.run.projectPath : undefined; };
  /** As `sessions.key`, for the two calls that wait before they change anything: by then their connection may be over. */
  const freshKey: typeof sessions.key = (client, mountId) => { attachments.recheck(); return sessions.key(client, mountId); };
  const agentSend = buildRoomAgentSendHandler({
    rooms: chatRooms, adapters: roomCalls, sessions: { ...sessions, key: freshKey }, gate, refuseStart: () => refuseStart(), pickRefusal: liveTasks.pickRefusal,
    sessionOf: (chatId, agent) => liveTasks.sessionOf({ chatId, clientId: -1, mountId: "" }, agent), projectOf: ranIn,
    skills: loadSkills, note: async (slug) => (await loadNotes(db)).find((n) => n.slug === slug && !n.archivedAt),
    noteImage: async (id) => { const img = await loadNoteImage(db, id); return img && { data: Buffer.from(img.bytes).toString("base64"), mimeType: img.mime }; },
    beanName: () => loadPersonaNameSync(personaFile(dir), personaFile(projectDir)),
  });
  const roomViews = buildRoomHandlers(chatRooms, { key: sessions.key, holder: sessions.holder, view: roomCalls.view });
  const handlers = {
    chat: sessions,
    threads,
    /** Core-owned chat rooms, as clients read them. */
    rooms: {
      ...roomViews,
      /** A window that views a chat takes back the sessions left running in it (#1582, #1951). */
      subscribe: (...[client, chatId, opts]: Parameters<typeof roomViews.subscribe>): RoomSubscribed | Promise<RoomSubscribed> => {
        const view = (): RoomSubscribed => {
          const answer = roomViews.subscribe(client, chatId, opts);
          sessions.liveBoundAttach(client, opts.mountId);
          return answer;
        };
        const made = agentSend.made(chatId);
        return made ? made.then(view) : view();
      },
      ...buildRoomTurnHandlers(chatRooms, roomCalls.turns, { key: sessions.key, mountIn: sessions.mountIn }),
      card: buildRoomCardHandler(roomCalls.cards, freshKey),
      stageImage: buildRoomImageHandler(roomCalls.images, sessions.key),
      live: buildRoomLiveHandler({
        rooms: chatRooms, adapters: roomCalls, sessions, projectAllowed, projectView,
        isOpen: (chatId, agent) => liveTasks.sessionOf({ chatId, clientId: -1, mountId: "" }, agent) !== undefined,
        projectOf: ranIn,
      }),
      relay: buildRoomRelayHandler({ rooms: chatRooms, adapters: roomCalls, sessions, relay: roomCalls.relay, refuseStart }),
      plan: buildRoomPlanHandler({ rooms: chatRooms, adapters: roomCalls, sessions, plans, refuseStart }),
      agentSend,
      intent: buildRoomIntents({
        rooms: chatRooms, holder: sessions.holder, incognito: sessions.incognito, revokeGrant: sessions.revokeChatGrant,
        cancelChange: (id, kind, chatId) => { coordination.cancel(id, kind, chatId); }, react, mainLogOn: () => mainLog() !== undefined,
        deleteMemories: memory.delete, restoreMemory: (row) => memory.append([row]),
      }),
    },
    memory,
    /** `ref` = the chat card a save confirms (#1886). */
    notes: { ...notes, save: (draft: NoteDraft, images?: unknown, ref?: RoomRef, client?: ClientId): Promise<string> => {
      const run = (): Promise<string> => notes.save(draft, images);
      return roomCalls.note(tapShell(client), ref, draft.title, run);
    } },
    // A rename re-labels the avatar's bubble now, not at its next recount (#1001).
    persona: {
      ...personaHandlers,
      save: async (persona: Parameters<typeof personaHandlers.save>[0]): Promise<void> => {
        await personaHandlers.save(persona);
        homeBubble?.refresh();
      },
    },
    listSkills: buildListSkillsHandler({ ...paths, loadRoutines: () => loadRoutines(routinesPath, true) }),
    saveSkill: (name: string, body: string, ref?: RoomRef, client?: ClientId): Promise<void> =>
      roomCalls.skill(tapShell(client), ref, name, () => saveSkillFile(name, body)),
    deleteSkill: buildDeleteSkillHandler(paths),
    // Strict: a broken projects.json reaches the chat's project gate as an error, not as "none".
    listProjects: buildListProjectsHandler({ ...paths, loadProjects: loadProjectsStrict }),
    saveProjects: buildSaveProjectsHandler(paths),
    models: buildModelsHandler({ getAvailableClis: enabledClis, getCliModels: () => cliModels, reload: clisWatch.reload }),
    modelMemory: buildModelMemoryHandlers({ loadModelMemory, saveModelMemory, modelMemoryFile: modelMemoryFile(dir) }),
    sends,
    routineDrafts,
    skillProposals: buildSkillProposalHandlers({ loadSkills: loadLayeredSkills, projectSkillsDir: skillsDir(projectDir), skillsDir: skillsDir(dir), dbFile: db }),
    board: buildBoardHandlers({
      signals: boardSignals,
      events: (page) => listHandoffs(db, page),
      rejections: () => listSignalRejections(db),
      change: (m) => applyOwnerSignalMutation(db, m, new Date()),
      groups: () => listGroupHolds(db, new Date()),
      hold: (m) => applyGroupHold(db, m, new Date()),
    }),
    work: buildWorkHandlers({
      dir,
      facts: async () => ({
        routines: await loadRoutines(routinesPath), signals: await boardSignals(), groups: listGroupHolds(db, new Date()),
        running: (runId) => {
          const job = jobOfRun(runId);
          return job && { step: job.step ?? 0, steps: job.steps?.length ?? 0 };
        },
      }),
      withSprout: routineScheduler.withSprout,
      standby: () => (schedulerLease.held() ? undefined : SPROUTS_STANDBY),
      runTodo: runTodoNow,
      startRun: (name, works) => admit(name, () => routineScheduler.startRunNow(name, { works })),
      // Its job has the id that `stopRuns` takes, which the sprout's next run uses again.
      stopRun: (name, runId) => {
        const job = jobOfRun(runId);
        if (job) stopRuns(name, job.id);
        return job !== undefined;
      },
    }),
    routines: withRoomCards(buildRoutineHandlers({
      loadRoutines: () => loadRoutines(routinesPath),
      // Model check only when enabling/enabled: pausing must never be blocked by a model that
      // has since left clis.json (the run itself refuses either way).
      saveRoutine: (r) => saveKnownSinks(r, r.enabled ? cliModels : undefined),
      sinkProblems: routines.host.sinkProblems,
      deleteRoutine: (name) => deleteRoutine(routinesPath, name),
      loadStates: () => loadRoutineStates(routineStateFile(dir)),
      isRunning: (name) => routineScheduler.isRunning(name),
      runningCount: (name) => routineScheduler.runningCount(name),
      withSprout: routineScheduler.withSprout,
      rebase: (name) => routineScheduler.rebase(name),
      pause: (r, req) => routineScheduler.pause(r, req),
      runOnce: { set: routineScheduler.setRunOnce, clear: routineScheduler.clearRunOnce },
      held: () => schedulerLease.held(),
      queueCounts: async (name) => {
        const todos = await listTodos(db, name);
        return { pending: todos.filter((t) => t.status === "pending").length, running: todos.filter((t) => t.status === "running").length };
      },
      runNow: (name, force) => admit(name, () => routineScheduler.startRunNow(name, {}, force)),
      settleHeld: routineScheduler.settleHeld,
      board: { signals: boardSignals, heldSlots: () => listHeldSlots(db), rejections: () => listSignalRejections(db), groups: () => listGroupHolds(db, new Date()) },
      unreadable: () => unreadableRoutineFiles(routinesPath),
      dropHeld: (name, slotAt) => routineScheduler.dropHeld(name, slotAt),
      handoffProblems: () => handoffProblems(db, new Date()),
      retryLast: (name, runId, force) => admit(name, () => routineScheduler.startRetryLast(name, runId, force)),
      canRetryLast: (r, run) => run.id !== undefined && retryLastEligible(r, run, listStepAttempts(db, run.id)).ok,
      stopRuns,
      onRoutineDeleted: async (name) => {
        await deleteTodosForRoutine(db, name);
        clearWatch(db, name);
        forgetSproutCoordination(db, name, new Date());
        pruneStepAttempts(db, name, []);
      },
      attempts: (runId) => listStepAttempts(db, runId).map((a) => ({
        stepIndex: a.stepIndex, round: a.round, kind: a.kind, ok: a.ok, output: a.output,
        ...(a.stepId ? { stepId: a.stepId } : {}), ...(a.cli ? { cli: a.cli } : {}), ...(a.verdict ? { verdict: a.verdict } : {}),
        ...(a.todoId ? { todoId: a.todoId } : {}),
        ...(a.cli && a.sessionId && isValidSessionId(a.sessionId) && CLI_NAMES.includes(a.cli as CliName)
          ? { resume: resumeCommand(a.cli as CliName, a.sessionId) } : {}),
      })),
      watch: {
        isSeeded: (r) => (r.watch ? isWatchSeeded(db, r.name, watchSourceKey(r.watch)) : true),
        pollFailures: (name) => routineScheduler.pollFailures(name),
        checkNow: (name, force) => routineScheduler.checkNow(name, force),
        previewWatch: routines.pollWatch,
        enableWatch: (name, queueExisting, until, expect) => routineScheduler.enableWatch(name, queueExisting, until, expect),
        sinkRecipients: () => sinkRecipients(dir),
        draftBrief: async (sentence, previous) => {
          const [skills, projects] = await Promise.all([loadSkills(), loadProjects(projectsFile(dir))]);
          const ctx = {
            tools,
            projects: projects.map((p) => ({ name: p.name, path: p.path })),
            skills: skills.filter((s) => !s.hidden && s.enabled !== false).map((s) => ({ name: s.name, description: s.description })),
            clis: enabledClis(),
          };
          // Plain structured-output call on /v1/responses with no tools — not a propose_* tool,
          // so converse()'s byte-stable tool list is untouched.
          const res = await runtime.converse({ model: runtime.getModel(), messages: briefMessages(sentence, ctx, previous), tools: [], cacheKey: "utility" });
          return { brief: parseBrief(res.content, ctx, previous), tools };
        },
        builds: routineBuilder,
      },
    })),
    seeds: buildSeedHandlers({ dbFile: db }),
    reminders: buildReminderHandlers({ remindersFile: remindersFile(dir) }),
    todos: buildTodoHandlers({
      dbFile: db,
      loadRoutines: () => loadRoutines(routinesPath),
      addTodo: async (file, routine, text) => addTodo(file, routine, text, undefined, undefined, undefined, await sproutWorkProject(dir, routine)),
      retryTodo: async (file, id) => {
        const todo = getTodo(file, id);
        return retryTodo(file, id, todo && await sproutWorkProject(dir, todo.routine));
      },
      listTodos, listAllTodos, editTodoText, deleteTodo, reorderTodo, clearFinishedTodos,
      withSprout: routineScheduler.withSprout,
    }),
    destinations: buildDestinationHandlers({
      dbFile: db,
      loadRoutines: () => loadRoutines(routinesPath),
      saveRoutine: (r) => saveRoutine(routinesPath, r),
      owners: () => loadChatopsOwners(dir),
      listDestinations: (file) => listDestinations(file), destinationLabel, ambientSpeakers: (file, id) => ambientSpeakers(file, id),
      setAlias, clearAlias, retargetAlias,
    }),
    channelProjects: buildChannelProjectHandlers({ dbFile: db, loadProjects: () => loadProjects(projectsFile(dir)) }),
    getConfig,
    applyConfig,
    getModel: runtime.getModel,
    availableClis: enabledClis,
    detectedClis,
    dismissTask: taskStatus.dismiss,
    /** Today's pending Home posts (#961): a remote shell's bubble and dot poll this. */
    homePending,
    /** Home was shown up to this post, on some device (#1887). */
    homeMarkSeen: (upToPostId: unknown): { pending: number } => {
      if (typeof upToPostId !== "string") throw new Error("post id must be a string");
      markHomeSeen(db, upToPostId);
      homeBubble?.refresh();
      return { pending: homePending() };
    },
    /** A chat bubble's in-place Translate (#1322): stateless text in, text out. */
    translate: buildTranslate(runtime),
    /** A chat's live-session project (mount key) — what a relative Cmd+click path resolves against. */
    liveProjectOf: (mountId: string): string | undefined => liveTasks.projectOf(sessions.chatOf(mountId)),
    /** Phone push (#1978). */
    push: {
      register: (client: ClientId, req: PushRegister) => phonePush.register(callingPhone(client), req),
      unregister: (client: ClientId) => phonePush.unregister(callingPhone(client).shellId),
      status: phonePush.status,
      test: phonePush.test,
    },
    /** Whether each bot runs (#1330: a remote shell's Continue in Discord asks this). */
    chatopsStatus: () => bots.status(),
    /** Settings' bot Start/Stop (#1538): settle once the enabled set is on disk, so a failed write
     * reaches the click. Start is refused while a core update is closing the door; Stop never is. */
    chatopsStart: async (bot: ChatopsBot): Promise<void> => {
      const refused = refuseStart();
      if (refused) throw new Error(refused);
      bots.start(bot);
      await bots.flush();
    },
    chatopsStop: async (bot: ChatopsBot): Promise<void> => {
      bots.stop(bot);
      await bots.flush();
    },
  };

  const boundTurnAt = (conversationId: string, seq: number) => turnAt(db, conversationId, seq);
  // Last: a replayed autostart may answer a sprout tap at once, so the scheduler must exist.
  const bots = await startBots({
    ...deps.bots,
    // Every bot state change also reaches an attached remote shell (#1330), not just the local one.
    onEvent: (e) => {
      deps.bots.onEvent(e);
      attachments.event("chatops", e);
      // The Discord bot started or stopped (#1581): every bound chat re-reads its delivery.
      if (e.bot === "discord") roomIngest?.relink();
    },
    onSynced: (e) => {
      // The bot opened or ended a session (#1589): a chat linked to its thread says so.
      if (e.surface === "discord" && !e.saved) for (const id of chatRooms.activeIds()) chatRooms.peek(id)?.publish();
      routeSynced(e, {
        sidebar: (ev) => {
          deps.bots.onSynced(ev);
          attachments.event("synced", ev); // a remote shell's sidebar too (#1331)
        },
        saved: (id) => { if (id === MAIN_CONVERSATION_ID) roomIngest?.home(); else roomIngest?.saved(id); },
      });
    },
    // A bound thread mirror's outcome (#1578): the chats bound to it hear of a delivery change.
    onMirrorStatus: (s) => { if (threads.mirrorStatus(s)) roomIngest?.relink(); },
    // A `/new` ended a desk chat's binding (#1580): the chat holding it reads the tombstone.
    onBindingEnded: () => {
      liveTasks.sweepBound();
      roomIngest?.relink();
    },
    // Discord steers and stops a linked chat's host-held session (#1585): ids in, the text read from the log here.
    onBoundReady: () => liveTasks.republishBound(),
    onBoundRequest: (req) => req.type === "bound-start"
      ? answerBoundStart(req, {
        binding: boundBinding, turnAt: boundTurnAt, skills: loadSkills,
        // In the chat holding the linked desk chat when one does (its window hears the pushes), else detached.
        start: async (b, r) => {
          if (refuseStart()) return { refused: "no-session" };
          // A forwarded `/continue` (#1589) while the bot runs the thread's session: it moves here first.
          const conv = getBinding(db, b.desktopId)?.conversationId;
          const held = conv && r.action === "resume" && r.cliId === undefined && bots.liveIds("discord").has(conv)
            ? new ConversationCatalog(db, "discord").get(conv)?.liveSessionId : undefined;
          if (conv && held) {
            const moved = await botHeld.handOverThread({ conversationId: conv, generation: b.generation }, held);
            if (moved) return { refused: moved === "resuming" ? "busy" : moved === "unreachable" ? "no-session" : moved };
            r = { action: "resume", cliId: held };
          }
          return liveTasks.boundStart(b, windowOf(b.desktopId), r);
        },
      })
      : answerBoundRequest(req, {
        binding: boundBinding, turnAt: boundTurnAt,
        live: liveTasks,
        pausePlan: (chatId, reason) => { plans?.steer(chatId, reason); },
        endPlan: (chatId, reason) => { plans?.end(chatId, reason); },
      }),
    dir, builtinDir: projectDir, resolvedPath, taskStatus, onQuit: deps.onQuit, onRoutineTrigger: answerSproutTrigger,
    onRoutineRunning: liveSprouts, notify: deps.headless ? "phone" : "desktop",
  });
  boundLive = (m) => bots.boundLive("discord", m);
  botLives = bots.liveIds("discord");
  // The owner's daily memory digest (#859): under the scheduler lease, to every bot running now.
  deps.onQuit(startMemoryDigest({
    dbFile: db, canRun: schedulerLease.held, ownerIds: () => ownerSubjectIds(db, dir), labels: sourceLabels,
    runningBots: () => (["discord", "teams"] as const).filter((b) => bots.status()[b].running),
    enqueue: (msg) => enqueueOutbox(outboxDir(dir), msg, randomUUID),
  }));
  // Scheduled dream check (#1230): quiet stores (7-day fallback) and policy upgrades have no save to
  // trigger them. Same live-Undo exclusion as the event path.
  deps.onQuit(startDreamChecks(schedulerLease.held, () => checkDream(memory.pendingIds)));

  // The proactive brain (#1157): daytime heartbeat + event wake on `feedBrain` runs, under the lease.
  if (PULSE_LIVE) {
    pulseHandle = startPulse({
      dbFile: db,
      canRun: () => schedulerLease.held() && !updating,
      proactivity,
      pulse: (dial, signal) => runProactivePulse({
        chat: runtime.converse, model: runtime.getModel(), dbFile: db, proactivity: dial,
        loadRoutines: () => loadRoutines(routinesPath),
        loadRoutineStates: () => loadRoutineStates(routineStateFile(dir), true),
        ownerSubjectIds: () => ownerSubjectIds(db, dir),
        signal,
      }),
      name: () => loadPersonaNameSync(personaFile(dir), personaFile(projectDir)),
      homePosted: ownerPost.home.homePosted,
      reach: () => sinkRecipients(dir),
      enqueue: (msg) => enqueueOutbox(outboxDir(dir), msg, randomUUID),
      // Schedule heads-ups (#1208); headless `notification` is an owner DM, so only a fallback there.
      notification: deps.notification, notificationIsDm: deps.headless !== undefined,
    });
    deps.onQuit(() => pulseHandle?.stop());
  }

  return {
    handlers,
    taskStatus,
    chatOf: (mountId: string): string | undefined => chatOf(mountId),
    runtime,
    resolvedPath,
    cliModels,
    enabledClis,
    projectAllowed,
    /** #1588: the bound thread's session project for a chat mount — a terminal may open there too. */
    boundProject: (mountId: string): string | undefined => threads.bindingOf(mountId)?.project,
    delegateTasks,
    liveTasks,
    attachments,
    /** Lets the other devices in to this Mac app (#1977). `bean-core` runs its listener itself. */
    openRemote: (...args: Parameters<typeof remoteAccess.open>): void => {
      remoteAccess.open(...args);
      const told = atStart;
      atStart = undefined;
      for (const go of told ?? []) go();
    },
    fenceRemote: remoteAccess.fence,
    shutdownRemote: remoteAccess.shutdown,
    schedulerLease,
    chatRooms,
    /** The core quits, after its teardown: the last memory episodes, for a bounded time. */
    rememberOnQuit: episodes.quit,
    bots,
    killChildren,
    coreUpdate: {
      close: () => { updating = true; roomCalls.relay.stopAll("Let them talk is off: Bean is updating."); },
      open: () => { updating = false; roomCalls.turns.resume(); void routines.deliverDispatches(); },
      busy: () => {
        const sprouts = routineScheduler.runningNames();
        // A sprout's own request isn't listed beside its run.
        const starts = [...pendingStarts].filter(([, sprout]) => sprout === undefined || !sprouts.includes(sprout)).map(([id]) => id);
        const working = plans?.working() ?? [];
        const waiting = plans?.waiting() ?? [];
        return [
          ...busyWork(taskStatus.list(), liveRuns(dir).filter((r) => !isSproutStepRun(r.id)), sprouts, (shell) => chatRooms.device(shell)),
          ...(starts.length > 0 ? [{ kind: "request", name: `${starts.length} start request(s) in progress`, ids: starts }] : []),
          ...(working.length > 0 ? [{ kind: "plan", name: `${working.length} chat plan(s) running`, ids: working }] : []),
          ...(waiting.length > 0 ? [{ kind: "plan", name: `${waiting.length} chat plan(s) waiting for approval`, ids: waiting }] : []),
          // One each, so a shell counts them; never a chat's title.
          ...roomCalls.turns.waiting().map((id) => ({ kind: "message", name: "waiting for Bean", ids: [id] })),
        ];
      },
    } satisfies CoreLatch,
  };
}

export type Host = Awaited<ReturnType<typeof createHost>>;
export type HostHandlers = Host["handlers"];
