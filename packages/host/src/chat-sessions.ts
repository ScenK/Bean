import {
  createGrant, GRANT_IDLE_MS, HOME_THREAD_ID, dispatchContext, followUpNote, followUpRefusedNote, followUpRefusedText, GRANT_MISMATCH_TEXT, matchFollowUp,
  isGrantExpired, matchGrant, refreshGrant, reserveFollowUp, revokeGrant, stageImages,
  type ChatRequest, type ChatTurn, type ConverseResult, type CoordinationAnswer, type CoordinationCard, type CoordinationCards, type GuardRefusal, type DelegateGrant, type Dispatch, type GrantMismatch, type LinkedNote, type RunHold, type SproutOrigin, type TaskAnchor, type TaskContext, type TriggerResult,
} from "@bean/core";
import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildChatMounts, THREAD_ID, type buildChatHandler, type buildChatThreadHandlers, type SproutEvent, type SproutStarted, type SproutWork } from "./chat.js";
import { readChatFilePreview, type ChatFilePreview } from "./chat-file-preview.js";
import type { buildChatReact } from "./chat-react.js";
import type { DelegateStartOpts, DelegateStartRequest } from "./delegate-tasks.js";
import type { buildDeskContinueHandler, buildDeskLinkHandlers, DeskContinueReply, DeskLinkReply } from "./desk-continue.js";
import type { buildSyncedChatHandlers } from "./synced-chats.js";
import { HAND_OVER_REFUSED, type createBotHeld } from "./bot-held.js";
import type { buildSendHandlers } from "./destinations.js";
import type { createLiveTasks, LiveBoundSnapshot, LiveOwner, ThreadAgent } from "./live-tasks.js";
import type { buildRoutineDraftHandlers } from "./routine-drafts.js";
import type { PlanAnswer, PlanTasks } from "./plan-tasks.js";
import type { buildMemoryHandlers } from "./memory.js";
import type { LiveRef, RoomAdapters, RoomRef } from "./room-adapters.js";
import { HOST_CLIENT, scopedChat, type ClientId, type HostPush } from "./shell-ops.js";

export interface ChatSessionsDeps {
  /** Whether a client is the chat window — the only client whose chats (mounts) may attach. */
  isChatClient: (clientId: ClientId) => boolean;
  chat: ReturnType<typeof buildChatHandler>;
  memory: ReturnType<typeof buildMemoryHandlers>;
  threads: ReturnType<typeof buildChatThreadHandlers>;
  delegateTasks: {
    start: (req: DelegateStartRequest, opts?: DelegateStartOpts) => Promise<string>;
    cancelMount: (mountId: string) => void;
    cancelChat: (chatId: string) => void;
    busy: (sessionId: string) => boolean;
    forgetMount?: (mountId: string) => void;
  };
  liveTasks: Pick<ReturnType<typeof createLiveTasks>, "start" | "send" | "stop" | "interrupt" | "resume" | "stopMount" | "holds"> & Partial<Pick<ReturnType<typeof createLiveTasks>, "attachBound" | "sweepBound" | "selectBound" | "forgetMount">> & {
    projectOf?: (mountId: string) => string | undefined;
  };
  /** Config/secret file paths that `previewFile` must never read. */
  secretPaths?: readonly string[];
  push: HostPush;
  /** Core-owned rooms (#1886): each call below also moves its chat's room. */
  rooms: RoomAdapters;
  /** Called as a chat (mount) turn starts; the returned fn is called when it ends (with the failure, if any). */
  onChatTurn?: (mountId: string) => (error?: string) => void;
  /** Shell-owned per-chat state (the desktop's terminals) to drop with the chat. */
  onRelease?: (mountId: string) => void;
  /** Its page reloaded, and the chat stays (#1890): what lived in the page goes (the desktop's terminals). */
  onReload?: (mountId: string) => void;
  /** Why a new chat turn, delegate or live session can't start now (a core update, #837), or undefined. */
  refuseStart?: () => string | undefined;
  /** #1589: an adopted thread's session the Discord bot holds — desk steering and the hand-over before a resume. */
  botHeld?: Pick<ReturnType<typeof createBotHeld>, "handOver" | "steer">;
  /** A chat's linked note as saved now; undefined = gone or archived (#1921). */
  linkedNote?: (slug: string) => Promise<LinkedNote | undefined>;
  /** Counts an admitted start as busy until it settles: its async checks run before it shows as a job (#837). */
  track?: <T>(start: Promise<T>) => Promise<T>;
  /** Runs a sprout for a chat, recording its dispatch (`withDispatch`, surface desktop): `jobId`
   * names it. Absent = sprouts don't run from chats here. */
  sproutRun?: (name: string, origin: SproutOrigin, force?: boolean) => Promise<TriggerResult & { jobId?: string }>;
  /** A todo card's Run now / Queue (#923): queues the todo with its dispatch (origin = the chat's
   * thread); Run now then runs only it (`running`) or leaves it first in line (`next`). `reason` = it
   * didn't start (still queued). `force` = past a hold: true for a new task, else the job id of one already queued. Absent = the card can't dispatch here. */
  todoDispatch?: (todo: { routine: string; text: string }, mode: "run" | "queue", origin: { channel: string; keepBrief: boolean }, force?: true | string)
    => Promise<TodoDispatchAnswer | { reason: string }>;
  /** What a finished dispatch's card opens. */
  sproutWork?: (d: Dispatch) => SproutWork;
  /** Epoch ms, for the task grants' idle clock (tests). */
  now?: () => number;
  /** Gathers Home context for a task chat spun off it (#1328, `buildGatherContext`). Absent = refused. */
  gatherContext?: (turns: readonly ChatTurn[], anchor: TaskAnchor) => Promise<TaskContext>;
  /** A reaction on a message in a chat (#1286, `buildChatReact`). Absent = refused. */
  react?: ReturnType<typeof buildChatReact>;
  /** Continue in Discord (#697, `buildDeskContinueHandler`). Absent = refused. */
  deskContinue?: ReturnType<typeof buildDeskContinueHandler>;
  /** Continue in Discord from a plain chat (#1579, `buildDeskLinkHandlers`). Absent = refused. */
  deskLink?: ReturnType<typeof buildDeskLinkHandlers>;
  /** A chat was unlinked by its own Unlink (#1587), before its binding's detached sessions are swept. */
  onUnlinked?: (mountKey: string, b: { desktopId: string; generation: string; conversationId: string }) => void;
  /** The owner's Discord/Teams chats in the sidebar (#1331, `buildSyncedChatHandlers`). Absent = refused. */
  synced?: ReturnType<typeof buildSyncedChatHandlers>;
  /** Interactive plans (#1455, `createPlanTasks`). Absent = refused. */
  plans?: PlanTasks;
  /** propose_send's and propose_routine's cards (#688, #982): each owned by the chat that asked. Absent = refused. */
  sends?: Pick<ReturnType<typeof buildSendHandlers>, "send" | "release">;
  routineDrafts?: Pick<ReturnType<typeof buildRoutineDraftHandlers>, "save" | "release">;
  /** The signal and group-pause cards (#1673), owned the same way. Absent = refused. */
  coordination?: Pick<CoordinationCards, "confirm" | "cancel" | "release">;
}

