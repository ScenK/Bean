import { PROACTIVITY_LEVELS } from "@bean/core";
import { argsOk, boardListGuard, boardSetGuard, briefGuard, cardAnswerGuard, cardRefFields, cardRefGuard, chatRefFields, coRecipientsGuard, groupHoldGuard, guard as g, homeMarkSeenGuard, liveRefFields, liveRefGuard, pauseGuard, PLAN_CONTROLS, roomCursorGuard, roomDeletedGuard, roomIdGuard, roomIntentGuard, roomKeyGuard, roomLimitGuard, roomListChangeGuard, roomPushGuard, roomSubscribeGuard, routineGuard, runOnceGuard, uuidGuard, watchGuard, workActionGuard, workFilterGuard, type Capability, type Guard } from "@bean/host";
import { IPC, NO_CORE } from "./channels.js";

/** Who owns a channel (#807) — the one table a shell and a host agree on:
 * - `core` — the host's own work (chats, memory, notes, routines, config, bots); runs on any host.
 * - `host-bound` — needs the host machine's desktop, named by the capability the host must offer.
 * - `shell` — the shell's own windows, theme, updates and open-this-window stores; never leaves it.
 * `args` are the call's arguments (invoke/send) or, for a push, its one payload. Core and host-bound
 * payloads are checked against them before a handler runs (`guardIpc`) and before a push is delivered
 * (`createPush`): object payloads by their required fields' types (`shape`), not just "an object". A channel whose handler did both host and shell work would be split, not classified
 * twice; the chat-mount checks (`chats.key`) are authorization, not shell work. */
export type ChannelContract =
  | { owner: "core"; args: readonly Guard[] }
  | { owner: "host-bound"; needs: Capability; args: readonly Guard[] }
  | { owner: "shell" };

const { str, num, bool, none, bytes, obj, arr, opt, nullable, oneOf, shape } = g;
const core = (...args: Guard[]): ChannelContract => ({ owner: "core", args });
const bound = (needs: Capability, ...args: Guard[]): ChannelContract => ({ owner: "host-bound", needs, args });
const shell: ChannelContract = { owner: "shell" };
const bot = oneOf("discord", "teams");
const list = arr(() => true);

