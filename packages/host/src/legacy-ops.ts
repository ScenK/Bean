import type { Handshake } from "./contract.js";

// Renderer-safe (no node or @bean/core imports): the shell's windows read it through the
// `@bean/host/legacy-ops` subpath to tell which remote ops the attached core runs (#1531).

/** The REMOTE_OPS every v9 core ran before handshakes listed their `ops`: what a core that omits
 * `ops` is assumed to run. Frozen — never edit it; a new op is advertised in the handshake instead. */
export const LEGACY_V9_OPS: readonly string[] = Object.freeze([
  "chatAttach", "chatRelease", "chat", "chatStop", "chatIncognito", "chatThreadSave", "chatThreadGet", "chatMainSince",
  "chatReact", "chatGatherContext", "rememberOnClose", "delegateStart", "chatSproutRun", "chatTodoDispatch", "delegateCancel",
  "delegateRevoke", "liveStart", "liveSend", "liveStop", "liveInterrupt", "liveResume", "chatPreviewFile", "planStart",
  "planControl", "deskContinue", "chatopsStatus", "destinationsList", "syncedChatList", "syncedChatGet", "syncedChatSend",
  "syncedChatResume", "getModel", "getPersona", "homePending", "translate", "getConfig", "saveConfig", "detectedClis",
  "listSkills", "listProjects", "saveProjects", "availableClis", "routinesList", "routinesState", "routinesBuilds",
  "availableModels", "channelProjectsList", "channelProjectsSet", "listSeeds", "resolveSeed", "undoSeed", "editSeed",
  "listReminders", "cancelReminder", "coreUpdateStatus", "coreUpdateApply",
]);

/** v9 ops gone since v11: the core saves every chat itself (#1891) and runs its turns, cards and delegates (#1928), and its agent
 * sessions, plans and links (#1952). */
const RETIRED_OPS: ReadonlySet<string> = new Set([
  "chatThreadSave", "chatMainSince", "rememberOnClose", "chatIncognito",
  "chat", "chatStop", "delegateStart", "delegateCancel", "delegateRevoke", "chatSproutRun", "chatTodoDispatch",
  "liveStart", "liveSend", "liveStop", "liveInterrupt", "liveResume", "planStart", "planControl", "deskContinue",
]);

/** The ops this build's shell can dispatch: exactly the keys of this build's REMOTE_OPS (a test holds
 * them equal), so a new op goes in both. */
export const SHELL_REMOTE_OPS: readonly string[] = [
  ...LEGACY_V9_OPS.filter((op) => !RETIRED_OPS.has(op)),
  // Sprouts execution and todo queues (#1534).
  "routinesRunNow", "routinesRetryLast", "routineStop", "routinesAttempts", "todosList", "todosListAll", "todosAdd",
  "todosEdit", "todosDelete", "todosReorder", "todosClearFinished", "todosRetry",
  // Sprouts authoring, watches and the builder (#1535).
  "routinesSave", "routinesDelete", "routinesCheckNow", "routinesPreviewWatch", "routinesEnableWatch", "routinesSinkRecipients",
  "routinesDraftBrief", "routinesBuild", "routinesCancelBuild", "routinesDismissBuild",
  // Dated sprout pause (#1565).
  "routinesPause",
  // Unlink a bound desk chat (#1580).
  "chatUnbind",
  // Reconnect an older plain-continued chat (#1581).
  "chatReconnect",
  // Open an owner's Discord live thread as a desk chat (#1588).
  "chatAdopt",
  // Continue in Discord links a plain chat (#1579).
  "deskContinueLink", "deskContinueRelink",
  // Skills, proposals and Settings destinations (#1537).
  "saveSkill", "deleteSkill", "skillProposalsList", "skillProposalsApprove", "skillProposalsReject", "skillProposalsUndo",
  "destinationsName", "destinationsClear", "destinationsRetarget", "destinationsNameRaw",
  // Chat bot Start/Stop (#1538).
  "chatopsStart", "chatopsStop",
  // Chat history sidebar and model preferences (#1539).
  "chatThreadList", "chatThreadSearch", "chatThreadDelete", "chatThreadStar", "chatThreadRename", "chatThreadGroup",
  "chatThreadGroupRename", "getModelMemory", "setModelMemory",
  // Persona, memories and notes (#1541).
  "savePersona", "listMemories", "appendMemories", "updateMemory", "deleteMemories", "updateMemoryCategory",
  "renameMemoryCategory", "memoryOwnerIds", "getMemoryBatch", "undoMemoryBatch", "getLastDream", "undoLastDream", "dreamDetails",
  "listNotes", "saveNote", "archiveNote", "restoreNote", "purgeNote", "starNote", "noteHistory", "saveNoteImage", "noteImage",
  // Skip next / Undo / Resume now in Home's Reminders (#1631).
  "shiftReminder",
  // Snooze / Wake in Home's Seeds (#1655).
  "snoozeSeed",
  // The signals board and a held run's Drop (#1668).
  "boardList", "boardSet", "routinesDropHeld",
  // Pause and resume a sprout group (#1671).
  "groupHold",
  // A sprout's one-time run (#1760).
  "routinesRunOnce",
  // Reading and closing work (#1784).
  "workList", "workGet", "workAct", "workFile",
  // Core-owned chat rooms (#1890).
  "roomSubscribe", "roomLoadOlder", "roomUnsubscribe", "roomIntent", "homeMarkSeen",
  // Bean's turns, run by the core (#1921).
  "roomSend", "roomStop", "roomQueue", "roomDocument", "roomCard", "roomStageImage", "roomLive", "roomAgentSend", "roomRelay", "roomPlan",
  // Phone push (#1978).
  "pushRegister", "pushUnregister", "pushStatus", "pushTest",
];

/** The ops only a paired phone or tablet is offered and may call, for itself (#1978): no window of a desktop shell, local or remote, has them. */
export const PHONE_OPS: ReadonlySet<string> = new Set(["pushRegister", "pushUnregister"]);

/** Whether the core behind `handshake` runs `op` (its advertised `ops`, else LEGACY_V9_OPS) — and, with
 * `shellAllowlist`, whether this shell can dispatch it too. No handshake (not attached) = no. */
export function coreSupportsOp(handshake: Handshake | undefined, op: string, shellAllowlist?: ReadonlySet<string>): boolean {
  if (!handshake) return false;
  if (shellAllowlist && !shellAllowlist.has(op)) return false;
  return (handshake.ops ?? LEGACY_V9_OPS).includes(op);
}
