import {
  createGrant, HOME_THREAD_ID, dispatchContext, followUpNote, followUpRefusedNote, followUpRefusedText, GRANT_MISMATCH_TEXT, matchFollowUp,
  matchGrant, memoryLoopback, refreshGrant, reserveFollowUp, revokeGrant, stageImages,
  type ChatRequest, type ChatTurn, type ConverseResult, type CoordinationAnswer, type CoordinationCard, type CoordinationCards, type GuardRefusal, type DelegateGrant, type Dispatch, type GrantMismatch, type RunHold, type SproutOrigin, type TaskAnchor, type TaskContext, type TriggerResult,
} from "@bean/core";
import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isOutputLine, REPLAY_LIMIT } from "./attachments.js";
import { buildChatMounts, THREAD_ID, type ChatResume, type ChatThreadSaveRequest, type MissedPush, type ReplyPush, type buildChatHandler, type buildChatThreadHandlers, type SproutEvent, type SproutOutcome, type SproutStarted, type SproutWork } from "./chat.js";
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
import { EPISODE_IDLE_MS, toTranscript, type buildMemoryHandlers, type CloseTurn } from "./memory.js";
import type { ClientId, HostPush, MountPushKind } from "./shell-ops.js";

export interface ChatSessionsDeps {
  /** Whether a client is the chat window — the only client whose chats (mounts) may attach. */
  isChatClient: (clientId: ClientId) => boolean;
  chat: ReturnType<typeof buildChatHandler>;
  memory: ReturnType<typeof buildMemoryHandlers>;
  threads: ReturnType<typeof buildChatThreadHandlers>;
  delegateTasks: {
    start: (req: DelegateStartRequest, opts?: DelegateStartOpts) => Promise<string>;
    cancelMount: (mountId: string) => void;
    busy: (sessionId: string) => boolean;
    forgetMount?: (mountId: string) => void;
  };
  liveTasks: Pick<ReturnType<typeof createLiveTasks>, "start" | "send" | "stop" | "interrupt" | "resume" | "stopMount" | "holds"> & Partial<Pick<ReturnType<typeof createLiveTasks>, "attachBound" | "sweepBound" | "selectBound" | "forgetMount" | "move">> & {
    projectOf?: (mountId: string) => string | undefined;
  };
  /** Config/secret file paths that `previewFile` must never read. */
  secretPaths?: readonly string[];
  push: HostPush;
  /** Called as a chat (mount) turn starts; the returned fn is called when it ends (with the failure, if any). */
  onChatTurn?: (mountId: string) => (error?: string) => void;
  /** Shell-owned per-chat state (the desktop's terminals) to drop with the chat. */
  onRelease?: (mountId: string) => void;
  /** Why a new chat turn, delegate or live session can't start now (a core update, #837), or undefined. */
  refuseStart?: () => string | undefined;
  /** #1589: an adopted thread's session the Discord bot holds — desk steering and the hand-over before a resume. */
  botHeld?: Pick<ReturnType<typeof createBotHeld>, "handOver" | "steer">;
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
  /** A restored thread's sprout dispatches, the closed ones marked delivered (#921). */
  sproutOutcomes?: (thread: string) => SproutOutcome[];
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
  sends?: Pick<ReturnType<typeof buildSendHandlers>, "send" | "move" | "release">;
  routineDrafts?: Pick<ReturnType<typeof buildRoutineDraftHandlers>, "save" | "move" | "release">;
  /** The signal and group-pause cards (#1673), owned the same way. Absent = refused. */
  coordination?: Pick<CoordinationCards, "confirm" | "cancel" | "move" | "release">;
  /** Opening a chat another client holds. Absent = refused, as `chatThreadGet` does. */
  handover?: {
    /** `ask` the holder, it's `gone` (disconnected), or undefined = it knows no handover. */
    link: (holder: ClientId) => "ask" | "gone" | undefined;
    device: (holder: ClientId) => HeldChat["held"]["by"];
    remote: (client: ClientId) => boolean;
    /** Work runs in the chat, as the core sees it (a lost shell can't say). */
    working: (mountKey: string) => boolean;
  };
}

/** A Bean turn runs in this chat already (`chat` refuses a second). */
export const STILL_ANSWERING = "Bean is still answering the last message in this chat.";
/** Why a chat stays with the device that has it. `working` = until the turn ends; `card` = one with text edited
 * there; `terminal` = its shell runs there; `open` = nothing known. */
export const KEEP_REASONS = ["working", "draft", "card", "terminal", "open"] as const;
export type KeepReason = (typeof KEEP_REASONS)[number];
/** A chat another device has open: which one, why it stays there, and its last saved transcript, to read only. */
export interface HeldChat {
  held: { by: "mac" | "phone" | "device"; why: KeepReason };
  thread?: { id: string; title: string; items: unknown[]; home?: true };
}
/** How long the other device gets to save a chat and let it go. */
export const HANDOVER_MS = 5_000;
// Pushes that change the transcript, but for the ones that only say what a session is doing.
const CHAT_CONTENT = new Set<MountPushKind>(["delegate", "live", "sprout", "plan", "reply"]);
const PASSING = new Set<unknown>(["session", "turn-start", "consumed"]);
const isContent = (kind: MountPushKind, payload: unknown): boolean => {
  const p = payload as { type?: unknown; waiting?: unknown } | null;
  return CHAT_CONTENT.has(kind) && !(kind === "live" && (PASSING.has(p?.type) || p?.waiting === true));
};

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