/** What a todo card's tap did (#923): `jobId` names the dispatch its result comes back under. */
export interface TodoDispatchAnswer { jobId: string; outcome: "running" | "next" | "queued"; ahead?: number; reason?: string;
  /** Queued, and this holds the sprout: a repeat with this `jobId` as `force` runs that same task once anyway. */
  blocked?: RunHold;
}

/** A chat sprout run that was admitted but couldn't be recorded: it runs on, with no result turn. */
export const SPROUT_UNRECORDED = "Started — see the Dashboard for how it went";

const NOT_LIVE = "Agent sessions run from the chat window.";
/** Home already continues in the owner's DMs (#997): a channel is for a task chat. */
export const HOME_CONTINUE_REFUSED = "This conversation already follows you to your DMs — start a task chat to continue in a channel.";
const DELEGATE_HOLDS = "A background run is still working in that session — wait for it to finish.";
/** The desktop is its owner's machine: one actor confirms and continues every chat's tasks. */
const DESKTOP_ACTOR = "owner";
/** Turns that may continue a task: what the user typed or ran — never a loopback (epic #1111). Each
 * one also ends a chain of automatic follow-ups (#1132). */
const CAN_CONTINUE = new Set(["typed", "skill"]);
/** A follow-up naming another task than the session's is a new task: a normal card, not a refusal. */
const OTHER_TASK = new Set<GrantMismatch>(["project", "cli", "model", "skill", "browser"]);

/** Marks what a mount in no chat holds. Chat ids are UUIDs, so none starts with it. */
const NO_CHAT = "mount:";

type Settled = Parameters<NonNullable<DelegateStartOpts["onEnd"]>>[0];
/** A run on the grant's session that settled in a chat (#1132): what Bean's turn on it may follow up. */
interface SettledRun { chat: string; generation: number; failure?: string; epoch: number }

export const PRIVATE_IMAGE_REFUSED = "Images can't be sent to agents in an off-the-record chat — turn off private mode or ask Bean instead.";

/** Every chat (mount) in a client: attach/release, Bean's turn and its Stop, the incognito latch,
 * and the per-chat starts of delegates and live sessions. Every call names its client and mount id
 * and is refused unless that client is the chat window and the mount is attached to it. A release
 * drops the mount's thread pin/latch, memory state, live session and `onRelease` state; what goes by the chat's own id
 * stays while its room is open, and Bean's turn and delegates run on there. An off-the-record chat ends with its last window. */
const PLAN_CHAT_CLOSED = "This chat closed on the core, and its plan with it — reopen the chat from the sidebar.";

