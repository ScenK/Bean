import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { botHeldText, ChatPanel, type StopTarget } from "./ChatPanel.js";
import { isSyncedKey } from "./SyncedChat.js";
import { MAX_IMAGES_PER_MESSAGE, DOC_NO_PATH, hasPending, insertDroppedPath, newId, userLiveFor, userTargets, type AgentId, type LiveStamp, type ChatItem, type ChatQuote, type PinnedPdf, type ReactionName } from "../../shared/chat-types.js";
import { agentQuoted } from "./quote.js";
import { isFeedback, reactionRequest } from "./reactions.js";
import { AGENT_NAMES, agentLabel } from "../../shared/AgentAvatar.js";
import { usePersonaName } from "../../shared/persona-name.js";
import { coreOffline, coreStatusNow } from "../../shared/core-status.js";
import { useOnAttached } from "../../shared/core-read.js";
import { focusComposer } from "./focus-composer.js";
import { isConnectionLost, stripIpcPrefix } from "../../shared/remote-refusal.js";
import {
  CARRY_ITEMS, keyedTurns, modelHistory, sinceSummary, handoffItems, lastExchange, isLiveAgent, offerAgent,
  agentStates, linkExcerpt, resumableReceipt, stopWho,
  LIVE_AGENTS, liveEffortKey, liveModelKey, liveProjectKey, offerLaunch, resolveAgentSelection, validProject, type AgentPick, type AgentPicks,
  projectGate, projectPathOf, SENT, type ProjectState, type ProjectsStatus, type SendVerdict,
  LABEL_LIMIT, imageLabel, nextImageNumber, withImagePaths, type LabeledImage,
} from "./agent-mode.js";
import { resolveSlash, terminalDestination } from "./slash-commands.js";
import { beanOnlyDraft, routeOf } from "./mentions.js";
import { allRefused, fanBlocker, fanFrame, legText, liveBlocker, projectFan, settleLeg, type DeliveryPhase, type DeliveryState } from "./fan-out.js";
import { newRound, newTalk, RELAY_MAX, relayAgents, relayAsk, relayNext, relayWaits, turnEnded } from "./relay.js";
import { ASK_LIMIT } from "@bean/core/handoff";
import type { TabShortcut } from "./TerminalPane.js";
import { continuedTo, HOME_THREAD_ID, pdfAskAgain, threadTitle } from "./chat-thread.js";
import { type QueuedMessage, type StatusRow, type TranscriptAction } from "@bean/core/chat-transcript";
import { refreshSeeds } from "./seeds.js";
import { refreshReminders } from "./reminders.js";
import { ContinueDiscord } from "./ContinueDiscord.js";
import { planAgain, PlanBar, PlanCard, withProgress } from "./PlanCard.js";
import {
  activePlan, continueRefusal, grantCardAfter, hasActiveDelegates, hasPendingCard, hasRunningSprouts,
  offeredPlan, planCardFor, planEnded, queuedRow, railPlan, retryRow, runAgainCardId,
  type PlanItem, type QueuedSend,
} from "./chat-cards.js";
export * from "./chat-cards.js";
export { linkExcerpt } from "./agent-mode.js";
export * from "./chat-session-util.js";
import { ipcError, linkedOf, sameDelivery, leaveTitle, GONE_FROM_HISTORY, GATHER_TIMEOUT_MS, TASK_TITLE_MAX, leftDraft, previewOf, noteImageWarnings, type LeaveFlow, type LiveState, type LivePool, type Refill, type SharedRow, type TurnRef } from "./chat-session-util.js";
import type { ChatDraft, ChatPrompt, ChatSessionProps, ChatTasks, LinkedThread } from "./chat-session-types.js";
export type * from "./chat-session-types.js";
import { createRoomLink, forgetRoomMount, keepRoomMount, roomGone, stepTranscript, type Loopback, type RoomItems, type RoomLink, type RoomView } from "./room-view.js";
import { leadOf, useLocalRows, withLocalRows } from "./local-rows.js";
import { useHomeSeen } from "./home-seen.js";
import { useCapabilities } from "../../shared/capabilities.js";
import { ADOPT_PREFIX } from "./ChatSidebar.js";
import { composePrompt, linkedNoteData } from "@bean/core/prompt";
import { CARD_LEAD } from "@bean/core/card-record";
import { GRANT_IDLE_MS, GRANT_MISMATCH_TEXT } from "@bean/core/delegate-grant";
import { beanEfforts } from "@bean/core/models";
import { dataUrlToAttachment, labelNoteImages, uploadNoteImages, withNoteImageRefs } from "../../shared/note-images.js";
import type {
  CliName, ImageAttachment, LiveCli, LinkedNote, Note, PlanProgress, Project, ProposedNote, ProposedSkill, RouteSuggestion, Skill, TurnSource, WorkRow,
} from "@bean/core";
import type { DelegateEvent, LiveEvent, LiveStartResult, PlanAnswer, PlanControl, PlanStateEvent, SproutEvent, SproutPush } from "@bean/host";
import type { DeskLinkReply, LiveRef, RoomIntent, RoomMeta, RoomRef } from "@bean/host";

/** One chat inside the chat window. A switch evicts an idle one —
 * and the shell mounts the next one with a new mount id; the window itself stays. */