// Request payloads: required fields and their types (handlers still check ids, paths, sizes, enums).
const turn = shape({ role: oneOf("user", "assistant", "system"), content: str, id: opt(str) });
// A main-log turn (#997): the shell's stable key for it.
const keyedTurn = shape({ key: str, role: oneOf("user", "assistant"), content: str });
const image = shape({ data: str, mimeType: str });
const chatRequest = shape({
  history: arr(turn), summary: opt(str), message: str, gap: opt(bool), source: opt(str), incognito: opt(bool), droppedUrl: opt(str),
  linkedNote: opt(obj), images: opt(arr(image)), documents: opt(list), turnId: opt(str), delta: opt(arr(keyedTurn)), effort: opt(str),
  coRecipients: opt(coRecipientsGuard), bindingGeneration: opt(str), ...chatRefFields,
});
const project = shape({ name: str, path: str, skills: opt(arr(str)) });
const persona = shape({ name: str, tags: arr(str) });
// A patch (#812): each field optional, an omitted one keeps its value — `{}` changes nothing.
const configUpdate = shape({
  openaiApiKey: opt(str), model: opt(str), terminalApp: opt(str), editorApp: opt(str), delegateCli: opt(str),
  systemControls: opt(bool), disabledClis: opt(arr(str)),
  webSearch: opt(bool), autoMemory: opt(bool), gitName: opt(str), gitEmail: opt(str),
  proactivity: opt(oneOf(...PROACTIVITY_LEVELS)),
});
const noteDraft = shape({ title: str, body: str, project: opt(str), source: opt(oneOf("chat", "manual")), slug: opt(str), expectedVersion: opt(num) });
const memory = shape({
  id: str, text: str, createdAt: str, projectPath: opt(str), subjectId: opt(str), category: opt(str),
  sourceId: opt(str), sourceTitle: opt(str),
});
const delegateStart = shape({ projectPath: str, prompt: str, instruction: str, model: opt(str), effort: opt(str), cli: opt(str), skillName: opt(str), ...cardRefFields });
const handoffItem = shape({ role: oneOf("user", "reply"), text: str, agent: opt(str), to: opt(str) });
const liveStart = shape({
  agent: str, projectPath: str, ask: str, label: opt(str), model: opt(str), effort: opt(str),
  history: opt(arr(handoffItem)), requestId: opt(str), ...liveRefFields,
});
const launch = shape({ mode: str, projectPath: str, prompt: opt(str), model: opt(str), effort: opt(str) });
const threadSave = shape({
  id: str, title: str, items: list, noteSlug: opt(str), turns: opt(arr(keyedTurn)), mainCursor: opt(num),
  bindingGeneration: opt(str), bindingCursor: opt(num),
});
const closeOpts = shape({ incognito: bool, rejected: arr(str), mountId: str });
const reaction = shape({ messageId: str, emoji: str, text: str, removed: opt(bool) });
const taskAnchor = shape({ from: str, text: str, excerpt: opt(str) });
const deskContinueLink = shape({
  channelId: str, title: str, summary: opt(str), turns: opt(arr(keyedTurn)), lastAsk: opt(str), lastFinal: opt(str), threadAgent: opt(str),
});
const deskContinue = shape({
  channelId: str, title: str, history: opt(arr(handoffItem)), summary: opt(str), sessionId: opt(str), lastAsk: opt(str), lastFinal: opt(str),
});
// Sprout definitions: the same guards REMOTE_OPS runs (#1535).
const watch = watchGuard;
const routine = routineGuard;
const brief = briefGuard;

// Push payloads: the fields a subscriber reads.
// A sprout run's admission (`name`) or its end (`status`, `text`).
const sproutEvent = shape({ mountId: str, jobId: str, name: opt(str), status: opt(str), text: opt(str) });
const delegateEvent = shape({ taskId: str, type: oneOf("started", "output", "done", "failed", "cancelled"), mountId: opt(str) });
const liveEvent = shape({ sessionId: str, agent: str, mountId: str, seq: num, type: str });
const planState = shape({ mountId: str, planId: str, generation: num, state: str, steps: arr(obj), cause: oneOf("user", "system") });
const terminalEvent = shape({ mountId: str, tabId: str, type: oneOf("data", "busy", "exit") });
const memoryUpdated = shape({ saved: arr(shape({ id: str, text: str, category: opt(nullable(str)) })), mountId: str });
const taskJob = shape({ id: str, kind: str, name: str, state: oneOf("running", "done", "failed") });
const chatopsEvent = shape({ bot, running: bool, enabled: bool });
const syncedChatEvent = shape({ surface: str, conversationId: opt(str), saved: opt(bool) });