type Settled = Parameters<NonNullable<DelegateStartOpts["onEnd"]>>[0];
/** A run on the grant's session that settled in a chat (#1132): what Bean's turn on it may follow up. */
interface SettledRun { k: string; generation: number; failure?: string; epoch: number }
// ponytail: the newest turns kept per chat for a host-run close catch-up; a longer chat's oldest
// turns are only covered by their per-turn captures.
const TRANSCRIPT_TURNS = 100;

/** Every chat (mount) in a client: attach/release, Bean's turn and its Stop, the incognito latch,
 * and the per-chat starts of delegates and live sessions. Every call names its client and mount id
 * and is refused unless that client is the chat window and the mount is attached to it. A release
 * aborts the turn and drops the chat's thread pin/latch, memory state, delegates, live session and
 * `onRelease` state. */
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
  // Bean's running turn per chat (mount key), so Stop / Esc Esc and a release can abort it.
  const beanTurns = new Map<string, { turnId: unknown; ctl: AbortController }>();
  // The Bean turns each chat ran through this host (in memory only, dropped at release), for the
  // close catch-up a lost shell can't send itself (#808). A turn per-turn capture handled carries its
  // id, so the catch-up treats it as context; nothing typed = nothing to extract.
  const transcripts = new Map<string, { turns: CloseTurn[]; typed: boolean }>();
  // Each chat's quiet timer (see `chat` below); a release or a close ends the watch.
  const idle = new Map<string, ReturnType<typeof setTimeout>>();
  // ponytail: an env override rather than a Settings knob — the e2e suite shortens the wait, and
  // it is the one dial to turn if 10 minutes proves wrong in use.
  const idleMs = Number(process.env.BEAN_EPISODE_IDLE_MS) > 0 ? Number(process.env.BEAN_EPISODE_IDLE_MS) : EPISODE_IDLE_MS;
  const unwatch = (id: string): void => { clearTimeout(idle.get(id)); idle.delete(id); };
  // Sprout runs started here (#921): their thread → the chat that started it, so its result reaches
  // that chat even when the thread isn't pinned (not saved yet, or off the record). Dropped at release.
  const sproutThreads = new Map<string, string>();
  // Each chat's task grant (epic #1111, core delegate-grant.ts): a confirmed delegate card that
  // reported its CLI session lets that chat's follow-ups resume it without a card. Memory only;
  // dropped with the chat, revoked by its Dismiss/End.
  const now = deps.now ?? Date.now;
  const grants = new Map<string, { grant: DelegateGrant; instruction: string }>();
  // Automatic follow-ups (#1132): each chat's count of the user's own turns (a chain's epoch — any
  // turn since a run started ends its chain), and the runs Bean's outcome turn may follow up, by
  // task id, each taken once by the loopback naming it. Memory only, dropped with the chat.
  const epochs = new Map<string, number>();
  const epoch = (k: string): number => epochs.get(k) ?? 0;
  const settled = new Map<string, SettledRun>();
  const dropSettled = (k: string): void => { for (const [id, r] of settled) if (r.k === k) settled.delete(id); };
  const takeSettled = (k: string, taskId: unknown): SettledRun | undefined => {
    const r = typeof taskId === "string" ? settled.get(taskId) : undefined;
    if (!r || r.k !== k) return undefined;
    settled.delete(taskId as string);
    return r.epoch === epoch(k) ? r : undefined;
  };
  // A run on the grant's session settled: its idle clock restarts (not after an automatic follow-up —
  // `renew` false); a refused resume ends the grant. A done or failed run in an unbroken chain is
  // one Bean's outcome turn may follow up — never one whose completion is unconfirmed (#1505).
  const touch = (k: string, sessionId: string, e: Settled, startEpoch: number, renew = true): boolean => {
    const g = grants.get(k);
    if (!g || g.grant.revoked || g.grant.sessionId !== sessionId) return false;
    if (e.type === "failed" && e.resumeRefused) {
      grants.set(k, { ...g, grant: revokeGrant(g.grant) });
      return false;
    }
    const grant = renew ? refreshGrant(g.grant, now()) : g.grant;
    grants.set(k, { ...g, grant });
    if (e.type !== "cancelled" && !(e.type === "failed" && e.completionUnconfirmed) && startEpoch === epoch(k)) {
      settled.set(e.taskId, { k, generation: grant.generation, epoch: startEpoch, ...(e.type === "failed" ? { failure: e.message } : {}) });
    }
    return true;
  };
  const revoke = (k: string): void => {
    const g = grants.get(k);
    if (g) grants.set(k, { ...g, grant: revokeGrant(g.grant) });
  };
  /** A `continue` proposal: started at once when it matches the grant offered with the turn (and no
   * run or live session holds that session), else back to a normal card with the reason. An automatic
   * follow-up (`follow`, #1132) also re-checks the chain and spends its budget in the same step; a
   * refusal there is a needs-you line, never a card — unless it names another task (a normal card). */
  const continueDelegate = async (k: string, result: ConverseResult, offered: DelegateGrant, follow?: SettledRun): Promise<void> => {
    const { continue: _c, ...plain } = result.proposedDelegate!;
    const fallback = (why: string): void => { result.proposedDelegate = plain; result.delegateNotice = why; };
    const needsYou = (reason: GrantMismatch): void => { delete result.proposedDelegate; result.delegateNotice = followUpRefusedText(reason); };
    const req = {
      surface: "desktop" as const, scopeKey: k, actorId: DESKTOP_ACTOR, projectPath: plain.projectPath,
      ...(plain.cli ? { cli: plain.cli } : {}), ...(plain.model ? { model: plain.model } : {}),
      ...(plain.skillName ? { skillName: plain.skillName } : {}), generation: offered.generation,
    };
    const m = follow ? matchFollowUp(grants.get(k)?.grant, req, follow.failure, now()) : matchGrant(grants.get(k)?.grant, req, now());
    if (!m.ok) return follow && !OTHER_TASK.has(m.reason) ? needsYou(m.reason) : fallback(GRANT_MISMATCH_TEXT[m.reason]);
    // A user turn landed while Bean answered the outcome: the chain is over.
    if (follow && follow.epoch !== epoch(k)) return needsYou("stale");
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
    grants.set(k, { grant: next, instruction: plain.instruction });
    const proposal = {
      ...plain, projectPath: g.projectPath, cli: g.cli,
      ...(g.model ? { model: g.model } : {}), ...(g.skillName ? { skillName: g.skillName } : {}),
      ...(follow ? { followUp: next.followUps ?? 1 } : {}),
    };
    const startEpoch = epoch(k);
    const started = deps.delegateTasks.start({
      projectPath: g.projectPath, prompt: plain.composedPrompt, instruction: plain.instruction, cli: g.cli,
      ...(g.model ? { model: g.model } : {}), ...(g.skillName ? { skillName: g.skillName } : {}),
      offRecord: deps.memory.isIncognito(k), mountId: k,
    }, { resume: g.sessionId, continued: proposal, browserAllowed: g.browser, onEnd: (e) => touch(k, g.sessionId, e, startEpoch, !follow) });
    const taskId = await (deps.track ? deps.track(started) : started);
    // Released while it started (the release's cancelMount ran before the task existed).
    if (mounts.holder(k) === undefined) deps.delegateTasks.cancelMount(k);
    delete result.proposedDelegate;
    result.continuedDelegate = { taskId, proposal };
  };
  // What each chat has that its saved transcript doesn't yet: the pushes since its last save (oldest first), and what
  // its device sent with that save. Memory only; it goes with the chat to the device that takes it over.
  const kept = new Map<string, { n: number; pushes: Array<MissedPush & { n: number }>; resume?: ChatResume }>();
  const keptOf = (k: string): NonNullable<ReturnType<typeof kept.get>> => {
    // From the clock, so a restarted core's numbers are past any a page still has from the last one.
    const c = kept.get(k) ?? { n: Date.now(), pushes: [] };
    kept.set(k, c);
    return c;
  };
  const taken = <T extends object>(k: string, t: T): T => {
    const c = kept.get(k);
    return !c || "missing" in t ? t : { ...t, ...(c.resume ? { resume: c.resume } : {}), missed: c.pushes.map(({ kind, payload }) => ({ kind, payload })) };
  };
  /** All the core holds for an idle chat goes to the mount taking it over, before `from` is released. */
  const moveChat = (from: string, to: string): void => {
    for (const claims of [deps.sends, deps.routineDrafts, deps.coordination, deps.plans]) claims?.move(from, to);
    deps.liveTasks.move?.(from, { clientId: mounts.holder(to)!, mountId: to });
    const g = grants.get(from);
    if (g) grants.set(to, { ...g, grant: { ...g.grant, scopeKey: to } });
    epochs.set(to, epoch(from));
    for (const r of settled.values()) if (r.k === from) r.k = to;
    const c = kept.get(from);
    if (c) kept.set(to, c);
    // An agent that goes on may still read the images it was given.
    stagedDirs.set(to, [to, ...(stagedDirs.get(from) ?? [from])]);
    stagedDirs.set(from, []);
  };
  const release = (client: ClientId, mountId: unknown): void => {
    if (!mounts.release(client, mountId)) return;
    const id = mountId as string;
    kept.delete(id);
    grants.delete(id);
    epochs.delete(id);
    dropSettled(id);
    for (const [thread, k] of sproutThreads) if (k === id) sproutThreads.delete(thread);
    beanTurns.get(id)?.ctl.abort();
    transcripts.delete(id);
    unwatch(id);
    deps.memory.release(id);
    // Before the thread pin goes: a linked chat's sessions are detached, not stopped (#1582).
    deps.liveTasks.stopMount(id);
    deps.threads.release(id);
    deps.delegateTasks.cancelMount(id);
    deps.plans?.release(id);
    deps.sends?.release(id);
    deps.routineDrafts?.release(id);
    deps.coordination?.release(id);
    deps.deskLink?.release(id);
    dropStaged(id);
    deps.onRelease?.(id);
    asks.get(id)?.answer(undefined);
  };
  /** A lost shell's chat: the close catch-up it would have sent, then its release (work stops). */
  const expire = (client: ClientId, id: string): void => {
    const t = transcripts.get(id);
    if (t?.typed) {
      deps.memory.rememberOnClose(t.turns, { incognito: deps.memory.isIncognito(id), rejected: [], key: id })
        .catch((err) => console.error("auto-remember failed:", err));
    }
    release(client, id);
  };
  // A restored thread carries its sprout runs' outcomes: its running cards settle (and loop the
  // result back) from them, however long the chat was closed.
  const threadGet = (client: ClientId, mountId: unknown, id: unknown): ReturnType<typeof deps.threads.get> => {
    const t = deps.threads.get(key(client, mountId), id);
    if ("missing" in t || !deps.sproutOutcomes) return t;
    let sprouts: SproutOutcome[] = [];
    try { sprouts = deps.sproutOutcomes(t.id); } catch (err) { console.error("bean: reading a chat's sprout runs failed", err); }
    return sprouts.length > 0 ? { ...t, sprouts } : t;
  };
  // Chats (mount keys) whose holder was asked to let go, until it answers, releases or runs out of time.
  // `to` = the mount that asked first: the chat goes to it.
  const asks = new Map<string, { to: string; answer: (why: KeepReason | undefined) => void; done: Promise<KeepReason | undefined> }>();
  /** Gets a chat off the client that holds it, for mount `to`; undefined = it's free now, else why it stays. */
  const letGo = (k: string, from: ClientId, to: string): Promise<KeepReason | undefined> => {
    const h = deps.handover!;
    // Off the record, that device has the only transcript.
    if (!deps.threads.savable(k)) return Promise.resolve("open");
    // Nobody there to ask: taken once nothing runs in it.
    const reclaim = (): KeepReason | undefined => {
      if (h.working(k)) return "working";
      if (mounts.holder(to) === undefined || !deps.threads.savable(k)) return "open";
      deps.push(k, "handover", k); // there after all: its answer tells it the chat is gone
      moveChat(k, to);
      expire(from, k);
      return undefined;
    };
    if (h.link(from) === "gone") return Promise.resolve(reclaim());
    const pending = asks.get(k);
    if (pending) return pending.done;
    let answer!: (why: KeepReason | undefined) => void;
    const done = new Promise<KeepReason | undefined>((resolve) => {
      // A phone locked in a pocket stays "connected" until its heartbeat runs out: no answer counts as gone.
      const timer = setTimeout(() => { asks.delete(k); resolve(h.device(from) === "mac" ? "open" : reclaim()); }, HANDOVER_MS);
      answer = (why) => { clearTimeout(timer); asks.delete(k); resolve(why); };
    });
    asks.set(k, { to, answer, done });
    deps.push(k, "handover", k);
    return done;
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
    return o ? deps.liveTasks.resume(o, sessionId, delta) : { error: NOT_LIVE };
  };
  // Agent-mode images: a paste or browser drag has no file on disk, so it's written to a private
  // temp dir (one per run, a subdir per chat — mount ids are UUIDs) and the agent reads it by path.
  // stageImages checks mime + size. A chat's subdir goes with its release; the whole dir at quit.
  let stageDir: Promise<string> | undefined;
  let stageRoot: string | undefined;
  // A chat that moved between devices: the subdirs of all its mounts so far.
  const stagedDirs = new Map<string, string[]>();
  const dropStaged = (k: string): void => {
    for (const dir of stagedDirs.get(k) ?? [k]) if (stageRoot) void rm(join(stageRoot, dir), { recursive: true, force: true }).catch(() => {});
    stagedDirs.delete(k);
  };

  const synced = (): NonNullable<ChatSessionsDeps["synced"]> => {
    if (!deps.synced) throw new Error("Synced chats aren't available.");
    return deps.synced;
  };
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
      if (pinned !== undefined) out.add(pinned);
      for (const [thread, owner] of sproutThreads) if (owner === k) out.add(thread);
      return [...out];
    },
    attach: (client: ClientId, mountId: unknown): void => {
      if (deps.isChatClient(client) && !mounts.attach(client, mountId)) console.error("chat attach refused");
    },
    release,
    /** A chat window is gone: release every chat it still had attached. */
    releaseClient: (client: ClientId): void => { for (const id of mounts.ofClient(client)) release(client, id); },
    /** The client a chat is attached to now (never a released one). */
    holder: mounts.holder,
    ofClient: mounts.ofClient,
    /** The shell holding this chat dropped: abort Bean's turn in flight (its reply has nowhere to go). */
    abortTurn: (mountId: string): void => {
      beanTurns.get(mountId)?.ctl.abort();
      deps.plans?.disconnected(mountId);
    },
    /** Bean's own turn is running in this chat. */
    hasBeanTurn: (mountId: string): boolean => beanTurns.has(mountId),
    /** A plan in this chat is deliberating, running a command or writing its note. */
    hasPlanWork: (mountId: string): boolean => deps.plans?.isWorking(mountId) ?? false,
    /** A lost shell's grace ran out: each chat gets the close catch-up it would have sent, then is
     * released (delegates cancelled, live session stopped). One another device may still take stays while work
     * runs in it or it has results nobody saved; true = some did. */
    expireClient: (client: ClientId): boolean => {
      const waits = (id: string): boolean => deps.handover?.link(client) === "gone" && deps.threads.pinnedOf(id) !== undefined && deps.threads.savable(id)
        && (deps.handover.working(id) || (kept.get(id)?.pushes.some((p) => !isOutputLine(p.payload)) ?? false));
      let left = false;
      for (const id of mounts.ofClient(client)) if (waits(id)) left = true; else expire(client, id);
      return left;
    },
    /** Every mount push on its way out: one that changes the transcript is numbered and kept until the chat's save
     * holds it. */
    keep: (k: string, kind: MountPushKind, payload: unknown): unknown => {
      const holder = mounts.holder(k);
      if (holder === undefined || deps.handover?.link(holder) === undefined || !isContent(kind, payload) || deps.memory.isIncognito(k)) return payload;
      const c = keptOf(k);
      const at = { ...payload as object, n: ++c.n };
      c.pushes.push({ n: c.n, kind, payload: at });
      const line = c.pushes.length > REPLAY_LIMIT ? c.pushes.findIndex((p) => isOutputLine(p.payload)) : -1;
      if (line >= 0) c.pushes.splice(line, 1);
      return at;
    },
    chat: async (client: ClientId, mountId: unknown, req: ChatRequest): Promise<ConverseResult> => {
      const k = key(client, mountId);
      const refused = deps.refuseStart?.();
      if (refused) throw new Error(refused);
      // Its page lost the running one's answer with the connection: that one comes as a push, and Stop still reaches it.
      if (beanTurns.get(k)?.ctl.signal.aborted === false) throw new Error(STILL_ANSWERING);
      // Registered before any await, so a Stop that lands while the loaders run still aborts.
      const turn = { turnId: req?.turnId, ctl: new AbortController() };
      beanTurns.set(k, turn);
      const end = deps.onChatTurn?.(k);
      const tell = (r: Pick<ReplyPush, "result" | "failed">): void => {
        if (mounts.holder(k) === undefined || deps.handover?.link(client) === undefined || !req?.turnId) return;
        deps.push(k, "reply", { mountId: k, turnId: req.turnId, ...r } satisfies ReplyPush);
      };
      // The chat's live grant, offered to the model as a session it may continue: on the user's own
      // turns (which also end any chain of automatic follow-ups), or on the outcome turn of a run this
      // chat saw settle, once, while the follow-up budget holds (#1132). The renderer's `source` alone
      // authorizes nothing.
      const g = grants.get(k);
      const userTurn = CAN_CONTINUE.has(req?.source ?? "typed");
      if (userTurn) { epochs.set(k, epoch(k) + 1); dropSettled(k); steer(k); }
      const follow = req?.source === "loopback" ? takeSettled(k, req.settledTask) : undefined;
      let offered: typeof g;
      let turnNote: string | undefined;
      if (userTurn) {
        offered = g && matchGrant(g.grant, { surface: "desktop", scopeKey: k, actorId: DESKTOP_ACTOR }, now()).ok ? g : undefined;
      } else if (follow) {
        const m = matchFollowUp(g?.grant, { surface: "desktop", scopeKey: k, actorId: DESKTOP_ACTOR, generation: follow.generation }, follow.failure, now());
        if (m.ok) { offered = g; turnNote = followUpNote((m.grant.followUps ?? 0) + 1); } else turnNote = followUpRefusedNote(m.reason);
      }
      try {
        const tracked: string[] = [];
        const result = await deps.chat(req, client, k, turn.ctl.signal, offered
          ? { cli: offered.grant.cli, projectPath: offered.grant.projectPath, lastInstruction: offered.instruction } : undefined, turnNote, tracked);
        if (result.proposedDelegate?.continue) {
          if (offered && !result.stopped && mounts.holder(k) !== undefined) await continueDelegate(k, result, offered.grant, follow);
          else { const { continue: _c, ...plain } = result.proposedDelegate; result.proposedDelegate = plain; }
        }
        end?.(result.error);
        tell({ result: { ...result, ...(result.generatedImages ? { generatedImages: result.generatedImages.map(({ path }) => ({ path })) } : {}) } });
        // Stopped by the user: no error bubble, and nothing of this turn is captured as memory.
        if (result.stopped) return result;
        // An off-the-record exchange is never recorded: switching the chip back off must not
        // hand it to the next episode.
        if (!result.error && mounts.holder(k) !== undefined && !req.incognito && !deps.memory.isIncognito(k)) {
          const t = transcripts.get(k) ?? { turns: [], typed: false };
          t.turns.push({ role: "user", content: req.source === "loopback" ? memoryLoopback(req.message) : req.message, source: req.source, ...(req.turnId ? { id: req.turnId } : {}) });
          t.turns.push({ role: "assistant", content: result.reply }, ...tracked.map((content): CloseTurn => ({ role: "assistant", content })));
          t.turns.splice(0, t.turns.length - TRANSCRIPT_TURNS);
          t.typed ||= req.source === "typed";
          transcripts.set(k, t);
        }
        // Memory is written per episode, not per turn: once this chat has been quiet for
        // EPISODE_IDLE_MS (a close or a switch away gets there first), everything since the last
        // episode is reviewed in one pass. Silent (#1214): no chat row, no bubble — the saved batch
        // is Persona's "Just remembered · Undo".
        // A turn that isn't typed (a delegate result) restarts a wait already running.
        const watching = idle.has(k);
        unwatch(k);
        if (deps.memory.noteTurn(k, req, result) || watching) {
          const timer = setTimeout(() => {
            idle.delete(k);
            const t = transcripts.get(k);
            if (!t?.typed) return;
            deps.memory.rememberIdle(k, [...t.turns]).catch((err) => console.error("idle memory episode failed:", err));
          }, idleMs);
          timer.unref?.();
          idle.set(k, timer);
        }
        return result;
      } catch (err) {
        end?.(err instanceof Error ? err.message : String(err));
        tell({ failed: err instanceof Error ? err.message : String(err) });
        throw err;
      } finally {
        if (beanTurns.get(k) === turn) beanTurns.delete(k);
      }
    },
    /** Only the running turn it names: a late Stop must not abort the next turn. */
    stop: (client: ClientId, mountId: unknown, turnId: unknown): void => {
      const k = tryKey(client, mountId);
      const turn = k === undefined ? undefined : beanTurns.get(k);
      if (turn && typeof turnId === "string" && turn.turnId === turnId) turn.ctl.abort();
    },
    stageImage: async (client: ClientId, mountId: unknown, data: unknown, mime: unknown): Promise<string | undefined> => {
      const k = key(client, mountId);
      if (typeof data !== "string" || typeof mime !== "string") throw new Error("malformed image");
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
      return deps.sends.send(proposalId, optionId, k, () => mounts.holder(k) === client);
    },
    /** A sprout draft card's Save (#982): only the chat whose turn built it. */
    routineDraftSave: (client: ClientId, mountId: unknown, id: unknown) => {
      const k = key(client, mountId);
      if (!deps.routineDrafts) throw new Error("Sprout drafts aren't available.");
      return deps.routineDrafts.save(id, k, () => mounts.holder(k) === client);
    },
    /** A signal / group-pause card's confirm (its id) or cancel (`{ cancel: id }`): only the chat whose turn built it. */
    coordinationAnswer: async (client: ClientId, mountId: unknown, kind: CoordinationCard["kind"], answer: unknown): Promise<CoordinationAnswer> => {
      const k = key(client, mountId);
      if (!deps.coordination) throw new Error("Signals can't be changed from chats here.");
      if (typeof answer === "string") return deps.coordination.confirm(answer, kind, k);
      const id = (answer as { cancel?: unknown } | null)?.cancel;
      if (typeof id !== "string") throw new Error("malformed card answer");
      deps.coordination.cancel(id, kind, k); // one that's gone already is as good as cancelled
      return { done: true };
    },
    /** The chat window's history sidebar (list, search, star, rename, group, delete): no mount, chat window only. */
    history: (client: ClientId): ChatSessionsDeps["threads"] => {
      if (!deps.isChatClient(client)) throw new Error("Chat history is for the chat window.");
      return deps.threads;
    },
    incognito: (client: ClientId, mountId: unknown, on: unknown): void => {
      const k = tryKey(client, mountId);
      if (k === undefined) return;
      deps.memory.setIncognito(k, on === true);
      kept.delete(k);
      // Off the record: a plan here stops at its next step and its note isn't written (#1455).
      if (on === true) steer(k);
      // Its agents' run log entries lose what was asked (#1840); Home can't go off the record.
      if (on === true && deps.threads.pinnedOf(k) !== HOME_THREAD_ID) {
        deps.delegateTasks.forgetMount?.(k);
        deps.liveTasks.forgetMount?.(k);
      }
      try { deps.threads.setIncognito(k, on === true); } catch (err) { console.error("chat history delete failed:", err); }
    },
    threadSave: (client: ClientId, mountId: unknown, req: unknown, opts?: { keepNote?: boolean }): ReturnType<typeof deps.threads.save> => {
      const k = key(client, mountId);
      const ack = deps.threads.save(k, req, opts);
      const { resume } = req as Partial<ChatThreadSaveRequest>;
      if (ack && resume) {
        const c = keptOf(k);
        c.resume = resume;
        c.pushes = c.pushes.filter((p) => p.n > resume.upTo || resume.except?.includes(p.n));
      }
      return ack;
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
    /** Home's owner-DM rows past its cursor (#1000); refused for any chat but Home on the main log. */
    mainSince: (client: ClientId, mountId: unknown, cursor: unknown) => deps.threads.mainSince(key(client, mountId), cursor),
    /** A bound chat's Discord thread rows past its cursor (#1576), for its binding generation only. */
    boundSince: (client: ClientId, mountId: unknown, cursor: unknown, generation: unknown) =>
      deps.threads.boundSince(key(client, mountId), cursor, generation),
    /** Unlink this chat from its Discord thread (#1580), for its binding generation only. */
    unbind: (client: ClientId, mountId: unknown, generation: unknown) => {
      const k = key(client, mountId);
      const was = deps.threads.bindingOf(k);
      const desktopId = deps.threads.pinnedOf(k);
      const r = deps.threads.unbind(k, generation);
      if (!("failed" in r) && was && desktopId && was.generation === generation && was.delivery.state !== "owner-changed") {
        deps.onUnlinked?.(k, { desktopId, generation: was.generation, conversationId: was.conversationId });
      }
      deps.liveTasks.sweepBound?.(); // a detached session of the link no window took back stops (#1582)
      return r;
    },
    /** Reconnect here (#1581): bind this chat to the thread an older plain Continue moved it to. */
    reconnect: (client: ClientId, mountId: unknown, conversationId: unknown) => deps.threads.reconnect(key(client, mountId), conversationId),
    /** Open here (#1588): an owner's Discord live thread as a desk chat on this fresh mount. */
    adopt: (client: ClientId, mountId: unknown, conversationId: unknown) => deps.threads.adopt(key(client, mountId), conversationId),
    threadGet,
    /** `threadGet`, from any device: a chat another client has open is handed over when nothing runs in it,
     * else answered as `held` (asked again, the caller gets it once it's idle). `lookOnly` never asks: a chat that was just taken away doesn't take itself back. */
    threadTake: async (client: ClientId, mountId: unknown, target: unknown, lookOnly?: unknown): Promise<ReturnType<typeof threadGet> | HeldChat> => {
      const k = key(client, mountId);
      const h = deps.handover;
      const other = deps.threads.holderOfTarget(target);
      const from = other === undefined ? undefined : mounts.holder(other);
      // Its own already: the first answer was lost with the connection.
      if (other === k) return taken(k, threadGet(client, mountId, target));
      if (other !== undefined && deps.threads.pinnedOf(k) !== undefined) throw new Error("this chat saves a different chat thread");
      // Its own chat, on a remote shell: that mount's app was killed and started again, so nobody answers for it.
      const restarted = from === client && h?.remote(client) === true;
      if (!h || other === undefined || from === undefined || (from === client && !restarted) || h.link(from) === undefined) return taken(k, threadGet(client, mountId, target));
      const why = lookOnly === true ? (h.working(other) ? "working" : "open") : await letGo(other, from, k);
      key(client, mountId); // released while it waited
      // Who has it now: two devices that asked at once both get here, and the first took it.
      const now = deps.threads.holderOfTarget(target);
      const by = now === undefined ? undefined : mounts.holder(now);
      if (by === undefined || (by === client && now !== other)) return taken(k, threadGet(client, mountId, target));
      const thread = deps.threads.peek(target as string);
      return { held: { by: h.device(by), why: why ?? "open" }, ...(thread ? { thread } : {}) };
    },
    /** The holder's answer to `handover`: why it stays, or nothing: it's saved, let it go. False = it's still this
     * chat's: kept, or nobody waits for it any more. */
    yield: (client: ClientId, mountId: unknown, answer?: unknown): boolean => {
      const k = key(client, mountId);
      const ask = asks.get(k);
      if (!ask) return false;
      const why = answer !== undefined ? KEEP_REASONS.find((r) => r === answer) ?? "open"
        : deps.handover?.working(k) ? "working" // a card tapped just before
          : mounts.holder(ask.to) === undefined || !deps.threads.savable(k) ? "open" : undefined; // the opener left, or it went off the record
      if (why) { ask.answer(why); return false; }
      moveChat(k, ask.to);
      release(client, k);
      return true;
    },
    /** A sprout card's Run (#921): answers at admission with the run's job id (or why it didn't
     * start). Its end reaches the chat holding `thread` as a `sprout` push (`deliverSprout`). */
    sproutRun: async (client: ClientId, mountId: unknown, name: unknown, thread: unknown, force?: unknown): Promise<{ jobId?: string; reason?: string; blocked?: GuardRefusal }> => {
      const k = key(client, mountId);
      if (typeof name !== "string" || !name) throw new Error("sprout name must be a string");
      if (typeof thread !== "string" || !THREAD_ID.test(thread)) throw new Error("chat thread id must be a UUID");
      const pinned = deps.threads.pinnedOf(k);
      const other = deps.threads.holderOf(thread) ?? sproutThreads.get(thread);
      if ((pinned !== undefined && pinned !== thread) || (other !== undefined && other !== k)) throw new Error("this chat saves a different chat thread");
      const refused = deps.refuseStart?.();
      if (refused) return { reason: refused };
      if (!deps.sproutRun) return { reason: "Sprouts don't run from chats on this Bean." };
      sproutThreads.set(thread, k);
      const t = await deps.sproutRun(name, { channel: thread, keepBrief: !deps.memory.isIncognito(k) }, ...(force === true ? [true] : []));
      if (t.status === "refused") return { reason: t.reason, ...(t.blocked ? { blocked: t.blocked } : {}) };
      if (t.status !== "started" || !t.jobId) return { reason: SPROUT_UNRECORDED };
      const started: SproutStarted = { mountId: k, jobId: t.jobId, name };
      deps.push(k, "sprout", started);
      return { jobId: t.jobId };
    },
    /** A todo card's Run now / Queue (#923). Its result reaches the chat holding `thread` as a
     * `sprout` push, like a sprout card's. */
    todoDispatch: async (client: ClientId, mountId: unknown, routine: unknown, text: unknown, mode: unknown, thread: unknown, force?: unknown): Promise<TodoDispatchAnswer | { reason: string }> => {
      const k = key(client, mountId);
      if (typeof routine !== "string" || !routine || typeof text !== "string" || !text.trim()) throw new Error("todo needs a sprout and a task");
      if (mode !== "run" && mode !== "queue") throw new Error("mode must be run or queue");
      if (typeof thread !== "string" || !THREAD_ID.test(thread)) throw new Error("chat thread id must be a UUID");
      const pinned = deps.threads.pinnedOf(k);
      const other = deps.threads.holderOf(thread) ?? sproutThreads.get(thread);
      if ((pinned !== undefined && pinned !== thread) || (other !== undefined && other !== k)) throw new Error("this chat saves a different chat thread");
      const refused = mode === "run" ? deps.refuseStart?.() : undefined;
      if (refused) return { reason: refused };
      if (!deps.todoDispatch) return { reason: "Sprouts don't take tasks from chats on this Bean." };
      sproutThreads.set(thread, k);
      return deps.todoDispatch({ routine, text }, mode, { channel: thread, keepBrief: !deps.memory.isIncognito(k) }, ...(force === true || typeof force === "string" ? [force] as const : [] as const));
    },
    /** A desktop dispatch's hand-off: pushed to the chat that holds its thread. False = no open chat
     * has it yet (it's delivered when that thread is restored); a thread that no chat holds and
     * history doesn't have (off the record, deleted) can never take it, so it's dropped (true). */
    deliverSprout: (d: Dispatch): boolean => {
      const thread = d.conversation;
      if (thread === undefined || d.status === undefined) return true;
      const started = sproutThreads.get(thread);
      const k = started !== undefined && mounts.holder(started) !== undefined ? started : deps.threads.holderOf(thread);
      if (k === undefined) return !deps.threads.exists(thread);
      const event: SproutEvent = { mountId: k, jobId: d.id, status: d.status, text: dispatchContext(d), ...deps.sproutWork?.(d) };
      deps.push(k, "sprout", event);
      return true;
    },
    /** The chat is closing: its typed transcript goes to memory in the background. */
    rememberOnClose: (client: ClientId, transcript: unknown, opts: unknown): void => {
      const o = opts as { incognito?: unknown; rejected?: unknown; mountId?: unknown } | null;
      // A chat just let go to another device too: only then is it sure this close is one.
      const id = o?.mountId;
      if (typeof id !== "string" || mounts.clientOf(id) !== client) return;
      const k = id;
      const incognito = o?.incognito === true;
      const rejected = Array.isArray(o?.rejected) ? o.rejected.filter((t): t is string => typeof t === "string") : [];
      unwatch(k);
      deps.memory.rememberOnClose(toTranscript(transcript), { incognito, rejected, key: k }).catch((err) => {
        console.error("auto-remember failed:", err);
      });
    },
    delegateStart: (client: ClientId, mountId: unknown, req: DelegateStartRequest): Promise<string> => {
      const k = key(client, mountId);
      const refused = deps.refuseStart?.();
      if (refused) return Promise.reject(new Error(refused));
      steer(k);
      const instruction = typeof req?.instruction === "string" ? req.instruction : "";
      const startEpoch = epoch(k);
      // A confirmed card grants its task once the run reports its CLI session (replacing any older grant).
      let session: string | undefined;
      const started = deps.delegateTasks.start({ ...req, offRecord: deps.memory.isIncognito(k), mountId: k }, {
        onSession: (s) => {
          if (mounts.holder(k) === undefined) return;
          session = s.sessionId;
          const grant = createGrant({
            surface: "desktop", scopeKey: k, actorId: DESKTOP_ACTOR, projectPath: s.projectPath, cli: s.cli,
            ...(s.model ? { model: s.model } : {}), ...(req.skillName ? { skillName: req.skillName } : {}),
            browser: s.browser, sessionId: s.sessionId,
          }, now(), grants.get(k)?.grant);
          grants.set(k, { grant, instruction });
        },
        onEnd: (e) => session !== undefined && touch(k, session, e, startEpoch),
      });
      return deps.track ? deps.track(started) : started;
    },
    /** Dismiss on a delegate card, or End of the chat's agent session: its task grant ends. */
    revokeGrant: (client: ClientId, mountId: unknown): void => {
      const k = tryKey(client, mountId);
      if (k !== undefined) revoke(k);
    },
    // Sessions belong to one chat (client + attached mount); every payload is validated in live-tasks.
    liveStart: (client: ClientId, mountId: unknown, req: unknown) => {
      const o = liveOwner(client, mountId);
      const refused = deps.refuseStart?.();
      if (refused) return { error: refused };
      if (!o) return { error: NOT_LIVE };
      steer(o.mountId);
      const started = deps.liveTasks.start(o, req);
      return deps.track ? deps.track(started) : started;
    },
    liveSend: (client: ClientId, mountId: unknown, sessionId: unknown, text: unknown, delta?: unknown) => {
      const o = liveOwner(client, mountId);
      steer(o?.mountId);
      return o ? deps.liveTasks.send(o, sessionId, text, delta) : { error: NOT_LIVE };
    },
    liveStop: (client: ClientId, mountId: unknown, sessionId: unknown): void => {
      const o = liveOwner(client, mountId);
      steer(o?.mountId);
      if (o) deps.liveTasks.stop(o, sessionId);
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
      const r = await deps.deskLink.link(k, deps.memory.isIncognito(k), req);
      if ("linked" in r) deps.plans?.linked(k);
      return r;
    },
    /** Retry link / Check again (#1579): never a second thread. */
    deskContinueRelink: async (client: ClientId, mountId: unknown): Promise<DeskLinkReply> => {
      const k = key(client, mountId);
      if (!deps.deskLink) return { failed: "Continue in Discord isn't available." };
      const r = await deps.deskLink.relink(k, deps.memory.isIncognito(k));
      if ("linked" in r) deps.plans?.linked(k);
      return r;
    },
    /** A confirmed PlanCard (#1455): the host validates the plan again and holds its grant; never Home. */
    planStart: (client: ClientId, mountId: unknown, plan: unknown): Promise<{ planId: string } | { error: string }> => {
      const k = key(client, mountId);
      if (!deps.plans) return Promise.resolve({ error: "Plans don't run on this Bean." });
      const refused = deps.refuseStart?.();
      if (refused) return Promise.resolve({ error: refused });
      return deps.plans.start(k, plan);
    },
    /** Pause / Resume / Retry / Skip / Stop / Approve / Undo note / Continue an expired one on this chat's plan. */
    planControl: (client: ClientId, mountId: unknown, planId: unknown, action: unknown, generation: unknown, stepId: unknown): Promise<PlanAnswer> => {
      // A chat released here (its shell's grace ran out) took its plan with it: the card is over (#1456).
      const k = tryKey(client, mountId);
      if (k === undefined) return Promise.resolve({ error: PLAN_CHAT_CLOSED, gone: true });
      if (!deps.plans) return Promise.resolve({ error: "Plans don't run on this Bean." });
      const refused = action === "resume" || action === "retry" || action === "skip" || action === "approve" || action === "oneMore" || action === "continueExpired" ? deps.refuseStart?.() : undefined;
      if (refused) return Promise.resolve({ error: refused });
      return deps.plans.control(k, planId, action, generation, stepId);
    },
    /** Give the step whose agent failed to another agent (#1849). */
    planReassign: (client: ClientId, mountId: unknown, planId: unknown, stepId: unknown, cli: unknown, generation: unknown): Promise<PlanAnswer> => {
      const k = tryKey(client, mountId);
      if (k === undefined) return Promise.resolve({ error: PLAN_CHAT_CLOSED, gone: true });
      if (!deps.plans) return Promise.resolve({ error: "Plans don't run on this Bean." });
      const refused = deps.refuseStart?.();
      if (refused) return Promise.resolve({ error: refused });
      return deps.plans.reassign(k, planId, stepId, cli, generation);
    },
    /** Save a finished plan as a Sprout (mount-checked; remote since #1539). */
    planGraduate: (client: ClientId, mountId: unknown, grantId: unknown, name: unknown): Promise<PlanAnswer> => {
      const k = key(client, mountId);
      if (!deps.plans) return Promise.resolve({ error: "Plans don't run on this Bean." });
      return deps.plans.graduate(k, grantId, name);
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