export function createChatSessions(deps: ChatSessionsDeps) {
  const mounts = buildChatMounts();
  const key = (client: ClientId, mountId: unknown): string => {
    if (!deps.isChatClient(client)) throw new Error("Chats run in the chat window.");
    return mounts.key(client, mountId);
  };
  // For fire-and-forget calls: a refused request is dropped, never thrown into the void.
  const tryKey = (client: ClientId, mountId: unknown): string | undefined => {
    try { return key(client, mountId); } catch { return undefined; }
  };
  // Bean's running turn per chat (mount key), so Stop / Esc Esc can abort it.
  const beanTurns = new Map<string, { turnId: unknown; ctl: AbortController }>();
  // What a chat holds (below) goes by its own id, not by the window (mount) in it: another window finds it, and it stays
  // while the chat's room is open. A mount in no chat goes by its own id, prefixed: the client picks that id, and one
  // that is another chat's must not reach what that chat holds. So does one whose chat went off the record on another
  // shell: it keeps its pin, not the chat.
  const ownKey = (k: string): string => `${NO_CHAT}${k}`;
  const chatOf = (k: string): string => {
    const id = deps.rooms.chatOf(k) ?? deps.threads.pinnedOf(k);
    return id !== undefined && deps.rooms.allows(k, id) ? id : ownKey(k);
  };
  /** The chat has a room or a window. */
  const inUse = (c: string): boolean => (c.startsWith(NO_CHAT) ? mounts.holder(c.slice(NO_CHAT.length)) !== undefined
    : deps.rooms.inUse(c) || deps.threads.holderOf(c) !== undefined);
  // Sprout runs started here (#921): their thread → the chat that started it.
  const sproutThreads = new Map<string, string>();
  // Each chat's task grant (epic #1111, core delegate-grant.ts): a confirmed delegate card that
  // reported its CLI session lets that chat's follow-ups resume it without a card. Memory only;
  // dropped with the chat or as it goes off the record, revoked by its Dismiss/End.
  const now = deps.now ?? Date.now;
  // `card` = the confirmed card, which clients see in the room's meta (`grantCardId`) while the grant holds.
  interface Granted { grant: DelegateGrant; instruction: string; card?: string }
  const grants = new Map<string, Granted>();
  const idle = new Map<string, ReturnType<typeof setTimeout>>();
  /** The one way a chat's grant changes: its room says so, and again once it sat idle too long. */
  const setGrant = (c: string, g: Granted | undefined): void => {
    if (g) grants.set(c, g);
    else grants.delete(c);
    clearTimeout(idle.get(c));
    idle.delete(c);
    if (g && !g.grant.revoked) {
      idle.set(c, setTimeout(() => { idle.delete(c); deps.rooms.regranted(c); }, Math.max(0, g.grant.lastActivity + GRANT_IDLE_MS - now())).unref());
    }
    deps.rooms.regranted(c);
  };
  // Automatic follow-ups (#1132): each chat's count of the user's own turns (a chain's epoch — any
  // turn since a run started ends its chain), and the runs Bean's outcome turn may follow up, by
  // task id, each taken once by the loopback naming it. Memory only, dropped with the chat.
  const epochs = new Map<string, number>();
  const epoch = (c: string): number => epochs.get(c) ?? 0;
  const settled = new Map<string, SettledRun>();
  const dropSettled = (c: string): void => { for (const [id, r] of settled) if (r.chat === c) settled.delete(id); };
  const takeSettled = (c: string, taskId: unknown): SettledRun | undefined => {
    const r = typeof taskId === "string" ? settled.get(taskId) : undefined;
    if (!r || r.chat !== c) return undefined;
    settled.delete(taskId as string);
    return r.epoch === epoch(c) ? r : undefined;
  };
  // A run on the grant's session settled: its idle clock restarts (not after an automatic follow-up —
  // `renew` false); a refused resume ends the grant. A done or failed run in an unbroken chain is
  // one Bean's outcome turn may follow up — never one whose completion is unconfirmed (#1505).
  const touch = (c: string, sessionId: string, e: Settled, startEpoch: number, renew = true): boolean => {
    const g = grants.get(c);
    if (!g || g.grant.revoked || g.grant.sessionId !== sessionId) return false;
    if (e.type === "failed" && e.resumeRefused) {
      setGrant(c, { ...g, grant: revokeGrant(g.grant) });
      return false;
    }
    const grant = renew ? refreshGrant(g.grant, now()) : g.grant;
    setGrant(c, { ...g, grant });
    if (e.type !== "cancelled" && !(e.type === "failed" && e.completionUnconfirmed) && startEpoch === epoch(c)) {
      settled.set(e.taskId, { chat: c, generation: grant.generation, epoch: startEpoch, ...(e.type === "failed" ? { failure: e.message } : {}) });
    }
    return true;
  };
  const revoke = (c: string): void => {
    const g = grants.get(c);
    if (g) setGrant(c, { ...g, grant: revokeGrant(g.grant) });
  };
  /** What this chat's cards allow or wait for. */
  const dropAllowed = (c: string): void => {
    if (grants.has(c)) setGrant(c, undefined);
    dropSettled(c);
    deps.sends?.release(c);
    deps.routineDrafts?.release(c);
    deps.coordination?.release(c);
  };
  const dropChat = (c: string): void => {
    dropAllowed(c);
    epochs.delete(c);
    for (const [thread, by] of sproutThreads) if (by === c) sproutThreads.delete(thread);
  };
  /** `chatId` only for a real chat: a mount in none has no work to go on. */
  const where = (k: string, c: string): { mountId: string; chatId?: string } => ({ mountId: k, ...(c.startsWith(NO_CHAT) ? {} : { chatId: c }) });
  /** A `continue` proposal: started at once when it matches the grant offered with the turn (and no
   * run or live session holds that session), else back to a normal card with the reason. An automatic
   * follow-up (`follow`, #1132) also re-checks the chain and spends its budget in the same step; a
   * refusal there is a needs-you line, never a card — unless it names another task (a normal card). */
  const continueDelegate = async (k: string, c: string, result: ConverseResult, offered: DelegateGrant, follow?: SettledRun): Promise<void> => {
    const { continue: _c, ...plain } = result.proposedDelegate!;
    const fallback = (why: string): void => { result.proposedDelegate = plain; result.delegateNotice = why; };
    const needsYou = (reason: GrantMismatch): void => { delete result.proposedDelegate; result.delegateNotice = followUpRefusedText(reason); };
    const req = {
      surface: "desktop" as const, scopeKey: c, actorId: DESKTOP_ACTOR, projectPath: plain.projectPath,
      ...(plain.cli ? { cli: plain.cli } : {}), ...(plain.model ? { model: plain.model } : {}),
      ...(plain.skillName ? { skillName: plain.skillName } : {}), generation: offered.generation,
    };
    const held = grants.get(c);
    const m = follow ? matchFollowUp(held?.grant, req, follow.failure, now()) : matchGrant(held?.grant, req, now());
    if (!m.ok) return follow && !OTHER_TASK.has(m.reason) ? needsYou(m.reason) : fallback(GRANT_MISMATCH_TEXT[m.reason]);
    // A user turn landed while Bean answered the outcome: the chain is over.
    if (follow && follow.epoch !== epoch(c)) return needsYou("stale");
    const g = m.grant;
    if (deps.delegateTasks.busy(g.sessionId) || deps.liveTasks.holds(g.sessionId)) return follow ? needsYou("busy") : fallback(GRANT_MISMATCH_TEXT.busy);
    const refused = deps.refuseStart?.();
    if (refused) {
      if (!follow) return fallback(refused);
      delete result.proposedDelegate;
      result.delegateNotice = refused;
      return;
    }
    // A follow-up spends its budget and leaves the idle clock alone; the user's own turn renews it.
    const next = follow ? reserveFollowUp(g, follow.failure) : refreshGrant(g, now());
    setGrant(c, { ...held, grant: next, instruction: plain.instruction });
    const proposal = {
      ...plain, projectPath: g.projectPath, cli: g.cli,
      ...(g.model ? { model: g.model } : {}), ...(g.skillName ? { skillName: g.skillName } : {}),
      ...(follow ? { followUp: next.followUps ?? 1 } : {}),
    };
    const startEpoch = epoch(c);
    const started = deps.delegateTasks.start({
      projectPath: g.projectPath, prompt: plain.composedPrompt, instruction: plain.instruction, cli: g.cli,
      ...(g.model ? { model: g.model } : {}), ...(g.skillName ? { skillName: g.skillName } : {}),
      offRecord: deps.memory.isIncognito(k), ...where(k, c),
    }, { resume: g.sessionId, continued: proposal, browserAllowed: g.browser, onEnd: (e) => touch(c, g.sessionId, e, startEpoch, !follow) });
    const taskId = await (deps.track ? deps.track(started) : started);
    delete result.proposedDelegate;
    result.continuedDelegate = { taskId, proposal };
  };
  /** The live agents and plans of a window's chat stop with the window. Bean's own turn (#1923) and the chat's delegates (#1926)
   * don't: they answer to the chat's room. */
  const stopWork = (id: string): void => {
    deps.memory.release(id);
    // Before the thread pin goes: a linked chat's sessions are detached, not stopped (#1582).
    deps.liveTasks.stopMount(id);
    deps.threads.release(id);
    deps.delegateTasks.cancelMount(id);
    deps.plans?.release(id);
    deps.deskLink?.release(id);
    dropStaged(id);
  };
  const letGo = (id: string): void => {
    deps.rooms.release(id);
    deps.onRelease?.(id);
  };
  /** A window left a chat that goes on without it: its waiting cards and its task grant stay while its room is open. */
  const leaveView = (id: string, c: string): void => {
    stopWork(id);
    letGo(id);
    if (!inUse(c)) dropChat(c);
  };
  /** The last window left an off-the-record chat: nothing of it stays (its room goes with its last viewer). */
  const endPrivate = (id: string, c: string): void => {
    beanTurns.get(id)?.ctl.abort();
    stopWork(id);
    letGo(id);
    dropChat(c);
  };
  const release = (client: ClientId, mountId: unknown): void => {
    if (typeof mountId !== "string" || mounts.holder(mountId) !== client) return;
    // Before the mount goes: whose chat it is, is told by its shell.
    const c = chatOf(mountId);
    const leave = deps.rooms.endsWith(mountId) ? endPrivate : leaveView;
    mounts.release(client, mountId);
    leave(mountId, c);
    if (c !== ownKey(mountId)) dropChat(ownKey(mountId)); // what it held before it was in a chat
  };
  // The user acted in this chat themselves: a running plan pauses (#1455).
  const steer = (k: string | undefined): void => { if (k !== undefined) deps.plans?.steer(k); };
  const liveOwner = (client: ClientId, mountId: unknown): LiveOwner | undefined => {
    const k = tryKey(client, mountId);
    return k === undefined ? undefined : { clientId: client, mountId: k };
  };
  const resumeLive = (client: ClientId, mountId: unknown, sessionId: unknown, delta?: unknown): ReturnType<typeof deps.liveTasks.resume> => {
    const o = liveOwner(client, mountId);
    const refused = deps.refuseStart?.();
    if (refused) return { error: refused };
    // Never two writers on one session: a delegate (a continuation, even still starting) holds it.
    if (typeof sessionId === "string" && deps.delegateTasks.busy(sessionId)) return { error: DELEGATE_HOLDS };
    steer(o?.mountId);
    if (!o) return { error: NOT_LIVE };
    const run = (d: unknown): ReturnType<typeof deps.liveTasks.resume> => deps.liveTasks.resume(o, sessionId, d);
    return deps.rooms.liveResume(o.mountId, sessionId, delta, run);
  };
  // Agent-mode images: a paste or browser drag has no file on disk, so it's written to a private
  // temp dir (one per run, a subdir per chat — mount ids are UUIDs) and the agent reads it by path.
  // stageImages checks mime + size. A chat's subdir goes with its release; the whole dir at quit.
  let stageDir: Promise<string> | undefined;
  let stageRoot: string | undefined;
  const dropStaged = (k: string): void => {
    if (stageRoot) void rm(join(stageRoot, k), { recursive: true, force: true }).catch(() => {});
  };

  const synced = (): NonNullable<ChatSessionsDeps["synced"]> => {
    if (!deps.synced) throw new Error("Synced chats aren't available.");
    return deps.synced;
  };
  /** `own` = a turn the core runs itself (#1921): its Stop, and the chat's linked note. */
  const beanTurn = async (client: ClientId, k: string, req: ChatRequest, own?: { ctl: AbortController; noteSlug: string | null }): Promise<ConverseResult> => {
    // Registered before any await, so a Stop that lands while the loaders run still aborts.
    const turn = { turnId: req?.turnId, ctl: own?.ctl ?? new AbortController() };
    const c = chatOf(k);
    beanTurns.set(k, turn);
    const end = deps.onChatTurn?.(k);
    // The chat's live grant, offered to the model as a session it may continue: on the user's own
    // turns (which also end any chain of automatic follow-ups), or on the outcome turn of a run this
    // chat saw settle, once, while the follow-up budget holds (#1132). The renderer's `source` alone
    // authorizes nothing.
    const g = grants.get(c);
    const userTurn = CAN_CONTINUE.has(req?.source ?? "typed");
    if (userTurn) { epochs.set(c, epoch(c) + 1); dropSettled(c); steer(k); }
    const follow = req?.source === "loopback" ? takeSettled(c, req.settledTask) : undefined;
    let offered: typeof g;
    let turnNote: string | undefined;
    if (userTurn) {
      offered = g && matchGrant(g.grant, { surface: "desktop", scopeKey: c, actorId: DESKTOP_ACTOR }, now()).ok ? g : undefined;
    } else if (follow) {
      const m = matchFollowUp(g?.grant, { surface: "desktop", scopeKey: c, actorId: DESKTOP_ACTOR, generation: follow.generation }, follow.failure, now());
      if (m.ok) { offered = g; turnNote = followUpNote((m.grant.followUps ?? 0) + 1); } else turnNote = followUpRefusedNote(m.reason);
    }
    try {
      const linkedNote = own?.noteSlug ? await deps.linkedNote?.(own.noteSlug) : undefined;
      const result = await deps.chat(linkedNote ? { ...req, linkedNote } : req, client, k, turn.ctl.signal, offered
        ? { cli: offered.grant.cli, projectPath: offered.grant.projectPath, lastInstruction: offered.instruction } : undefined, turnNote);
      if (result.proposedDelegate?.continue) {
        // The chat may have gone off the record on another shell meanwhile: its grant is not this window's any more.
        if (offered && !result.stopped && !turn.ctl.signal.aborted && chatOf(k) === c) await continueDelegate(k, c, result, offered.grant, follow);
        else { const { continue: _c, ...plain } = result.proposedDelegate; result.proposedDelegate = plain; }
      }
      end?.(result.error);
      return result;
    } catch (err) {
      end?.(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      if (beanTurns.get(k) === turn) beanTurns.delete(k);
    }
  };
  const startDelegate = (k: string, req: DelegateStartRequest): Promise<string> => {
    const instruction = typeof req?.instruction === "string" ? req.instruction : "";
    const c = chatOf(k);
    const startEpoch = epoch(c);
    // A confirmed card grants its task once the run reports its CLI session (replacing any older grant).
    let session: string | undefined;
    const started = deps.delegateTasks.start({ ...req, offRecord: deps.memory.isIncognito(k), ...where(k, c) }, {
      onSession: (s) => {
        if (!inUse(c)) return; // the chat is gone
        session = s.sessionId;
        const grant = createGrant({
          surface: "desktop", scopeKey: c, actorId: DESKTOP_ACTOR, projectPath: s.projectPath, cli: s.cli,
          ...(s.model ? { model: s.model } : {}), ...(req.skillName ? { skillName: req.skillName } : {}),
          browser: s.browser, sessionId: s.sessionId,
        }, now(), grants.get(c)?.grant);
        setGrant(c, { grant, instruction, ...(req.cardId !== undefined ? { card: req.cardId } : {}) });
      },
      onEnd: (e) => session !== undefined && touch(c, session, e, startEpoch),
    });
    return deps.track ? deps.track(started) : started;
  };
  /** A chat's own 🕶. On: a plan here stops at its next step and its note isn't written (#1455), its agents' run log
   * entries lose what was asked (#1840), and its chat is never saved again. */
  const setPrivate = (k: string, on: boolean): void => {
    deps.memory.setIncognito(k, on);
    if (!on || !deps.threads.latch(k)) return;
    steer(k);
    deps.delegateTasks.forgetMount?.(k);
    deps.liveTasks.forgetMount?.(k);
  };
  const cardOf = (thread: string, cardId: unknown): RoomRef => ({ chatId: thread, ...(typeof cardId === "string" ? { cardId } : {}) });
  return {
    key,
    tryKey,
    /** Where a mount-tagged push goes: the client holding the mount, or the one that last held it. */
    clientOf: mounts.clientOf,
    isIncognito: (k: string): boolean => deps.memory.isIncognito(k),
    /** Whether this chat (mount key) is Home on the main conversation's log (#997). */
    isMain: (k: string): boolean => deps.threads.isMain(k),
    /** The chat threads a chat (mount key) dispatches sprouts from: its pinned thread and any it
     * started a sprout under (#924, background_work). */
    threadsOf: (k: string): string[] => {
      const out = new Set<string>();
      const pinned = deps.threads.pinnedOf(k);
      const c = chatOf(k);
      if (pinned === c) out.add(pinned);
      for (const [thread, by] of sproutThreads) if (by === c) out.add(thread);
      return [...out];
    },
    attach: (client: ClientId, mountId: unknown): void => {
      if (!deps.isChatClient(client)) return;
      if (mounts.attach(client, mountId)) deps.memory.open(mountId as string);
      else console.error("chat attach refused");
    },
    /** The chat a mount works in or views; for a mount in none, a key that is no chat's id. */
    chatOf,
    /** The chat went off the record: what its cards allowed or waited for goes. */
    dropAllowed,
    /** A chat's room closed. A window may still work in it (a reload), unless the chat is `gone`: then its delegates stop too. */
    chatClosed: (c: string, gone: boolean): void => {
      if (gone) deps.delegateTasks.cancelChat(c);
      if (gone || !inUse(c)) dropChat(c);
    },
    release,
    /** A chat window is gone: release every chat it still had attached. */
    releaseClient: (client: ClientId): void => { for (const id of mounts.ofClient(client)) release(client, id); },
    /** The chat window's page reloaded. A core-owned chat only loses its view: its turn, runs, sessions and waiting cards
     * stay with the mount, which the new page asks for again (room-view.ts). Any other chat is released. */
    reloadClient: (client: ClientId): void => {
      for (const id of mounts.ofClient(client)) {
        if (deps.rooms.leaveView(id)) deps.onReload?.(id);
        else release(client, id);
      }
    },
    /** The client a chat is attached to now (never a released one). */
    holder: mounts.holder,
    ofClient: mounts.ofClient,
    /** The shell holding this chat dropped: its plan pauses. Bean's turn goes on, its reply is in the chat's room (#1923). */
    disconnected: (mountId: string): void => { deps.plans?.disconnected(mountId); },
    /** Bean's own turn is running in this chat. */
    hasBeanTurn: (mountId: string): boolean => beanTurns.has(mountId),
    /** A plan in this chat is deliberating, running a command or writing its note. */
    hasPlanWork: (mountId: string): boolean => deps.plans?.isWorking(mountId) ?? false,
    /** A lost shell's grace ran out: each chat is released (live sessions stopped, delegates only in an off-the-record chat). */
    expireClient: (client: ClientId): void => {
      for (const id of mounts.ofClient(client)) release(client, id);
    },
    chat: async (client: ClientId, mountId: unknown, req: ChatRequest): Promise<ConverseResult> => {
      const k = key(client, mountId);
      const refused = deps.refuseStart?.();
      if (refused) throw new Error(refused);
      return deps.rooms.chat(k, req, (r) => beanTurn(client, k, r));
    },
    /** A turn `roomSend` admitted (#1921), or a run's outcome (#1922); `k` = a `roomScope` when no window has the chat. */
    runTurn: async (k: string, req: ChatRequest, ctl: AbortController, noteSlug: string | null): Promise<ConverseResult> => {
      const viewerless = scopedChat(k) !== undefined;
      const client = viewerless ? HOST_CLIENT : mounts.holder(k);
      if (client === undefined) throw new Error("unknown chat session");
      if (!viewerless) return beanTurn(client, k, req, { ctl, noteSlug });
      deps.memory.open(k); // an unknown chat counts as off the record; one of those always has its window
      try { return await beanTurn(client, k, req, { ctl, noteSlug }); } finally { deps.memory.release(k); }
    },
    /** A chat (mount) of `client` in chat `chatId`. */
    mountIn: (client: ClientId, chatId: string): string | undefined => {
      if (!deps.isChatClient(client)) throw new Error("Chats run in the chat window.");
      return mounts.ofClient(client).find((k) => deps.rooms.chatOf(k) === chatId);
    },
    /** Only the running turn it names: a late Stop must not abort the next turn. */
    stop: (client: ClientId, mountId: unknown, turnId: unknown): void => {
      const k = tryKey(client, mountId);
      const turn = k === undefined ? undefined : beanTurns.get(k);
      if (turn && typeof turnId === "string" && turn.turnId === turnId) turn.ctl.abort();
    },
    /** `offRecord` = the chat is off the record and has no room yet to say so. */
    stageImage: async (client: ClientId, mountId: unknown, data: unknown, mime: unknown, offRecord?: unknown): Promise<string | undefined> => {
      const k = key(client, mountId);
      if (typeof data !== "string" || typeof mime !== "string") throw new Error("malformed image");
      // Nothing of an off-the-record chat goes to disk; an agent reads its images from there (#1889).
      const isPrivate = (): boolean => offRecord === true || deps.memory.isIncognito(k);
      if (isPrivate()) throw new Error(PRIVATE_IMAGE_REFUSED);
      stageDir ??= mkdtemp(join(tmpdir(), "bean-images-")).then((d) => (stageRoot = d), (err: unknown) => { stageDir = undefined; throw err; });
      const dir = join(await stageDir, k);
      const staged = stageImages([{ data, mimeType: mime }], dir).then(([path]) => path);
      await staged.catch(() => {});
      // Released while it was written: the release's cleanup may have run first (or raced the write) —
      // drop the late file, and say why rather than the write's own error.
      if (mounts.holder(k) !== client) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        throw new Error("unknown chat session");
      }
      if (isPrivate()) { // switched on while it was written
        const file = await staged.catch(() => undefined);
        if (file) await rm(file, { force: true }).catch(() => {});
        throw new Error(PRIVATE_IMAGE_REFUSED);
      }
      return staged;
    },
    /** The shell quits: every staged image goes (synchronous, like the host's other quit teardowns). */
    dropAllStaged: (): void => {
      if (stageRoot) rmSync(stageRoot, { recursive: true, force: true });
    },
    /** A send card's Send (#688): only the chat whose turn built it. */
    sendToDestination: (client: ClientId, mountId: unknown, proposalId: unknown, optionId: unknown) => {
      const k = key(client, mountId);
      if (!deps.sends) throw new Error("Sends aren't available.");
      const { sends } = deps;
      const run = () => {
        const c = chatOf(k);
        return sends.send(proposalId, optionId, c, () => inUse(c));
      };
      return deps.rooms.send(k, proposalId, run);
    },
    /** A sprout draft card's Save (#982): only the chat whose turn built it. */
    routineDraftSave: (client: ClientId, mountId: unknown, id: unknown) => {
      const k = key(client, mountId);
      if (!deps.routineDrafts) throw new Error("Sprout drafts aren't available.");
      const { routineDrafts } = deps;
      const run = () => {
        const c = chatOf(k);
        return routineDrafts.save(id, c, () => inUse(c));
      };
      return deps.rooms.routineDraft(k, id, run);
    },
    /** A signal / group-pause card's confirm (its id) or cancel (`{ cancel: id }`): only the chat whose turn built it. */
    coordinationAnswer: async (client: ClientId, mountId: unknown, kind: CoordinationCard["kind"], answer: unknown): Promise<CoordinationAnswer> => {
      const k = key(client, mountId);
      const { coordination } = deps;
      if (!coordination) throw new Error("Signals can't be changed from chats here.");
      const run = async (): Promise<CoordinationAnswer> => {
        if (typeof answer === "string") return coordination.confirm(answer, kind, chatOf(k));
        const id = (answer as { cancel?: unknown } | null)?.cancel;
        if (typeof id !== "string") throw new Error("malformed card answer");
        coordination.cancel(id, kind, chatOf(k)); // one that's gone already is as good as cancelled
        return { done: true };
      };
      return deps.rooms.coordination(k, answer, run);
    },
    /** The chat window's history sidebar (list, search, star, rename, group, delete): no mount, chat window only. */
    history: (client: ClientId): ChatSessionsDeps["threads"] => {
      if (!deps.isChatClient(client)) throw new Error("Chat history is for the chat window.");
      return deps.threads;
    },
    setPrivate,
    /** 🕶 for the chat `mountId` has open. Returns why not. */
    incognito: (client: ClientId, mountId: unknown, on: unknown): string | undefined => {
      const k = tryKey(client, mountId);
      if (k === undefined) return undefined;
      return deps.rooms.setIncognito(k, on === true, (m) => deps.deskLink?.linking(m) === true);
    },
    /** A reaction on one of this chat's messages (#1286): Home vs task chat and its 🕶 decided here, per mount.
     * Read live; a chat released mid-save counts as off the record, since release drops its 🕶 state. */
    react: (client: ClientId, mountId: unknown, req: unknown) => {
      const k = key(client, mountId);
      if (!deps.react) throw new Error("Reactions aren't available here.");
      return deps.react({ main: deps.threads.isMain(k), offRecord: () => mounts.holder(k) === undefined || deps.memory.isIncognito(k) }, req);
    },
    /** The Home context for a task chat spun off `anchor` (#1328): refused for any chat but Home. Its
     * recent turns are snapshotted before the model call, so a turn landing meanwhile can't join it. */
    gatherContext: async (client: ClientId, mountId: unknown, anchor: unknown): Promise<TaskContext> => {
      const k = key(client, mountId);
      if (!deps.gatherContext) throw new Error("Starting a task from Home isn't available here.");
      const a = anchor as Partial<TaskAnchor> | null;
      if (!a || typeof a !== "object" || typeof a.from !== "string" || typeof a.text !== "string"
        || (a.excerpt !== undefined && typeof a.excerpt !== "string")) throw new Error("malformed task anchor");
      const turns = deps.threads.homeTurns(k);
      return await deps.gatherContext(turns, { from: a.from, text: a.text, ...(a.excerpt !== undefined ? { excerpt: a.excerpt } : {}) });
    },
    /** Unlink this chat from its Discord thread (#1580), for its binding generation only. */
    unbind: (client: ClientId, mountId: unknown, generation: unknown) => {
      const k = key(client, mountId);
      const was = deps.threads.bindingOf(k);
      const desktopId = deps.threads.pinnedOf(k);
      const r = deps.threads.unbind(k, generation);
      if (!("failed" in r) && was && desktopId && was.generation === generation && was.delivery.state !== "owner-changed") {
        deps.onUnlinked?.(k, { desktopId, generation: was.generation, conversationId: was.conversationId });
      }
      if (!("failed" in r)) deps.rooms.unlinked(k, r);
      deps.liveTasks.sweepBound?.(); // a detached session of the link no window took back stops (#1582)
      return r;
    },
    /** Reconnect here (#1581): bind this chat to the thread an older plain Continue moved it to. */
    reconnect: (client: ClientId, mountId: unknown, conversationId: unknown) => {
      const k = key(client, mountId);
      const r = deps.threads.reconnect(k, conversationId);
      if (!("failed" in r)) deps.rooms.linked(k, r);
      return r;
    },
    /** Open here (#1588): an owner's Discord live thread as a desk chat on this fresh mount. */
    adopt: (client: ClientId, mountId: unknown, conversationId: unknown) => {
      const t = deps.threads.adopt(key(client, mountId), conversationId);
      if (!("missing" in t) && t.adopted?.session) deps.rooms.adopted(t.id, t.adopted.session, t.title);
      return t;
    },
    threadGet: (client: ClientId, mountId: unknown, id: unknown) => deps.threads.get(key(client, mountId), id),
    /** A sprout card's Run (#921): answers at admission with the run's job id (or why it didn't
     * start). Its end reaches the chat holding `thread` as a `sprout` push (`deliverSprout`). */
    sproutRun: async (client: ClientId, mountId: unknown, name: unknown, thread: unknown, force?: unknown, cardId?: unknown): Promise<{ jobId?: string; reason?: string; blocked?: GuardRefusal }> => {
      const k = key(client, mountId);
      if (typeof name !== "string" || !name) throw new Error("sprout name must be a string");
      if (typeof thread !== "string" || !THREAD_ID.test(thread)) throw new Error("chat thread id must be a UUID");
      const pinned = deps.threads.pinnedOf(k);
      const holder = deps.threads.holderOf(thread);
      const by = sproutThreads.get(thread);
      if ((pinned !== undefined && pinned !== thread) || (holder !== undefined && holder !== k) || (by !== undefined && by !== chatOf(k))) throw new Error("this chat saves a different chat thread");
      const refused = deps.refuseStart?.();
      if (refused) return { reason: refused };
      if (!deps.sproutRun) return { reason: "Sprouts don't run from chats on this Bean." };
      const { sproutRun } = deps;
      const run = async (): Promise<{ jobId?: string; reason?: string; blocked?: GuardRefusal }> => {
        sproutThreads.set(thread, chatOf(k));
        const t = await sproutRun(name, { channel: thread, keepBrief: !deps.memory.isIncognito(k) }, ...(force === true ? [true] : []));
        if (t.status === "refused") return { reason: t.reason, ...(t.blocked ? { blocked: t.blocked } : {}) };
        if (t.status !== "started" || !t.jobId) return { reason: SPROUT_UNRECORDED };
        const started: SproutStarted = { mountId: k, jobId: t.jobId, name };
        deps.push(k, "sprout", started);
        return { jobId: t.jobId };
      };
      return deps.rooms.sproutRun(k, cardOf(thread, cardId), run);
    },
    /** A todo card's Run now / Queue (#923). Its result reaches the chat holding `thread` as a
     * `sprout` push, like a sprout card's. */
    todoDispatch: async (client: ClientId, mountId: unknown, routine: unknown, text: unknown, mode: unknown, thread: unknown, force?: unknown, cardId?: unknown): Promise<TodoDispatchAnswer | { reason: string }> => {
      const k = key(client, mountId);
      if (typeof routine !== "string" || !routine || typeof text !== "string" || !text.trim()) throw new Error("todo needs a sprout and a task");
      if (mode !== "run" && mode !== "queue") throw new Error("mode must be run or queue");
      if (typeof thread !== "string" || !THREAD_ID.test(thread)) throw new Error("chat thread id must be a UUID");
      const pinned = deps.threads.pinnedOf(k);
      const holder = deps.threads.holderOf(thread);
      const by = sproutThreads.get(thread);
      if ((pinned !== undefined && pinned !== thread) || (holder !== undefined && holder !== k) || (by !== undefined && by !== chatOf(k))) throw new Error("this chat saves a different chat thread");
      const refused = mode === "run" ? deps.refuseStart?.() : undefined;
      if (refused) return { reason: refused };
      if (!deps.todoDispatch) return { reason: "Sprouts don't take tasks from chats on this Bean." };
      const { todoDispatch } = deps;
      const run = (): ReturnType<typeof todoDispatch> => {
        sproutThreads.set(thread, chatOf(k));
        return todoDispatch({ routine, text }, mode, { channel: thread, keepBrief: !deps.memory.isIncognito(k) }, ...(force === true || typeof force === "string" ? [force] as const : [] as const));
      };
      return deps.rooms.todo(k, cardOf(thread, cardId), mode, run);
    },
    /** A desktop dispatch's hand-off: pushed to the chat that holds its thread. False = no open chat
     * has it yet (it's delivered when that thread is restored); a thread that no chat holds and
     * history doesn't have (off the record, deleted) can never take it, so it's dropped (true). */
    deliverSprout: (d: Dispatch): boolean => {
      const thread = d.conversation;
      if (thread === undefined || d.status === undefined) return true;
      deps.rooms.sproutEnded(thread, { jobId: d.id, status: d.status, text: dispatchContext(d), ...deps.sproutWork?.(d) });
      if (deps.rooms.owes(thread, d.id)) return false; // Bean hasn't been told yet
      // Only a page that shows the chat now can send its loopback; one that opens it later asks for what is owed (host.ts).
      const k = deps.rooms.viewing(thread);
      if (k === undefined) return !deps.rooms.has(thread) && !deps.threads.exists(thread);
      const event: SproutEvent = { mountId: k, jobId: d.id, status: d.status, text: dispatchContext(d), ...deps.sproutWork?.(d) };
      deps.push(k, "sprout", event);
      return true;
    },
    delegateStart: (client: ClientId, mountId: unknown, req: DelegateStartRequest): Promise<string> => {
      const k = key(client, mountId);
      const refused = deps.refuseStart?.();
      if (refused) return Promise.reject(new Error(refused));
      steer(k);
      return deps.rooms.delegate(k, req, () => startDelegate(k, req));
    },
    /** A delegate card `roomCard` claimed (#1925). */
    runDelegate: (k: string, req: DelegateStartRequest): Promise<string> => {
      steer(k);
      return startDelegate(k, req);
    },
    /** The card whose task grant chat `c` has, while it holds. */
    grantCardOf: (c: string): string | undefined => {
      const g = grants.get(c);
      return g && !g.grant.revoked && !isGrantExpired(g.grant, now()) ? g.card : undefined;
    },
    /** Dismiss on a delegate card, or End of the chat's agent session: its task grant ends. */
    revokeGrant: (client: ClientId, mountId: unknown): void => {
      const k = tryKey(client, mountId);
      if (k !== undefined) revoke(chatOf(k));
    },
    /** The same by the chat's own id, for a caller that checked who asks (room-intents.ts). */
    revokeChatGrant: revoke,
    // Sessions belong to one chat (client + attached mount); every payload is validated in live-tasks.
    liveStart: (client: ClientId, mountId: unknown, req: unknown) => {
      const o = liveOwner(client, mountId);
      const refused = deps.refuseStart?.();
      if (refused) return { error: refused };
      if (!o) return { error: NOT_LIVE };
      steer(o.mountId);
      const run = (r: unknown): ReturnType<typeof deps.liveTasks.start> => {
        const started = deps.liveTasks.start(o, r);
        return deps.track ? deps.track(started) : started;
      };
      return deps.rooms.liveStart(o.mountId, req, run);
    },
    liveSend: (client: ClientId, mountId: unknown, sessionId: unknown, text: unknown, delta?: unknown, ref?: LiveRef) => {
      const o = liveOwner(client, mountId);
      steer(o?.mountId);
      if (!o) return { error: NOT_LIVE };
      const run = (d: unknown): ReturnType<typeof deps.liveTasks.send> => deps.liveTasks.send(o, sessionId, text, d);
      return deps.rooms.liveSend(o.mountId, sessionId, text, delta, ref, run);
    },
    /** `end` = the user pressed End, maybe before the session had an id: the chat's delegate task is over too. Without it a window
     * only cleans up a session it has no use for, and a grant made since stays. */
    liveStop: (client: ClientId, mountId: unknown, sessionId: unknown, end?: unknown): void => {
      const o = liveOwner(client, mountId);
      steer(o?.mountId);
      if (!o) return;
      if (end === true) revoke(chatOf(o.mountId));
      deps.liveTasks.stop(o, sessionId);
    },
    liveInterrupt: (client: ClientId, mountId: unknown, sessionId: unknown, turns: unknown) => {
      const o = liveOwner(client, mountId);
      steer(o?.mountId);
      return o ? deps.liveTasks.interrupt(o, sessionId, turns) : false;
    },
    /** A linked chat's mount takes back its detached sessions (#1582) and learns every open one it holds. */
    liveBoundAttach: (client: ClientId, mountId: unknown): LiveBoundSnapshot => {
      const o = liveOwner(client, mountId);
      return o && deps.liveTasks.attachBound ? deps.liveTasks.attachBound(o) : { sessions: [] };
    },
    /** Steer from Discord (#1583): which of a linked chat's open sessions Discord steers. */
    liveBoundSelect: (client: ClientId, mountId: unknown, sessionId: unknown, generation: unknown): { threadAgent: ThreadAgent } | { error: string } => {
      const o = liveOwner(client, mountId);
      if (!o || !deps.liveTasks.selectBound) return { error: NOT_LIVE };
      return deps.liveTasks.selectBound(o, sessionId, generation);
    },
    liveResume: (client: ClientId, mountId: unknown, sessionId: unknown, delta?: unknown) => {
      // The Discord bot holds that session in this chat's adopted thread (#1589): it moves here first, then the
      // resume runs (every check again) on the desktop row the bot wrote.
      const o0 = liveOwner(client, mountId);
      const moving = o0 && typeof sessionId === "string" ? deps.botHeld?.handOver(o0.mountId, sessionId) : undefined;
      if (moving) return moving.then((r) => (r ? { error: HAND_OVER_REFUSED[r] } : resumeLive(client, mountId, sessionId, delta)));
      return resumeLive(client, mountId, sessionId, delta);
    },
    /** #1589: a desk message (or `stop`) to the session the Discord bot holds in this chat's adopted thread. */
    liveBotSteer: async (client: ClientId, mountId: unknown, text: unknown): Promise<{ ok: true } | { error: string }> => {
      const o = liveOwner(client, mountId);
      if (!o || !deps.botHeld) return { error: NOT_LIVE };
      steer(o.mountId);
      return deps.botHeld.steer(o.mountId, text);
    },
    /** Continue in Discord (#697, #1330): one chat (client + attached mount), never Home; the chat's
     * incognito latch is read here, not sent — same guards for a local window and a remote shell. */
    deskContinue: async (client: ClientId, mountId: unknown, req: unknown): Promise<DeskContinueReply> => {
      const k = key(client, mountId);
      if (!deps.deskContinue) return { failed: "Continue in Discord isn't available." };
      if (deps.threads.pinnedOf(k) === HOME_THREAD_ID) return { failed: HOME_CONTINUE_REFUSED };
      // No plan may start in this chat while it moves (#1455); the handler ends a paused one first.
      const thaw = deps.plans?.freeze(k);
      try {
        return await deps.deskContinue({ clientId: client, mountId: k }, deps.memory.isIncognito(k), req);
      } finally {
        thaw?.();
      }
    },
    /** Continue in Discord from a plain chat (#1579): links this chat to a thread; it stays here and writable.
     * Never Home; the incognito latch is read here, not sent. */
    deskContinueLink: async (client: ClientId, mountId: unknown, req: unknown): Promise<DeskLinkReply> => {
      const k = key(client, mountId);
      if (!deps.deskLink) return { failed: "Continue in Discord isn't available." };
      if (deps.threads.pinnedOf(k) === HOME_THREAD_ID) return { failed: HOME_CONTINUE_REFUSED };
      // A room that was off the record once has no saved row to link.
      const r = await deps.deskLink.link(k, deps.memory.isIncognito(k) || deps.threads.offRecord(k), req);
      if ("linked" in r) deps.plans?.linked(k);
      if (!("failed" in r)) deps.rooms.linked(k, r, (req as { title?: string }).title);
      return r;
    },
    /** Retry link / Check again (#1579): never a second thread. */
    deskContinueRelink: async (client: ClientId, mountId: unknown): Promise<DeskLinkReply> => {
      const k = key(client, mountId);
      if (!deps.deskLink) return { failed: "Continue in Discord isn't available." };
      const r = await deps.deskLink.relink(k, deps.memory.isIncognito(k));
      if ("linked" in r) deps.plans?.linked(k);
      deps.rooms.linked(k, r);
      return r;
    },
    /** A confirmed PlanCard (#1455): the host validates the plan again and holds its grant; never Home. */
    planStart: (client: ClientId, mountId: unknown, plan: unknown, cardId?: string): Promise<{ planId: string } | { error: string }> => {
      const k = key(client, mountId);
      if (!deps.plans) return Promise.resolve({ error: "Plans don't run on this Bean." });
      const refused = deps.refuseStart?.();
      if (refused) return Promise.resolve({ error: refused });
      const { plans } = deps;
      return deps.rooms.planStart(k, () => plans.start(k, plan), { plan, ...(cardId !== undefined ? { cardId } : {}) });
    },
    /** Pause / Resume / Retry / Skip / Stop / Approve / Undo note / Continue an expired one on this chat's plan. */
    planControl: (client: ClientId, mountId: unknown, planId: unknown, action: unknown, generation: unknown, stepId: unknown): Promise<PlanAnswer> => {
      // A chat released here (its shell's grace ran out) took its plan with it: the card is over (#1456).
      const k = tryKey(client, mountId);
      if (k === undefined) return Promise.resolve({ error: PLAN_CHAT_CLOSED, gone: true });
      if (!deps.plans) return Promise.resolve({ error: "Plans don't run on this Bean." });
      const refused = action === "resume" || action === "retry" || action === "skip" || action === "approve" || action === "oneMore" || action === "continueExpired" ? deps.refuseStart?.() : undefined;
      if (refused) return Promise.resolve({ error: refused });
      const { plans } = deps;
      const run = (): Promise<PlanAnswer> => plans.control(k, planId, action, generation, stepId);
      return deps.rooms.planControl(k, planId, run);
    },
    /** Give the step whose agent failed to another agent (#1849). */
    planReassign: (client: ClientId, mountId: unknown, planId: unknown, stepId: unknown, cli: unknown, generation: unknown): Promise<PlanAnswer> => {
      const k = tryKey(client, mountId);
      if (k === undefined) return Promise.resolve({ error: PLAN_CHAT_CLOSED, gone: true });
      if (!deps.plans) return Promise.resolve({ error: "Plans don't run on this Bean." });
      const refused = deps.refuseStart?.();
      if (refused) return Promise.resolve({ error: refused });
      const { plans } = deps;
      const run = (): Promise<PlanAnswer> => plans.reassign(k, planId, stepId, cli, generation);
      return deps.rooms.planControl(k, planId, run);
    },
    /** Save a finished plan as a Sprout (mount-checked; remote since #1539). */
    planGraduate: (client: ClientId, mountId: unknown, grantId: unknown, name: unknown): Promise<PlanAnswer> => {
      const k = key(client, mountId);
      if (!deps.plans) return Promise.resolve({ error: "Plans don't run on this Bean." });
      const { plans } = deps;
      return deps.rooms.planGraduate(k, grantId, name, () => plans.graduate(k, grantId, name));
    },
    /** Synced chats (#1331): the list is the chat window's (no mount); a transcript, a desk turn and
     * Continue live are one attached chat's. The handlers scope every id to the current owner's catalog. */
    syncedList: (client: ClientId) => {
      if (!deps.isChatClient(client)) throw new Error("Chat history is for the chat window.");
      return synced().list();
    },
    syncedGet: (client: ClientId, mountId: unknown, surface: unknown, conversationId: unknown) => {
      key(client, mountId);
      return synced().get(surface, conversationId);
    },
    syncedSend: (client: ClientId, mountId: unknown, surface: unknown, conversationId: unknown, text: unknown) => {
      key(client, mountId);
      return synced().send(surface, conversationId, text);
    },
    syncedResume: (client: ClientId, mountId: unknown, surface: unknown, conversationId: unknown) => {
      key(client, mountId);
      return synced().resume(surface, conversationId);
    },
    /** Read-only file preview for a clicked `file://` or path link in a chat mount. */
    previewFile: (client: ClientId, mountId: unknown, raw: unknown): Promise<ChatFilePreview> => {
      const k = key(client, mountId);
      return readChatFilePreview(raw, deps.liveTasks.projectOf?.(k), homedir(), { secretPaths: deps.secretPaths });
    },
  };
}

export type ChatSessions = ReturnType<typeof createChatSessions>;