export const CHANNEL_CONTRACT = {
  handshake: core(),
  launch: bound("terminalHandoff", launch),
  delegateStart: core(delegateStart, str),
  delegateCancel: core(str),
  delegateRevoke: core(str),
  delegateEvent: core(delegateEvent),
  chatSproutRun: core(str, str, str, opt(bool), opt(roomIdGuard)),
  chatTodoDispatch: core(str, str, oneOf("run", "queue"), str, str, opt(g.either(bool, str)), opt(roomIdGuard)),
  sproutEvent: core(sproutEvent),
  liveStart: core(liveStart, str),
  liveSend: core(str, str, str, opt(arr(handoffItem)), opt(liveRefGuard)),
  liveStop: core(str, str),
  liveInterrupt: core(str, str, num),
  liveBotSteer: core(str, str),
  liveResume: core(str, str, opt(arr(handoffItem))),
  liveBoundAttach: core(str),
  liveBoundSelect: core(str, str, str),
  liveEvent: core(liveEvent),
  planStart: core(obj, str, opt(str)),
  planControl: core(str, oneOf(...PLAN_CONTROLS), num, str, str),
  planReassign: core(str, str, str, num, str),
  planGraduate: core(str, str, str),
  planState: core(planState),
  terminalStart: bound("pty", str, num, num, str, str),
  terminalWrite: bound("pty", str, str, str),
  terminalResize: bound("pty", num, num, str, str),
  terminalAck: bound("pty", num, str, str),
  terminalStop: bound("pty", str, opt(str)),
  terminalRunning: bound("pty", str, opt(str)),
  terminalOpenLink: bound("pty", str, str),
  chatOpenPath: bound("pathOpen", str, str, opt(bool)),
  reportOpenPath: bound("pathOpen", str),
  chatPreviewFile: core(str, str),
  terminalEvent: bound("pty", terminalEvent),
  availableClis: core(),
  detectedClis: core(),
  availableModels: core(),
  cliAvailabilityChanged: core(none),
  getModelMemory: core(str),
  setModelMemory: core(str, str),
  chat: core(chatRequest, str),
  chatStop: core(str, str),
  chatImageProgress: core(str),
  chatStageImage: core(str, str, str),
  listSkills: core(),
  listProjects: core(),
  saveProjects: core(arr(project)),
  pickProjectFolder: bound("pathOpen"),
  pickTerminalApp: bound("pathOpen"),
  pickEditorApp: bound("pathOpen"),
  revealInFinder: bound("pathOpen", str),
  saveSkill: core(str, str, opt(cardRefGuard)),
  deleteSkill: core(str),
  getPersona: core(),
  savePersona: core(persona),
  // A remote shell broadcasts it itself after its own savePersona (#1541); another machine's rename shows on focus.
  personaChanged: core(str),
  getModel: core(),
  getTheme: shell,
  setTheme: shell,
  themeChanged: shell,
  getChatShortcut: shell,
  setChatShortcut: shell,
  recordChatShortcut: shell,
  chatFocusComposer: shell,
  openComponent: shell,
  componentDroppedUrl: shell,
  getPendingDroppedUrl: shell,
  dashboardTarget: shell,
  getPendingDashboardTarget: shell,
  sproutsTarget: shell,
  getPendingSproutsTarget: shell,
  moveWindowBy: shell,
  resizeWindowToContent: shell,
  setAvatarMode: shell,
  avatarFoldMenu: shell,
  avatarReset: shell,
  avatarDragLayout: shell,
  setAvatarStatusHeight: shell,
  taskStatus: core(arr(taskJob)),
  dismissTask: core(str),
  openChatMount: shell,
  showChatMount: shell,
  homePending: core(),
  translate: core(str),
  openChatHome: shell,
  chatShowHome: shell,
  getPendingChatHome: shell,
  openChatSynced: shell,
  chatShowSynced: shell,
  getPendingChatSynced: shell,
  getConfig: core(),
  saveConfig: core(configUpdate),
  getAppInfo: shell,
  quit: shell,
  runInChat: shell,
  chatPrompt: shell,
  getPendingChatPrompt: shell,
  interruptedRunNotice: shell,
  getPendingInterruptedRunNotices: shell,
  listNotes: core(opt(shape({ includeArchived: opt(bool) }))),
  saveNote: core(noteDraft, opt(arr(image)), opt(cardRefGuard)),
  archiveNote: core(str),
  restoreNote: core(str),
  purgeNote: core(str),
  starNote: core(str, bool),
  noteHistory: core(str),
  // Bytes here; base64 over a remote attach (#1541, REMOTE_OPS decodeNoteImage) — the one guard that differs.
  saveNoteImage: core(bytes),
  noteImage: core(str),
  listMemories: core(),
  appendMemories: core(arr(memory)),
  updateMemory: core(str, str),
  deleteMemories: core(arr(str)),
  updateMemoryCategory: core(str, nullable(str)),
  renameMemoryCategory: core(str, str),
  memoryOwnerIds: core(),
  rememberOnClose: core(arr(turn), closeOpts),
  memoryUpdated: core(memoryUpdated),
  chatAttach: core(str),
  chatRelease: core(str),
  chatIncognito: core(bool, str),
  chatThreadSave: core(threadSave, str),
  chatThreadGet: core(str, str),
  chatMainSince: core(num, str),
  chatBoundSince: core(num, str, str),
  chatUnbind: core(str, str),
  chatReconnect: core(str, str),
  chatAdopt: core(str, str),
  chatGatherContext: core(taskAnchor, str),
  chatReact: core(reaction, str),
  chatMainChanged: core(str),
  roomSubscribe: core(uuidGuard, roomSubscribeGuard),
  roomLoadOlder: core(roomCursorGuard, roomIdGuard, roomLimitGuard),
  roomUnsubscribe: core(roomKeyGuard, str),
  roomIntent: core(roomIntentGuard),
  homeMarkSeen: core(homeMarkSeenGuard),
  roomChanged: core(roomPushGuard),
  roomListChanged: core(roomListChangeGuard),
  roomDeleted: core(roomDeletedGuard),
  chatThreadList: core(),
  chatThreadSearch: core(str),
  chatThreadDelete: core(str, opt(shape({ force: opt(bool) }))),
  chatThreadStar: core(str, bool),
  chatThreadRename: core(str, str),
  chatThreadGroup: core(arr(str), nullable(str)),
  chatThreadGroupRename: core(str, str),
  syncedChatList: core(),
  syncedChatGet: core(str, str, str),
  syncedChatSend: core(str, str, str, str),
  syncedChatResume: core(str, str, str),
  syncedChatEvent: core(syncedChatEvent),
  deskContinue: core(deskContinue, str),
  deskContinueLink: core(deskContinueLink, str),
  deskContinueRelink: core(str),
  getMemoryBatch: core(),
  undoMemoryBatch: core(),
  getLastDream: core(),
  undoLastDream: core(),
  dreamDetails: core(),
  reviewBeforeClose: shell,
  allowChatClose: shell,
  hideChat: shell,
  claimChatClose: shell,
  showChatForReview: shell,
  chatopsStatus: core(),
  chatopsStart: core(bot),
  chatopsStop: core(bot),
  chatopsEvent: core(chatopsEvent),
  destinationsList: core(),
  destinationsName: core(str, str, str),
  destinationsClear: core(str, str),
  destinationsRetarget: core(str, str, str),
  destinationsNameRaw: core(str, str, str),
  channelProjectsList: core(),
  channelProjectsSet: core(oneOf("discord", "teams"), str, arr(str)),
  sendToDestination: core(str, str, str),
  routineDraftSave: core(str, str),
  chatBoardConfirm: core(cardAnswerGuard, str),
  chatGroupPauseConfirm: core(cardAnswerGuard, str),
  skillProposalsList: core(),
  skillProposalsApprove: core(str),
  skillProposalsReject: core(str),
  skillProposalsUndo: core(str),
  routinesList: core(),
  routinesSave: core(routine),
  routinesDelete: core(str),
  boardList: core(boardListGuard),
  boardSet: core(boardSetGuard),
  groupHold: core(groupHoldGuard),
  workList: core(workFilterGuard, opt(str)),
  workGet: core(str),
  workAct: core(str, workActionGuard),
  workFile: core(str, str),
  workFileReveal: bound("pathOpen", str, str),
  routinesDropHeld: core(str, str),
  routinesRunNow: core(str, opt(bool)),
  routinesRetryLast: core(str, str, opt(bool)),
  routinesPause: core(str, pauseGuard),
  routinesRunOnce: core(str, runOnceGuard, opt(cardRefGuard)),
  routineStop: core(str, opt(str)),
  routinesState: core(),
  routinesAttempts: core(str),
  routinesCheckNow: core(str, opt(bool), opt(cardRefGuard)),
  routinesPreviewWatch: core(watch),
  routinesEnableWatch: core(str, bool),
  routinesSinkRecipients: core(),
  routinesDraftBrief: core(str, opt(brief)),
  routinesBuild: core(brief),
  routinesBuilds: core(),
  routinesCancelBuild: core(str),
  routinesDismissBuild: core(str),
  todosList: core(str),
  todosListAll: core(),
  todosAdd: core(str, str),
  todosEdit: core(str, str),
  todosDelete: core(str),
  todosReorder: core(str, num),
  todosClearFinished: core(str),
  todosRetry: core(str),
  listSeeds: core(),
  resolveSeed: core(str, oneOf("done", "dismissed"), num, opt(oneOf("not-interested", "wrong"))),
  undoSeed: core(str, num),
  editSeed: core(str, str, num),
  snoozeSeed: core(str, oneOf("tomorrow", "next-week", "wake"), num),
  listReminders: core(),
  cancelReminder: core(str),
  shiftReminder: core(str, oneOf("skip", "resume"), str),
  checkForUpdate: shell,
  installUpdate: shell,
  openUpdateReleasePage: shell,
  coreList: shell,
  coreAdd: shell,
  coreRemove: shell,
  coreSwitch: shell,
  coreStatus: shell,
  coreStatusChanged: shell,
  awayChanged: shell,
  coreTakeBack: shell,
  coreTakeOver: shell,
  coreUpdateStatus: core(),
  coreUpdateApply: core(bool),
  chatCloseKept: shell,
  chatCloseStopping: shell,
} satisfies Record<keyof typeof IPC, ChannelContract>;