export function ChatSession({
  mountId, restoreId, startIncognito, handover, prompt, sessions, hidden, homePending = false, clis, runModels, prefillUrl, setThreads, onActive, onWorking, onLive, onAwaiting, onTerminal, onUnread, onSwitch, onEvicted, draftSlot, onDraftSlot, discordBot, outdatedCore, onOpenSynced,
  spinOff, onSpinOff, onFirstSave, onOpenThread, botHeldOf, onAdoptFailed, onRelinked,
}: ChatSessionProps) {
  const threadRef = useRef<{ id: string; title: string } | undefined>(undefined);
  const botHeld = botHeldOf?.(threadRef.current?.id);
  const botHeldRef = useRef(botHeld);
  botHeldRef.current = botHeld;
  const [items, setItems] = useState<ChatItem[]>([]);
  const itemsRef = useRef<ChatItem[]>([]);
  // This window's own rows: never in `items`.
  const { local, localRef, addLocal, patchLocal, dropLocal } = useLocalRows(itemsRef);
  // The chat is the core's (#1890, room-view.ts): the room holds the transcript; this window shows it and asks for changes.
  const [roomMeta, setRoomMeta] = useState<RoomMeta | undefined>(undefined);
  const roomMetaRef = useRef<RoomMeta | undefined>(undefined);
  const roomRef = useRef<RoomLink | undefined>(undefined);
  roomRef.current ??= createRoomLink(mountId, { view: (v, was) => onRoomRef.current(v, was), lost: (err) => onRoomLostRef.current(err) });
  const room = roomRef.current;
  const onRoomRef = useRef<(v: RoomView, was: RoomView | undefined) => void>(() => {});
  const onRoomLostRef = useRef<(err: unknown) => void>(() => {});
  const [busy, setBusy] = useState(false);
  const [model, setModel] = useState("model");
  const [status, setStatus] = useState<"idle" | "working" | { failed: string }>("idle"); // `failed`: that turn's call; its reply may still come (#1915)
  const [leaveFlow, setLeaveFlow] = useState<LeaveFlow>(null);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  // Attached in a layout effect, so before any passive effect's request; released at unmount.
  useLayoutEffect(() => {
    window.bean.chatAttach(mountId);
    return () => window.bean.chatRelease(mountId);
  }, []);
  // Off the record: per chat (a new one starts off). The room says it once there is one; until then it goes along with the
  // request that makes the room. Facts captured before it was switched on stay saved — Persona's "Just remembered" keeps their Undo.
  const [incognito, setIncognito] = useState(false);
  const incognitoRef = useRef(false);
  incognitoRef.current = incognito;
  const removedNoticeRef = useRef<string | undefined>(undefined);
  const readWorkRef = useRef<() => void>(() => {});
  /** How far the chat's last plan got, from its work (#1793). */
  const [planProgress, setPlanProgress] = useState<PlanProgress | undefined>(undefined);
  const workRef = useRef<WorkRow | undefined>(undefined);
  const toggleIncognito = (): void => {
    // Home never goes off the record: its control opens a separate, off-the-record chat.
    if (homeRef.current) { open("incognito"); return; }
    // Linked to Discord (#1579): unlink first. A Continue / Retry link in flight may still commit a binding.
    if (bindingRef.current || continuingRef.current) return;
    // The room says when it is off the record: its next push moves the chip.
    if (room.view()) { returnQueued(); tellRoom({ type: "setIncognito", on: !incognitoRef.current }); return; }
    const on = !incognitoRef.current;
    incognitoRef.current = on;
    // A queued message was typed under the old setting: it goes back to you rather than out under the new one.
    returnQueued();
    setIncognito(on);
    // Sticky — toggling back off doesn't put the chat in history: its notice goes, "Not saved" stays.
    if (on) latchPrivate();
    else dropLocal(removedNoticeRef.current);
  };
  const latchPrivate = (): void => {
    if (unsavableRef.current) return;
    unsavableRef.current = true;
    onDraftSlot(undefined); // off the record: never held behind + New task chat
    removedNoticeRef.current = newId();
    addLocalStatus("Removed from history. Nothing in this chat will be saved.", "info", removedNoticeRef.current);
    const gone = threadRef.current?.id;
    setThreads((prev) => prev.filter((t) => t.id !== gone));
  };
  // A history pick still loading: not blank (a pushed prompt would merge into the restored thread),
  // so New chat and pushed prompts switch away instead. Cleared when the restore settles.
  const restoringRef = useRef(restoreId !== undefined);
  // Unmounted (evicted, discarded): a restore settling after that changes nothing.
  const goneRef = useRef(false);
  const unsavableRef = useRef(false);
  // An off-the-record chat has no thread: its sprout runs name this one, known only to main's memory.
  const offRecordThreadRef = useRef<string>(crypto.randomUUID());
  // The chat has a sidebar row to come back through (#1402).
  const rowRef = useRef(false);
  // A spun-off task chat (#1329): its first landed save links it from Home; the gathered title, if
  // it arrived before the first send, names the thread.
  const firstSavedRef = useRef(false);
  const spinTitleRef = useRef<string | undefined>(undefined);
  // Home: task chats spun off it that haven't saved or been discarded yet — Home stays mounted for them.
  const spinsRef = useRef(0);
  const homeRef = useRef(false);
  const [home, setHome] = useState(false);
  // A chat bound to a Discord thread (#1577): `generation` rides every bound op (a stale one answers `unbound`).
  const bindingRef = useRef<{ generation: string } | undefined>(undefined);
  // The thread it's linked to (#1579), for the header chip, with where its delivery stands (#1581).
  const [linked, setLinkedState] = useState<LinkedThread | undefined>(undefined);
  const linkedRef = useRef<LinkedThread | undefined>(undefined);
  const setLinked = (v: LinkedThread | undefined): void => { linkedRef.current = v; setLinkedState(v); };
  // Owner changed (#1581): the thread is another Discord owner's now. The chat keeps the chip, read-only,
  // until Unlink (under this generation); no bound op runs meanwhile.
  const frozenRef = useRef<string | undefined>(undefined);
  const freeze = (generation: string, at: LinkedThread): void => {
    bindingRef.current = undefined;
    frozenRef.current = generation;
    setLinked({ ...at, delivery: { state: "owner-changed" } });
  };
  /** Nothing new may be sent: continued to Discord, linked to a thread its owner no longer owns, or a room that takes nothing. */
  const readOnly = (): boolean => continuedTo(itemsRef.current) !== undefined || frozenRef.current !== undefined
    || roomMetaRef.current?.unreadable === true || roomMetaRef.current?.readOnly === true;
  // Reconnect here (#1581): the restored chat's older plain Continue pointer can link back to its thread.
  const [reconnectable, setReconnectable] = useState(false);
  // The core released this mount for good (a remote shell's grace ran out, #1582): Reopen mounts the thread afresh.
  const [expired, setExpired] = useState(false);
  // Any op answered `unbound` (the binding ended or moved on): this chat goes on as an ordinary one. The room keeps what the thread left it (#1580).
  const unbind = (): void => {
    bindingRef.current = undefined;
    setLinked(undefined);
  };
  // The session Discord steers in this linked chat (#1583), as the host last said (liveBoundAttach / liveBoundSelect).
  const [threadAgent, setThreadAgent] = useState<string | undefined>(undefined);
  const [linkedNote, setLinkedNote] = useState<LinkedNote | undefined>(undefined);
  const [projects, setProjects] = useState<Project[]>([]);
  const [lastUsedModels, setLastUsedModels] = useState<Record<string, string>>({});
  const [lastUsedEfforts, setLastUsedEfforts] = useState<Record<string, string>>({});
  // The card announcing this chat's task grant, and when its idle clock last restarted (the host's
  // grant is the authority; this only times the line out with it).
  const [grant, setGrant] = useState<{ card: string; at: number } | undefined>(undefined);
  useEffect(() => {
    if (!grant) return;
    const t = setTimeout(() => setGrant(undefined), Math.max(0, grant.at + GRANT_IDLE_MS - Date.now()));
    return () => clearTimeout(t);
  }, [grant]);
  const noteGrant = (items: readonly ChatItem[], e: DelegateEvent): void => setGrant((g) => {
    const card = grantCardAfter(g?.card, items, e);
    return card === undefined ? undefined : card === g?.card && !("granted" in e && e.granted) ? g : { card, at: Date.now() };
  });
  const endGrant = (): void => {
    setGrant(undefined);
    window.bean.delegateRevoke(mountId);
  };
  const [autoFocusDelegateId, setAutoFocusDelegateId] = useState<string | undefined>(undefined);
  // Full current skill list — passed to SkillCard so its "replaces existing" chip tracks
  // the user's live-edited name against real skills, not a stale server-computed flag.
  const [skills, setSkills] = useState<Skill[]>([]);
  const [delegateCli, setDelegateCli] = useState("");
  // The `/` menu's catalogs — refreshed each time the menu opens. A terminal skill's caption names
  // its delegate destination, so its remembered model and the Settings CLI preference come too.
  const refreshCatalogs = (): void => {
    window.bean.listSkills().then((s) => {
      setSkills(s ?? []);
      // ponytail: one IPC per terminal skill; add a bulk model-memory getter if skill lists grow large.
      for (const k of s ?? []) {
        if (k.target === "chat") continue;
        void window.bean.getModelMemory(k.name).then((m) => { if (m) setLastUsedModels((prev) => ({ ...prev, [k.name]: m })); }, () => {});
        void window.bean.getModelMemory(`effort:${k.name}`).then((e) => { if (e) setLastUsedEfforts((prev) => ({ ...prev, [k.name]: e })); }, () => {});
      }
    }, () => {});
    window.bean.getConfig().then((c) => setDelegateCli(c?.delegateCli ?? ""), () => {});
  };
  /** The transcript as of now: ahead of `items` until the next render. */
  // Messages typed while Bean answers (#1435), sent in order after a turn that succeeded: the transcript's `queue`,
  // moved by `dispatch` alone, shown after the items as "Not read yet" bubbles. Their documents stay in this window.
  const typedQueueRef = useRef<readonly QueuedMessage[]>([]);
  const [typedQueue, setTypedQueue] = useState<readonly QueuedMessage[]>([]);
  // A rolling summary (#975) is model history only: the panel (and so Find and its rows) never sees it. The room doesn't
  // know yet that Bean's leg of a shared row waits here (#1513), so its row says so.
  const shownItems = useMemo(() => {
    const waits = new Set(typedQueue.flatMap((m) => (m.coRecipients ? [m.id] : [])));
    return withLocalRows(items, local).filter((it) => it.kind !== "summary").map((it) => (it.kind === "user" && waits.has(it.id) && !it.beanQueued
      ? { ...it, targets: [...new Set<AgentId>(["bean", ...userTargets(it)])], beanQueued: true as const } : it));
  }, [items, local, typedQueue]);
  const queuedPdfsRef = useRef(new Map<string, PinnedPdf>());
  /** The transcript's one way to change (#1870; a test bans any other). The ref moves at once, so a close or the
   * next line reads it; effects run once, here. False = the action changed nothing. */
  const dispatch = (action: TranscriptAction | RoomItems): boolean => {
    const { state, effects, intent, took } = stepTranscript({ items: itemsRef.current, queue: typedQueueRef.current }, action);
    if (!took) return false;
    itemsRef.current = state.items as ChatItem[];
    typedQueueRef.current = state.queue;
    setTypedQueue(state.queue);
    setItems(itemsRef.current);
    if (intent) tellRoom(intent);
    effects.forEach(runEffect);
    return true;
  };
  const tellRoom = (intent: RoomIntent): void => void room.intent(intent).then((why) => { if (why !== undefined && !goneRef.current) addLocalStatus(why, "error"); });
  const runEffect = (e: Loopback): void => {
    void sendRef.current(e.send.text, e.send.display, true, undefined, e.send.source, e.send.settledTask, undefined, undefined, undefined, undefined, e.type === "sproutLoopback" ? { jobId: e.jobId } : undefined);
  };
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // Agent mode: who answers typed composer text. A pick only switches; the agent spawns on the
  // first typed send. Refs mirror state for async callbacks (live events, awaited starts).
  const [mode, setModeState] = useState<AgentId>("bean");
  const modeRef = useRef<AgentId>("bean");
  const setMode = (m: AgentId): void => { modeRef.current = m; setModeState(m); };
  // The chat's live destination (#1511, .memory/convention-project-gate.md): `established` once a
  // session was admitted there or you picked it ("" = Bean's scratch workspace); `unset` (maybe with a
  // last-used suggestion) holds a first launch on the inline picker. Open sessions pin it separately.
  const [projectState, setProjectStateS] = useState<ProjectState>({ status: "unset" });
  const projectStateRef = useRef<ProjectState>({ status: "unset" });
  const setProjectState = (st: ProjectState): void => { projectStateRef.current = st; setProjectStateS(st); };
  const establishProject = (path: string): void => setProjectState({ status: "established", path });
  // A suggestion only fills an unset chat: it never overwrites an established destination.
  const suggestProject = (path: string | undefined): void => {
    if (projectStateRef.current.status === "unset") setProjectState({ status: "unset", ...(path !== undefined ? { suggestion: path } : {}) });
  };
  // What the pill and terminal show: the established project, else the suggestion.
  const agentProject = projectState.status === "established" ? projectState.path : projectState.suggestion ?? "";
  // The project catalog's load (#1511): a failed or broken registry is not "no projects".
  const [projectsStatus, setProjectsStatusS] = useState<ProjectsStatus>("loading");
  const projectsStatusRef = useRef<ProjectsStatus>("loading");
  const catalogRevRef = useRef(0);
  // Use Scratch on the error picker: launches go to scratch though the catalog didn't load.
  const scratchOverrideRef = useRef(false);
  const loadProjectsCatalog = (): void => {
    const rev = ++catalogRevRef.current;
    projectsStatusRef.current = "loading";
    setProjectsStatusS("loading");
    // Only the newest request lands: a slow, stale answer never overwrites a later one.
    const land = (st: ProjectsStatus, list?: Project[]): void => {
      if (rev !== catalogRevRef.current) return;
      if (list) setProjects(list);
      projectsStatusRef.current = st;
      setProjectsStatusS(st);
    };
    window.bean.listProjects().then((list) => land("loaded", list), () => land("error"));
  };
  // This chat's terminal pane (TerminalPane): folded by default, never persisted.
  const [terminalOpen, setTerminalOpen] = useState(false);
  const toggleTerminal = (): void => setTerminalOpen((o) => !o);
  // How many of its tabs hold a running shell (idle or busy) — any keeps a hidden chat mounted.
  const shellRef = useRef(0);
  const onShells = (count: number): void => { shellRef.current = count; onTerminal(count > 0); };
  // Terminal tabs whose shell is still starting (not yet counted in shellRef).
  const startingShellsRef = useRef(0);
  const onShellStarting = (delta: number): void => { startingShellsRef.current += delta; };
  // The pane's tab-shortcut handler (Cmd+T / Cmd+1…4 / Cmd+Shift+[ ]), set by TerminalPane.
  const terminalShortcutRef = useRef<((s: TabShortcut) => void) | null>(null);
  // A discarding leave is awaiting main's terminal check: a second pick meanwhile is ignored.
  const leavingRef = useRef(false);
  // The agent's model + effort for the next fresh start (resolved against clis.json).
  const [agentModel, setAgentModelState] = useState("");
  const agentModelRef = useRef("");
  const setAgentModel = (m: string): void => { agentModelRef.current = m; setAgentModelState(m); };
  const [agentEffort, setAgentEffortState] = useState<string | undefined>(undefined);
  const agentEffortRef = useRef<string | undefined>(undefined);
  const setAgentEffort = (e: string | undefined): void => { agentEffortRef.current = e; setAgentEffortState(e); };
  // Bean's own reasoning effort for this chat's turns (the pill's Bean segment); undefined = the
  // model's default. Per chat, never remembered: there is no global effort (Settings has none).
  const [beanEffort, setBeanEffortState] = useState<string | undefined>(undefined);
  const beanEffortRef = useRef<string | undefined>(undefined);
  const setBeanEffort = (e: string | undefined): void => { beanEffortRef.current = e; setBeanEffortState(e); };
  // Each agent's last project + model + per-model effort (#612): seeded at mount from model memory,
  // updated by chip picks, restored on a switch to that agent. Read synchronously — `@claude <ask>`
  // restores and starts in one tick.
  const [picks, setPicksState] = useState<AgentPicks>({});
  const picksRef = useRef<AgentPicks>({});
  const updatePick = (agent: LiveCli, patch: AgentPick): void => {
    const cur = picksRef.current[agent];
    const efforts = patch.efforts ? { ...cur?.efforts, ...patch.efforts } : cur?.efforts;
    picksRef.current = {
      ...picksRef.current,
      [agent]: { ...cur, ...patch, ...(efforts ? { efforts } : {}) },
    };
    setPicksState(picksRef.current);
  };
  // The chat's agent sessions, one per CLI (#1452): switching who you talk to never ends one.
  const [lives, setLivesState] = useState<LivePool>({});
  // #1589: the bot held this thread's session and let it go (exited, or it ended there) — until it's reopened here.
  const [botEnded, setBotEnded] = useState<LiveCli | undefined>(undefined);
  const heldBeforeRef = useRef(botHeld);
  useEffect(() => {
    if (botHeld) setBotEnded(undefined);
    else if (heldBeforeRef.current) setBotEnded(heldBeforeRef.current);
    heldBeforeRef.current = botHeld;
  }, [botHeld]);
  useEffect(() => { if (Object.keys(lives).length > 0) setBotEnded(undefined); }, [lives]);
  // Agent-mode images (#628): `[Image #N]` → the file it stands for. Chat-scoped and never cleared on
  // send, so a handed-back `typed` text still resolves; only the agent's text ever gets the paths.
  const imageLabelsRef = useRef(new Map<number, LabeledImage>());
  const labelImage = (path: string, composer: string, agent: LiveCli, preview?: string): string => {
    const n = nextImageNumber(itemsRef.current, composer, imageLabelsRef.current);
    imageLabelsRef.current.set(n, { path, agent, ...(preview ? { preview } : {}) });
    return imageLabel(n);
  };
  const previewImage = (n: number, preview: string): void => {
    const entry = imageLabelsRef.current.get(n);
    if (entry) imageLabelsRef.current.set(n, { ...entry, preview });
  };
  const stageImage = (img: ImageAttachment): Promise<string> => window.bean.chatStageImage(img.data, img.mimeType, incognitoRef.current, mountId);
  // Text handed back to the composer (a rejected Continue live); a fresh object per hand-back.
  const [refill, setRefill] = useState<Refill | undefined>(undefined);
  const lostRef = useRef<(Refill & { id: string }) | undefined>(undefined); // handed back when the connection dropped; the core may have it
  // Merges multiple hand-backs in the same render tick before ChatPanel consumes `refill`.
  const pendingRefillRef = useRef<Refill | undefined>(undefined);
  useEffect(() => { pendingRefillRef.current = undefined; park(); }, [refill]); // the composer has it by now
  const livesRef = useRef<LivePool>({});
  const setLive = (agent: LiveCli, l: LiveState | undefined): void => {
    const { [agent]: _, ...rest } = livesRef.current;
    livesRef.current = l ? { ...livesRef.current, [agent]: l } : rest; // an update keeps its place in the roster
    setLivesState(livesRef.current);
  };
  const openLives = (): LiveState[] => Object.values(livesRef.current);
  // The sessions a close or eviction would end: none in a linked chat — they run on, on the host (#1582).
  const heldLives = (): LiveState[] => (bindingRef.current ? [] : openLives());
  // Per agent, one batch per send it hasn't finished a turn on (the start's handoff too), oldest first; `consumed` = it picked that one up.
  // `rowless` = a passed-on reply ("Let them talk"): its pickup clears no user row.
  type Batch = { consumed: boolean; rowless?: true };
  const inflightRef = useRef(new Map<LiveCli, Batch[]>());
  const batches = (agent: LiveCli): Batch[] => {
    let list = inflightRef.current.get(agent);
    if (!list) inflightRef.current.set(agent, list = []);
    return list;
  };
  // "Let them talk" (relay.ts). Off for every new or reopened chat.
  const [relay, setRelay] = useState(false);
  const talkRef = useRef(newTalk());
  // A session's own CLI session (receipt): what its cursor belongs to.
  const cliSession = (l: LiveState): string | undefined => l.receipt?.sessionId ?? l.resumedFrom;
  // Ended sessions the host refused to reopen: the next `@agent` starts that CLI fresh.
  const rejectedReceiptsRef = useRef(new Set<string>());
  // Messages typed for a reopen the host hasn't confirmed yet: no one else's history or handoff reads
  // them until it does (a refusal takes them out of the transcript).
  // Every message to an agent the host hasn't accepted yet (a start awaiting admission, a send awaiting
  // its answer, anything sent to a reopen not yet confirmed), with the draft it came from: nothing
  // shared reads it — handoffs, deltas, the Discord carry — and a refusal takes the row out and puts the draft back (handBack).
  const unacceptedRef = useRef(new Map<string, { text?: string; quote?: ChatQuote; delivered?: true }>());
  // Multi-`@` rows (#1512), by row id: one delivery per agent (fan-out.ts). Session-scoped — a reload
  // restores the row as saved, with only the agents that accepted it. `typed` = the draft it came from.
  // `project` = where it was sent (chat terms): a Retry goes there or not at all.
  // `bean` = Bean is a recipient too (#1513): the row stays Bean's turn whatever the agents do. `own` = the
  // user's own words (whose image labels expand); `display` = a /skill's label.
  // `staged` = the image labels made for this send (every recipient may read them; any other label only
  // its own agent). `images`/`pdf` = the draft's attachments, back with it if every agent refuses.
  type Fan = {
    agents: LiveCli[]; bean: boolean; ask: string; own: string; display?: string; typed: string; quote?: ChatQuote; project: string;
    staged: number[]; images?: ImageAttachment[]; pdf?: PinnedPdf; legs: Map<LiveCli, DeliveryState>;
  };
  const fansRef = useRef(new Map<string, Fan>());
  // Fan-out rows already handed back to the composer: a draft comes back once, however many legs fail.
  const refilledRef = useRef(new Set<string>());
  const shared = (): ChatItem[] => {
    const out = unacceptedRef.current;
    const fans = fansRef.current;
    const kept = out.size ? itemsRef.current.filter((it) => !out.has(it.id)) : itemsRef.current;
    // A fan-out row shows only the agents that accepted it — none yet, not at all.
    return fans.size ? kept.flatMap((it) => projectFan(it, fans.get(it.id)?.legs)) : kept;
  };
  // A project path as the chat's project state holds it: a configured one, else "" (scratch). A linked Discord
  // thread's session project (#1588, `binding.project`) counts too, though projects.json may not list it.
  const threadProjectRef = useRef<string | undefined>(undefined);
  const known = (p: string): boolean => projects.some((x) => x.path === p) || (p !== "" && p === threadProjectRef.current);
  const chatProject = (p: string): string => (known(p) ? p : "");
  // The gate's catalog: projects.json plus that thread's path.
  const gateProjects = (): readonly Project[] => {
    const a = threadProjectRef.current;
    return a && !projects.some((x) => x.path === a) ? [...projects, { name: a, path: a }] : projects;
  };
  // A restored destination that's no longer configured drops back to unset, said so — never a silent
  // fall to scratch. Open sessions keep their pin.
  useEffect(() => {
    const st = projectStateRef.current;
    if (projectsStatus !== "loaded" || st.status !== "established" || st.path === "" || chatProject(st.path) || openLives().length > 0) return;
    setProjectState({ status: "unset" });
    addLocalStatus(`${st.path} isn't configured anymore — pick another`, "info");
  }, [projectsStatus, projects, projectState]);
  // Sessions this window adopted — events from any other (a start abandoned mid-startup) are ignored.
  const knownSessionsRef = useRef(new Set<string>());
  const beanName = usePersonaName();
  const beanNameRef = useRef(beanName);
  beanNameRef.current = beanName;
  const busyRef = useRef(false);
  // Bean's own running turn (its turnId) and whether a Stop is in flight for it.
  // `user` = the user's own turn (typed or skill), which ends a chain of automatic follow-ups (#1132).
  const beanTurnRef = useRef<{ id: string; stopping?: boolean; user?: true } | undefined>(undefined);
  const [beanTurn, setBeanTurnState] = useState<{ id: string; stopping?: boolean } | undefined>(undefined);
  const setBeanTurn = (t: { id: string; stopping?: boolean; user?: true } | undefined): void => { beanTurnRef.current = t; setBeanTurnState(t); };
  const queuedSendsRef = useRef<(QueuedSend & { ref?: TurnRef })[]>([]);
  const [turnsSettled, setTurnsSettled] = useState(0);
  const enqueueTyped = (m: Omit<QueuedMessage, "pdf">, doc?: PinnedPdf): void => {
    if (doc) queuedPdfsRef.current.set(m.id, doc);
    dispatch({ type: "bean", step: "enqueueTyped", message: { ...m, ...(doc ? { pdf: { name: doc.filename, size: doc.size } } : {}) } });
  };
  /** A message leaving the queue takes its document along. */
  const takeQueuedPdf = (id: string): PinnedPdf | undefined => {
    const doc = queuedPdfsRef.current.get(id);
    queuedPdfsRef.current.delete(id);
    return doc;
  };
  const dropQueue = (): void => {
    queuedPdfsRef.current.clear();
    dispatch({ type: "bean", step: "clearQueue" });
  };
  // Whether the last settled Bean turn succeeded: a failure, Stop or unreachable core sends nothing queued.
  const lastTurnOkRef = useRef(true);
  const pendingDelegateStartsRef = useRef(new Map<string, Promise<string>>());
  const delegateTaskIdsRef = useRef(new Map<string, string>());
  const pendingDelegateEventsRef = useRef(new Map<string, DelegateEvent[]>());
  // A sprout run's end that beat its start's answer (the card has no job id yet): applied with it.
  const pendingSproutEndsRef = useRef(new Map<string, SproutEvent>());
  // sendMessage is reached via sendRef from async callbacks, so it reads the linked note through a
  // ref too — state alone would be a stale closure there.
  const linkedNoteRef = useRef<LinkedNote | undefined>(undefined);
  linkedNoteRef.current = linkedNote;
  /** A restored chat's saved note link whose lookup failed (#1541): sent on every save until a link replaces it or ✕ drops it. */
  const unresolvedNoteSlugRef = useRef<string | undefined>(undefined);
  useEffect(() => { if (linkedNote) unresolvedNoteSlugRef.current = undefined; }, [linkedNote]);
  // The chat's pinned document (a PDF, #731, or a text file, #1628): its bytes ride on every Bean turn (core re-sends documents each
  // turn) and never on a ChatItem, so no save carries them. `sent` = a turn already attached it.
  const [pdf, setPdfState] = useState<(PinnedPdf & { sent: boolean }) | undefined>(undefined);
  const pdfRef = useRef<(PinnedPdf & { sent: boolean }) | undefined>(undefined);
  const setPdf = (p: (PinnedPdf & { sent: boolean }) | undefined): void => { pdfRef.current = p; setPdfState(p); };
  const attachPdf = (next: PinnedPdf): void => {
    const old = pdfRef.current;
    if (old) addLocalStatus(`📄 ${next.filename} replaces ${old.filename} — ${beanNameRef.current} reads only one document per chat.`, "info");
    setPdf({ ...next, sent: false });
  };
  /** The staged document no send has taken yet. */
  const unsentPdf = (): PinnedPdf | undefined => (pdfRef.current?.sent ? undefined : pdfRef.current);
  const removePdf = (): void => {
    const old = pdfRef.current;
    setPdf(undefined);
    // A message still waiting its turn goes without it.
    const carried = [...queuedPdfsRef.current].flatMap(([id, doc]) => (doc.data === old?.data ? [id] : []));
    for (const id of carried) queuedPdfsRef.current.delete(id);
    dispatch({ type: "bean", step: "unpin", ids: carried });
    if (old?.sent) addLocalStatus(`📄 ${old.filename} removed — ${beanNameRef.current} no longer sees it.`, "info");
  };
  // A pending (never sent) PDF carried into an agent leaves Bean: the agent gets its path as text —
  // or, with no path, the Finder notice. A sent one stays pinned for Bean; the handoff marks it.
  const takePendingPdf = (): string | undefined => {
    const doc = pdfRef.current;
    if (!doc || doc.sent) return undefined;
    setPdf(undefined);
    if (!doc.path) addLocalStatus(DOC_NO_PATH, "info");
    return doc.path || undefined;
  };
  // Async callbacks (a chat prompt after its note lookup, delegate loopbacks) reach sendMessage
  // through a ref — a direct reference would close over a stale render's `busy`/`items`.
  const sendRef = useRef<(text: string, display?: string, queueIfBusy?: boolean, images?: ImageAttachment[], source?: TurnSource, settledTask?: string, quote?: ChatQuote, id?: string, shared?: SharedRow, attach?: PinnedPdf, ref?: TurnRef) => Promise<void>>(async () => {});

  useEffect(() => {
    // A remote core may be reconnecting when a chat mounts: keep the defaults (a turn's reply still
    // carries the model) rather than throw an unhandled rejection.
    window.bean.getModel().then(setModel, () => {});
    loadProjectsCatalog();
    refreshCatalogs();
    // An absent key stays absent (project: keep the window's; model: resolved to first configured).
    // A pick made before the read lands wins over it.
    for (const cli of LIVE_AGENTS) {
      void Promise.all([window.bean.getModelMemory(liveModelKey(cli)), window.bean.getModelMemory(liveProjectKey(cli))]).then(([model, project]) => {
        const seeded: AgentPick = { ...(typeof model === "string" ? { model } : {}), ...(typeof project === "string" ? { project } : {}) };
        updatePick(cli, { ...seeded, ...picksRef.current[cli] });
      }, () => {});
    }
    restore();
  }, []);
  // Seed remembered per-model effort once models load (only for models that declare efforts).
  useEffect(() => {
    for (const m of runModels) {
      if (!m.effortsByCli) continue;
      for (const cli of LIVE_AGENTS) {
        if (!m.effortsByCli[cli]?.efforts.length) continue;
        if (picksRef.current[cli]?.efforts?.[m.id] !== undefined) continue;
        void window.bean.getModelMemory(liveEffortKey(cli, m.id)).then((eff) => {
          if (typeof eff === "string" && eff && picksRef.current[cli]?.efforts?.[m.id] === undefined) {
            updatePick(cli, { efforts: { [m.id]: eff } });
          }
        }, () => {});
      }
    }
  }, [runModels]);

  // A failed restore (a remote core still connecting, #1095) keeps its error row's id: the next attach retries it and drops the row.
  const failedRestoreRef = useRef<string | undefined>(undefined);
  const restoreFailed = (err: unknown): void => {
    if (goneRef.current) return;
    restoringRef.current = false;
    if (restoreId?.startsWith(ADOPT_PREFIX)) { onAdoptFailed?.(); return; } // the shell shows the thread read-only instead
    if (roomGone(err)) { addLocalStatus(GONE_FROM_HISTORY, "info"); return; }
    // Not on Home after all: the Home row takes a click again, which retries (#961).
    if (restoreId === "home" && !hiddenRef.current) onActive(undefined, false);
    failedRestoreRef.current = newId();
    addLocalStatus(`Couldn't open that chat: ${err instanceof Error ? err.message : String(err)}`, "error", failedRestoreRef.current);
  };
  const restoreNote = async (slug: string | null): Promise<void> => {
    const notes = slug ? await window.bean.listNotes().catch(() => undefined) : undefined;
    if (goneRef.current) return;
    const note = notes?.find((n) => n.slug === slug);
    // A lookup that failed (#1541: a core still connecting) is not "that note is gone": the chat keeps the link.
    unresolvedNoteSlugRef.current = slug && !notes ? slug : undefined;
    if (!note) return;
    const linked = { slug: note.slug, title: note.title, version: note.version, body: note.body };
    linkedNoteRef.current = linked;
    setLinkedNote(linked);
  };
  /** The chat's project is the one its newest confirmed session ran in (#1452): it holds over agent defaults. */
  const restoreProject = (saved: readonly ChatItem[], isHome: boolean): LiveStamp | undefined => {
    const stamp = saved.map((it) => (it.kind === "user" ? LIVE_AGENTS.map((c) => userLiveFor(it, c)).find(Boolean) : undefined)).findLast(Boolean);
    // Home starts every load unset, offering it as the suggestion (5A); a task chat keeps it.
    if (stamp) { if (isHome) suggestProject(stamp.project); else establishProject(stamp.project); }
    return stamp;
  };

  // Restored = viewed (#1890): its room says the rest.
  const restore = (): void => {
    if (!restoreId) return;
    void (async () => {
      let id = restoreId === "home" ? HOME_THREAD_ID : restoreId;
      if (restoreId.startsWith(ADOPT_PREFIX)) {
        const t = await window.bean.chatAdopt(restoreId.slice(ADOPT_PREFIX.length), mountId);
        if ("missing" in t) throw new Error("that thread is gone");
        id = t.id;
      }
      const { items: saved, meta } = await room.join(id);
      if (goneRef.current) return;
      restoringRef.current = false;
      threadRef.current = { id, title: meta.title };
      homeRef.current = id === HOME_THREAD_ID;
      setHome(homeRef.current);
      onActive(id, homeRef.current);
      if (!restoreProject(saved, homeRef.current) && meta.binding?.project) establishProject(meta.binding.project);
      attachBound(); // a reload's sessions are still open
      void restoreNote(meta.noteSlug);
      if (continuedTo(saved)) window.bean.chatThreadGet(id, mountId).then((t) => { if (!("missing" in t)) setReconnectable(t.reconnectable === true); }, () => {});
    })().catch(restoreFailed);
  };
  /** The chat a send goes to; its first accepted message makes the room. */
  const roomChat = (title: string): string => {
    const open = room.view()?.cursor.chatId;
    if (open !== undefined) return open;
    nameThread(spinTitleRef.current ?? threadTitle(title));
    return threadRef.current?.id ?? offRecordThreadRef.current;
  };
  /** A request that may create the chat's room: it is viewed from then on. The room is there once the core took the request, or never. */
  const viaRoom = <T,>(chatId: string | undefined, request: Promise<T>): Promise<T> => {
    if (chatId === undefined) return request;
    const viewed = room.join(chatId).catch(() => undefined);
    return request.finally(async () => { await viewed; await room.join(chatId).catch((err: unknown) => { if (roomGone(err)) onRoomLostRef.current(err); }); });
  };
  const roomCard = (cardId: string): RoomRef | undefined => { const chatId = room.view()?.cursor.chatId; return chatId !== undefined ? { chatId, cardId } : undefined; };
  // A spun-off chat's gathered context, until the room has it.
  const briefRef = useRef<{ row: string; text?: string } | undefined>(undefined);
  const spinRef = (): Pick<LiveRef, "spinOff"> => (spinOff && briefRef.current
    ? { spinOff: { ...(spinTitleRef.current ? { title: spinTitleRef.current } : {}), ...(briefRef.current.text ? { brief: briefRef.current.text } : {}) } } : {});
  // Bean's turn that this page didn't start (it was reloaded meanwhile, or another window's): the composer waits for it too.
  const adoptedTurnRef = useRef(false);
  onRoomRef.current = (v, was) => {
    if (goneRef.current) return;
    dispatch({ type: "room", items: v.items });
    const lost = lostRef.current;
    if (lost && v.items.some((it) => it.id === lost.id)) { lostRef.current = undefined; dropLocal(`${lost.id}:lost`); setRefill({ ...lost, undo: true }); } // it was sent after all
    if (was && was.cursor.incarnation !== v.cursor.incarnation) stoppingRef.current.clear(); // a restarted core runs none of them
    // Went off the record while the core was still making or opening it: that holds, even switched off again since.
    const late = !was && unsavableRef.current && !v.meta.notSaved ? { on: incognitoRef.current } : undefined;
    if (v.meta !== was?.meta) takeRoomMeta(v.meta);
    if (late) { tellRoom({ type: "setIncognito", on: true }); if (!late.on) tellRoom({ type: "setIncognito", on: false }); }
    // An end pushed before its card was here waited for it.
    for (const [jobId, e] of [...pendingSproutEndsRef.current]) {
      if (!v.items.some((it) => "jobId" in it && it.jobId === jobId)) continue;
      pendingSproutEndsRef.current.delete(jobId);
      applySproutEvent(e);
    }
    // A post (a check-in above all) may come with new Seeds (#1159).
    const post = v.items.findLast((it) => it.kind === "post")?.id;
    if (homeRef.current && post !== undefined && was && post !== was.items.findLast((it) => it.kind === "post")?.id) { refreshSeeds(); refreshReminders(); }
    if (briefRef.current && v.items.some((it) => it.id === `${v.cursor.chatId}:brief`)) { dropLocal(briefRef.current.row); briefRef.current = undefined; }
    const at = v.items.findIndex((it) => it.kind === "working");
    if (at >= 0 && !busyRef.current && !beanTurnRef.current) {
      adoptedTurnRef.current = busyRef.current = true;
      setBusy(true);
      setBeanTurn({ id: v.items.slice(0, at).findLast((it) => it.kind === "user")?.id ?? "" });
    } else if (at < 0 && adoptedTurnRef.current) {
      adoptedTurnRef.current = busyRef.current = false;
      setBusy(false);
      setBeanTurn(undefined);
      setTurnsSettled((n) => n + 1);
    }
    if (was) return;
    rowRef.current = !v.meta.notSaved;
    if (rowRef.current) keepRoomMount(v.cursor.chatId, mountId);
    if (spinOff && rowRef.current && !firstSavedRef.current) { firstSavedRef.current = true; onFirstSave?.(); }
    if (linkedNoteRef.current) tellNote(); // linked before the room was there
  };
  const takeRoomMeta = (m: RoomMeta): void => {
    roomMetaRef.current = m;
    setRoomMeta(m);
    if (threadRef.current) threadRef.current = { ...threadRef.current, title: m.title };
    if (m.incognito !== incognitoRef.current) { incognitoRef.current = m.incognito; setIncognito(m.incognito); }
    if (m.notSaved) { latchPrivate(); forgetRoomMount(mountId); }
    if (!m.incognito) dropLocal(removedNoticeRef.current);
    const b = m.binding;
    if (b?.delivery.state === "owner-changed") { if (frozenRef.current !== b.generation) freeze(b.generation, linkedOf(b)); return; }
    const fresh = b !== undefined && bindingRef.current?.generation !== b.generation;
    frozenRef.current = undefined;
    bindingRef.current = b && { generation: b.generation };
    if (b ? !linkedRef.current || !sameDelivery(linkedRef.current.delivery, b.delivery) || linkedRef.current.conversationId !== b.conversationId : linkedRef.current) setLinked(b && linkedOf(b));
    if (b?.project) threadProjectRef.current = b.project;
    if (fresh) attachBound();
  };
  onRoomLostRef.current = (err) => {
    if (goneRef.current || isConnectionLost(err)) return; // the next attach views it again
    if (/unknown chat session/.test(String(err))) { mountGone(); return; }
    if (!roomGone(err)) { addLocalStatus(`Couldn't refresh this chat: ${stripIpcPrefix(err)}`, "error"); return; }
    // Its first message was refused, so it is unsaved again: its draft parks like any other, and the next send reuses the id the core has for this mount.
    dispatch({ type: "room", items: [] });
    setRoomMeta(roomMetaRef.current = undefined);
    rowRef.current = false;
    if (threadRef.current && !homeRef.current) { offRecordThreadRef.current = threadRef.current.id; threadRef.current = undefined; onActive(undefined); park(); }
  };
  /** What a request says of a chat no room knows yet: the core keeps none of it. */
  const offRecord = (): { incognito?: true; notSaved?: true } => ({ ...(incognitoRef.current ? { incognito: true } : {}), ...(unsavableRef.current ? { notSaved: true } : {}) });
  /** The linked note as the room has it: what this window links or unlinks goes there. */
  const tellNote = (): void => {
    const slug = linkedNoteRef.current?.slug ?? unresolvedNoteSlugRef.current ?? null;
    if (room.view() && slug !== roomMetaRef.current?.noteSlug) tellRoom({ type: "setNote", noteSlug: slug });
  };
  useEffect(tellNote, [linkedNote]);
  // The core let go of this mount for good (a lost shell's grace ran out, #1582), but the chat's sessions run on under its
  // binding. A fresh mount of the thread restores it and takes them back; a hidden chat just goes, and its next open does the same.
  // On screen with nothing unsent, it reopens at once; otherwise it stays, with Reopen, so a draft,
  // a queued message or a synced view over it isn't lost.
  const mountGone = (): void => {
    const unsent = hasDraft() || typedQueueRef.current.length > 0 || queuedSendsRef.current.length > 0 || openLives().some((l) => l.queued.length > 0);
    if (!hiddenRef.current && !unsent && threadRef.current) onSwitch(threadRef.current.id, false);
    else setExpired(true);
  };
  const takeDraft = (d: ChatDraft | undefined, notice: string): void => {
    addLocalStatus(notice, "info");
    if (d && (d.text || d.images?.length || d.quote)) refillComposer(d.text, d.quote, d.images);
    if (d?.pdf && !pdfRef.current) setPdf({ ...d.pdf, sent: false });
  };
  useEffect(() => { if (handover) takeDraft(handover.draft, handover.notice); }, []);
  const nearBottomRef = useRef(true);
  const draftImagesRef = useRef<ImageAttachment[]>([]);
  useHomeSeen(home && !hidden, items, nearBottomRef);
  const retryRestore = (): boolean => {
    const row = failedRestoreRef.current;
    // Nothing failed, or the chat moved on (a turn started a thread of its own): nothing to retry.
    if (row === undefined || threadRef.current !== undefined) return false;
    failedRestoreRef.current = undefined;
    dropLocal(row);
    restoringRef.current = true;
    if (restoreId === "home" && !hiddenRef.current) onActive(undefined, true);
    restore();
    return true;
  };

  // A prompt pushed from outside (a Plan chat skill, a Dashboard ask, a note): auto-sent, collapsed to
  // `▶ label`. Notes' Add to current chat (`here`) goes to whoever this chat is talking to — the live
  // agent in agent mode, else Bean; anything else was confirmed for Bean, so it always goes to Bean.
  const runPrompt = (p: ChatPrompt): void => {
    void (async () => {
      // Default listNotes() hides archived notes, so an archived note is never linked. Looked up
      // first: the recipient and busy state below are read after it, so a session ended or a turn
      // started meanwhile is seen.
      // A failed lookup (#1533) stops here with the reason: never an unlinked note prompt sent anyway.
      let note: Note | undefined;
      if (p.noteSlug) {
        try { note = (await window.bean.listNotes()).find((n) => n.slug === p.noteSlug); }
        catch (err) {
          addLocalStatus(`Couldn't open the note for "${p.label}": ${stripIpcPrefix(err)}`, "error");
          return;
        }
        // Archived or deleted since the click: say so rather than send the ask without its note.
        if (!note) { addLocalStatus(`That note is archived or gone — "${p.label}" wasn't sent.`, "error"); return; }
      }
      if (isLiveAgent(modeRef.current) && !p.here) switchMode("bean");
      // Refused, not queued: a queued turn would read whichever note is linked when it drains.
      const beanBusy = (): boolean => {
        if (isLiveAgent(modeRef.current) || !busyRef.current) return false;
        addLocalStatus(`${beanNameRef.current} is still answering — send "${p.label}" again when it's done.`, "info");
        return true;
      };
      if (beanBusy()) return;
      // "Continue in chat" from a note: link this chat to it before the first send so the
      // note body rides along (as framed user-role data) and saves default to update-in-place.
      let linked: LinkedNote | undefined;
      if (note) {
        linked = { slug: note.slug, title: note.title, version: note.version, body: note.body };
        linkedNoteRef.current = linked;
        setLinkedNote(linked);
      }
      // An agent never sees linkedNote (that rides Bean turns), so the note goes in the ask, its
      // image refs staged into `[Image #N]` labels it can open (#950). Staging awaits, so an End or a
      // switch meanwhile is seen: the note follows the chat to whoever has it now.
      for (let agent = modeRef.current; isLiveAgent(agent); agent = modeRef.current) {
        const staged = linked && await noteForAgent(agent, linked, p.prompt);
        if (modeRef.current !== agent) continue;
        staged?.warn();
        sendToAgent(agent, staged ? `${p.prompt}\n\n${staged.data}` : p.prompt, `▶ ${p.label}`);
        return;
      }
      if (beanBusy()) return;
      // Another note added during staging may have relinked the chat: this prompt goes with its own.
      if (linked) { linkedNoteRef.current = linked; setLinkedNote(linked); }
      await sendRef.current(p.prompt, `▶ ${p.label}`, false, undefined, "skill");
    })();
  };
  useEffect(() => { if (prompt) runPrompt(prompt); }, []);
  useEffect(() => { if (startIncognito) toggleIncognito(); }, []);

  // A task chat spun off Home (#1329): the gather runs on Home's mount while this chat is already usable.
  // Its brief becomes this chat's opening summary (index 0, never hiding a turn sent meanwhile); a
  // failure or timeout leaves the quote to carry the topic alone.
  useEffect(() => {
    if (!spinOff) return;
    const row = newId();
    briefRef.current = { row };
    addLocalStatus(`Gathering context from your chat with ${spinOff.name}…`, "info", row);
    const settle = (patch: Omit<StatusRow, "id">, brief?: string): void => {
      patchLocal(row, patch);
      briefRef.current = { row, ...(brief ? { text: brief } : {}) };
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), GATHER_TIMEOUT_MS); });
    Promise.race([spinOff.gather, timeout]).then((ctx) => {
      if (goneRef.current) return;
      const brief = typeof ctx?.brief === "string" ? ctx.brief.trim() : "";
      if (!brief) throw new Error("no brief");
      const title = typeof ctx.title === "string" ? ctx.title.replace(/\s+/g, " ").trim().slice(0, TASK_TITLE_MAX) : "";
      if (title) spinTitleRef.current = title;
      settle({ text: `Brought context from your chat with ${spinOff.name}`, tone: "done", details: [brief] }, brief);
    }).catch(() => {
      if (!goneRef.current) settle({ text: "Couldn't gather context — your quote goes along.", tone: "info" });
    }).finally(() => clearTimeout(timer));
  }, []);

  // Home's Open as task (#1329): counted before the shell switches, so this Home stays mounted until
  // the task chat links back or is discarded. The anchor is the quote as Home staged it.
  const openAsTask = (q: ChatQuote): boolean => {
    if (!onSpinOff || !homeRef.current) return false;
    const from = q.from === "seed" ? "a Seed Bean is keeping an eye on" : q.from === "user" ? "the user" : agentLabel(q.from, beanNameRef.current);
    const anchor = { from, text: q.text, ...(q.excerpt ? { excerpt: q.excerpt } : {}) };
    spinsRef.current += 1;
    const ok = onSpinOff({ quote: { ...q, id: "" }, name: beanNameRef.current, start: () => window.bean.chatGatherContext(anchor, mountId) });
    if (!ok) spinsRef.current -= 1;
    return ok;
  };

  const sendMessage = async (
    text: string, display?: string, queueIfBusy = false, images?: ImageAttachment[], source: TurnSource = "typed",
    settledTask?: string, quote?: ChatQuote, id?: string,
    /** Bean's leg of a mixed fan-out (#1513): `id` is that shared row — no second user bubble. */
    sharedRow?: SharedRow,
    /** The staged document this send takes along. Only a composer send (or its retry) names one. */
    attach?: PinnedPdf,
    ref?: TurnRef,
  ): Promise<void> => {
    const message = text.trim();
    if (!message || readOnly()) return; // read-only: no turn, so no new cards
    if (busyRef.current) {
      if (sharedRow && id) { strandBeanLeg(); return; } // never dropped silently: its row says so
      // A delegate outcome queued behind the user's own turn still reports (Bean sees every outcome,
      // #1131) but can't follow up: the user's turn ended the chain (#1132; the host refuses it too).
      const follow = settledTask !== undefined && !beanTurnRef.current?.user ? { settledTask } : {};
      if (queueIfBusy) queuedSendsRef.current.push({ text: message, display, source, ...follow, ...(ref ? { ref } : {}) });
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setStatus("working");
    const turnId = id ?? newId();
    setBeanTurn({ id: turnId, ...(source === "typed" || source === "skill" ? { user: true } : {}) });
    // The pinned PDF goes with every Bean turn; only the turn that attaches it shows its chip.
    // One still staged goes only with the send that names it (#1628): a message queued before it was dropped,
    // an outcome turn or a card's prompt never sends it. That file is attached even if another was pinned since (#1513).
    const doc = attach ? { ...attach, sent: false } : pdfRef.current?.sent ? pdfRef.current : undefined;
    if (attach && pdfRef.current?.data === attach.data) setPdf({ ...attach, sent: true });
    // A turn that sent the PDF and failed unpins it, so the next turn isn't sunk by the same file.
    const unpinFailed = (): void => { if (doc && pdfRef.current?.data === doc.data) setPdf(undefined); };

    const turnBinding = bindingRef.current;
    const chatId = roomChat(display ?? message);
    if (images?.length) room.picture(turnId, images.map((i) => `data:${i.mimeType};base64,${i.data}`));

    try {
      const documents = doc ? [{ data: doc.data, filename: doc.filename }] : undefined;
      const res = await viaRoom(chatId, window.bean.chat({ chatId, ...ref, ...spinRef(), ...offRecord(), ...(display ? { display } : {}), ...(quote ? { quote } : {}), history: [], message, source, linkedNote: linkedNoteRef.current, images, documents, turnId, ...(settledTask ? { settledTask } : {}), ...(beanEffortRef.current ? { effort: beanEffortRef.current } : {}), ...(sharedRow?.coRecipients.length ? { coRecipients: sharedRow.coRecipients } : {}), ...(turnBinding ? { bindingGeneration: turnBinding.generation } : {}) }, mountId));
      if (res.loopback?.claimed === false) return; // this run's outcome was told already
      // The binding was stale (#1577): the turn ran unbound and this chat goes on as an ordinary one.
      if (res.unbound && bindingRef.current === turnBinding) unbind();
      if (res.model) setModel(res.model);
      // A Home turn may have planted a seed (#1172): the chip reads it now, not on next focus.
      if (homeRef.current && !res.error) { refreshSeeds(); refreshReminders(); }
      // Stopped while attaching: the file may be what hung, so it's unpinned like a failure. A PDF an
      // earlier turn already read stays pinned.
      if (res.stopped && attach) unpinFailed();
      const failed = res.error !== undefined && !res.stopped;
      // A Stop that lost the race to a finished reply still means "don't go on" (#1435).
      lastTurnOkRef.current = !failed && !res.stopped && !(beanTurnRef.current?.id === turnId && beanTurnRef.current.stopping);
      if (failed) unpinFailed();
      // A notice that the grant itself is gone takes its line off the first card.
      const gone = [GRANT_MISMATCH_TEXT.none, GRANT_MISMATCH_TEXT.revoked, GRANT_MISMATCH_TEXT.expired, GRANT_MISMATCH_TEXT.stale];
      if (res.delegateNotice && gone.includes(res.delegateNotice)) setGrant(undefined);

      const generated = res.generatedImages?.filter((g): g is { path: string; dataUrl: string } => typeof g.dataUrl === "string");
      if (generated?.length) room.picture(`${turnId}:reply`, generated);
      // A follow-up the host already resumed: its running card, with any early events replayed.
      if (res.continuedDelegate) {
        const { taskId, proposal } = res.continuedDelegate;
        const buffered = takeDelegateEvents(taskId);
        dispatch({ type: "delegate", step: "continued", id: newId(), taskId, proposal, buffered });
        for (const e of buffered) noteGrant(itemsRef.current, e);
      }
      const skillName = res.proposedDelegate?.skillName;
      if (skillName) {
        void window.bean.getModelMemory(skillName).then((modelId) => {
          if (modelId) setLastUsedModels((prev) => ({ ...prev, [skillName]: modelId }));
        }, () => {});
        void window.bean.getModelMemory(`effort:${skillName}`).then((eff) => {
          if (eff) setLastUsedEfforts((prev) => ({ ...prev, [skillName]: eff }));
        }, () => {});
      }
      setStatus("idle");
      if (hiddenRef.current) onUnread();
    } catch (err) {
      // Main refuses a document that isn't a real PDF or readable text (or is oversize): say so and unpin it.
      if (doc) addLocalStatus(`${doc.filename} was unpinned: ${ipcError(err)}`, "error");
      unpinFailed();
      lastTurnOkRef.current = false;
      // The room never took it: nothing there shows it.
      if (!itemsRef.current.some((it) => it.id === turnId)) {
        if (!doc) addLocalStatus(ipcError(err), "error", `${turnId}:lost`);
        if (source === "typed" && !sharedRow) refillComposer(message, quote, images);
        if (isConnectionLost(err)) lostRef.current = { id: turnId, text: message, images, quote };
      }
      setStatus({ failed: turnId });
    } finally {
      // A queued turn keeps the chat busy until the effect below hands it off, so nothing sent
      // meanwhile overtakes it.
      if (queuedSendsRef.current.length === 0 && !(lastTurnOkRef.current && typedQueueRef.current.some((m) => !m.unsent))) {
        busyRef.current = false;
        setBusy(false);
      }
      if (beanTurnRef.current?.id === turnId) setBeanTurn(undefined);
      setTurnsSettled((n) => n + 1);
    }
  };
  sendRef.current = sendMessage;
  // A queued turn starts only once the one before it has settled.
  // Internal turns (delegate results) go first; typed ones only after a success — after a failure
  // they go back to the composer, even while an internal turn still runs.
  useEffect(() => {
    // An unreachable core counts as a failure: the next send would only fail too.
    if (!lastTurnOkRef.current || coreOffline(coreStatusNow())) { lastTurnOkRef.current = false; returnQueued(); }
    const next = queuedSendsRef.current.shift();
    const typed = next || !lastTurnOkRef.current ? undefined : typedQueueRef.current.find((m) => !m.unsent);
    if (!next && !typed) {
      // The hold `finally` kept for a typed turn whose queue emptied since (handed back): let go of it.
      if (!beanTurnRef.current && busyRef.current) { busyRef.current = false; setBusy(false); }
      return;
    }
    busyRef.current = false;
    setBusy(false); // the send below takes the turn straight back (or leaves it free if it sends nothing)
    if (next) { void sendRef.current(next.text, next.display, true, undefined, next.source, next.settledTask, undefined, undefined, undefined, undefined, next.ref); return; }
    const doc = takeQueuedPdf(typed!.id);
    dispatch({ type: "bean", step: "dequeue", ids: [typed!.id] });
    // Its bubble's id carries on as the turn's, so a Reply made to the queued bubble still finds it.
    void sendRef.current(typed!.text, undefined, false, typed!.images, "typed", undefined, typed!.quote, typed!.id,
      typed!.coRecipients && { coRecipients: typed!.coRecipients }, doc);
  }, [turnsSettled]);

  // Queued messages back to the composer, above any newer draft (the refill). One whose images or
  // quote don't fit beside the draft's stays (renderer-only, like the queue) as a "Not sent" bubble
  // and comes back once you've sent that draft. `empty` = the composer was just cleared by a send.
  // `unsentOnly` = leave messages still waiting their turn in the queue.
  const returnQueued = (empty = false, unsentOnly = false): void => {
    const queued = typedQueueRef.current;
    if (queued.length === 0) return;
    let room = MAX_IMAGES_PER_MESSAGE - (empty ? 0 : stagedRef.current);
    let quoteFree = empty || quoteRef.current === undefined;
    const back: QueuedMessage[] = [];
    const unsent: string[] = [];
    const stranded: QueuedMessage[] = [];
    for (const m of queued) {
      if (unsentOnly && !m.unsent) continue;
      // Bean's leg of a shared row (#1513): its siblings have it, so it stays put with Bean's recovery.
      if (m.coRecipients) { stranded.push(m); continue; }
      const n = m.images?.length ?? 0;
      if (n > room || (m.quote && !quoteFree)) { unsent.push(m.id); continue; }
      room -= n;
      if (m.quote) quoteFree = false;
      back.push(m);
    }
    dispatch({ type: "bean", step: "dequeue", ids: [...back, ...stranded].map((m) => m.id), unsent });
    for (const m of stranded) { takeQueuedPdf(m.id); strandBeanLeg(); }
    if (back.length === 0) return;
    const images = back.flatMap((m) => m.images ?? []);
    const quote = back.find((m) => m.quote)?.quote;
    setRefill({ text: back.map((m) => m.text).join("\n\n"), ...(images.length ? { images } : {}), ...(quote ? { quote } : {}) });
    // Its document is staged again while it is still the chat's; one replaced or unpinned since is asked for.
    for (const { id } of back) {
      const doc = takeQueuedPdf(id);
      if (doc && pdfRef.current?.data === doc.data) setPdf({ ...doc, sent: false });
      else if (doc) addLocalStatus(pdfAskAgain(doc.filename), "info");
    }
  };

  // Bean's leg of a shared row that won't run now (the turn before it failed or stopped, #1513): the room never had Bean as
  // a recipient of it.
  const strandBeanLeg = (): void => addLocalStatus(`${beanNameRef.current} didn't answer this — the turn before it didn't finish.`, "error");
  /** A line only this window shows; a chat's facts are the room's to write. */
  const addLocalStatus = (text: string, tone: "info" | "error", id = newId()): void => addLocal({ kind: "status", id, text, tone });
  /** Ended here, and its child not known to be gone yet: nothing goes to that agent until then. */
  const stoppingRef = useRef(new Map<LiveCli, string>());
  const stillStopping = (agent: LiveCli): boolean => !livesRef.current[agent] && stoppingRef.current.has(agent);
  // End one agent's session (End, a project change, a close). A session still starting is stopped once its id arrives
  // (startSession). The room says it ended, with Continue live, once the child is gone.
  const endSession = (agent: LiveCli, handBackSelf = true): void => {
    const l = livesRef.current[agent];
    if (!l) return;
    setLive(agent, undefined);
    // Home's destination lasts while sessions are open (5A): once the last ends, the next launch asks
    // again, offering this one.
    if (homeRef.current && openLives().length === 0) {
      scratchOverrideRef.current = false;
      setProjectState({ status: "unset", suggestion: l.projectPath });
    }
    inflightRef.current.delete(agent);
    endGrant(); // End closes the task: follow-ups get a card again
    if (handBackSelf) handBack(l); // what it never accepted goes back to the composer
    if (l.sessionId) { window.bean.liveStop(l.sessionId, mountId); stoppingRef.current.set(agent, l.sessionId); }
  };
  const endAll = (): void => {
    const list = openLives();
    // A fan-out row rides on several sessions: each id once.
    handBackRows([...new Set(list.flatMap((l) => l.rows))]);
    for (const l of list) refuseLegs(l, "you ended its session");
    for (const l of list) endSession(l.agent, false);
  };

  // Who you talk to (#1452): a switch never ends a sibling session. The chat's project stays pinned
  // while any session is open; otherwise it is the agent's remembered one. Model/effort are per agent.
  const switchMode = (next: AgentId): void => {
    if (next === modeRef.current) return;
    setMode(next);
    if (!isLiveAgent(next)) return;
    const pdfPath = next === botHeldRef.current ? undefined : takePendingPdf(); // #1589: no local path into Discord
    if (pdfPath) setRefill({ text: pdfPath });
    // The agent's remembered picks, checked against what's configured now.
    const pick = picksRef.current[next];
    // The chat's project, once a session ran or you picked one, stays put (#1452): a switch restores an
    // agent's remembered project only in a chat that has none yet.
    const project = openLives().length === 0 ? validProject(projects, pick?.project) : undefined;
    if (project !== undefined) suggestProject(project);
    const resolved = resolveAgentSelection(runModels, next, pick?.model, undefined, pick?.efforts);
    setAgentModel(resolved.model ?? "");
    setAgentEffort(resolved.effort);
  };

  // Every open session runs in the chat's one project (#1453): it is locked until End all.
  // false = refused (a session opened meanwhile pins the project): the inline picker then sends nothing.
  const pickProject = (path: string): boolean => {
    if (openLives().length > 0) return false;
    const agent = modeRef.current;
    if (isLiveAgent(agent)) updatePick(agent, { project: path });
    // Even re-picking the shown project is a choice: an agent switch mustn't replace it. Sessions that
    // ran in the old one don't auto-resume here (sendToAgent compares the recorded project).
    establishProject(path);
    return true;
  };
  // An explicit model/effort pick asks for that model: the agent's last session (its own model) isn't reopened.
  const freshNext = (agent: LiveCli): void => {
    const found = resumableReceipt(itemsRef.current, agent, rejectedReceiptsRef.current);
    if (found) rejectedReceiptsRef.current.add(found.sessionId);
  };

  // A session runs on the model/effort it started with: the chip's model/effort controls are disabled meanwhile.
  const pickModel = (model: string): void => {
    const agent = modeRef.current;
    if (!isLiveAgent(agent) || livesRef.current[agent]) return;
    const same = model === agentModelRef.current;
    const resolved = resolveAgentSelection(
      runModels,
      agent,
      model,
      same ? agentEffortRef.current : undefined,
      picksRef.current[agent]?.efforts,
    );
    setAgentModel(resolved.model ?? "");
    setAgentEffort(resolved.effort);
    updatePick(agent, { model: resolved.model ?? "" });
    freshNext(agent);
  };

  const pickEffort = (effort: string | undefined): void => {
    const agent = modeRef.current;
    if (agent === "bean") { setBeanEffort(effort); return; }
    if (!effort || !isLiveAgent(agent) || livesRef.current[agent]) return;
    const resolved = resolveAgentSelection(runModels, agent, agentModelRef.current, effort, picksRef.current[agent]?.efforts);
    setAgentEffort(resolved.effort);
    freshNext(agent);
    if (resolved.model && resolved.effort) {
      updatePick(agent, { efforts: { [resolved.model]: resolved.effort } });
    }
  };

  // After a fresh start the user chose: the next chat (and chatops' next live card, for the model)
  // opens on these. Model, project, then per-model effort, in order; a failed write never fails the session.
  const persistPicks = async (agent: LiveCli, projectPath: string, model: string | undefined, effort: string | undefined): Promise<void> => {
    try {
      await window.bean.setModelMemory(liveModelKey(agent), model ?? "");
      await window.bean.setModelMemory(liveProjectKey(agent), projectPath);
      if (model && effort) await window.bean.setModelMemory(liveEffortKey(agent, model), effort);
    } catch (err) {
      console.error("couldn't remember the agent's picks:", err);
    }
  };

  // `relayed` = whose reply "Let them talk" passes on: no user row. What the agent missed (#1452) is the host's to add, from the room.
  const deliver = async (sessionId: string, agent: LiveCli, text: string, rowId: string, relayed?: LiveCli): Promise<void> => {
    // A fan-out leg (#1512): this try's answer only counts while it is still the leg's attempt.
    const attempt = fansRef.current.get(rowId)?.legs.get(agent)?.attempt;
    const batch: Batch = { consumed: false, ...(relayed ? { rowless: true as const } : {}) };
    batches(agent).push(batch);
    let lost = false;
    const res = await window.bean.liveSend(sessionId, text, mountId, undefined, liveRow(rowId, relayed))
      .catch(() => { lost = true; return { error: "Couldn't reach the agent session." }; });
    if ("error" in res && attempt !== undefined) {
      // A lost answer may still have landed: said so, never retried or handed back (its batch stays for a pickup).
      if (lost) { settleFan(rowId, agent, attempt, "unknown", res.error); return; }
      const list = batches(agent);
      if (list.includes(batch)) list.splice(list.indexOf(batch), 1);
      settleFan(rowId, agent, attempt, "refused", res.error);
      return;
    }
    if ("error" in res) {
      const list = batches(agent);
      if (list.includes(batch)) list.splice(list.indexOf(batch), 1);
      // Refused: the message never reached it — out of the transcript, back to the composer.
      handBackRows([rowId]);
      addLocalStatus(res.error, "error");
      return;
    }
    // Accepted once liveSend succeeds — or, for an unconfirmed reopen, mark delivered so `session` accepts only these.
    const now = livesRef.current[agent];
    if (attempt !== undefined) {
      settleFan(rowId, agent, attempt, !now?.continuing || now.receipt ? "accepted" : "delivered");
      // Another attempt's answer (a Retry replaced it): nothing of it reaches the transcript.
      if (fansRef.current.get(rowId)?.legs.get(agent)?.attempt !== attempt || now?.sessionId !== sessionId) return;
    } else if (!now?.continuing || now.receipt) unacceptedRef.current.delete(rowId);
    else {
      const entry = unacceptedRef.current.get(rowId);
      if (entry) entry.delivered = true;
    }
    // A passed-on reply has no row to tell a late answer by: its batch is gone once its turn ended.
    const over = relayed !== undefined && !batches(agent).includes(batch);
    const l = livesRef.current[agent];
    if (l?.sessionId === sessionId && !over) setLive(agent, { ...l, busy: true });
  };

  // The user rows this window sent, as the host needs them to put them in the chat's room.
  const sentRowsRef = useRef(new Map<string, NonNullable<LiveRef["row"]>>());
  const addUserRow = (row: Extract<ChatItem, { kind: "user" }>): void => {
    const { id, text, display, quote, source, images } = row;
    sentRowsRef.current.set(id, { text, ...(display ? { display } : {}), ...(quote ? { quote } : {}), ...(source === "skill" ? { skill: true } : {}) });
    if (images?.length) room.picture(id, images);
  };
  const liveRow = (id: string, relayed?: LiveCli): LiveRef => {
    const row = sentRowsRef.current.get(id);
    return { userRowId: id, ...(row ? { row } : {}), ...(relayed ? { relayed } : {}) };
  };

  // The opening turn: the transcript so far is handed over (main quotes the tail), then the text.
  // `display` = the transcript's short label for a composed skill prompt (also main's run-log label).
  // `persist` = the user chose this start (chip/slash), so its picks are remembered once it starts.
  // `typed` = the text is the user's own composer text; a hand-off offer's instruction is Bean's
  // wording, so its row is `skill` (never citable for memory). `refill` = what goes back to the
  // composer if the host refuses the start (LIVE_CAP_REACHED, a pinned project): the draft is kept.
  // `fanRow` = a fan-out row already in the transcript (#1512): this start is its leg for `agent`. `cardId` = the offer it takes up.
  const startSession = async (agent: LiveCli, text: string, display?: string, persist = false, typed = false, quote?: ChatQuote, refill?: string, fanRow?: string, cardId?: string): Promise<void> => {
    // The chip's model is the addressee's: an agent a fan-out reaches starts on its own remembered picks.
    const own = agent === modeRef.current;
    const { model, effort } = resolveAgentSelection(runModels, agent, own ? agentModelRef.current : picksRef.current[agent]?.model,
      own ? agentEffortRef.current : undefined, picksRef.current[agent]?.efforts);
    // The ask carries the image paths (and a quote); the transcript and the run-log label stay label-only.
    const ask = agentText(agent, text, quote, fanRow);
    const label = display ?? (ask !== text ? text.slice(0, LABEL_LIMIT) : undefined);
    const l: LiveState = {
      // A sibling's open session pins the project (#1452): its own, never the chip's later picks.
      key: newId(), agent, projectPath: openLives()[0]?.projectPath ?? projectPathOf(projectStateRef.current),
      ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      turns: 0, busy: true, queued: [], rows: [],
    };
    setLive(agent, l);
    inflightRef.current.set(agent, [{ consumed: false }]);
    const userId = fanRow ?? newId();
    l.rows.push(userId);
    const attempt = fanRow ? attachLeg(fanRow, agent, l, l.key) : undefined;
    if (!fanRow) {
      talkRef.current = newRound(talkRef.current);
      unacceptedRef.current.set(userId, refill !== undefined ? { text: refill, ...(quote ? { quote } : {}) } : {});
      addUserRow({ kind: "user", id: userId, text, ...(display ? { display } : {}), ...(quote ? { quote } : {}), source: typed ? "live" : "skill", pending: { [agent]: l.key }, to: agent, at: new Date().toISOString() });
    }
    const chatId = roomChat(label ?? text);
    const res: LiveStartResult = await viaRoom(chatId, window.bean.liveStart(
      // requestId = this start's key: a remote shell that loses the reply in a reconnect pairs the start by it.
      { chatId, ...liveRow(userId), ...spinRef(), ...offRecord(), ...(cardId ? { cardId } : {}), agent, projectPath: l.projectPath, ask, requestId: l.key, ...(label ? { label } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
      mountId,
    ))
      .catch(() => ({ error: `${AGENT_NAMES[agent]} couldn't start.` }));
    if ("error" in res) {
      // Nothing was sent: its messages go back to the composer rather than sit in the transcript. A
      // crash during startup already reported itself through the ended event.
      handBack(l, res.error);
      if (livesRef.current[agent]?.key === l.key) {
        setLive(agent, undefined);
        inflightRef.current.delete(agent);
        // A fan-out leg's refusal row says it, and so does a room that goes on.
        if (!fanRow && !room.view()) addLocalStatus(res.error, "error");
      }
      return;
    }
    unacceptedRef.current.delete(userId);
    if (fanRow && attempt) settleFan(fanRow, agent, attempt, "accepted");
    knownSessionsRef.current.add(res.sessionId);
    // Admitted: only now is this the chat's destination (a refused start leaves it as it was).
    if (projectStateRef.current.status === "unset") establishProject(l.projectPath);
    if (persist) void persistPicks(agent, l.projectPath, model, effort);
    const cur = livesRef.current[agent];
    if (cur?.key !== l.key) { window.bean.liveStop(res.sessionId, mountId); return; } // ended while starting
    setLive(agent, { ...cur, sessionId: res.sessionId, queued: [] });
    for (const q of cur.queued) await deliver(res.sessionId, agent, q.text, q.rowId);
  };

  // Reopen an ended session of `agent` from its receipt (Continue live, or `@agent` auto-resume #1452).
  // Registered before the await, so sends queue on it; nothing runs until the first one. A refusal
  // says so, hands back what was typed for it, and the next `@agent` starts fresh — never silently.
  // The host's answer is a configured project or its scratch workspace (`scratch`); any other directory
  // (a removed project) is refused, said so. `expect` (auto-resume): the chat's project (chat terms, "" = scratch) the reopened session must have run
  // in — checked on the host's answer, before anything is sent; a mismatch is refused, said so.
  const resumeSession = async (receipt: string, agent: LiveCli, projectPath: string, expect?: string): Promise<boolean> => {
    const l: LiveState = { key: newId(), agent, projectPath, turns: 0, busy: false, queued: [], continuing: true, resumedFrom: receipt, rows: [] };
    setLive(agent, l);
    const res = await window.bean.liveResume(receipt, mountId).catch(() => ({ error: `${AGENT_NAMES[agent]} couldn't start.` }));
    const typed = (): boolean => l.rows.some((id) => unacceptedRef.current.get(id)?.text !== undefined);
    if ("error" in res) {
      if (livesRef.current[agent]?.key === l.key) {
        setLive(agent, undefined);
        rejectedReceiptsRef.current.add(receipt);
        addLocalStatus(`${res.error} ${typed() ? freshStart(agent) : `@${agent} starts a fresh one.`}`, "error");
      }
      handBack(l);
      return false;
    }
    knownSessionsRef.current.add(res.sessionId);
    const cur = livesRef.current[agent];
    if (cur?.key !== l.key) { window.bean.liveStop(res.sessionId, mountId); return true; } // ended while starting
    // Lazy: nothing has spawned yet, so a session from another project is stopped before it runs anything.
    const ran = res.scratch ? "" : known(res.projectPath) ? res.projectPath : undefined;
    const fits = res.agent === agent && ran !== undefined && (expect === undefined || ran === expect);
    if (!fits) {
      window.bean.liveStop(res.sessionId, mountId);
      setLive(agent, undefined);
      rejectedReceiptsRef.current.add(receipt);
      const where = ran === undefined
        ? `${res.projectPath}, which isn't a configured project`
        : `${projectLabel(ran)}, not in this chat's ${projectLabel(expect!)}`;
      // The host reopened another CLI's run than asked (#1512 checks both): never sent to.
      const what = res.agent !== agent ? `That session isn't ${AGENT_NAMES[agent]}'s.` : `${AGENT_NAMES[agent]}'s last session ran in ${where}.`;
      addLocalStatus(`${what} ${typed() ? freshStart(agent) : `@${agent} starts a fresh one.`}`, "error");
      handBack(l);
      return false;
    }
    setLive(agent, { ...cur, sessionId: res.sessionId, projectPath: ran, ...(res.model ? { model: res.model } : {}), queued: [] });
    // Its `started` came before this reply and was dropped, so a linked chat asks again which session Discord steers (#1583).
    if (bindingRef.current) attachBound();
    // The chip follows the project it reopened in; one Bean doesn't know is its scratch.
    establishProject(ran);
    for (const q of cur.queued) await deliver(res.sessionId, agent, q.text, q.rowId);
    return true;
  };
  const freshStart = (agent: LiveCli): string => `Send it again to start a fresh ${AGENT_NAMES[agent]} session.`;
  const projectLabel = (p: string): string => projects.find((x) => x.path === p)?.name ?? (p ? p : "scratch");
  // Messages no agent accepted leave the transcript (no handoff may quote them) and go back to the
  // composer, quote included — by id, not by `pending` (a per-turn CLI reports pickup before it finds a
  // resumed id refused).
  const handBackRows = (ids: readonly string[]): void => {
    const pos = new Map(itemsRef.current.map((it, i) => [it.id, i]));
    const ordered = [...ids].sort((a, b) => (pos.get(a) ?? Infinity) - (pos.get(b) ?? Infinity));
    const back = ordered.flatMap((id) => {
      const draft = unacceptedRef.current.get(id);
      if (!draft) return [];
      unacceptedRef.current.delete(id);
      return [{ id, ...draft }];
    });
    if (!back.length) return;
    talkRef.current.paused = true; // the message that started the round never got there
    const texts = back.flatMap((b) => (b.text !== undefined ? [b.text] : []));
    const quote = back.find((b) => b.quote)?.quote;
    if (texts.length) refillComposer(texts.join("\n\n"), quote);
  };
  const refillComposer = (text: string, quote?: ChatQuote, images?: ImageAttachment[]): void => {
    const prior = pendingRefillRef.current;
    const mergedQuote = prior?.quote ?? quote;
    const mergedImages = [...(prior?.images ?? []), ...(images ?? [])];
    const merged = { text: prior ? `${prior.text}\n\n${text}` : text, ...(mergedImages.length ? { images: mergedImages } : {}), ...(mergedQuote ? { quote: mergedQuote } : {}) };
    pendingRefillRef.current = merged;
    setRefill(merged);
  };
  // A session going away: its unaccepted messages come back, the rest stop waiting.
  const handBack = (l: LiveState, reason = "its session ended"): void => {
    handBackRows(l.rows);
    refuseLegs(l, reason);
  };

  // --- Multi-`@` fan-out (#1512). A leg attaches to a session (its key and, for a fresh start, the
  // start's requestId), then settles: accepted on admission (fresh start), on the send's ack (open
  // session) or on ack + receipt in either order (a reopen); refused when the host says no or its
  // session goes first; unknown when the answer was lost.
  const attachLeg = (rowId: string, agent: LiveCli, l: LiveState, requestId?: string): string | undefined => {
    const leg = fansRef.current.get(rowId)?.legs.get(agent);
    if (!leg) return undefined;
    leg.sessionKey = l.key;
    if (requestId) leg.requestId = requestId;
    return leg.attempt;
  };
  // Legs riding on `l` that it never accepted: refused, `reason` said on their row.
  const refuseLegs = (l: LiveState, reason: string): void => {
    for (const id of new Set(l.rows)) {
      const leg = fansRef.current.get(id)?.legs.get(l.agent);
      if (leg?.sessionKey === l.key && (leg.phase === "awaiting" || leg.phase === "delivered")) settleFan(id, l.agent, leg.attempt, "refused", reason);
    }
  };
  const settleFan = (rowId: string, agent: LiveCli, attempt: string, phase: DeliveryPhase, reason?: string): void => {
    const fan = fansRef.current.get(rowId);
    const legs = fan && settleLeg(fan.legs, agent, attempt, phase, reason);
    if (!fan || !legs) return; // another attempt's answer, or already settled
    fan.legs = legs;
    if (phase === "unknown") {
      addLocalStatus(`Delivery unknown — ${AGENT_NAMES[agent]} may not have this message (${(reason ?? "no answer").replace(/\.$/, "")}). Check its reply before sending it again.`, "error");
      return;
    }
    if (phase !== "refused") return;
    if (allRefused(legs) && !fan.bean) {
      // Nobody got it: the row left the transcript and the draft comes back — once. (Bean's own turn
      // keeps a mixed row, #1513: only the agents' Retry rows.)
      if (!refilledRef.current.has(rowId)) {
        refilledRef.current.add(rowId);
        refillComposer(fan.typed, fan.quote, fan.images);
        // Its PDF comes back pinned unless another took its place meanwhile.
        if (fan.pdf && !pdfRef.current) setPdf({ ...fan.pdf, sent: false });
      }
    }
  };
  // One leg out: the original ask (with who else has it) to `agent`, over its open session, a reopen
  // or a fresh start — sendToAgent's own routing.
  const launchLeg = (rowId: string, agent: LiveCli): void => {
    const fan = fansRef.current.get(rowId);
    if (fan) sendToAgent(agent, fanFrame(fan.ask, agent, fan.bean ? ["bean", ...fan.agents] : fan.agents), fan.display, fan.typed, fan.quote, rowId);
  };
  // The project a launch from this chat goes to now (an open session's pin, else the chosen one).
  const launchProject = (): string => openLives()[0]?.projectPath ?? projectPathOf(projectStateRef.current);
  // What an agent gets for `text`: the quote ahead of it, then image paths — a fan-out leg only its own
  // words' labels attached for the row's recipients (#1513), anything else every mapped label.
  const agentText = (agent: LiveCli, text: string, quote?: ChatQuote, fanRow?: string): string => {
    const quoted = quote ? agentQuoted(quote, text) : text;
    const fan = fanRow ? fansRef.current.get(fanRow) : undefined;
    return fan ? legText(quoted, fan.own, imageLabelsRef.current, agent, fan.staged) : withImagePaths(quoted, imageLabelsRef.current);
  };
  // A multi-`@` send, pre-flighted (#1512, #1513): one shared row; each live agent sent it at once and,
  // with `@bean`, Bean's own turn on that same row (queued behind a running one). A `/skill` is composed
  // once; Bean's image chips are staged once (Bean keeps the bytes, the agents get labels); a pending
  // PDF goes to Bean as the file and to the agents as its path (a skill's, as part of its parameter).
  // Everything is prepared and measured before anything goes: a failed staging or a too-long final text
  // holds the send, so the composer keeps the draft.
  const fanOut = async (to: AgentId[], ask: string, typed: string, quote?: ChatQuote, images?: ImageAttachment[]): Promise<SendVerdict> => {
    const agents = to.filter(isLiveAgent);
    const bean = to.includes("bean");
    const slash = resolveSlash(ask, agents[0]!, { skills });
    const skill = slash?.kind === "skill" ? skills.find((x) => x.name === slash.name) : undefined;
    const rest = slash?.kind === "skill" ? slash.rest : ask;
    const text = skill ? composePrompt(skill, rest) : ask;
    const display = skill ? `▶ ${skill.name}${rest ? ` — ${rest}` : ""}` : undefined;
    const held = (hint: string): SendVerdict => ({ kind: "held", reason: "blocked", hint });
    const pending = unsentPdf(); // as it was on Enter, before anything is awaited
    let own = rest;
    const staged: number[] = [];
    if (images?.length && !skill) {
      let paths: string[];
      try {
        paths = await Promise.all(images.map(stageImage));
      } catch {
        return held(`Couldn't attach the image${images.length === 1 ? "" : "s"} for ${agents.map((a) => AGENT_NAMES[a]).join(", ")} — nothing was sent.`);
      }
      paths.forEach((path, i) => {
        const img = images[i]!;
        const label = labelImage(path, own, agents[0]!, `data:${img.mimeType};base64,${img.data}`);
        staged.push(Number(/\d+/.exec(label)![0]));
        own = insertDroppedPath(own, label, own.length, own.length).value;
      });
      own = own.trimEnd();
    }
    // Still this chat's to send: it may have been continued or saved away while the images staged.
    if (readOnly()) return held("This chat changed while the images were attached — nothing was sent.");
    if (unsentPdf() !== pending) return held("The attached document changed while the images were attached — nothing was sent. Send again to include what's attached now.");
    const withPath = pending?.path ? `${pending.path} ${own}` : own;
    const legAsk = skill ? composePrompt(skill, withPath) : withPath;
    // Measured as each agent will get it, after staging, the quote and the framing.
    const long = agents.map((a) => {
      const framed = fanFrame(legAsk, a, to);
      return legText(quote ? agentQuoted(quote, framed) : framed, own, imageLabelsRef.current, a, staged).length;
    }).find((n) => n > ASK_LIMIT);
    if (long) return held(`That message is too long to send (${long} of ${ASK_LIMIT} characters).`);
    // Agents only: the PDF leaves Bean (its path, said once). With Bean it is Bean's now: pinned as sent, so
    // a later send can't take it while Bean's leg waits — and that leg carries this file as its own.
    if (!bean) takePendingPdf();
    else if (pending) setPdf({ ...pending, sent: true });
    const rowId = newId();
    const queued = bean && busyRef.current;
    fansRef.current.set(rowId, {
      agents, bean, ask: legAsk, own, ...(display ? { display } : {}), typed, ...(quote ? { quote } : {}), project: launchProject(),
      staged, ...(images?.length ? { images } : {}), ...(pending && !bean ? { pdf: pending } : {}),
      legs: new Map(agents.map((a) => [a, { attempt: newId(), phase: "awaiting" as const }])),
    });
    addUserRow({
      kind: "user", id: rowId, text: bean ? text : legAsk, ...(display ? { display } : {}), ...(quote ? { quote } : {}),
      source: skill ? "skill" : "typed", targets: to, at: new Date().toISOString(),
      ...(bean && images?.length && !skill ? { images: images.map((i) => `data:${i.mimeType};base64,${i.data}`) } : {}),
      ...(bean && pending ? { pdf: { name: pending.filename, size: pending.size } } : {}),
      ...(queued ? { beanQueued: true as const } : {}),
    });
    talkRef.current = newRound(talkRef.current);
    for (const a of agents) launchLeg(rowId, a);
    if (!bean) return SENT;
    const beanImages = images?.length && !skill ? images : undefined;
    if (queued) {
      enqueueTyped({ id: rowId, text, ...(beanImages ? { images: beanImages } : {}), ...(quote ? { quote } : {}), coRecipients: agents }, pending);
    } else {
      void sendMessage(text, display, false, beanImages, skill ? "skill" : "typed", undefined, quote, rowId, { coRecipients: agents }, pending);
    }
    return SENT;
  };
  // A refused leg's Retry: rechecked like a send (enabled, not stopping, a destination), then the
  // original ask goes to that agent only, as a new attempt.
  const retryDelivery = (statusId: string): void => {
    const row = itemsRef.current.find((it) => it.id === statusId);
    const target = row?.kind === "status" ? row.deliveryRetry : undefined;
    const fan = target && fansRef.current.get(target.rowId);
    if (!target || !fan || fan.legs.get(target.agent)?.phase !== "refused" || !itemsRef.current.some((it) => it.id === target.rowId)) return;
    const { agent, rowId } = target;
    const name = AGENT_NAMES[agent];
    if (readOnly()) return; // read-only: it lives in Discord now
    const gate = projectGate({
      liveTargets: [agent], openCount: openLives().length, reusingExistingOnly: livesRef.current[agent] !== undefined,
      state: projectStateRef.current, projectsStatus: projectsStatusRef.current, projects: gateProjects(), explicitScratchOverride: scratchOverrideRef.current,
    });
    const blocked = !clis.includes(agent) ? `${name} isn't installed or is turned off in Settings.`
      : stillStopping(agent) ? `${name} is still stopping — Retry in a moment.`
      : gate !== "ready" ? `Pick a project for ${name} first (send it a message), then Retry.`
      : launchProject() !== fan.project ? `This chat is in ${projectLabel(launchProject())} now, not ${projectLabel(fan.project)} where that was sent — send it to ${name} again instead.`
      : undefined;
    if (blocked) { addLocalStatus(blocked, "error"); return; }
    fan.legs = new Map(fan.legs).set(agent, { attempt: newId(), phase: "awaiting" });
    launchLeg(rowId, agent);
  };

  // Typed composer text in agent mode (or a `/skill` composed from it: `display` is its label,
  // `typed` the command as typed, which a refused start or resume hands back). Only this path reaches
  // an agent — loopbacks, Bean-mode skill prompts and Save to notes call sendMessage directly, so
  // they always stay Bean turns. No open session of that CLI: its latest ended one resumes (#1452),
  // else a fresh one starts with the chat handed over.
  // `fanRow` = a fan-out row's leg (#1512): it rides that row, and a refusal is the leg's, not a refill.
  const sendToAgent = (agent: LiveCli, text: string, display?: string, typed = text, quote?: ChatQuote, fanRow?: string): void => {
    const refuse = (msg: string, tone: "info" | "error"): void => {
      const attempt = fanRow ? fansRef.current.get(fanRow)?.legs.get(agent)?.attempt : undefined;
      if (fanRow) { if (attempt) settleFan(fanRow, agent, attempt, "refused", msg); return; }
      addLocalStatus(msg, tone);
      setRefill({ text: typed, ...(quote ? { quote } : {}) });
    };
    // The Discord bot still runs this thread's session (#1588): a message to it steers it there (#1589); other
    // agents wait until it's moved here; Bean turns are unaffected.
    const held = botHeldRef.current;
    if (held) {
      if (agent !== held || fanRow) { refuse(`${botHeldText(held)} — Continue live here first to bring other agents into this chat.`, "info"); return; }
      // Discord echoes it in the thread: only the owner's own typed words go — never a skill body, a note or a quote.
      if (display !== undefined || quote || text !== typed) {
        const why = `${botHeldText(held)} — only plain messages reach it there. Continue live here to send that.`;
        // A generated body (a /skill's prompt, an added note) never refills the composer: only what was typed.
        if (display !== undefined) addLocalStatus(why, "info"); else refuse(why, "info");
        return;
      }
      void window.bean.liveBotSteer(typed, mountId).then(
        (r) => ("error" in r ? refuse(r.error, "error") : undefined),
        () => refuse("Couldn't reach the Discord bot — nothing was sent.", "error"),
      );
      return;
    }
    if (stillStopping(agent)) { refuse(`${AGENT_NAMES[agent]} is still stopping — send that again in a moment.`, "info"); return; }
    if (!livesRef.current[agent]) {
      const found = resumableReceipt(itemsRef.current, agent, rejectedReceiptsRef.current);
      // Its last session ran in another project than the chat is on now: a fresh one here, said so.
      const here = chatProject(openLives()[0]?.projectPath ?? projectPathOf(projectStateRef.current));
      // A session recorded in a project that's no longer configured never matches scratch ("").
      if (found?.project && !chatProject(found.project) && here === "") {
        rejectedReceiptsRef.current.add(found.sessionId);
        refuse(`${AGENT_NAMES[agent]}'s last session ran in ${found.project}, which isn't configured anymore. ${freshStart(agent)}`, "error");
        return;
      }
      if (found?.project !== undefined && found.project !== here) {
        addLocalStatus(`${AGENT_NAMES[agent]}'s last session here ran in ${projectLabel(found.project)} — starting a fresh one in ${projectLabel(here)}.`, "info");
        void startSession(agent, text, display, true, true, quote, typed, fanRow);
        return;
      }
      // A session with no recorded project (an older chat's) can't be matched to this one: fresh, said so.
      if (found && found.project === undefined && here === "") {
        addLocalStatus(`${AGENT_NAMES[agent]}'s earlier session here isn't tied to a project — starting a fresh one. Continue live on its row reopens it.`, "info");
        void startSession(agent, text, display, true, true, quote, typed, fanRow);
        return;
      }
      if (!found) { void startSession(agent, text, display, true, true, quote, typed, fanRow); return; }
      void resumeSession(found.sessionId, agent, here, here);
    }
    const l = livesRef.current[agent]!;
    const rowId = fanRow ?? newId();
    l.rows.push(rowId);
    if (fanRow) attachLeg(fanRow, agent, l);
    else {
      talkRef.current = newRound(talkRef.current);
      unacceptedRef.current.set(rowId, { text: typed, ...(quote ? { quote } : {}) });
      const live = l.receipt ? { live: { session: l.receipt.sessionId, project: l.projectPath } } : {};
      addUserRow({ kind: "user", id: rowId, text, ...(display ? { display } : {}), ...(quote ? { quote } : {}), source: "live", pending: { [agent]: l.key }, to: agent, ...live, at: new Date().toISOString() });
    }
    const toAgent = agentText(agent, text, quote, fanRow);
    if (l.sessionId) void deliver(l.sessionId, agent, toAgent, rowId);
    else l.queued.push({ text: toAgent, rowId });
  };

  // Commands parse here only — replies, streamed agent text, loopbacks and skill prompts never
  // pass through this path.
  // `quote` rides with a plain send or a chat skill; commands that start no turn drop it.
  // Only a request that makes the room names the chat (`roomChat`): until then it parks like any unsaved one.
  const nameThread = (title: string): void => {
    if (threadRef.current || unsavableRef.current) return;
    threadRef.current = { id: offRecordThreadRef.current, title };
    onActive(threadRef.current.id);
  };
  const onComposerSend = (raw: string, images?: ImageAttachment[], quote?: ChatQuote): SendVerdict | Promise<SendVerdict> => {
    if (readOnly()) return { kind: "held", reason: "blocked" }; // read-only: it lives in Discord now
    // The project gate (#1511): a send that would launch an agent waits for a seen destination. Same
    // routing the composer's destination strip shows; a bare `@agent` only switches.
    const route = routeOf(raw, modeRef.current);
    // Several recipients (#1512): every one must be able to take it before any is sent — all or nothing.
    if (route.to.length > 1) {
      const live = route.to.filter(isLiveAgent);
      const withBean = route.to.includes("bean");
      // The /skill, resolved once for every target (#1513).
      const slash = live.length ? resolveSlash(route.ask, live[0]!, { skills }) : undefined;
      const skill = slash?.kind === "skill" ? skills.find((x) => x.name === slash.name) : undefined;
      const doc = pdfRef.current;
      const hint = fanBlocker({
        to: route.to, bare: route.bare, enabled: clis, images: !!images?.length,
        skill: slash?.kind === "skill" ? { kind: "skill", name: slash.name, ...(skill?.target ? { target: skill.target } : {}), ...(skill?.browser ? { browser: true } : {}) }
          : slash?.kind === "ambiguous" ? { kind: "ambiguous", slug: slash.slug, names: slash.names }
            : slash?.kind === "unknown" ? { kind: "unknown", slug: slash.slug } : undefined,
        pdfNoPath: withBean && !!doc && !doc.sent && !doc.path,
        exiting: stillStopping,
        askFor: (a) => {
          const own = slash?.kind === "skill" ? slash.rest : route.ask;
          const framed = fanFrame(skill ? composePrompt(skill, own) : own, a, route.to);
          return legText(quote ? agentQuoted(quote, framed) : framed, own, imageLabelsRef.current, a);
        },
      }) ?? (withBean && skill && busyRef.current ? `${beanNameRef.current} is answering — send that /skill once it's done.` : undefined);
      if (hint) return { kind: "held", reason: "blocked", hint };
    }
    const one = route.mentioned && route.to.length === 1 ? route.to[0]! : undefined;
    if (one !== undefined && one !== "bean" && !clis.includes(one)) {
      addLocalStatus(`${AGENT_NAMES[one]} isn't installed or is turned off in Settings.`, "error");
      return { kind: "held", reason: "blocked" };
    }
    // One agent: the same stopping / length checks, before the addressee switches or a thread exists.
    const single = route.to.length === 1 && !route.bare && isLiveAgent(route.to[0]) ? route.to[0] : undefined;
    if (single) {
      const hint = liveBlocker({
        to: [single],
        exiting: stillStopping,
        askFor: (a) => composedAsk(a, route.ask, one !== undefined, quote),
      });
      if (hint) return { kind: "held", reason: "blocked", hint };
    }
    const starting = route.bare ? [] : route.to.filter((a): a is LiveCli => isLiveAgent(a) && clis.includes(a));
    const gate = projectGate({
      liveTargets: starting, openCount: openLives().length, reusingExistingOnly: starting.every((a) => livesRef.current[a] !== undefined),
      state: projectStateRef.current, projectsStatus: projectsStatusRef.current, projects: gateProjects(), explicitScratchOverride: scratchOverrideRef.current,
    });
    if (gate !== "ready") {
      // The picker offers the agent's remembered project first, unless the chat already suggests one.
      const st = projectStateRef.current;
      if (st.status === "unset" && st.suggestion === undefined) suggestProject(validProject(projects, picksRef.current[starting[0]!]?.project));
      return { kind: "held", reason: "gate" };
    }
    // Several recipients: one shared row, each agent sent it at once; who you're addressing stays. Its
    // thread starts only once the send is prepared (a held one names nothing).
    if (route.to.length > 1) return fanOut(route.to, route.ask, raw, quote, images);
    // One `@agent` anywhere (#1450, #1512) switches the addressee first; what's left may be a `/skill`.
    if (one !== undefined) {
      const agent = one;
      // `@claude <ask>` carries a pending PDF in the ask (a bare `@claude` or `@claude /skill`: switchMode refills it).
      // Never into a session the Discord bot holds (#1589): its thread would echo the file's local path.
      const pdfPath = isLiveAgent(agent) && agent !== botHeldRef.current && route.ask && !route.ask.startsWith("/") ? takePendingPdf() : undefined;
      const rest = pdfPath ? `${pdfPath} ${route.ask}` : route.ask;
      switchMode(agent);
      // `@claude <ask>` with Bean image chips: stage them into labels instead of dropping them.
      if (isLiveAgent(agent) && images?.length) { void sendWithImages(agent, rest, images, quote); return SENT; }
      if (!rest) return SENT;
      sendTyped(rest, images, quote);
      return SENT;
    }
    sendTyped(raw, images, quote);
    return SENT;
  };
  // What one agent would get for `ask`, as the send path composes it — a /skill's prompt, a pending PDF's
  // path (`mentioned`: only `@agent <ask>` carries it), the quote, image paths — measured before anything moves.
  const composedAsk = (agent: LiveCli, ask: string, mentioned: boolean, quote?: ChatQuote): string => {
    const slash = resolveSlash(ask, agent, { skills });
    const skill = slash?.kind === "skill" ? skills.find((s) => s.name === slash.name) : undefined;
    const doc = pdfRef.current;
    const pdfPath = mentioned && ask && !ask.startsWith("/") && doc && !doc.sent ? doc.path : undefined;
    const text = skill && slash?.kind === "skill" ? composePrompt(skill, slash.rest) : pdfPath ? `${pdfPath} ${ask}` : ask;
    return withImagePaths(quote ? agentQuoted(quote, text) : text, imageLabelsRef.current);
  };
  // The inline picker's Use Scratch on a failed catalog: this chat's launches go to scratch.
  const useScratch = (): boolean => {
    if (openLives().length > 0) return false;
    scratchOverrideRef.current = true;
    establishProject("");
    return true;
  };

  // A composer submission for the current addressee: a `/skill`, else plain text.
  const sendTyped = (text: string, images?: ImageAttachment[], quote?: ChatQuote): void => {
    const slash = resolveSlash(text, modeRef.current, { skills });
    if (slash?.kind === "ambiguous" || slash?.kind === "unknown") {
      addLocalStatus(slash.kind === "unknown"
        ? `No skill "${slash.slug}" — check the / menu.`
        : `/${slash.slug} matches more than one skill: ${slash.names.map((n) => `"${n}"`).join(", ")} — rename one in Skills.`, "error");
      return;
    }
    if (slash?.kind === "skill") {
      const skill = skills.find((s) => s.name === slash.name)!;
      const label = `▶ ${skill.name}${slash.rest ? ` — ${slash.rest}` : ""}`;
      const live = modeRef.current;
      if (isLiveAgent(live)) {
        // Agent mode: any skill (chat or terminal target) runs in the live session — no card. Its
        // images are `[Image #N]` labels in the text (the composer stages them).
        if (skill.browser && live === "opencode") { addLocalStatus(`"${skill.name}" needs the browser; opencode can't — switch to Claude Code or Codex.`, "error"); return; }
        sendToAgent(live, composePrompt(skill, slash.rest), label, text, quote);
        return;
      }
      if (skill.target !== "chat") {
        if (images?.length) { addLocalStatus(`"${skill.name}" runs as a background agent — it takes text only.`, "error"); return; }
        runTerminalSkill(skill, slash.rest);
        return;
      }
      void sendMessage(composePrompt(skill, slash.rest), label, false, images, "skill", undefined, quote, undefined, undefined, unsentPdf());
      return;
    }
    const agent = modeRef.current;
    if (isLiveAgent(agent)) sendToAgent(agent, text, undefined, text, quote);
    // Bean is answering (#1435): it waits its turn, like a message to a busy agent.
    else if (busyRef.current) {
      const pdf = unsentPdf();
      enqueueTyped({ id: newId(), text: text.trim(), ...(images ? { images } : {}), ...(quote ? { quote } : {}) }, pdf);
      if (pdf) setPdf({ ...pdf, sent: true }); // that message's now: a later send doesn't take it
    } else void sendMessage(text, undefined, false, images, "typed", undefined, quote, undefined, undefined, unsentPdf());
    // The draft that blocked a "Not sent" message is out (sent or queued): the composer has room now.
    if (!isLiveAgent(agent) && typedQueueRef.current.some((m) => m.unsent)) returnQueued(true, true);
  };

  // A note body for an agent: up to MAX_IMAGES_PER_MESSAGE of its images fetched, staged and
  // swapped for labels; the rest keep their refs, with one status line each for failed and over-cap.
  // `warn` posts them, called only once the note is really going to that agent.
  const noteForAgent = async (agent: LiveCli, note: LinkedNote, ask: string): Promise<{ data: string; warn: () => void }> => {
    const { text, failed, over } = await labelNoteImages(note.body, MAX_IMAGES_PER_MESSAGE, async (id) => {
      const img = dataUrlToAttachment((await window.bean.noteImage(id).catch(() => undefined)) ?? "");
      const path = img && await stageImage(img).catch(() => undefined);
      return path && labelImage(path, `${ask}\n${note.body}`, agent);
    });
    return { data: linkedNoteData({ ...note, body: text }), warn: () => noteImageWarnings(agent, failed, over).forEach((w) => addLocalStatus(w.text, w.tone)) };
  };

  // Bean's pending image chips, carried into an agent: each is staged and appended as a label. No
  // ask yet (a bare `@claude`) = the labels go back to the composer for one.
  const sendWithImages = async (agent: LiveCli, rest: string, images: ImageAttachment[], quote?: ChatQuote): Promise<void> => {
    // #1589: images would go into the Discord thread as local paths — not to a session the bot holds.
    if (agent === botHeldRef.current) {
      addLocalStatus(`${botHeldText(agent)} — only plain messages reach it there. Continue live here to send images.`, "info");
      if (rest) setRefill({ text: rest });
      return;
    }
    let paths: string[];
    try {
      paths = await Promise.all(images.map(stageImage));
    } catch {
      addLocalStatus(`Couldn't attach the image for ${AGENT_NAMES[agent]} — attach it again.`, "error");
      if (rest) setRefill({ text: rest });
      return;
    }
    let text = rest;
    paths.forEach((path, i) => {
      const img = images[i]!;
      text = insertDroppedPath(text, labelImage(path, text, agent, `data:${img.mimeType};base64,${img.data}`), text.length, text.length).value;
    });
    if (!rest) { setRefill({ text }); return; }
    const typed = text.trimEnd();
    sendToAgent(agent, typed, undefined, typed, quote);
  };

  // Start on Bean's hand-off offer: the same handoff as `@claude <ask>` (startSession), with the
  // model's instruction as the ask line. Claimed once — a double click can't start two sessions.
  const startOffer = (id: string): void => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "offer" }> => it.kind === "offer" && it.id === id);
    const agent = offerAgent(clis);
    if (!item || !agent || !claimCard(id)) return;
    // Scratch is "" in the window's project state (main maps it back); core sends its real path.
    // The card showed this same launch, resolved before anything ends: open sessions = their pinned
    // project. An offer start isn't remembered.
    const launch = offerLaunch(item.offer.projectPath, agent, picksRef.current, projects, runModels);
    const projectPath = openLives()[0]?.projectPath ?? launch.projectPath;
    endSession(agent); // an older offer's Start replaces that agent's session; siblings stay
    setMode(agent);
    // The card showed this project and you confirmed it: an explicit pick.
    establishProject(projectPath);
    setAgentModel(launch.model ?? "");
    setAgentEffort(launch.effort);
    void startSession(agent, item.offer.instruction, undefined, false, false, undefined, undefined, undefined, id);
  };

  // Continue live on a finished delegate card or an ended live session's row: only the receipt's
  // session id goes to main, which reads the CLI and project from the recorded run. No handoff — the
  // agent has its context, and its first send carries what it missed. The button is hidden while that
  // CLI has a session, which resumeSession registers before its await, so a double click starts one.
  // #1589: Continue live here (the bot still holds it) or Continue live (it ended there): its receipt row's resume —
  // the host moves a bot-held session here first.
  const continueBot = (): void => {
    const agent = botHeldRef.current ?? botEnded;
    if (!agent) return;
    const row = itemsRef.current.findLast((it) => (it.kind === "status" && !it.exiting && it.receipt?.agent === agent) || (it.kind === "delegate" && it.receipt?.agent === agent));
    if (row) continueLive(row.id);
    else addLocalStatus(`There's no ${AGENT_NAMES[agent]} session of record in this chat to continue.`, "error");
  };
  // #1589: Stop / Esc Esc on the session the bot holds — `stop` in its thread, as typed there.
  const stopBotHeld = (): void => {
    void window.bean.liveBotSteer("stop", mountId).then(
      (r) => { if ("error" in r) addLocalStatus(r.error, "error"); },
      () => addLocalStatus("Couldn't reach the Discord bot — the session wasn't stopped.", "error"),
    );
  };
  const continueLive = (id: string): void => {
    const item = itemsRef.current.find((it) => it.id === id);
    const receipt = item?.kind === "delegate" ? item.receipt : item?.kind === "status" && !item.exiting ? item.receipt : undefined;
    const sessionId = receipt?.sessionId;
    const agent = receipt?.agent;
    if (!sessionId || !agent || livesRef.current[agent] || readOnly()) return; // read-only once continued
    // A session the Discord bot holds (#1589) moves here first: the host asks the bot to release it.
    // A placeholder until main answers with the recorded project.
    const projectPath = item?.kind === "delegate" ? item.proposal.projectPath : projectPathOf(projectStateRef.current);
    const prevMode = modeRef.current;
    setMode(agent);
    // A refused button press leaves you with whoever you were talking to.
    void resumeSession(sessionId, agent, projectPath).then((ok) => { if (!ok && modeRef.current === agent) setMode(prevMode); });
  };

  // Stop / Esc Esc: end that agent's running turn, keep the session. Main drops it if that
  // turn already ended (our `turns` is behind), and a false answer clears Stopping at once.
  const interruptTurn = async (agent: LiveCli): Promise<void> => {
    const l = livesRef.current[agent];
    if (!l?.sessionId || !l.busy || l.stopping) return;
    talkRef.current.paused = true;
    setLive(l.agent, { ...l, stopping: true });
    const ok = await window.bean.liveInterrupt(l.sessionId, mountId, l.turns).catch(() => false);
    const cur = livesRef.current[l.agent];
    if (!ok && cur?.key === l.key && cur.stopping) setLive(l.agent, { ...cur, stopping: false });
  };

  // Stop / Esc Esc for Bean's own turn: main aborts it only if this turn is still the one running;
  // its chat() then resolves `stopped` (sendMessage renders the row).
  const stopBeanTurn = (): void => {
    const t = beanTurnRef.current;
    if (!t || t.stopping) return;
    setBeanTurn({ ...t, stopping: true });
    window.bean.chatStop(mountId, t.id);
  };

  // A linked chat's agent sessions outlive its window (#1582): this mount takes back the ones still open
  // on the host, so their pill shows again (what they said while no window held them isn't replayed).
  const attachBound = (): void => {
    if (!(bindingRef.current || room.view()) || caps.support("liveBoundAttach") === "no") return;
    window.bean.liveBoundAttach(mountId).then((r) => {
      if (goneRef.current) return;
      setThreadAgent(r?.threadAgent?.sessionId);
      for (const x of r?.sessions ?? []) {
        knownSessionsRef.current.add(x.sessionId);
        const cur = livesRef.current[x.cli];
        if (cur?.sessionId === x.sessionId) { setLive(x.cli, { ...cur, busy: x.busy, turns: x.turns }); continue; }
        if (cur) continue; // this chat opened its own meanwhile
        const path = x.scratch ? "" : x.projectPath;
        setLive(x.cli, { key: newId(), agent: x.cli, projectPath: path, sessionId: x.sessionId, turns: x.turns, busy: x.busy, queued: [], rows: [], ...(x.receipt ? { receipt: x.receipt } : {}) });
        establishProject(path);
      }
    }, () => {});
  };

  // Steer from Discord (#1583): this linked chat's `agent` session becomes the one Discord steers.
  const steerFromDiscord = (agent: LiveCli): void => {
    const b = bindingRef.current;
    const sessionId = livesRef.current[agent]?.sessionId;
    if (!b || !sessionId) return;
    window.bean.liveBoundSelect(sessionId, b.generation, mountId).then((r) => {
      if (!goneRef.current && bindingRef.current === b && "threadAgent" in r) setThreadAgent(r.threadAgent.sessionId);
    }, () => {});
  };

  const onLiveEvent = (e: LiveEvent): void => {
    if (e.type !== "output" && e.type !== "text") readWorkRef.current();
    const agent = e.agent;
    const l = livesRef.current[agent];
    // A fresh start claims only its own `started` (requestId = its key), never an older same-agent one
    // (a remote core's replay). A Continue live binds only from its own liveResume reply (sends queue
    // until then): its `started` carries no requestId to tell it from an older resume's.
    if (e.type === "started" && l && !l.sessionId && !l.continuing && e.requestId === l.key) {
      knownSessionsRef.current.add(e.sessionId);
      setLive(agent, { ...l, sessionId: e.sessionId });
    }
    // A plan's agent step (#1456): the host opened this session for the plan (no request of ours) — adopt
    // it, so its turns stream here and an @agent message goes to it (which pauses the plan).
    if (e.type === "started" && !l && e.requestId === undefined && planAgentRef.current === agent) {
      knownSessionsRef.current.add(e.sessionId);
      // Only host-confirmed scratch becomes ""; any real project path stays intact even before the
      // renderer's project list catches up (or if refreshing the list fails).
      const path = e.scratch ? "" : e.projectPath;
      setLive(agent, { key: newId(), agent, projectPath: path, sessionId: e.sessionId, turns: 0, busy: true, queued: [], rows: [] });
      establishProject(path);
      if (path && !projects.some((x) => x.path === path)) {
        loadProjectsCatalog();
      }
    }
    // Started from the linked Discord thread (#1586): no request of ours — attaching adopts it ("on this Mac").
    if (e.type === "started" && e.requestId === undefined && bindingRef.current && !knownSessionsRef.current.has(e.sessionId)) {
      attachBound();
      return;
    }
    if (e.type === "ended" && stoppingRef.current.get(agent) === e.sessionId) stoppingRef.current.delete(agent);
    if (!knownSessionsRef.current.has(e.sessionId)) return;
    // A session opening or closing in a linked chat can change which one Discord steers (#1583): ask again.
    if (bindingRef.current && (e.type === "started" || e.type === "ended")) attachBound();
    // A Continue live opens lazily — nothing runs until the first send (deliver opens the bubble).
    if (e.type === "started" && livesRef.current[agent]?.continuing) return;
    // This CLI's current session, if the event is its own (a late one from an ended session only closes bubbles).
    const cur = livesRef.current[agent]?.sessionId === e.sessionId ? livesRef.current[agent] : undefined;
    if (e.type === "consumed") {
      if (!cur) return;
      // The sends it picked up — their catch-up belongs to the turn now running.
      const took = batches(agent).filter((x) => !x.consumed).slice(0, e.count);
      for (const b of took) b.consumed = true;
      return;
    }
    if (e.type === "turn" && hiddenRef.current) onUnread();
    if (cur && e.type === "turn") inflightRef.current.set(agent, batches(agent).filter((b) => !b.consumed)); // sends still waiting stay for their own turn
    if (cur && e.type === "ended") inflightRef.current.delete(agent);
    const ok = e.type === "turn" && !e.failed && !e.interrupted && cur !== undefined;
    if (cur && e.type === "turn") talkRef.current = turnEnded(talkRef.current, agent, ok ? e.result : "");
    if (cur && e.type === "ended" && e.reason !== "ended") talkRef.current.paused = true; // an idle timeout isn't a stop
    if (!cur) return;
    if (e.type === "turn") setLive(agent, { ...cur, turns: cur.turns + 1, busy: false, stopping: false });
    // A queued follow-up starts right after the last turn's end: turn-start (or its first output) says so.
    if ((e.type === "turn-start" || e.type === "output" || e.type === "text") && !cur.busy) setLive(agent, { ...cur, busy: true });
    if (e.type === "session") {
      setLive(agent, { ...cur, receipt: e.receipt });
      // A reopen is confirmed: accept only sends whose own liveSend already succeeded; unresolved follow-ups wait on theirs.
      for (const id of cur.rows) if (unacceptedRef.current.get(id)?.delivered) unacceptedRef.current.delete(id);
      // A reopen's fan-out legs: acked already = accepted now (an ack after this accepts on its own).
      for (const id of new Set(cur.rows)) {
        const leg = fansRef.current.get(id)?.legs.get(agent);
        if (leg?.sessionKey === cur.key && leg.phase === "delivered") settleFan(id, agent, leg.attempt, "accepted");
      }
    }
    if (e.type !== "ended") return;
    // An idle timeout or a crash never changes who you're talking to (#1452).
    setLive(agent, undefined);
    // A resume that never opened (the host refused its id, RESUME_REJECTED): what was typed for it got
    // no answer — say so, take it out of the transcript and hand it back; the next send starts fresh.
    const neverOpened = e.reason === "failed" && cur.continuing === true && !cur.receipt;
    handBack(cur, e.error ?? (e.reason === "failed" ? "it stopped unexpectedly" : "its session ended"));
    if (neverOpened && cur.resumedFrom) rejectedReceiptsRef.current.add(cur.resumedFrom);
  };

  // Only a `target: chat` run confirms; ProposalCard keeps any other (restored) one inert.
  const confirmProposal = (id: string, editedPrompt: string, run: RouteSuggestion): void => {
    if (run.target !== "chat") return;
    if (!claimCard(id)) return;
    void sendMessage(editedPrompt, `▶ ${run.skillName}`, false, undefined, "skill", undefined, undefined, undefined, undefined, undefined, { cardId: id });
  };

  /** A card only this window holds so far. */
  const localCard = <K extends "plan" | "delegate">(kind: K, pred: (it: Extract<ChatItem, { kind: K }>) => boolean): Extract<ChatItem, { kind: K }> | undefined =>
    localRef.current.map((l) => l.row).find((it): it is Extract<ChatItem, { kind: K }> => it.kind === kind && pred(it as Extract<ChatItem, { kind: K }>));
  const dismissCard = (id: string): void => void dispatch({ type: "card", step: "dismiss", id });

  // Interactive plans (#1456): the host runs a confirmed plan; its state pushes update the card in place.
  // One plan per chat, and only this chat starts one: a push for a plan no card knows yet is the start in
  // flight (it beats planStart's reply) or one whose reply a remote reconnect lost (`lostStartsRef`).
  const lostStartsRef = useRef(new Set<string>());
  // The agent the plan is dispatching to now: its fresh session's `started` is adopted (onLiveEvent).
  const planAgentRef = useRef<LiveCli | undefined>(undefined);
  const planCard = (pred: (it: PlanItem) => boolean): PlanItem | undefined =>
    (itemsRef.current.find((it): it is PlanItem => it.kind === "plan" && pred(it)) ?? localCard("plan", pred));
  function applyPlanState(e: PlanStateEvent): void {
    let card = planCardFor(itemsRef.current, e);
    if (!card) {
      if (e.replaces !== undefined) return; // continues a plan no card holds any more: not the start in flight
      const starting = itemsRef.current.findLast((it): it is PlanItem => it.kind === "plan" && it.planId === undefined
        && (it.state === "starting" || lostStartsRef.current.has(it.id)));
      if (!starting) return;
      lostStartsRef.current.delete(starting.id);
      card = starting;
    }
    planAgentRef.current = e.state === "running" && e.active?.kind === "delegate" ? e.active.agent : undefined;
    readWorkRef.current();
    if (hiddenRef.current && e.state !== "running") onUnread();
  }
  const startPlan = async (id: string): Promise<void> => {
    const card = planCard((it) => it.id === id);
    const mine = localCard("plan", (it) => it.id === id) !== undefined; // a continued plan, in the room once it starts
    if (!card || readOnly() || (mine ? card.state !== "pending" : !dispatch({ type: "plan", step: "starting", id }))) return;
    if (mine) patchLocal(id, { state: "starting" });
    let lost = false;
    const r = await window.bean.planStart(card.plan, mountId, id).catch((err: unknown) => { lost = true; return { error: ipcError(err) }; });
    // Already adopted from its first push: nothing more to do.
    if (planCard((it) => it.id === id)?.planId !== undefined) return;
    if ("error" in r) {
      // No answer (a remote drop) may still have started it: its replayed push claims this card.
      if (lost) lostStartsRef.current.add(id);
      patchLocal(id, { state: "pending", error: r.error });
      if (lost) addLocalStatus(`${r.error} — if it started, this card picks it up when the core is back.`, "error");
    }
  };
  /** An interrupted plan goes on as a new card (#1793), confirmed like any plan. */
  const continuePlan = (id: string): void => {
    const card = planCard((it) => it.id === id);
    const again = card && planAgain(card, withLocalRows(itemsRef.current, localRef.current), planProgress);
    if (!again || readOnly()) return;
    const next: ChatItem = { kind: "plan", id: newId(), plan: again.plan, state: "pending", ...(again.note ? { note: again.note } : {}) };
    addLocal(next);
  };
  const cancelPlan = (id: string): void => { dropLocal(id); dispatch({ type: "plan", step: "cancel", id }); };
  const controlPlan = async (id: string, action: PlanControl): Promise<void> => {
    const card = planCard((it) => it.id === id);
    if (!card?.planId) return;
    const at = card.run?.stepIndex;
    // An approval names the checkpoint it was pressed on; every control the state the user saw.
    const stepId = action === "approve" && at != null ? card.plan.steps[at]?.id ?? "" : "";
    const r = await window.bean.planControl(card.planId, action, card.run?.generation ?? 0, stepId, mountId).catch((err: unknown) => ({ error: ipcError(err) }));
    planAnswered(card, r, action === "status");
  };
  const reassignPlan = async (id: string, stepId: string, cli: LiveCli): Promise<void> => {
    const card = planCard((it) => it.id === id);
    if (!card?.planId) return;
    planAnswered(card, await window.bean.planReassign(card.planId, stepId, cli, card.run?.generation ?? 0, mountId).catch((err: unknown) => ({ error: ipcError(err) })));
  };
  /** The core's answer to a control pressed on `card`; `quiet` = nobody pressed anything (a reattach's status). */
  const planAnswered = (card: PlanItem, r: PlanAnswer, quiet = false): void => {
    if (!("error" in r)) return;
    // The core holds no grant for it (restarted, or the chat was released there): the card is over.
    if ("gone" in r && r.gone) {
      readWorkRef.current();
      if (planEnded(card) && !quiet) addLocalStatus(r.error, "error");
      return;
    }
    if (!quiet) addLocalStatus(r.error, "error");
  };
  const graduatePlan = async (id: string, name: string): Promise<string | undefined> => {
    const card = planCard((it) => it.id === id);
    if (!card?.planId) return "This plan isn't this chat's anymore.";
    const r = await window.bean.planGraduate(card.planId, name, mountId).catch((err: unknown) => ({ error: ipcError(err) }));
    return "error" in r ? r.error : undefined;
  };

  const confirmDelegate = async (id: string, editedPrompt: string, choice: { projectPath: string; model?: string; effort?: string; cli?: CliName }): Promise<void> => {
    const mine = localCard("delegate", (it) => it.id === id); // a /skill's, in the room once it starts
    const item = mine ?? itemsRef.current.find((it): it is Extract<ChatItem, { kind: "delegate" }> => it.kind === "delegate" && it.id === id);
    // The card shows (and a restore keeps) what the run committed to.
    if (!item || (mine ? mine.state !== "pending" : !dispatch({ type: "delegate", step: "starting", id, prompt: editedPrompt, choice }))) return;
    if (mine) patchLocal(id, { state: "starting" });
    const { projectPath, model, effort, cli } = choice;
    const { skillName } = item.proposal;
    if (skillName && model) {
      window.bean.setModelMemory(skillName, model).catch((err: unknown) => console.error("couldn't remember the model:", err));
      setLastUsedModels((prev) => ({ ...prev, [skillName]: model }));
    }
    if (skillName && effort) {
      window.bean.setModelMemory(`effort:${skillName}`, effort).catch((err: unknown) => console.error("couldn't remember the effort:", err));
      setLastUsedEfforts((prev) => ({ ...prev, [skillName]: effort }));
    }
    const chatId = roomChat(item.proposal.instruction);
    const start = viaRoom(chatId, window.bean.delegateStart({ chatId, cardId: id, ...offRecord(), projectPath, prompt: editedPrompt, instruction: item.proposal.instruction, model, ...(effort ? { effort } : {}), skillName, cli }, mountId));
    // A delegate never moves the chat's live destination: at most it suggests its project to an unset chat
    // (core's absolute scratch path is "" in chat terms).
    if (openLives().length === 0) suggestProject(chatProject(projectPath));
    pendingDelegateStartsRef.current.set(id, start);
    try {
      const taskId = await start;
      delegateTaskIdsRef.current.set(id, taskId);
      const buffered = takeDelegateEvents(taskId);
      dispatch({ type: "delegate", step: "attachTaskId", id, taskId, instruction: editedPrompt, buffered });
      for (const e of buffered) noteGrant(itemsRef.current, e);
    } catch (err) {
      // Refused, or (remote core) the connection dropped before the core confirmed it: the card says so
      // instead of sitting on "Starting…".
      if (mine && !threadRef.current) { patchLocal(id, { state: "pending" }); addLocalStatus(ipcError(err), "error"); park(); } // no chat yet: offered again, wherever this one waits
      else patchLocal(id, { state: "failed", error: ipcError(err) });
    } finally {
      pendingDelegateStartsRef.current.delete(id);
    }
  };

  /** No converse() turn here, so the card gets the neutral lead-in a bare proposal gets (#978). */
  const cardLead = () => ({ kind: "reply" as const, id: newId(), text: CARD_LEAD, at: new Date().toISOString() });

  const runDelegateAgain = (id: string): void => {
    if (readOnly() || busyRef.current) return;
    const card = newId();
    if (dispatch({ type: "delegate", step: "retry", id, card, lead: cardLead() })) setAutoFocusDelegateId(card);
  };

  // A failed or stopped turn's row (#1422, #1866): Try again drops the failed turn and its row and resends the same
  // words, images and quote as a fresh turn; Edit & resend only puts them back in the composer.
  const retryFailedTurn = (rowId: string): void => {
    const hit = retryRow(itemsRef.current);
    if (busyRef.current || readOnly() || hit?.row.id !== rowId) return;
    const { row, turn } = hit;
    if ((turn as { imageCount?: number }).imageCount && !turn.images?.length) {
      addLocalStatus("This message's images are no longer in this window — send it again with them.", "error");
      return;
    }
    const images = turn.images?.flatMap((u) => dataUrlToAttachment(u) ?? []);
    // A row Bean shared with live agents (#1513): the agents still on it.
    const others = userTargets(turn).filter(isLiveAgent);
    const shared = userTargets(turn).includes("bean") && others.length ? others : undefined;
    if (row.retry.edit) {
      // The composer's own images and reply stay: a refill that can't fit beside them says so instead.
      if (stagedRef.current + (images?.length ?? 0) > MAX_IMAGES_PER_MESSAGE || (turn.quote && quoteRef.current)) {
        addLocalStatus("Send or clear the draft's images and reply first, then Edit & resend.", "info");
        return;
      }
      // A shared row (#1513): resent to Bean only — `@bean` leads, the agents it named become plain words.
      // Merged into a draft of yours it could reach someone else again: that draft goes first.
      if (shared && composerRef.current?.value.trim()) {
        addLocalStatus("Send or clear your draft first, then Edit & resend.", "info");
        return;
      }
      setRefill({ text: shared ? beanOnlyDraft(turn.text) : turn.text, images, quote: turn.quote });
      return;
    }
    // The document the failed turn read (first attached there or earlier) was unpinned: the same file dropped again goes along.
    const dropped = unsentPdf();
    const again = dropped && dropped.filename === (row.retry.doc ?? turn.pdf?.name) ? dropped : undefined;
    if (shared) {
      // Its agents have it: the row stays, only Bean's turn runs again on it.
      dispatch({ type: "bean", step: "retry", id: rowId, keepTurn: true });
      void sendMessage(turn.text, turn.display, false, images?.length ? images : undefined, turn.source, undefined, turn.quote, turn.id, { coRecipients: shared }, again);
      return;
    }
    dispatch({ type: "bean", step: "retry", id: rowId, keepTurn: false });
    void sendMessage(turn.text, turn.display, false, images?.length ? images : undefined, turn.source, undefined, turn.quote, undefined, undefined, again);
  };

  // `/` terminal skill: adds a pending delegate card at the destination its menu caption named; the
  // card's Start (a second Enter — it takes focus) runs it, after the user may change project/model.
  // Browser access is main's call from skillName alone (delegate-tasks.ts), never this text.
  const runTerminalSkill = (skill: Skill, rest: string): void => {
    const dest = terminalDestination(skill.name, { projects, clis, models: runModels, delegateCli, lastUsedModels });
    const id = newId();
    const prompt = composePrompt(skill, rest);
    const instruction = `${skill.name}${rest ? ` — ${rest}` : ""}`;
    const proposal = { projectPath: dest.projectPath, instruction, skillName: skill.name, composedPrompt: prompt };
    for (const it of [{ ...cardLead(), id: leadOf(id) }, { kind: "delegate" as const, id, proposal, state: "pending" as const, tail: [] }]) addLocal(it);
    setAutoFocusDelegateId(id);
  };

  const dismissDelegate = (id: string): void => {
    endGrant(); // Dismiss closes the task: the next follow-up gets a card again
    for (const it of [leadOf(id), id]) dropLocal(it);
    dispatch({ type: "delegate", step: "dismiss", id });
  };

  const cancelDelegateTask = (id: string): void => {
    const item = itemsRef.current.find(
      (it): it is Extract<ChatItem, { kind: "delegate" }> => it.kind === "delegate" && it.id === id,
    );
    const taskId = item?.taskId ?? delegateTaskIdsRef.current.get(id);
    if (taskId) window.bean.delegateCancel(taskId);
  };

  // A confirm card's tap (#1540): `claim` holds it to one tap (false = it isn't waiting any more); a refusal offers it
  // again; a connection lost after the call went out may have saved, so it settles "unknown", never offered again.
  const claimCard = (id: string): boolean => dispatch({ type: "card", step: "claim", id });
  /** Note card id → the image ids already stored for it (uploadNoteImages), so a retried Save never stores them twice. */
  const noteUploadsRef = useRef(new Map<string, string[]>());
  const saveNote = async (id: string, edited: ProposedNote, asNew: boolean, images?: string[]): Promise<void> => {
    if (!claimCard(id)) return;
    let sent = false; // a connection lost while only images were stored saved no note: the card stays offered
    try {
      const attachments = (images ?? []).map(dataUrlToAttachment).filter((a): a is ImageAttachment => a !== undefined);
      if (attachments.length > 0 && caps.support("saveNoteImage") !== "yes") throw new Error("this core can't store note images — uncheck them to save the text");
      // Stored one at a time first (#1541): the save carries refs, never the images. A retry reuses this card's
      // acknowledged ids (an upload whose reply was lost is stored again).
      const uploaded = noteUploadsRef.current.get(id) ?? [];
      noteUploadsRef.current.set(id, uploaded);
      const ids = await uploadNoteImages(attachments, uploaded, (bytes) => window.bean.saveNoteImage(bytes));
      sent = true;
      const draft = {
        title: edited.title,
        body: withNoteImageRefs(edited.body, ids),
        project: edited.project,
        slug: asNew ? undefined : edited.slug,
        // A note Bean read this turn: refuse the save if it changed since (#1428).
        ...(!asNew && edited.baseVersion !== undefined ? { expectedVersion: edited.baseVersion } : {}),
        source: "chat" as const,
      };
      const slug = await window.bean.saveNote(draft, undefined, roomCard(id));
      noteUploadsRef.current.delete(id);
      // Keep the linked chip current after an in-place update (v3 → v4) — only when this chat was
      // already linked to that note: saving never links Home or an unlinked task chat (#1428).
      if (!asNew && edited.slug !== undefined && linkedNoteRef.current?.slug === edited.slug) {
        const fresh = (await window.bean.listNotes().catch(() => [])).find((n) => n.slug === slug); // saved either way
        if (fresh) setLinkedNote({ slug: fresh.slug, title: fresh.title, version: fresh.version, body: fresh.body });
      }
    } catch (err) {
      if (sent && isConnectionLost(err)) return; // the room says what became of it
      const message = err instanceof Error ? err.message : String(err);
      if (!sent) addLocalStatus(`Couldn't save the note: ${message}`, "error"); // the room never heard of it
      // A stale-version refusal (core NoteChangedError) changes no link.
      if (message.includes("changed since Bean read it")) return;
      // A linked update fails once its note is archived or deleted elsewhere: unlink and point
      // at the way out. Any other failure (transient) keeps the link so a retry still updates.
      if (asNew || edited.slug === undefined) return;
      const notes = await window.bean.listNotes({ includeArchived: true }).catch(() => undefined);
      const now = notes?.find((n) => n.slug === edited.slug);
      if (!notes || (now && !now.archivedAt)) return;
      addLocalStatus(now ? `"${now.title}" is archived — restore it in Notes, or use Save as new note.` : `"${edited.title}" was deleted — use Save as new note.`, "error");
      if (linkedNoteRef.current?.slug !== edited.slug) return;
      linkedNoteRef.current = undefined;
      setLinkedNote(undefined);
    }
  };

  // A reaction on a Bean reply or Home post (#1287). 👍❤️👎 toggle; 🌱✅ stay once taken. The room shows
  // the pill once it took. Never a dialog.
  const [reactBusy, setReactBusy] = useState<ReadonlySet<string>>(new Set());
  const [reactFailed, setReactFailed] = useState<ReadonlySet<string>>(new Set());
  const mark = (set: typeof setReactBusy, key: string, on: boolean): void =>
    set((prev) => { const n = new Set(prev); if (on) n.add(key); else n.delete(key); return n; });
  const react = (id: string, r: ReactionName): void => {
    const it = itemsRef.current.find((x) => x.id === id);
    if (!it || !reactionRequest(it) || (it.kind !== "reply" && it.kind !== "post" && it.kind !== "dm")) return;
    const key = `${id}:${r}`;
    const had = it.reactions?.includes(r) ?? false;
    mark(setReactFailed, key, false);
    if ((had && !isFeedback(r)) || reactBusy.has(key)) return;
    mark(setReactBusy, key, true);
    void room.intent({ type: "react", target: id, reaction: r, ...(had ? { removed: true } : {}) })
      .then((why) => mark(setReactFailed, key, why !== undefined)).finally(() => mark(setReactBusy, key, false));
  };

  // The room settles a card once the core answers, or offers it again saying why (#1886); a lost connection's answer comes with the reattach.
  const saveSkill = async (id: string, edited: ProposedSkill): Promise<void> => {
    if (claimCard(id)) await window.bean.saveSkill(edited.name, edited.body, roomCard(id)).catch(() => {});
  };

  // A todo card's Run now / Queue (#923): queued with its dispatch, so the task's own result comes
  // back here (a `sprout` push, like a sprout card's) and loops back as a turn. One tap per card.
  const dispatchTodo = async (id: string, mode: "run" | "queue"): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "todo" }> => it.kind === "todo" && it.id === id);
    // Held: the first Run now only queued it; the next one runs that same task past the hold.
    const force = mode === "run" && item?.todo.held?.canForce === true && caps.support("chatBoardConfirm") === "yes";
    if (!item || (item.state !== "pending" && !(item.state === "queued" && force)) || !claimCard(id)) return;
    const { routine, text } = item.todo;
    try {
      // The result's origin is this chat's thread: give an untitled chat one now, so it's in history.
      nameThread(threadTitle(text));
      const res = await window.bean.chatTodoDispatch(routine, text, mode, threadRef.current?.id ?? offRecordThreadRef.current, mountId, force && (item.jobId ?? true), id);
      if (!("jobId" in res)) return;
      const { jobId } = res;
      const early = pendingSproutEndsRef.current.get(jobId);
      pendingSproutEndsRef.current.delete(jobId);
      if (early) applySproutEvent(early);
    } catch { /* the room says it */ }
  };

  // Triggers exactly the action frozen on the card. A run answers at admission (#921): the card keeps
  // its job id and settles when the run's end is pushed here, its result looped back as a turn.
  const triggerSprout = async (id: string): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "sprout" }> => it.kind === "sprout" && it.id === id);
    if (!item || !dispatch({ type: "sprout", step: "claim", id })) return;
    const { plan } = item;
    const force = plan.held?.canForce === true && caps.support("chatBoardConfirm") === "yes";
    try {
      if (plan.once) await window.bean.routinesRunOnce(plan.routine, { at: plan.once.at, ...(plan.once.replaces !== undefined ? { replaces: plan.once.replaces } : {}) }, roomCard(id));
      else if (plan.action === "check") await window.bean.routinesCheckNow(plan.routine, force, roomCard(id));
      else {
        // The run's origin is this chat's thread.
        nameThread(threadTitle(plan.actionLine));
        const { jobId, blocked } = await window.bean.chatSproutRun(plan.routine, threadRef.current?.id ?? offRecordThreadRef.current, mountId, force, id);
        if (blocked || !jobId) return;
        const early = pendingSproutEndsRef.current.get(jobId);
        pendingSproutEndsRef.current.delete(jobId);
        if (early) applySproutEvent(early);
      }
    } catch { /* the room says it */ }
  };

  // Main re-resolves the picked row and posts the body it kept; the receipt names where it went.
  const confirmSend = async (id: string, optionId: string): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "send" }> => it.kind === "send" && it.id === id);
    if (item && claimCard(id)) await window.bean.sendToDestination(item.card.id, optionId, mountId).catch(() => {});
  };

  // Main keeps the change and re-reads what it would do; when that moved, the card shows the new version.
  const answerCoordination = async (id: string, confirm: boolean): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "coordination" }> => it.kind === "coordination" && it.id === id);
    if (!item || item.state !== "pending") return;
    const answer = item.card.kind === "signal" ? window.bean.chatBoardConfirm : window.bean.chatGroupPauseConfirm;
    if (!confirm) {
      dismissCard(id);
      answer({ cancel: item.card.id }, mountId).catch(() => {}); // nothing was applied either way
      return;
    }
    await answer(item.card.id, mountId).catch(() => {});
  };

  // Main re-checks and saves the draft it kept, switched on.
  const saveRoutineDraft = async (id: string): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "routine" }> => it.kind === "routine" && it.id === id);
    if (item && claimCard(id)) await window.bean.routineDraftSave(item.card.id, mountId).catch(() => {});
  };

  const dismissSprout = (id: string): void => void dispatch({ type: "sprout", step: "dismiss", id });

  // Composer's 📝 button: an explicit ask, so the model drafts the confirm card even when it
  // wouldn't have offered on its own.
  const saveToNotes = (): void => {
    void sendMessage("Save this conversation as a note (use the propose_note tool).", "📝 Save to notes", false, undefined, "skill");
  };

  // A sprout run's end (main's `sprout` push): the card settles and the result loops back once. An
  // end for a job no card holds yet waits for its start's answer (triggerSprout).
  const applySproutEvent = (e: SproutPush): void => {
    if (!("status" in e)) return; // its admission: the start's answer already carries the job id
    if (!dispatch({ type: "sprout", step: "end", end: e }) && !itemsRef.current.some((it) => it.kind === "sprout" && it.jobId === e.jobId)) {
      pendingSproutEndsRef.current.set(e.jobId, e);
    }
  };

  /** A task's events that came before its card, taken to be replayed onto it. */
  const takeDelegateEvents = (taskId: string): DelegateEvent[] => {
    const buffered = pendingDelegateEventsRef.current.get(taskId) ?? [];
    pendingDelegateEventsRef.current.delete(taskId);
    return buffered;
  };
  const applyDelegateEvent = (e: DelegateEvent): void => {
    if (e.type !== "output") readWorkRef.current();
    const known = itemsRef.current.some((it) => it.kind === "delegate" && it.taskId === e.taskId);
    const changed = dispatch({ type: "delegate", step: "event", id: newId(), event: e });
    if (!known) {
      const buffered = takeDelegateEvents(e.taskId);
      if (changed) for (const b of buffered) applyDelegateEvent(b); // a continuation's card, just made
      else pendingDelegateEventsRef.current.set(e.taskId, [...buffered, e]);
      return;
    }
    if (e.type === "done" || e.type === "failed" || e.type === "cancelled") {
      for (const [id, taskId] of delegateTaskIdsRef.current) {
        if (taskId === e.taskId) delegateTaskIdsRef.current.delete(id);
      }
      pendingDelegateEventsRef.current.delete(e.taskId);
      noteGrant(itemsRef.current, e);
    }
  };

  // Anything that keeps this chat mounted when it's switched away from: a Bean request in flight or
  // queued (a loopback), a delegate starting or running, a live session, or a shell (a dev server
  // never finishes — release would kill it).
  // A Continue in Discord request awaiting the bot's ack: the chat stays mounted and a close waits
  // for it, so a thread the bot opens always gets its pointer saved here.
  const continuingRef = useRef<Promise<unknown> | undefined>(undefined);
  // An unsent draft counts too (#1197): kept mounted, it comes back with its text, attachments and
  // agent pick — a saved thread's through its sidebar row, an unsaved chat's only while it holds the
  // window's draft slot (+ New task chat). An unsavable chat's has nowhere to come back to. A card
  // still waiting for your answer is held too (#1402: eviction would expire it), but only once its
  // thread has a sidebar row to come back through.
  const hasWork = (): boolean => (!unsavableRef.current && threadRef.current !== undefined && hasDraft()) || (holdsSlot() && waiting())
    || (!unsavableRef.current && rowRef.current && hasPendingCard(itemsRef.current))
    || hasPendingCard(localRef.current.map((l) => l.row))
    || busyRef.current || queuedSendsRef.current.length > 0 || typedQueueRef.current.length > 0 || heldLives().length > 0
    || continuingRef.current !== undefined
    || shellRef.current > 0 || spinsRef.current > 0 || hasActiveDelegates(itemsRef.current, pendingDelegateStartsRef.current.size)
    || hasRunningSprouts(itemsRef.current) || activePlan(itemsRef.current) !== undefined || offeredPlan(itemsRef.current) !== undefined;
  const tasks = async (): Promise<ChatTasks> => {
    const terminal = shellRef.current > 0 ? await window.bean.terminalRunning(mountId).catch(() => []) : [];
    return {
      delegates: Math.max(pendingDelegateStartsRef.current.size,
        itemsRef.current.filter((it) => it.kind === "delegate" && (it.state === "starting" || it.state === "running")).length),
      ...(heldLives().length > 0 ? { live: heldLives().map((l) => l.agent) } : {}),
      ...(terminal.length > 0 ? { terminal } : {}),
      ...(typedQueueRef.current.length > 0 ? { queued: typedQueueRef.current.length } : {}),
      ...(activePlan(itemsRef.current) ? { plan: true as const } : {}),
    };
  };
  // The sidebar spinner follows the same work, from state — a live session only while its turn runs
  // (the green bar says it's open; bar without spinner = waiting for you).
  const openNow = Object.values(lives);
  // The addressed agent's session — the banner, chip and Stop are about it.
  const live = isLiveAgent(mode) ? lives[mode] : undefined;
  const plan = activePlan(items);
  const railIdRef = useRef<string | undefined>(undefined);
  const rail = railPlan(items, railIdRef.current);
  railIdRef.current = rail?.id;
  // The plan card's note Open needs Notes on this core, its Save as Sprout `planGraduate` (#1540).
  const caps = useCapabilities();
  const canOpenNote = caps.support("listNotes") === "yes";
  const canGraduate = caps.support("planGraduate") === "yes";
  const canReassign = caps.support("planReassign") === "yes";
  // This chat's work in the Dashboard (#1792), read while the chat is on screen: looking at it is what marks
  // an agent's finished turn as seen, and the header's Done closes it.
  const [work, setWork] = useState<WorkRow | undefined>(undefined);
  workRef.current = work;
  const workSeq = useRef(0);
  const canWork = caps.support("workGet") === "yes";
  const readWork = (): void => {
    const id = threadRef.current?.id;
    const mine = ++workSeq.current;
    if (unsavableRef.current) { setWork(undefined); setPlanProgress(undefined); return; } // off the record: its work is gone
    if (hiddenRef.current || document.visibilityState !== "visible" || id === undefined || homeRef.current || !canWork) return;
    const take = (w: WorkRow | undefined): void => {
      if (goneRef.current || mine !== workSeq.current) return;
      setWork(w);
      if (w?.ask !== "read" || !w.entryId || hiddenRef.current || document.visibilityState !== "visible") return;
      window.bean.workAct(w.id, { kind: "seen", entryId: w.entryId }).then((r) => { if ("ok" in r && r.work && mine === workSeq.current && !goneRef.current) setWork(r.work); }, () => {});
    };
    window.bean.workGet(id).then((got) => {
      const detail = got && !("gone" in got) ? got : undefined;
      take(detail?.work);
      if (goneRef.current || mine !== workSeq.current) return;
      setPlanProgress(detail?.entries.findLast((e) => e.kind === "plan")?.payload);
    }, () => {});
  };
  readWorkRef.current = readWork;
  useEffect(readWork, [hidden, threadRef.current?.id, incognito, canWork]);
  useOnAttached(readWork);
  useEffect(() => {
    const again = (): void => readWorkRef.current();
    document.addEventListener("visibilitychange", again);
    window.addEventListener("focus", again);
    return () => { document.removeEventListener("visibilitychange", again); window.removeEventListener("focus", again); };
  }, []);
  const finishWork = (w: WorkRow): void => {
    window.bean.workAct(w.id, { kind: "done" }).then((r) => {
      if (goneRef.current) return;
      if ("refused" in r) addLocalStatus(r.refused, "error");
      else focusComposer();
      readWorkRef.current();
    }, (err: unknown) => { if (!goneRef.current) addLocalStatus(stripIpcPrefix(err), "error"); });
  };
  const working = busy || openNow.some((l) => l.busy) || hasActiveDelegates(items, 0) || hasRunningSprouts(items) || plan?.run?.state === "running";
  useEffect(() => onWorking(working ? threadRef.current?.id : undefined), [working]);
  const isLive = openNow.length > 0;
  // What Stop / Esc Esc ends (stopWho): the addressee's turn, else the one agent working, else Bean's
  // own. A new key = a new turn, so ChatPanel disarms a leftover Esc.
  const stopping = stopWho(mode, openNow, beanTurn !== undefined);
  const stopLive = stopping && stopping !== "bean" ? lives[stopping] : undefined;
  // The session the Discord bot holds (#1589), while addressed: Esc Esc sends it `stop` in its thread.
  const botStop: StopTarget | undefined = botHeld && mode === botHeld ? { key: `bot:${botHeld}`, kind: "live", agent: botHeld, stopping: false } : undefined;
  const stopTarget: StopTarget | undefined = stopLive
    ? { key: `${stopLive.key}:${stopLive.turns}`, kind: "live", agent: stopLive.agent, stopping: stopLive.stopping === true }
    : stopping === "bean" && beanTurn ? { key: `bean:${beanTurn.id}`, kind: "bean", stopping: beanTurn.stopping === true } : botStop;
  const onStopTurn = (): void => {
    if (stopTarget === botStop) stopBotHeld();
    else if (stopTarget?.agent) void interruptTurn(stopTarget.agent);
    else if (stopTarget?.kind === "bean") stopBeanTurn();
  };
  // "Let them talk": once every agent is quiet, the newest reply goes to the next one (relay.ts).
  const talkersOf = (open: LiveState[]): LiveCli[] => relayAgents(items, open.map((l) => ({ agent: l.agent, messaged: l.rows.length > 0, session: cliSession(l) })));
  const talkers = talkersOf(openNow);
  const toggleRelay = (): void => {
    talkRef.current = { ...newRound(talkRef.current), due: true };
    setRelay(!relay);
  };
  useEffect(() => { if (talkers.length < 2) setRelay(false); }, [talkers.length]);
  useEffect(() => {
    if (!relay || !talkRef.current.due || talkRef.current.paused) return;
    // An agent message pauses a running plan, so the talk waits for the user instead.
    if (readOnly() || activePlan(items)) { talkRef.current.due = false; return; }
    if (relayWaits(items) || openLives().some((l) => l.busy || l.stopping || !l.sessionId)) return;
    talkRef.current.due = false;
    const agents = talkersOf(openLives()); // as open now: one may have ended since this render
    const next = relayNext(talkRef.current, agents);
    const names = agents.map((a) => AGENT_NAMES[a]).join(" and ");
    if (!next) return;
    if (next === "done") { addLocalStatus(`${names} are done — over to you.`, "info"); return; }
    if (talkRef.current.passed >= RELAY_MAX) {
      setRelay(false);
      addLocalStatus(`${names} paused after ${RELAY_MAX} replies — turn Let them talk back on to continue.`, "info");
      return;
    }
    talkRef.current.passed++;
    void deliver(livesRef.current[next.to]!.sessionId!, next.to, relayAsk(next.from), newId(), next.from);
  }, [relay, items, lives]);
  // End from the banner or a roster chip: the addressee's End hands the chat back to Bean.
  const endAgent = (agent: LiveCli): void => {
    const focused = modeRef.current === agent;
    endSession(agent);
    if (focused) setMode("bean");
  };
  const endEvery = (): void => {
    const focused = isLiveAgent(modeRef.current) && livesRef.current[modeRef.current] !== undefined;
    endAll();
    if (focused) setMode("bean");
  };
  useEffect(() => onLive(isLive ? threadRef.current?.id : undefined), [isLive]);
  const awaiting = hasPendingCard(items);
  useEffect(() => onAwaiting(awaiting ? threadRef.current?.id : undefined), [awaiting]);

  /** Window close. A Cmd+W never drops what's queued: one queued meanwhile hides the window instead (shouldTuck). */
  const closeOut = async (dropQueued = false): Promise<void> => {
    if (dropQueued) dropQueue();
    await continuingRef.current;
  };

  /** Whether this chat may be unmounted: a room that couldn't save stays, with an error row when shown, and so does one with work. */
  const evictable = (): boolean => {
    if (!isSaved()) {
      if (!hiddenRef.current) addLocalStatus("Couldn't save this chat, so it stays open — try switching again.", "error");
      return false;
    }
    return !hasWork();
  };

  /** The core holds everything on screen. */
  const isSaved = (): boolean => !roomMetaRef.current || roomMetaRef.current.unreadable || (!roomMetaRef.current.dirty && roomMetaRef.current.saveError === undefined);

  // Off the record: leaving discards the chat (the unmount's chatRelease).
  const discard = (target: string): void => {
    setLeaveFlow(null);
    onSwitch(target, false);
  };

  // Unsent: composer text, images staged or still reading, a PDF staged but not sent yet (#1197), a
  // staged Reply/Seed quote (#1327).
  const stagedRef = useRef(0);
  const quoteRef = useRef<ChatQuote | undefined>(undefined);
  const hasDraft = (): boolean => (composerRef.current?.value.trim() ?? "") !== "" || stagedRef.current > 0
    || (pdfRef.current !== undefined && !pdfRef.current.sent) || quoteRef.current !== undefined;
  const draftPreview = (): string => previewOf(composerRef.current?.value.trim() ?? "", stagedRef.current, unsentPdf(), quoteRef.current, waiting());
  const holdsSlot = (): boolean => draftSlot() === mountId && !unsavableRef.current;
  const waiting = (): boolean => hasDraft() || hasPendingCard(localRef.current.map((l) => l.row)); // unsent, or a card only this window has (#1890)
  const leftHere = (queued: readonly QueuedMessage[] = []): ChatDraft | undefined => leftDraft(withImagePaths(composerRef.current?.value.trim() ?? "", imageLabelsRef.current), draftImagesRef.current, quoteRef.current, unsentPdf(), queued, queuedPdfsRef.current);
  /** Handed back after you left, to a chat with no sidebar row: it waits behind + New task chat, or joins the draft that is there. */
  const park = (): void => {
    if (!hiddenRef.current || threadRef.current || unsavableRef.current || holdsSlot() || !waiting()) return;
    const other = sessions.get(draftSlot() ?? "");
    if (!other) onDraftSlot(draftPreview());
    else if (hasDraft()) { other.takeDraft(leftHere(), "A message from the chat you left wasn't sent, so it's back here."); composerRef.current!.value = ""; sweep(); }
  };

  // No thread, no transcript, no draft, no restore in flight: a pushed prompt or a drop can start here.
  const untouched = (): boolean => !threadRef.current && itemsRef.current.length === 0 && !pdfRef.current && !restoringRef.current && !waiting();

  // Discarded on leaving: off the record, or an empty chat holding a shell (no thread, so no sidebar
  // row to come back to — kept hidden, it would be unreachable) unless a draft parks it in the slot.
  const discardsOnLeave = (): boolean =>
    incognitoRef.current || (shellRef.current > 0 && !threadRef.current && itemsRef.current.length === 0 && !waiting() && !holdsSlot());

  // A sidebar row, Home, a synced chat, + New task chat ("new"; "draft" = back to the parked draft) or
  // a fresh task chat ("task": a drop or pushed prompt). A chat with work stays mounted, hidden; an
  // idle one is evicted. A synced chat shows over this one, which stays mounted unless it's discarded.
  const open = (target: string): void => {
    if (leavingRef.current) return;
    // Home picked again (its bubble, a banner): already here. A mount still restoring Home counts as Home.
    if (target === "home" && (homeRef.current || (restoreId === "home" && restoringRef.current))) return;
    // New chat from an unsaved, unused one (draft or not): it already is the new chat.
    if (target === "new" ? !threadRef.current && itemsRef.current.length === 0 && !restoringRef.current && !(localRef.current.length > 0 && !waiting()) : target === threadRef.current?.id) return;
    const overlay = isSyncedKey(target);
    const drafted = waiting();
    // An unsaved chat's draft (or a parked one's live shell) goes behind + New task chat — unless the
    // slot already holds another chat's, which this leave would then discard (#1197).
    const parks = !threadRef.current && !unsavableRef.current && !incognitoRef.current && (drafted || (holdsSlot() && shellRef.current > 0));
    const collides = parks && draftSlot() !== undefined && !holdsSlot();
    if (discardsOnLeave() || collides || (unsavableRef.current && drafted)) {
      leavingRef.current = true;
      void tasks().then((t) => {
        leavingRef.current = false;
        const title = leaveTitle(t) ?? (drafted ? "Leaving discards this chat and your unsent draft." : undefined);
        if (title) setLeaveFlow({ switchTo: target, title, stop: leaveTitle(t) ? "Stop & switch" : "Leave & discard" });
        else if (overlay) onSwitch(target, true);
        else discard(target);
      });
      return;
    }
    if (overlay) { onSwitch(target, true); return; }
    if (parks) { onDraftSlot(draftPreview()); onSwitch(target, true); return; }
    if (hasWork()) { onSwitch(target, true); return; }
    if (evictable()) onSwitch(target, false);
  };

  // Hidden and idle again: evicted at the next switch. A failed save just stays for the next try;
  // shown again meanwhile (the user picked it) = it stays.
  const sweep = (): void => {
    if (!hiddenRef.current || hasWork()) return;
    if (evictable()) onEvicted();
  };

  const stopTasks = async (): Promise<void> => {
    dropQueue(); // Stop & close / Stop & switch drop what's queued — before any await
    await Promise.allSettled(pendingDelegateStartsRef.current.values());
    const cancelled = new Set<string>();
    for (const taskId of delegateTaskIdsRef.current.values()) {
      cancelled.add(taskId);
      window.bean.delegateCancel(taskId);
    }
    for (const it of itemsRef.current) {
      if (it.kind !== "delegate" || (it.state !== "starting" && it.state !== "running")) continue;
      const taskId = it.taskId ?? delegateTaskIdsRef.current.get(it.id);
      if (taskId && !cancelled.has(taskId)) {
        cancelled.add(taskId);
        window.bean.delegateCancel(taskId);
      }
    }
    // A plan ends with its chat's release too; Stop now waits for its command to be reaped (#1456).
    const p = activePlan(itemsRef.current);
    if (p?.planId) await controlPlan(p.id, "stop");
    // The session dies with its chat anyway (main's stopMount/stopOwner); stopping now is just
    // sooner, and leaves its Continue live row in the transcript. A linked chat's runs on (#1582).
    if (!bindingRef.current) endAll();
    // Likewise every tab's shell (release stops them): resolves once they and their jobs are gone.
    if (shellRef.current > 0) await window.bean.terminalStop(mountId).catch(() => undefined);
  };

  // Rendered into the shell's registry, so its once-registered listeners reach this chat. Removed
  // at unmount.
  sessions.set(mountId, {
    mountId,
    delegateEvent: applyDelegateEvent,
    sproutEvent: applySproutEvent,
    liveEvent: onLiveEvent,
    planState: applyPlanState,
    threadId: () => threadRef.current?.id,
    home: () => homeRef.current,
    renamed: (title) => { if (threadRef.current) threadRef.current = { ...threadRef.current, title }; },
    // Pulls that failed while connecting (#1095) run again: catalogs, projects, a failed restore; else the room is viewed afresh.
    reattached: () => {
      // A restarted core lost the plan's grant: `status` re-pushes its state, or says it's gone.
      for (const p of [activePlan(itemsRef.current), offeredPlan(itemsRef.current)]) if (p?.planId) void controlPlan(p.id, "status");
      refreshCatalogs();
      loadProjectsCatalog();
      if (retryRestore()) return;
      room.rejoin()?.then(attachBound, onRoomLostRef.current);
    },
    runPrompt,
    blank: untouched,
    writable: () => !readOnly(),
    // shortcut: only shown here, until the host writes these itself (#1872).
    notices: (notices) => notices.forEach((n) => addLocalStatus(n.display, "info")),
    open,
    switching: () => leavingRef.current,
    error: (text) => addLocalStatus(text, "error"),
    tasks,
    stopTasks,
    closeOut,
    saved: isSaved,
    shouldTuck: () => hasWork() || hasDraft() || hasPendingCard([...itemsRef.current, ...localRef.current.map((l) => l.row)]) || startingShellsRef.current > 0,
    sweep,
    toggleTerminal,
    terminalShortcut: (sc) => terminalShortcutRef.current?.(sc),
    spinSettled: () => { spinsRef.current = Math.max(0, spinsRef.current - 1); },
    roomPush: room.push,
    roomGone: () => leftHere(typedQueueRef.current.filter((m) => !m.coRecipients)),
    takeDraft,
  });
  useLayoutEffect(() => () => { goneRef.current = true; room.leave(); sessions.delete(mountId); }, []);

  // Continue in Discord: a chat links to the thread and stays here (#1579), an agent chat too — its session
  // keeps running on this Mac and the thread steers it (#1587). An older core moves the chat instead (#697):
  // the pointer is saved at once and the window switches to the thread's synced view.
  const linkable = caps.support("deskContinueLink") !== "no";
  const continued = continuedTo(items);
  // A message an agent hasn't picked up yet, or picked up (`consumed`) while awaiting `turn-start`: its turn is still coming.
  const unread = (xs: readonly ChatItem[]): boolean => xs.some((it) => it.kind === "user" && hasPending(it));
  const awaitingTurn = (agent: LiveCli): boolean => inflightRef.current.get(agent)?.some((b) => b.consumed) === true;
  const continueDisabled = outdatedCore !== undefined ? `Update the core on ${outdatedCore} to continue in Discord.`
    : !discordBot ? "Start the Discord bot in Settings first."
    : !linkable && plan && plan.run?.state !== "paused" ? "Pause or end the plan first."
    // Only Bean's own turn blocks a link: an agent session keeps running through it.
    : busy || (!linkable && (openNow.some((l) => l.busy || awaitingTurn(l.agent)) || unread(items))) ? "Wait for the current turn to finish."
    : incognito ? "Off-the-record chats aren't saved, so they can't continue in Discord."
    : continued ? "Already continued in Discord."
    : items.some((it) => it.kind === "status" && it.link !== undefined && it.link.action !== "open") ? "Retry the link first."
    : bindingRef.current ? "This chat is already linked to a Discord thread."
    : home ? "This conversation already follows you to your DMs — start a task chat to continue in a channel."
    : !linkable && openNow.some((l) => !l.sessionId) ? "The agent session is still starting."
    : !threadRef.current || !items.some((it) => it.kind === "user" || it.kind === "reply") ? "Nothing to continue yet."
    : undefined;
  const continueChat = async (channelId: string, title: string): Promise<string | undefined> => {
    if (continuingRef.current) return "Already continuing.";
    // Rechecked at submission: a queued turn may have started while the picker was open.
    if (busyRef.current) return "Wait for the current turn to finish.";
    const agent = modeRef.current;
    if (linkable) return linkChat(channelId, title, isLiveAgent(agent) ? agent : undefined);
    // An older core: the addressed agent's session moves (all must be idle); Bean addressed = the chat itself moves.
    if (openLives().some((x) => x.busy || awaitingTurn(x.agent) || !x.sessionId || x.stopping) || unread(itemsRef.current)) return "Wait for the current turn to finish.";
    const l = isLiveAgent(agent) ? livesRef.current[agent] : undefined;
    const request = window.bean.deskContinue(
      l?.sessionId ? { channelId, title, sessionId: l.sessionId, ...lastExchange(shared(), l.agent) }
        : { channelId, title, history: handoffItems(sinceSummary(shared())), summary: modelHistory(shared()).summary, ...lastExchange(shared()) },
      mountId,
    ).catch((err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }));
    continuingRef.current = request;
    let res: Awaited<typeof request>;
    try {
      res = await request;
      const r = res;
      const moved = !("failed" in r) && !("refused" in r);
      if (moved) {
        dispatch({
          type: "continued", step: "moved", id: newId(), threadId: r.threadId, title, partial: "partial" in r,
          ...(l ? { note: { id: newId(), text: `${AGENT_NAMES[l.agent]} moved to Discord.`, tone: "info" } } : {}),
        });
      }
      // The chat is read-only from here: sibling sessions end cleanly, each with its Continue live row.
      if (moved) for (const s of openLives()) if (s.agent !== l?.agent) endSession(s.agent);
    } finally {
      continuingRef.current = undefined;
    }
    if ("failed" in res) return res.failed;
    if ("refused" in res) return continueRefusal(res.refused);
    if (l) setMode("bean");
    if (!hiddenRef.current) onOpenSynced(res.threadId);
    return undefined;
  };

  // Continue in Discord by linking (#1579): no pointer, no card expiry, no window switch, sessions untouched.
  // The seed is the turns since the latest summary; the host keys them `desktop:`. `threadAgent` (#1587) = the
  // addressed agent: the thread is catalogued as its session's, which keeps running here.
  const linkChat = async (channelId: string, title: string, threadAgent?: LiveCli): Promise<string | undefined> => {
    const items = shared();
    const turns = keyedTurns(sinceSummary(items)).map(({ key, role, content }) => ({ key, role, content }));
    const request = window.bean.deskContinueLink({
      channelId, title, turns, summary: modelHistory(items).summary, ...linkExcerpt(items, threadAgent), ...(threadAgent ? { threadAgent } : {}),
    }, mountId)
      .catch((err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }));
    continuingRef.current = request;
    let res: Awaited<typeof request>;
    try {
      res = await request;
    } finally {
      continuingRef.current = undefined;
    }
    if ("failed" in res) return res.failed;
    if ("refused" in res) return continueRefusal(res.refused);
    applyLink(res, title);
    return undefined;
  };
  // A link's outcome: its row is the room's to write.
  const applyLink = (res: Exclude<DeskLinkReply, { failed: string } | { refused: unknown }>, title: string): void => {
    if (!("linked" in res)) return;
    const view = res.linked;
    bindingRef.current = { generation: view.generation };
    setLinked({ ...linkedOf(view), title: view.title || title });
    // The session in focus when the chat links is the one Discord steers (#1583); with none, the host's pick.
    const focused = modeRef.current;
    if (isLiveAgent(focused) && livesRef.current[focused]?.sessionId && caps.support("liveBoundSelect") !== "no") steerFromDiscord(focused);
    else attachBound();
    composerRef.current?.focus();
  };
  // Unlink (#1580), confirmed in the chip menu: the host ends the binding, and the room keeps the
  // thread's context. A refusal means the link already ended (a `/new`).
  const unlink = async (): Promise<void> => {
    const b = bindingRef.current;
    const frozen = b ? undefined : frozenRef.current;
    const generation = b?.generation ?? frozen;
    if (!generation) return;
    try {
      await window.bean.chatUnbind(generation, mountId);
    } catch (err) {
      addLocalStatus(`Couldn't unlink: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
    // Owner changed (#1581): the link is over either way; nothing of the thread comes back.
    if (frozen !== undefined) {
      if (frozenRef.current !== frozen) return;
      frozenRef.current = undefined;
      setLinked(undefined);
      return;
    }
    if (bindingRef.current === b) unbind();
  };
  // Reconnect here (#1581): an older plain Continue's chat links back to its thread. The room
  // drops the pointer.
  const canReconnect = reconnectable && continued !== undefined && caps.support("chatReconnect") !== "no";
  const reconnect = async (): Promise<void> => {
    const pointer = continuedTo(itemsRef.current);
    if (!pointer || continuingRef.current || bindingRef.current) return;
    const request = window.bean.chatReconnect(pointer.conversationId, mountId)
      .catch((err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }));
    continuingRef.current = request;
    let res: Awaited<typeof request>;
    try {
      res = await request;
    } finally {
      continuingRef.current = undefined;
    }
    if (goneRef.current) return;
    if ("failed" in res) { setReconnectable(false); addLocalStatus(res.failed, "error"); return; }
    setReconnectable(false);
    applyLink(res, pointer.title);
    onRelinked?.(); // the sidebar's listing learns the binding now: a bot-held session shows at once
  };
  const linkAgain = async (): Promise<void> => {
    if (continuingRef.current) return;
    const request = window.bean.deskContinueRelink(mountId).catch((err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }));
    continuingRef.current = request;
    let res: Awaited<typeof request>;
    try {
      res = await request;
    } finally {
      continuingRef.current = undefined;
    }
    // A refusal leaves the host's kept thread in place: Retry link stays. A failure dropped it.
    if ("refused" in res) { addLocalStatus(continueRefusal(res.refused), "error"); return; }
    if ("failed" in res) { addLocalStatus(res.failed, "error"); return; }
    applyLink(res, linked?.title ?? threadRef.current?.title ?? "");
  };

  const stopAndDiscard = async (): Promise<void> => {
    const switchTo = leaveFlow?.switchTo;
    if (switchTo === undefined) return;
    await stopTasks();
    discard(switchTo);
  };

  return (
    <>
      {leaveFlow && !hidden ? (
        <div class="bean-memory-review">
          <div class="bean-memory-review-card">
            <div class="bean-memory-review-title">{leaveFlow.title}</div>
            <div class="bean-card-actions">
              <button type="button" class="bean-btn" onClick={() => setLeaveFlow(null)}>Keep working</button>
              <button type="button" class="bean-btn bean-btn--ghost" onClick={() => void stopAndDiscard()}>{leaveFlow.stop}</button>
            </div>
          </div>
        </div>
      ) : null}
      <ChatPanel
        hidden={hidden}
        homePosts={home && homePending}
        mountId={mountId}
        room={roomMeta}
        onRetrySave={() => tellRoom({ type: "retrySave" })}
        nearBottomRef={nearBottomRef}
        draftImagesRef={draftImagesRef}
        inputRef={composerRef}
        stagedRef={stagedRef}
        quoteRef={quoteRef}
        terminalOpen={terminalOpen}
        onToggleTerminal={toggleTerminal}
        onTerminalOpen={setTerminalOpen}
        onShells={onShells}
        onShellStarting={onShellStarting}
        terminalShortcut={terminalShortcutRef}
        items={typedQueue.length ? [...shownItems, ...typedQueue.flatMap((m) => m.coRecipients ? [] : m.unsent
          ? [queuedRow(m, false), { kind: "status" as const, id: `${m.id}:unsent`, tone: "error" as const, text: "Not sent — its images or reply didn't fit beside your draft. It comes back to the composer once you send that draft." }]
          : [queuedRow(m, true)])] : shownItems}
        busy={busy}
        canQueue={!isLiveAgent(mode)}
        model={model}
        status={typeof status === "string" ? status : items.some((it) => it.id === `${status.failed}:reply`) ? "idle" : "error"}
        prefillUrl={prefillUrl}
        refill={refill}
        linkedNote={linkedNote}
        clis={clis}
        projects={projects}
        runModels={runModels}
        lastUsedModels={lastUsedModels}
        lastUsedEfforts={lastUsedEfforts}
        skills={skills}
        delegateCli={delegateCli}
        onSlashOpen={refreshCatalogs}
        onSend={onComposerSend}
        pdf={pdf ? { filename: pdf.filename, size: pdf.size, path: pdf.path, sent: pdf.sent } : undefined}
        onAttachPdf={attachPdf}
        onRemovePdf={removePdf}
        imageLabels={imageLabelsRef.current}
        onImageLabel={labelImage}
        onImagePreview={previewImage}
        onStageImage={stageImage}
        mode={mode}
        agentProject={agentProject}
        agentModel={isLiveAgent(mode) ? resolveAgentSelection(runModels, mode, agentModel, agentEffort, picks[mode]?.efforts).model ?? "" : ""}
        agentEffort={isLiveAgent(mode) ? resolveAgentSelection(runModels, mode, agentModel, agentEffort, picks[mode]?.efforts).effort : beanEffort}
        beanEfforts={beanEfforts(runModels, model)}
        openAgents={openNow.map((l) => l.agent)}
        roster={openNow.map((l) => ({ agent: l.agent, projectPath: l.projectPath, model: l.model, effort: l.effort, busy: l.busy, continuing: l.continuing, stopping: l.stopping,
          // A linked chat's sessions run on the host (#1583); `steers` is unknown until the host says which one Discord steers.
          ...(bindingRef.current ? { onMac: true, ...(threadAgent && l.sessionId ? { steers: l.sessionId === threadAgent } : {}) } : {}) }))}
        onSteerFromDiscord={bindingRef.current && caps.support("liveBoundSelect") !== "no" ? steerFromDiscord : undefined}
        agentStates={agentStates(clis.filter(isLiveAgent), openNow, items, rejectedReceiptsRef.current, chatProject(openNow[0]?.projectPath ?? agentProject))}
        live={live ? { agent: live.agent, projectPath: live.projectPath, model: live.model, effort: live.effort, busy: live.busy, continuing: live.continuing, stopping: live.stopping } : undefined}
        offerLaunch={(offerPath) => {
          const agent = offerAgent(clis);
          // Sessions already open pin the chat's project: the offer starts there (startOffer).
          return agent ? { ...offerLaunch(offerPath, agent, picks, projects, runModels), ...(openNow[0] ? { projectPath: openNow[0].projectPath } : {}) } : { projectPath: offerPath };
        }}
        onPickAgent={switchMode}
        onPickProject={pickProject}
        projectState={projectState}
        projectsStatus={projectsStatus}
        onRetryProjects={loadProjectsCatalog}
        onUseScratch={useScratch}
        onPickModel={pickModel}
        onPickEffort={pickEffort}
        onEndAgent={endAgent}
        onEndAll={endEvery}
        stopTarget={stopTarget}
        onStopTurn={onStopTurn}
        onStopAgent={(agent) => void interruptTurn(agent)}
        relay={relay}
        onToggleRelay={talkers.length > 1 ? toggleRelay : undefined}
        onConfirm={confirmProposal}
        onCancel={dismissCard}
        onNoteSave={(id, edited, asNew, images) => void saveNote(id, edited, asNew, images)}
        onNoteDismiss={dismissCard}
        onReact={react}
        reactBusy={reactBusy}
        reactFailed={reactFailed}
        onSkillSave={(id, edited) => void saveSkill(id, edited)}
        onSkillDismiss={dismissCard}
        onTodoDispatch={(id, mode) => void dispatchTodo(id, mode)}
        onTodoDismiss={dismissCard}
        onSproutTrigger={(id) => void triggerSprout(id)}
        onCoordination={(id, confirm) => void answerCoordination(id, confirm)}
        onSproutDismiss={dismissSprout}
        onSendConfirm={(id, optionId) => void confirmSend(id, optionId)}
        onSendDismiss={dismissCard}
        onRoutineDraftSave={(id) => void saveRoutineDraft(id)}
        onRoutineDraftDismiss={dismissCard}
        planBar={plan ? <PlanBar key={plan.id} item={plan} agents={canReassign ? clis.filter(isLiveAgent) : []} onReassign={(stepId, cli) => reassignPlan(plan.id, stepId, cli)} onControl={(action) => void controlPlan(plan.id, action)} /> : null}
        rail={rail}
        renderPlan={(it) => (
          <PlanCard
            item={withProgress(it, planProgress)}
            again={planAgain(it, shownItems, planProgress)}
            onAgain={() => continuePlan(it.id)}
            projectName={projects.find((x) => x.path === it.plan.projectPath)?.name ?? it.plan.projectPath}
            canOpenNote={canOpenNote}
            canGraduate={canGraduate}
            onStart={() => void startPlan(it.id)}
            onCancel={() => cancelPlan(it.id)}
            onContinue={() => controlPlan(it.id, "continueExpired")}
            onUndoNote={() => void controlPlan(it.id, "undoNote")}
            onOpenNote={() => void window.bean.openComponent("notes")}
            onGraduate={(name) => graduatePlan(it.id, name)}
            // shortcut: opens Sprouts, not the saved sprout itself — add a routines open-target if that's a hunt.
            onSetSchedule={() => void window.bean.openComponent("routines")}
          />
        )}
        onOfferStart={startOffer}
        onOfferDismiss={dismissCard}
        onDelegateConfirm={(id, edited, choice) => void confirmDelegate(id, edited, choice)}
        autoFocusDelegateId={autoFocusDelegateId}
        onDelegateDismiss={dismissDelegate}
        onDelegateCancelTask={cancelDelegateTask}
        grantCardId={grant?.card}
        runAgainCardId={continuedTo(items) ? undefined : runAgainCardId(items, busy)}
        onDelegateRunAgain={runDelegateAgain}
        retryRowId={continuedTo(items) ? undefined : retryRow(items)?.row.id}
        onRetryTurn={retryFailedTurn}
        onRetryDelivery={retryDelivery}
        onContinueLive={(id) => void continueLive(id)}
        onSaveToNotes={saveToNotes}
        onUnlink={canOpenNote ? () => { unresolvedNoteSlugRef.current = undefined; setLinkedNote(undefined); } : undefined}
        incognito={incognito}
        notSaved={unsavableRef.current}
        onToggleIncognito={toggleIncognito}
        onWorkDone={work && work.state !== "closed" && !work.chat?.running ? () => finishWork(work) : undefined}
        home={home}
        continueButton={(
          <ContinueDiscord
            disabled={continueDisabled}
            title={threadRef.current?.title ?? ""}
            agent={linkable ? live?.agent : live?.sessionId ? live.agent : undefined}
            links={linkable}
            siblings={openNow.map((l) => l.agent)}
            count={Math.min(handoffItems(sinceSummary(items)).filter((h) => h.text.trim()).length, CARRY_ITEMS)}
            summary={items.some((it) => it.kind === "summary")}
            planPaused={plan?.run?.state === "paused"}
            plan={plan !== undefined}
            onContinue={continueChat}
          />
        )}
        continued={continued ? { title: continued.title } : undefined}
        onOpenContinued={continued ? () => onOpenSynced(continued.conversationId) : undefined}
        linked={linked}
        onOpenLinked={onOpenSynced}
        onUnlinkThread={() => void unlink()}
        onReconnect={canReconnect ? () => void reconnect() : undefined}
        botHeld={botHeld}
        botEnded={botEnded}
        onBotContinue={continueBot}
        onBotStop={stopBotHeld}
        terminalProject={threadProjectRef.current}
        onReopen={expired && threadRef.current ? () => onSwitch(threadRef.current!.id, false) : undefined}
        onLinkAction={() => void linkAgain()}
        onOpenAsTask={home && onSpinOff ? openAsTask : undefined}
        initialQuote={spinOff?.quote}
        onOpenTask={onOpenThread}
        onMemoryUndo={(id) => void dispatch({ type: "memory", step: "undo", id })}
        onForgetUndo={(id) => tellRoom({ type: "forgotUndo", rowId: id })}
      />
    </>
  );
}