const BY_CHANNEL = new Map<string, ChannelContract>(
  Object.entries(CHANNEL_CONTRACT).map(([k, c]) => [IPC[k as keyof typeof IPC], c]),
);

/** Why a call (or a push's payload) breaks the contract; undefined = let it through. */
export function contractRefusal(channel: string, args: readonly unknown[], capabilities: readonly Capability[]): string | undefined {
  const c = BY_CHANNEL.get(channel);
  if (!c) return `${channel} is not in the contract`;
  if (c.owner === "shell") return undefined;
  if (c.owner === "host-bound" && !capabilities.includes(c.needs)) return `${channel} needs the host's ${c.needs} capability`;
  return argsOk(c.args, args) ? undefined : `malformed payload on ${channel}`;
}

// `any[]`: the handlers declare their own (unchecked until here) parameter types, as Electron's do.
type Listener = (e: { sender: { id: number } }, ...args: any[]) => unknown;
export interface IpcLike {
  handle: (channel: string, fn: Listener) => void;
  on: (channel: string, fn: Listener) => void;
}

/** The Electron adapter's door: every call is checked against the contract before its handler runs —
 * a refused invoke rejects, a refused send is dropped. */
export function guardIpc(ipc: IpcLike, capabilities: readonly Capability[]): IpcLike {
  const wrap = (channel: string, fn: Listener, refuse: (why: string) => undefined): Listener => (e, ...args) => {
    const why = contractRefusal(channel, args, capabilities);
    return why === undefined ? fn(e, ...args) : refuse(why);
  };
  return {
    handle: (channel, fn) => ipc.handle(channel, wrap(channel, fn, (why) => { throw new Error(`Bean refused the call: ${why}.`); })),
    on: (channel, fn) => ipc.on(channel, wrap(channel, fn, (why) => { console.warn(`bean: dropped — ${why}`); return undefined; })),
  };
}

/** No core attached (#810): every core and host-bound invoke rejects with the one `NO_CORE` error; their
 * sends have no listener, so they are dropped. The shell's own channels are registered as usual. */
export function registerNoCore(ipc: Pick<IpcLike, "handle">): void {
  for (const [key, c] of Object.entries(CHANNEL_CONTRACT)) {
    if (c.owner !== "shell") ipc.handle(IPC[key as keyof typeof IPC], () => { throw new Error(NO_CORE); });
  }
}
