import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import {
  startLiveEngine, isLiveCli, recordRun, releaseRun, updateRunPid, killTree, killPendingGroups,
  spawnEnv, BEAN_GIT_IDENTITY, TURN_QUEUE_FULL, dbFile, isLiveSessionId, recordDelegateSession, eraseDelegateInstructions,
  cliOffersModel, cliOffersEffort, resolveWireModel, ASK_LIMIT, HANDOFF_CAPS, LIVE_AGENT_NAMES, buildHandoff, buildDelta,
  liveTurnKey, liveFinalTurn, liveEndTurn,
} from "@bean/core";
import type { BoundAckResult, BoundLiveState, BoundRenderEvent, ChatQuote, CliModels, CliName, HandoffItem, LiveCli, LiveReceipt, LiveSessionCallbacks, LiveSessionHandle, LiveSessionRequest, LiveSessionSpawnFn, LiveUpdate, ResumableRun } from "@bean/core";
import type { ChatTurnEnd, ChatTurnStart } from "./chat-work.js";
import type { LiveRefusalCode, RoomMeta } from "./contract.js";
import type { OpenSession } from "./room-adapters.js";
import type { ClientId } from "./shell-ops.js";

// Desktop live agent sessions: Claude Code / Codex / opencode / agy streaming into the chat window —
// up to one per CLI per chat, all in the chat's one pinned project (#1451). The desktop sibling of
// chatops' LiveSessionRegistry, without its Discord-shaped parts (1900-char rollover, 1.5s render
// throttle, co-driver steering). See .memory/project-live-sessions.md.

/** A main→renderer push on `bean:live-event`. `seq` counts up per session from 1. `mountId` = the
 * chat that owns it, so the window routes it there even while that chat is hidden. */
export type LiveEvent = { mountId: string; seq: number } & LiveUpdate;

export type { HandoffItem, LiveReceipt };
export { ASK_LIMIT, buildHandoff } from "@bean/core";

export interface LiveStartRequest {
  agent: LiveCli;
  projectPath: string;
  /** The user's ask — the opening turn. Rejected (never truncated) past ASK_LIMIT. */
  ask: string;
  /** Recent chat items, oldest first; main keeps the tail (core buildHandoff). */
  history?: HandoffItem[];
  /** Short label for a composed `/skill` ask (`▶ name — rest`): the run log's instruction instead
   * of the whole skill body. Trimmed; empty/absent = the ask; past LABEL_LIMIT is rejected. */
  label?: string;
  /** Literal `--model` for the agent; absent = the CLI's own default. Must be in that CLI's
   * clis.json list — anything else is rejected, never swapped for another CLI. */
  model?: string;
  /** Optional reasoning effort for `model`; must be in that model's clis.json `efforts`. */
  effort?: string;
  /** The shell's id for this request (≤REQUEST_ID_LIMIT), echoed on `started`: a remote shell that
   * lost the reply across a reconnect pairs the start by it, never by agent or project. */
  requestId?: string;
  // Core-owned rooms only (#1886, room-adapters.ts LiveRef); ignored without them.
  chatId?: string;
  /** The hand-off offer an app from before #1946 answers with it: refused (room-adapters.ts). */
  cardId?: string;
  /** The user row this start delivers: one row, however many agents it goes to. */
  userRowId?: string;
  /** The words as typed, when `ask` says more. */
  row?: { text: string; display?: string; quote?: ChatQuote; skill?: boolean };
  spinOff?: { title?: string };
}

/** A send's outcome. `caughtUp` = chat messages the turn carrying this send frames ahead of it as the
 * agent's catch-up delta — cumulative over the resume's staged items and every send queued for that
 * same turn (it is framed once); `truncated` = some were cut or left out. */
export type LiveSendResult = { caughtUp: number; truncated: boolean } | { error: string };

export type LiveStartResult = { sessionId: string; handedOver: number } | { error: string; code?: LiveRefusalCode };
/** Continue live: the project comes from the recorded run, so the renderer learns it here. */
/** `model` = the recorded run's model it resumed with (still offered); absent = the CLI's default.
 * `scratch`: it ran in Bean's scratch workspace — the renderer can't tell that path from a removed project. */
export type LiveResumeResult = { sessionId: string; agent: LiveCli; projectPath: string; scratch?: true; model?: string; effort?: string } | { error: string; code?: LiveRefusalCode };

export const HANDOFF_ITEMS = HANDOFF_CAPS.items;
export const HANDOFF_CHARS = HANDOFF_CAPS.chars;
export const LABEL_LIMIT = 2000;
export const REQUEST_ID_LIMIT = 200;
// Upper bound on what main even looks at; the handoff keeps far fewer.
const HISTORY_MAX = 200;
/** Continue in Discord's own caps: the thread's model reads the carry as history, not a CLI's
 * opening prompt, so it keeps far more than a handoff. Core's MAX_CONTINUE_TAIL bounds the sum. */
export const CARRY_ITEMS = 60;
export const CARRY_CHARS = 32000;
export const CARRY_ITEM_CHARS = 4000;
/** The desktop chat's own summary of the messages before the carried ones — compact.ts's SUMMARY_MAX_CHARS, so a valid one is never cut. */
export const CARRY_SUMMARY_CHARS = 8000;
interface Caps { items: number; chars: number; itemChars: number }
const CARRY_CAPS: Caps = { items: CARRY_ITEMS, chars: CARRY_CHARS, itemChars: CARRY_ITEM_CHARS };

/** At most this many sessions at once across every chat — they run with permissions bypassed.
 * Starting and stopping ones count. */
export const LIVE_SESSION_CAP = 10;
/** How many holders the cap's refusal names. */
const CAP_NAMED = 2;

/** Who asks: a chat (`chatOf` in chat-sessions.ts: its id, or `mount:<id>` for a mount in none), which owns its sessions, and
 * the window's mount in it, which hears their pushes and whose leaving ends them. */
export interface LiveOwner { chatId: string; clientId: ClientId; mountId: string }

/** A linked chat's binding (#1582): its sessions belong to it, not to the window — they outlive their
 * window's release until a mount of the same chat and generation attaches them again (attachBound). `desktopId` is the chat's id. */
export interface LiveBinding { desktopId: string; generation: string }

/** liveBoundAttach's answer: the chat's open sessions, so a returning window shows their pill. `elsewhere` = another window holds it. */
export interface LiveBoundSession { sessionId: string; cli: LiveCli; busy: boolean; turns: number; receipt?: LiveReceipt; projectPath: string; scratch?: true; elsewhere?: true }

/** The session Discord steers in a linked chat (#1583): the one picked with Steer from Discord, else its oldest open one. */
export interface ThreadAgent { sessionId: string; cli: LiveCli }
export interface LiveBoundSnapshot { sessions: LiveBoundSession[]; threadAgent?: ThreadAgent }
/** A linked chat's thread agent as Discord sees it (#1585): `running` = a turn is running or owed. */
export type ThreadAgentState = ThreadAgent & { state: BoundLiveState };
/** A bound steer or stop's answer (core BoundAckResult). */
export type BoundAnswer = BoundAckResult;

/** The newest items that fit `caps`, oldest first, each `Who: text` passed through `shape`. */
function pickRecent(history: readonly HandoffItem[], caps: Caps): string[] {
  const picked: string[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0 && picked.length < caps.items; i--) {
    const item = history[i]!;
    const text = item.text.trim();
    if (!text) continue;
    const body = text.length > caps.itemChars ? `${text.slice(0, caps.itemChars)}…` : text;
    const who = item.role === "user" ? "User" : item.agent ? LIVE_AGENT_NAMES[item.agent] : "Bean";
    const entry = `${who}: ${body}`;
    if (used + entry.length > caps.chars) break;
    picked.unshift(entry);
    used += entry.length;
  }
  return picked;
}

/** Continue in Discord (#697): the recent chat as plain `Who: text` blocks under the carry caps,
 * led by the desktop chat's summary — the bot quotes and frames it (core `formatCarriedBlock`).
 * The renderer sends only the messages after its latest summary, so the summary covers everything
 * before them. `count` = messages carried (the summary isn't one). Untrusted renderer input. */
export function buildCarryTail(raw: unknown, rawSummary?: unknown): { tail: string; count: number } {
  const picked = pickRecent(parseHistory(raw), CARRY_CAPS);
  const summary = typeof rawSummary === "string" ? rawSummary.trim().slice(0, CARRY_SUMMARY_CHARS) : "";
  const lead = picked.length > 0 && summary ? [`Summary of the earlier messages: ${summary}`] : [];
  return { tail: [...lead, ...picked].join("\n\n"), count: picked.length };
}

/** What the project pin compares and turns spawn in: the real directory as the OS resolves it — so
 * `/p/` and `/p` are one project and a retargeted link is another. `.native`: JS realpathSync folds
 * `..` before following links (`/tmp/..` → `/`, not `/private`). Unresolvable = the path as given,
 * never normalized (`/missing/..` must not become `/`): its spawn then fails visibly. */
export function canonicalPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

const sameItem = (a: HandoffItem, b: HandoffItem): boolean =>
  a.role === b.role && a.text === b.text && a.agent === b.agent && a.to === b.to;

/** A staged delta plus a newer one: the newer one repeats however much of the staged tail it starts
 * with (the renderer's cursor doesn't move until a turn completes), so that overlap goes in once. */
export function mergeDelta(staged: readonly HandoffItem[], next: readonly HandoffItem[]): HandoffItem[] {
  for (let k = Math.min(staged.length, next.length); k > 0; k--) {
    if (next.slice(0, k).every((it, i) => sameItem(it, staged[staged.length - k + i]!))) return [...staged, ...next.slice(k)].slice(-HISTORY_MAX);
  }
  return [...staged, ...next].slice(-HISTORY_MAX);
}

// Renderer input is untrusted shape-wise: keep only well-formed items, at most HISTORY_MAX.
function parseHistory(raw: unknown): HandoffItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-HISTORY_MAX).flatMap((it): HandoffItem[] => {
    const o = it as { role?: unknown; text?: unknown; agent?: unknown; to?: unknown } | null;
    if (!o || (o.role !== "user" && o.role !== "reply") || typeof o.text !== "string") return [];
    return [{ role: o.role, text: o.text, ...(isLiveCli(o.agent) ? { agent: o.agent } : {}), ...(o.role === "user" && isLiveCli(o.to) ? { to: o.to } : {}) }];
  });
}

/** The live spawn on the login shell's resolved PATH (Finder-launched Electron gets launchd's —
 * safety-packaged-app-path-detection). claude reads further turns on stdin (`pipe`); codex,
 * opencode and agy spawn per turn with stdin `ignore` (opencode blocks forever on an open pipe), which is
 * why delegate-tasks' resolvedPathSpawnFn can't be reused for claude. claude also gets its artifact tools,
 * which `-p` leaves off; only here, never in delegates, sprouts or bot sessions (project-live-sessions). */
export function liveSpawnFn(agent: LiveCli, resolvedPath: string | undefined): LiveSessionSpawnFn {
  const stdin = agent === "claude" ? "pipe" : "ignore";
  return (command, args, cwd) =>
    spawn(command, args, {
      cwd,
      stdio: [stdin, "pipe", "pipe"],
      detached: true,
      env: spawnEnv({ ...(resolvedPath ? { PATH: resolvedPath } : {}), ...BEAN_GIT_IDENTITY, PWD: cwd,
        ...(agent === "claude" ? { CLAUDE_CODE_ARTIFACT: "1" } : {}) }),
    });
}

export interface LiveTasksDeps {
  /** Detected and not disabled in Settings. */
  enabledClis: () => CliName[];
  /** clis.json — the allowlist for a requested model. */
  cliModels: () => readonly CliModels[];
  /** A configured project's path, or Bean's scratch workspace. */
  projectAllowed: (path: string) => Promise<boolean>;
  /** The newest desktop `delegate_runs` row for a session id (findDelegateRun, surface "desktop"). */
  findResumable?: (sessionId: string) => ResumableRun;
  /** Any surface's resumable row (a Discord Continue live card may name a bot-recorded run, #1586); absent = findResumable. */
  findRun?: (sessionId: string) => ResumableRun;
  /** The bot-recorded session of the Discord thread this chat adopted (#1588), while the bot isn't running
   * it: the one non-desktop run the desk's Continue live may reopen (through `findRun`). */
  boundRun?: (chatId: string) => string | undefined;
  /** #1588: the CLI of a session the Discord bot still runs in this chat's linked thread — no desk start or
   * resume in that chat meanwhile (Bean turns are unaffected). */
  botHeld?: (chatId: string) => LiveCli | undefined;
  /** #1588: a session its chat let go of now runs detached under `b` — its bubble's mount route is gone. */
  onDetached?: (sessionId: string, agent: LiveCli, b: LiveBinding) => void;
  /** Whether this mount's chat is off the record: its sessions are recorded without what was asked (#1840). */
  offRecord?: (mountId: string) => boolean;
  /** Whether clis.json still offers `model` for `cli` — a resumed run's recorded model is
   * reapplied only then, else the CLI's default. Absent = never reapplied. */
  modelOffered?: (cli: LiveCli, model: string) => boolean;
  /** Where a "" (no project) request runs — the renderer doesn't know Bean's scratch path. */
  scratchPath?: string;
  /** Every event, for its chat's room and the pet's status; `event.mountId` = the window to push it to ("" = none holds it). */
  send: (event: LiveEvent, chatId: string) => void;
  /** What `liveOf` answers for this chat may have changed. */
  onChange?: (chatId: string) => void;
  /** What the cap's refusal calls a chat; undefined = one that must not be named. */
  titleOf?: (chatId: string) => string | undefined;
  newId: () => string;
  /** ~/.bean — run records (run-queue.ts) for crash cleanup. */
  dir: string;
  resolvedPath?: string;
  /** The chat's active binding (#1582), read when a window lets go of its sessions:
   * a bound chat's stay with the binding while detached. */
  boundOf?: (chatId: string) => LiveBinding | undefined;
  /** Whether `b` is still its chat's active binding — a detached session whose binding ended stops. */
  bindingActive?: (b: LiveBinding) => boolean;
  /** Appends a bound session's row to its binding's thread log (#1583) — only while `b` is still current. */
  logBound?: (b: LiveBinding, key: string, content: string) => void;
  /** A linked chat's thread agent changed (#1585): started, running/idle, another picked, or `ended`. */
  onThreadAgent?: (b: LiveBinding, agent: ThreadAgentState) => void;
  /** A linked chat's session's render event for its Discord thread (#1586); `n` counts up per session. */
  onBoundEvent?: (b: LiveBinding, sessionId: string, n: number, event: BoundRenderEvent) => void;
  /** A turn began or ended (#1792) — told before the event that says so. Neither comes for a turn cut by the host's quit. */
  onTurnBegin?: (turn: ChatTurnStart) => void;
  onTurnEnd?: (runId: string, end: ChatTurnEnd) => void;
  /** The running turn's CLI session (#1840): a plan step's chat may name it nowhere else after a restart. */
  onTurnSession?: (runId: string, cliId: string) => void;
  engine?: (req: LiveSessionRequest, cbs: LiveSessionCallbacks, spawnFn?: LiveSessionSpawnFn, idleTimeoutMs?: number) => LiveSessionHandle;
  idleTimeoutMs?: number;
}

interface Session {
  /** The chat that owns it, for good. */
  chatId: string;
  clientId: ClientId;
  /** "" = detached: its window let go of it and it runs on with its chat (#1951); only the chat's room hears it. */
  mountId: string;
  /** Set while detached from a linked chat (#1582): the binding it belongs to, which a returning mount must match to attach it. */
  bound?: LiveBinding;
  agent: LiveCli;
  /** The authorized path as projectAllowed matched it — what records, events and receipts carry. */
  projectPath: string;
  /** canonicalPath(projectPath), set at admission before any await: the chat's pin while this session
   * is open, and the directory every turn spawns in. */
  pin: string;
  seq: number;
  /** Catch-up items not yet sent — staged by a resume, merged by sends, framed (core buildDelta) into
   * the next turn the engine dispatches (frameTurn), then cleared. */
  delta: HandoffItem[];
  /** liveStart's requestId, echoed on `started`. */
  requestId?: string;
  /** Unset while startup awaits its checks — a stop then means "never spawn". */
  /** The project check let it start there: only then does its chat hear the project. */
  allowed?: true;
  handle?: LiveSessionHandle;
  stopping: boolean;
  /** Its running turn was told to stop, and hasn't ended yet. */
  interrupting?: boolean;
  /** The delegate session this one continues (Continue live) — claimed while it lives. */
  resumeId?: string;
  /** Literal --model: allowlisted (fresh) or the resumed run's recorded one, still offered; unset = the CLI's default. */
  model?: string;
  /** Optional allowlisted reasoning effort (mapped onto CLI argv or `effortIds` at spawn). */
  effort?: string;
  /** The CLI's session id once reported — claimed like resumeId, so Continue live can't put a
   * second writer on it while this child is still stopping. */
  cliId?: string;
  /** The user's ask, or its `/skill` label (fresh sessions only) — the delegate_runs `instruction`, never the handoff;
   * "" once its chat is off the record. */
  ask?: string;
  /** claude's child pid the run record was moved to (see trackPid). */
  pid?: number;
  /** A turn is running (the opening one, or a send). */
  busy?: boolean;
  /** The turn told to `onTurnBegin` and not ended yet. */
  turnRun?: string;
  /** Per-turn CLIs only: a send was accepted mid-turn, so the running turn's end isn't idle — their
   * next turn (spawned right after) takes the whole queue, merged, and its onTurnStart clears this.
   * claude isn't counted: it may inject a mid-turn send into the running turn, merge several into
   * one next turn, or answer each as its own turn, so its busy follows the stream instead —
   * idle at a `result`, relit by the next turn's `init` (engine onTurnStart, ~0.2s later).
   * ponytail: that result→init gap reads idle with a reply still to come (a plan step checks `unread`). */
  queued: boolean;
  /** `turn` events emitted — an interrupt aimed at an earlier turn (the renderer's count) is stale. */
  turns: number;
  /** claude only: messages written to its stdin it hasn't echoed back yet (`consumed`). Nonzero = a turn
   * is owed even in the result→init gap where `busy` reads idle, so a plan step never claims it (#1455). */
  unread?: number;
  /** Who sent each message the agent hasn't picked up yet, oldest first (#1585): `consumed` reaches the
   * desk only for its own, so a Discord steer can't clear the desk's "Not read yet". */
  origins: ("desk" | "discord")[];
  /** Images handed over from Discord so far — their `[Image #N]` numbers run on per session. */
  images: number;
  /** Stopped from the linked thread (#1585). */
  byDiscord?: true;
  /** Render events sent to the linked thread so far (#1586). */
  boundN: number;
  /** The running turn is a plan step's (#1586): its output stays off the linked thread. */
  planTurn?: boolean;
}

/** What a linked chat's host session starts or resumes from Discord (#1586), already re-validated by the host
 * except what live-tasks checks itself (CLI enabled, model offered, project allowed, the chat's slots). */
export type BoundStartRequest =
  | { action: "start"; cli: LiveCli; model?: string; projectPath: string; ask: string; label?: string }
  /** `cliId` = the CLI session a Continue live card names; absent = the one this linked chat last ran. */
  | { action: "resume"; cliId?: string };

/** The agent's file:// links (FILE_LINKS_INSTRUCTION, desktop-only) as their label — a phone can't open them.
 * Neither class takes `[`, so a failed match stops at the next one — linear on agent output (CodeQL #26). */
export function stripFileLinks(text: string): string {
  return text.replace(/\[([^[\]\n]*)\]\(file:\/\/[^)\s[]*\)/g, "$1").replace(/file:\/\/(\/\S*)/g, "$1");
}

// Distributive, so each event variant keeps its own fields.
type LiveEventBody = LiveEvent extends infer E ? E extends LiveEvent ? Omit<E, "sessionId" | "agent" | "mountId" | "seq"> : never : never;

/** Starts what `chatOf` answers for a mount in no chat. */
const NO_CHAT = "mount:";
/** One of a chat's sessions as its room shows it (`RoomMeta.live`). */
export type LiveView = NonNullable<RoomMeta["live"]>[number];

const sameBinding = (a: LiveBinding | undefined, b: LiveBinding): boolean => a?.desktopId === b.desktopId && a.generation === b.generation;

export function createLiveTasks(deps: LiveTasksDeps) {
  const engine = deps.engine ?? startLiveEngine;
  // Keyed by session id: "one per CLI per chat" is only a check in start()/resume().
  const sessions = new Map<string, Session>();
  // Per chat: the project its live sessions last ran in, for Cmd+click on a relative path
  // (#779). The pin keeps every open session of a chat in one project, so this is never ambiguous.
  // Outlives the session (older replies stay clickable); cleared once nothing holds the chat (dropChat).
  const chatProjects = new Map<string, string>();
  // Sessions recorded per chat, until dropChat: its saved transcript may not name them yet.
  const recorded = new Map<string, Set<string>>();
  // Linked chat (desktopId) → the session picked with Steer from Discord, under that binding's generation (#1583).
  const steered = new Map<string, { generation: string; sessionId: string }>();
  // Linked chat (desktopId) → its last ended session's CLI id, under that generation: what `/continue` resumes (#1586).
  // ponytail: in memory — a host restart forgets it (`continue` then says there's nothing to resume).
  const lastEnded = new Map<string, { generation: string; cliId: string }>();

  /** The binding a session belongs to now: the one it was detached under, else its chat's. */
  const bindingOf = (s: Session): LiveBinding | undefined => s.bound ?? deps.boundOf?.(s.chatId);
  // A history write must never break the session's event flow.
  const logBound = (s: Session, key: string, content: string): void => {
    const b = bindingOf(s);
    if (!b || !deps.logBound) return;
    try { deps.logBound(b, key, content); } catch (err) {
      console.error("bean: bound live history append failed:", err instanceof Error ? err.message : String(err));
    }
  };
  const inChat = (chatId: string): [string, Session][] => [...sessions].filter(([, s]) => s.chatId === chatId);
  /** The one of `b`'s open sessions Discord steers. */
  const steeredOf = (b: LiveBinding, mine: [string, Session][]): ThreadAgent | undefined => {
    const pick = steered.get(b.desktopId);
    const chosen = (pick?.generation === b.generation ? mine.find(([id]) => id === pick.sessionId) : undefined) ?? mine[0];
    return chosen && { sessionId: chosen[0], cli: chosen[1].agent };
  };
  const threadAgentOf = (b: LiveBinding): ThreadAgent | undefined =>
    steeredOf(b, inChat(b.desktopId).filter(([, s]) => !s.stopping && sameBinding(bindingOf(s), b)));

  /** A bound session's render event to its linked thread (#1586) — never a plan step's turn output. */
  const forward = (sessionId: string, s: Session, event: BoundRenderEvent): void => {
    const b = bindingOf(s);
    if (!b || !deps.onBoundEvent) return;
    if (s.planTurn && (event.type === "turn-start" || event.type === "text" || event.type === "turn")) return;
    try { deps.onBoundEvent(b, sessionId, ++s.boundN, event); } catch (err) {
      console.error("bean: bound live event failed:", err instanceof Error ? err.message : String(err));
    }
  };
  const isScratch = (s: Session): boolean => !s.projectPath || s.projectPath === deps.scratchPath;
  const projectLabel = (s: Session): string =>
    isScratch(s) ? "Bean's scratch workspace" : basename(s.projectPath) || s.projectPath;

  const working = (s: Session): boolean => s.busy === true || s.queued || !s.handle || (s.unread ?? 0) > 0;
  // What each linked chat's thread agent was last published as (#1585), by desktopId.
  const published = new Map<string, { generation: string } & ThreadAgentState>();
  /** Tells Discord about every thread agent that changed since the last call — and one that's gone. */
  const publish = (): void => {
    if (!deps.onThreadAgent) return;
    const now = new Map<string, { b: LiveBinding; a: ThreadAgentState }>();
    for (const s of sessions.values()) {
      const b = bindingOf(s);
      if (!b || now.has(b.desktopId)) continue;
      const a = threadAgentOf(b);
      const t = a && sessions.get(a.sessionId);
      if (a && t) now.set(b.desktopId, { b, a: { ...a, state: working(t) ? "running" : "idle" } });
    }
    const tell = (b: LiveBinding, a: ThreadAgentState): void => {
      try { deps.onThreadAgent?.(b, a); } catch (err) {
        console.error("bean: thread agent publish failed:", err instanceof Error ? err.message : String(err));
      }
    };
    for (const [d, p] of [...published]) {
      const n = now.get(d);
      if (n && n.b.generation === p.generation && n.a.sessionId === p.sessionId) continue;
      published.delete(d);
      tell({ desktopId: d, generation: p.generation }, { sessionId: p.sessionId, cli: p.cli, state: "ended" });
    }
    for (const [d, { b, a }] of now) {
      const was = published.get(d);
      if (was?.state === a.state) continue;
      published.set(d, { generation: b.generation, ...a });
      tell(b, a);
      // A new thread agent (a start, a re-pick, or every one again on the bot's ready) opens a fresh card there.
      const t = sessions.get(a.sessionId);
      if (t && !was) {
        forward(a.sessionId, t, { type: "started", cli: t.agent, project: projectLabel(t) });
        // Not while it's still launching (no handle yet): a lazy start would type forever; a real turn reports its own.
        if (a.state === "running" && t.handle && !t.planTurn) forward(a.sessionId, t, { type: "turn-start" });
      }
    }
  };

  /** The session changed: its chat's clients hear it, then Discord. */
  const told = (s: Session): void => {
    deps.onChange?.(s.chatId);
    publish();
  };
  const emit = (sessionId: string, s: Session, body: LiveEventBody): void => {
    deps.send({ ...body, sessionId, agent: s.agent, mountId: s.mountId, seq: ++s.seq } as LiveEvent, s.chatId);
    // Streamed prose and tool lines never change who Discord steers or whether it's busy.
    if (body.type !== "output" && body.type !== "text") told(s);
    // After publish: the thread hears who its agent is (and gets its card) before that agent's output.
    if (body.type === "turn-start") forward(sessionId, s, { type: "turn-start" });
    else if (body.type === "text") forward(sessionId, s, { type: "text", text: stripFileLinks(body.text) });
    else if (body.type === "turn") forward(sessionId, s, { type: "turn", result: stripFileLinks(body.result), ...(body.images?.length ? { images: body.images } : {}) });
    else if (body.type === "ended") forward(sessionId, s, { type: "ended", reason: body.reason });
  };

  /** The agent is on a turn. Any sign of one lands here, so a turn already told is left alone. */
  const tellSession = (s: Session): void => {
    const id = s.cliId ?? s.resumeId;
    if (s.turnRun !== undefined && id) deps.onTurnSession?.(s.turnRun, id);
  };
  const beginTurn = (sessionId: string, s: Session): void => {
    const was = s.busy;
    s.busy = true;
    if (!was) deps.onChange?.(s.chatId);
    if (s.turnRun !== undefined || s.stopping) return;
    s.turnRun = liveTurnKey(sessionId, s.turns + 1);
    deps.onTurnBegin?.({ runId: s.turnRun, agent: s.agent, projectPath: s.projectPath, at: s.chatId.startsWith(NO_CHAT) ? { mountId: s.mountId } : { threadId: s.chatId } });
    tellSession(s);
  };
  const endTurn = (s: Session, end: ChatTurnEnd): void => {
    const run = s.turnRun;
    if (run === undefined) return;
    delete s.turnRun;
    deps.onTurnEnd?.(run, end);
  };

  // Only reached from the engine's onExit, i.e. once the child is confirmed dead — so the run
  // record can go now (same reasoning as delegate-tasks' emit()).
  const ended = (sessionId: string, err?: Error): void => {
    const s = sessions.get(sessionId);
    if (!s) return;
    sessions.delete(sessionId);
    releaseRun(deps.dir, sessionId);
    endTurn(s, err ? { status: "failed", summary: err.message } : s.stopping ? { status: "stopped" } : { status: "failed", summary: "The session ended before it answered." });
    const b = bindingOf(s);
    const cliId = s.cliId ?? s.resumeId;
    if (b && cliId) lastEnded.set(b.desktopId, { generation: b.generation, cliId });
    // A linked chat's session logs how it ended (not a stop: End, a switch or a window close is the desk's own act).
    const key = liveTurnKey(sessionId, "end");
    if (err) {
      logBound(s, key, liveEndTurn(s.agent, err.message));
      emit(sessionId, s, { type: "ended", reason: "failed", error: err.message, key });
    } else if (s.stopping) emit(sessionId, s, { type: "ended", reason: "stopped", ...(s.byDiscord ? { by: "discord" as const } : {}) });
    else {
      logBound(s, key, liveEndTurn(s.agent));
      emit(sessionId, s, { type: "ended", reason: "ended", key });
    }
  };

  const owns = (s: Session, o: LiveOwner): boolean => s.chatId === o.chatId;
  // A session that's stopping (End, a switch) is on its way out: it holds neither its CLI's slot nor the pin.
  const open = (o: LiveOwner): Session[] => [...sessions.values()].filter((s) => owns(s, o) && !s.stopping);
  /** Whether this chat has an open session (of `agent`, when given). */
  const hasSession = (o: LiveOwner, agent?: LiveCli): boolean => open(o).some((s) => agent === undefined || s.agent === agent);
  /** Names who holds the slots. An off-the-record chat's title stays its own. */
  const capReached = (): string => {
    const names = [...sessions.values()].slice(0, CAP_NAMED).map((s) => {
      const title = deps.titleOf?.(s.chatId);
      return title === undefined ? "an off-the-record chat" : `${title} (${LIVE_AGENT_NAMES[s.agent]})`;
    });
    return `${LIVE_SESSION_CAP} agent sessions are already open. End one first: ${names.join(", ")} + ${sessions.size - names.length} more.`;
  };
  // Why this chat can't open an `agent` session (in canonical project `pin`, when known) now, if it can't.
  const refusal = (o: LiveOwner, agent: LiveCli, want?: string): { error: string; code?: LiveRefusalCode } | undefined => {
    const held = deps.botHeld?.(o.chatId);
    if (held) return { error: `${LIVE_AGENT_NAMES[held]} is still running in the Discord bot — available here when it ends.`, code: "botHeld" };
    if (hasSession(o, agent)) return { error: `This chat already has a ${LIVE_AGENT_NAMES[agent]} session — end it first.` };
    const pin = open(o)[0]?.pin;
    if (want !== undefined && pin !== undefined && pin !== want) {
      return { error: "This chat's agents are working in another project — end them all to switch projects.", code: "project" };
    }
    return sessions.size >= LIVE_SESSION_CAP ? { error: capReached(), code: "cap" } : undefined;
  };

  /** Why `agent` can't run with these picks, or at all. */
  const pickRefusal = (agent: LiveCli, model?: string, effort?: string): string | undefined => {
    const name = LIVE_AGENT_NAMES[agent];
    if (!deps.enabledClis().includes(agent)) return `${name} isn't installed or is turned off in Settings.`;
    if (model !== undefined && !cliOffersModel(deps.cliModels(), agent, model)) return `${name} doesn't offer the model "${model.slice(0, 80)}" in clis.json.`;
    if (effort !== undefined && (!model || !cliOffersEffort(deps.cliModels(), agent, model, effort))) return `${name} doesn't offer effort "${effort.slice(0, 40)}" for that model in clis.json.`;
    return undefined;
  };

  const stopSession = (s: Session): void => {
    s.stopping = true;
    deps.onChange?.(s.chatId);
    s.handle?.stop(); // ended() fires from onExit once the process is gone
  };

  // Its window let go of it (a release, a window close, a lost shell's grace): it runs on, detached (#1951). One
  // started in no chat has nowhere to come back to: it stops.
  const letGo = (sessionId: string, s: Session): void => {
    if (s.stopping || s.chatId.startsWith(NO_CHAT)) { stopSession(s); return; }
    const b = deps.boundOf?.(s.chatId);
    if (b) s.bound = b;
    s.mountId = "";
    deps.onChange?.(s.chatId);
    if (b) deps.onDetached?.(sessionId, s.agent, b);
  };

  // A send the engine took (its origin already queued): busy now, Discord told it's running.
  const accepted = (sessionId: string, s: Session, wasBusy: boolean): void => {
    if (wasBusy && s.agent !== "claude") s.queued = true;
    if (s.agent === "claude") s.unread = (s.unread ?? 0) + 1;
    beginTurn(sessionId, s);
    trackPid(sessionId, s);
    told(s);
  };

  /** A bound steer/stop's target (#1585): `sessionId` must be `b`'s thread agent right now. */
  const boundTarget = (b: LiveBinding, sessionId: string): Session | BoundAckResult => {
    const s = sessions.get(sessionId);
    if (!deps.bindingActive?.(b) || (s && !sameBinding(bindingOf(s), b))) return { refused: "stale-generation" };
    if (!s) return { refused: "no-session" };
    if (s.stopping) return { refused: "stopping" };
    if (threadAgentOf(b)?.sessionId !== sessionId) return { refused: "stale-generation" };
    return s;
  };
  const isSession = (v: Session | BoundAckResult): v is Session => "agent" in v;

  const receiptOf = (agent: LiveCli, id: string): LiveReceipt => ({ sessionId: id, agent, label: `${agent} · ${id.slice(0, 4)}…` });

  // Copied from the chatops registry: claude is one long-lived child, so the record moves to
  // its pid; codex/opencode spawn per turn, so it stays on this process (a dead between-turns
  // child's pid would get swept). A lazy resume spawns claude on its first send.
  const trackPid = (sessionId: string, s: Session): void => {
    const pid = s.handle?.pid;
    if (s.agent !== "claude" || sessions.get(sessionId) !== s || typeof pid !== "number" || pid === s.pid) return;
    s.pid = pid;
    updateRunPid(deps.dir, sessionId, pid);
  };

  /** Spawns a registered session (prompt "" = lazily, on the first send); returns the reason it couldn't. */
  const launch = (sessionId: string, s: Session, projectPath: string, prompt: string, handedOver: number, origin: "desk" | "discord" = "desk"): string | undefined => {
    const agent = s.agent;
    recordRun(deps.dir, sessionId, projectPath, process.pid);
    chatProjects.set(s.chatId, projectPath);
    s.allowed = true;
    emit(sessionId, s, {
      type: "started", projectPath, handedOver,
      ...(isScratch(s) ? { scratch: true as const } : {}),
      ...(prompt === "" ? { waiting: true as const } : {}),
      ...(s.requestId ? { requestId: s.requestId } : {}),
    });
    const wire = resolveWireModel(deps.cliModels(), agent, s.model, s.effort);
    // Before the engine: it may dispatch the opening turn (and report it consumed) inside the call.
    if (prompt) {
      s.origins.push(origin);
      beginTurn(sessionId, s);
    }
    try {
      s.handle = engine(
        {
          // The directory the pin resolved at admission, not the path again: a symlink retargeted since
          // can't move a later turn (per-turn CLIs spawn every turn) into another project.
          cli: agent, projectPath: s.pin, prompt,
          ...(wire.model ? { model: wire.model } : {}),
          ...(wire.effort ? { effort: wire.effort } : {}),
          ...(s.resumeId ? { resume: s.resumeId } : {}),
          fileLinks: true, // desktop chat renders file:/// links as previews
          // At dispatch, never at send: a queued turn's catch-up stays out of the 4k turn queue.
          frameTurn: (text) => {
            if (sessions.get(sessionId) !== s || s.delta.length === 0) return text;
            const framed = buildDelta(s.delta, text);
            if ("error" in framed) return text; // send() checked the same ask; kept staged if not
            s.delta = [];
            return framed.prompt;
          },
        },
        {
          onOutput: (line) => { if (sessions.get(sessionId) === s && !s.stopping) { beginTurn(sessionId, s); emit(sessionId, s, { type: "output", line }); } },
          onText: (text) => { if (sessions.get(sessionId) === s && !s.stopping) { beginTurn(sessionId, s); emit(sessionId, s, { type: "text", text }); } },
          // Per-turn CLIs start a queued (merged) turn right after the last one's end; claude reports it
          // when the next turn's first event lands.
          onTurnStart: () => {
            if (sessions.get(sessionId) !== s) return;
            beginTurn(sessionId, s);
            s.queued = false; // the queue is this turn
            if (!s.stopping) emit(sessionId, s, { type: "turn-start" });
          },
          onConsumed: (count) => {
            if (sessions.get(sessionId) !== s) return;
            if (s.unread) s.unread = Math.max(0, s.unread - count);
            // A consumed message is owed a reply: busy until the turn carrying it completes (claude can
            // echo one in the result→init gap, before its turn's first event relights busy).
            beginTurn(sessionId, s);
            // Only the desk's own sends clear its "Not read yet" (#1585); an unknown origin counts as the desk's.
            const desk = count - s.origins.splice(0, count).filter((o) => o === "discord").length;
            if (!s.stopping && desk > 0) emit(sessionId, s, { type: "consumed", count: desk });
            else if (!s.stopping) told(s);
          },
          onTurnComplete: (t) => {
            if (sessions.get(sessionId) !== s) return;
            endTurn(s, { status: t.interrupted ? "stopped" : t.failed ? "failed" : "ok", summary: t.result });
            s.busy = s.queued;
            s.queued = false;
            s.interrupting = false;
            s.turns++;
            const planTurn = s.planTurn;
            // A linked chat's final lands on its thread's log first, so a window that isn't there loses nothing.
            const key = liveTurnKey(sessionId, s.turns);
            const content = liveFinalTurn(agent, t.result);
            if (content) logBound(s, key, content);
            emit(sessionId, s, {
              type: "turn", result: t.result, key,
              ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
              ...(t.costUsd !== undefined ? { costUsd: t.costUsd } : {}),
              ...(t.failed !== undefined ? { failed: t.failed } : {}),
              ...(t.interrupted ? { interrupted: true as const } : {}),
              ...(t.images?.length ? { images: t.images } : {}),
            });
            if (planTurn) s.planTurn = false; // a queued send's next turn is no longer the plan's
          },
          onSessionId: (id) => {
            if (sessions.get(sessionId) !== s || !isLiveSessionId(agent, id)) return;
            s.cliId = id;
            tellSession(s);
            // A resume continues a session that already has its row.
            if (id !== s.resumeId) {
              recordDelegateSession(dbFile(deps.dir), { surface: "desktop", cli: agent, sessionId: id, projectPath, instruction: s.ask ?? "" });
              recorded.set(s.chatId, (recorded.get(s.chatId) ?? new Set()).add(id));
            }
            emit(sessionId, s, { type: "session", receipt: receiptOf(agent, id) });
          },
          onExit: (err) => ended(sessionId, err),
        },
        liveSpawnFn(agent, deps.resolvedPath),
        deps.idleTimeoutMs,
      );
    } catch (err) {
      ended(sessionId, err instanceof Error ? err : new Error(String(err)));
      return `${LIVE_AGENT_NAMES[agent]} couldn't start.`;
    }
    // The engine may have ended it already (a synchronous spawn failure reports through onExit).
    if (sessions.get(sessionId) !== s) return `${LIVE_AGENT_NAMES[agent]} couldn't start.`;
    if (prompt) s.busy = true;
    if (prompt && agent === "claude") s.unread = (s.unread ?? 0) + 1;
    trackPid(sessionId, s);
    deps.onChange?.(s.chatId); // no longer starting
    return undefined;
  };

  /** Takes a slot, and tells the chat: its clients know the session's id while it still starts. */
  const register = (sessionId: string, s: Session): void => {
    sessions.set(sessionId, s);
    deps.onChange?.(s.chatId);
  };
  const unregister = (sessionId: string, s: Session): void => {
    sessions.delete(sessionId);
    deps.onChange?.(s.chatId);
  };

  return {
    /** Whether this chat already has an agent session (of `agent`, when given). */
    hasSession,
    /** Whether this chat could open an `agent` session now (Bean offers a hand-off only then). */
    canStart: (o: LiveOwner, agent: LiveCli): boolean => refusal(o, agent) === undefined,
    pickRefusal,
    /** Why chat `chatId` can't open an `agent` session in `projectPath` ("" = scratch) now. */
    openRefusal: (chatId: string, agent: LiveCli, projectPath: string): { error: string; code?: LiveRefusalCode } | undefined =>
      refusal({ chatId, clientId: -1, mountId: "" }, agent, canonicalPath(projectPath || deps.scratchPath || "")),
    /** The project ("" = scratch) the chat's sessions hold it to, from the moment one was let in; one that is ending holds nothing. */
    pinnedIn: (chatId: string): string | undefined => {
      const s = inChat(chatId).find(([, x]) => !x.stopping)?.[1];
      return s && (isScratch(s) ? "" : s.projectPath);
    },

    /** A plan step's start (#1455): `signal` aborted while the project check awaits = never spawned; `pin` =
     * the canonical project its grant was made in — the path resolving anywhere else now is refused. */
    async start(owner: LiveOwner, raw: unknown, plan?: { signal?: AbortSignal; pin?: string }): Promise<LiveStartResult> {
      const signal = plan?.signal;
      const req = raw as Partial<LiveStartRequest> | null;
      if (!req || !isLiveCli(req.agent) || typeof req.projectPath !== "string" || typeof req.ask !== "string") {
        return { error: "Invalid live session request." };
      }
      const label = req.label === undefined ? "" : typeof req.label === "string" ? req.label.trim() : undefined;
      if (label === undefined) return { error: "Invalid live session request." };
      if (label.length > LABEL_LIMIT) return { error: `That label is too long (${label.length} of ${LABEL_LIMIT} characters).` };
      const agent = req.agent;
      const { model, effort } = req;
      if ((model !== undefined && typeof model !== "string") || (effort !== undefined && typeof effort !== "string")) return { error: "Invalid live session request." };
      const unoffered = pickRefusal(agent, model, effort);
      if (unoffered !== undefined) return { error: unoffered };
      const requestId = req.requestId;
      if (requestId !== undefined && (typeof requestId !== "string" || !requestId || requestId.length > REQUEST_ID_LIMIT)) {
        return { error: "Invalid live session request." };
      }
      const handoff = buildHandoff(parseHistory(req.history), req.ask);
      if ("error" in handoff) return handoff;
      const projectPath = req.projectPath || deps.scratchPath || "";
      const pin = canonicalPath(projectPath);
      if (plan?.pin !== undefined && pin !== plan.pin) return { error: "That project now resolves to another folder — the plan won't follow it." };
      const refused = refusal(owner, agent, pin);
      if (refused) return refused;
      // Registered before any await, so a window close during startup finds it and cancels the spawn,
      // and a second start in this chat already sees its CLI slot and project pin taken.
      const sessionId = deps.newId();
      const s: Session = {
        ...owner, agent, projectPath, pin, seq: 0, delta: [], stopping: false, queued: false, turns: 0, origins: [], images: 0, boundN: 0,
        ask: deps.offRecord?.(owner.mountId) ? "" : label || req.ask.trim(), ...(plan ? { planTurn: true } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(requestId ? { requestId } : {}),
      };
      register(sessionId, s);
      let allowed = false;
      try {
        allowed = await deps.projectAllowed(projectPath);
      } catch {
        // treated as not allowed
      }
      if (!allowed || s.stopping || signal?.aborted) {
        unregister(sessionId, s);
        return { error: allowed ? "Stopped before it started." : "That project isn't configured in Bean." };
      }

      const err = launch(sessionId, s, projectPath, handoff.prompt, handoff.count);
      if (err) return { error: err };
      return { sessionId, handedOver: handoff.count };
    },

    /** Continue live from a finished desktop delegate card. Only the session id comes from the
     * renderer: the CLI, project and model (while still offered) are the recorded run's (the CLI is frozen — no substitute, and a
     * rejected id ends with RESUME_REJECTED, never a fresh session). No handoff and no opening turn:
     * the agent already has its context, and the user's first send opens it — with `delta` (what it
     * missed) staged until that send is accepted. Claimed while it lives, so a double click can't put
     * two writers on it. */
    resume(owner: LiveOwner, rawId: unknown, rawDelta?: unknown): LiveResumeResult {
      if (typeof rawId !== "string" || (rawDelta !== undefined && !Array.isArray(rawDelta))) return { error: "Invalid live session request." };
      let found: ResumableRun;
      try {
        found = deps.findResumable?.(rawId) ?? { refusal: "I have no record of that run." };
        if ("refusal" in found && deps.findRun && deps.boundRun?.(owner.chatId) === rawId) found = deps.findRun(rawId);
      } catch {
        found = { refusal: "I have no record of that run." };
      }
      if ("refusal" in found) return { error: found.refusal, code: "gone" };
      const { cli, projectPath, model } = found.run;
      if (!isLiveCli(cli)) return { error: "That run can't continue live." };
      if (!deps.enabledClis().includes(cli)) return { error: `${LIVE_AGENT_NAMES[cli]} isn't installed or is turned off in Settings.` };
      const id = found.run.sessionId;
      if ([...sessions.values()].some((x) => x.resumeId === id || x.cliId === id)) return { error: "That session is already live." };
      const pin = canonicalPath(projectPath);
      const refused = refusal(owner, cli, pin);
      if (refused) return refused;
      const sessionId = deps.newId();
      const kept = model && deps.modelOffered?.(cli, model) ? { model } : {};
      const s: Session = {
        ...owner, agent: cli, projectPath, pin, seq: 0, delta: parseHistory(rawDelta), stopping: false, queued: false, turns: 0, origins: [], images: 0, boundN: 0, resumeId: id, ...kept,
      };
      register(sessionId, s);
      const err = launch(sessionId, s, projectPath, "", 0);
      return err ? { error: err } : { sessionId, agent: cli, projectPath, ...(projectPath === deps.scratchPath ? { scratch: true as const } : {}), ...kept };
    },

    /** `delta` = chat items the agent missed, oldest first: merged into any staged ones and framed
     * ahead of this text when its turn dispatches. A refused send leaves the staged delta as it was. */
    /** `plan` (#1586): a plan step's send — its turn stays off a linked chat's thread. */
    send(owner: LiveOwner, sessionId: unknown, text: unknown, rawDelta?: unknown, plan?: boolean): LiveSendResult {
      const s = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (!s || !owns(s, owner) || s.stopping) return { error: "That agent session has ended." };
      if (!s.handle) return { error: `${LIVE_AGENT_NAMES[s.agent]} is still starting. Try again in a moment.` };
      if (typeof text !== "string" || !text.trim()) return { error: "Nothing to send." };
      if (text.length > ASK_LIMIT) return { error: `That message is too long (${text.length} of ${ASK_LIMIT} characters).` };
      if (rawDelta !== undefined && !Array.isArray(rawDelta)) return { error: "Invalid live session request." };
      const staged = s.delta;
      const merged = mergeDelta(staged, parseHistory(rawDelta));
      const preview = merged.length > 0 ? buildDelta(merged, text) : undefined;
      if (preview && "error" in preview) return preview;
      // Staged before handle.send: an idle session dispatches inside it (frameTurn).
      s.delta = merged;
      // Read first: a per-turn CLI with no turn running starts this one inside send() (onTurnStart).
      const wasBusy = s.busy === true;
      // Before handle.send: an idle per-turn CLI dispatches (and reports it consumed) inside it.
      s.origins.push("desk");
      if (!s.handle.send(text)) {
        s.delta = staged;
        s.origins.pop();
        return { error: TURN_QUEUE_FULL };
      }
      // The turn failed to dispatch and the engine ended the session (its `ended` event says why).
      if (sessions.get(sessionId as string) !== s) return { error: `${LIVE_AGENT_NAMES[s.agent]} couldn't run that turn.` };
      if (plan) s.planTurn = true;
      accepted(sessionId as string, s, wasBusy);
      return { caughtUp: preview?.count ?? 0, truncated: preview?.truncated ?? false };
    },

    /** Stop / Esc Esc: ends the running turn, the session stays. `turns` = the `turn` events the
     * renderer had seen — main having emitted more means the turn it meant already ended, so the
     * press is dropped rather than cutting a queued turn short. False = nothing was interrupted. */
    interrupt(owner: LiveOwner, sessionId: unknown, turns: unknown): boolean {
      const s = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (!s || !owns(s, owner) || !s.handle || s.stopping) return false;
      if (typeof turns !== "number" || !Number.isInteger(turns) || s.turns > turns) return false;
      if (!s.handle.interrupt()) return false;
      s.interrupting = working(s); // not when it ended inside the call
      deps.onChange?.(s.chatId);
      return true;
    },

    stop(owner: LiveOwner, sessionId: unknown): void {
      const s = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (s && owns(s, owner)) stopSession(s);
    },

    /** A live session (any chat, a stopping one too) holds this CLI session id. */
    holds: (cliId: string): boolean => [...sessions.values()].some((x) => x.resumeId === cliId || x.cliId === cliId),

    /** Continue in Discord from an agent chat (#1587): the CLI id of this chat's open `agent` session, once reported. */
    cliIdOf: (chatId: string, agent: LiveCli): string | undefined => {
      const s = [...sessions.values()].find((x) => x.chatId === chatId && !x.stopping && x.agent === agent);
      return s?.cliId ?? s?.resumeId;
    },

    /** Unlink (#1587): the CLI id of the session this linked chat last ran under `b` — only while none of its
     * sessions runs, so Discord's Continue live can take it over. */
    unlinkedReceipt(b: LiveBinding): string | undefined {
      if (inChat(b.desktopId).some(([, x]) => !x.stopping)) return undefined;
      const last = lastEnded.get(b.desktopId);
      return last?.generation === b.generation ? last.cliId : undefined;
    },

    /** This chat's open `agent` session (a plan step's target, #1455): `busy` = a turn is running or queued
     * (a send now would queue behind it), or it's still starting. */
    sessionOf(owner: LiveOwner, agent: LiveCli): { sessionId: string; busy: boolean; pin: string } | undefined {
      for (const [id, s] of sessions) {
        if (owns(s, owner) && !s.stopping && s.agent === agent) return { sessionId: id, busy: working(s), pin: s.pin };
      }
      return undefined;
    },

    /** `turn` events this session has emitted so far (a plan step settles only on the one it dispatched). */
    turnsOf: (sessionId: string): number | undefined => sessions.get(sessionId)?.turns,

    /** The binding a session runs under (#1588): its chat's, or the one it's detached under. */
    bindingOfSession: (sessionId: string): LiveBinding | undefined => {
      const s = sessions.get(sessionId);
      return s && bindingOf(s);
    },

    /** The project this chat's live sessions (last) ran in; undefined = none yet. */
    projectOf: (chatId: string): string | undefined => chatProjects.get(chatId),

    /** The chat's sessions as its room shows them (`RoomMeta.live`), one that still starts included. `b` = its Discord link now. */
    liveOf(chatId: string, b?: LiveBinding): LiveView[] {
      const mine = inChat(chatId);
      const steers = b && steeredOf(b, mine.filter(([, s]) => !s.stopping && (!s.bound || sameBinding(s.bound, b))));
      return mine.map(([sessionId, s]) => ({
        agent: s.agent, sessionId, ...(s.allowed ? { project: isScratch(s) ? "" : s.projectPath } : {}), turns: s.turns,
        state: s.stopping || s.interrupting ? "stopping" : !s.handle ? "starting" : s.busy || s.queued ? "busy" : "open", // never `unread`: it could hold Stop up (#725)
        ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}), ...(steers?.sessionId === sessionId ? { steersDiscord: true as const } : {}),
        ...(s.mountId ? { mountId: s.mountId } : {}),
      }));
    },

    /** The chat's sessions for its room's transcript (room-adapters.ts `syncLives`). */
    openIn: (chatId: string): OpenSession[] => inChat(chatId).map(([sessionId, s]) => {
      const cli = s.cliId ?? s.resumeId;
      return {
        sessionId, agent: s.agent, project: isScratch(s) ? "" : s.projectPath, turns: s.turns, started: s.allowed === true,
        ...(cli ? { cli } : {}), ...(s.cliId ? { receipt: receiptOf(s.agent, s.cliId) } : s.resumeId ? { reopened: true as const } : {}),
      };
    }),

    /** A window left the chat: the sessions it held run on without it. */
    releaseMount(mountId: string): void {
      for (const [id, s] of sessions) if (s.mountId === mountId) letGo(id, s);
    },

    /** The chat is over (an off-the-record one that was left, or deleted): every session in it stops, whichever window holds it. */
    stopChat(chatId: string): void {
      for (const [, s] of inChat(chatId)) if (!s.stopping) stopSession(s);
    },

    /** This Bean may not run anything any more (its scheduler lease is lost): every session stops, one still starting included. */
    stopAll(): void {
      for (const s of sessions.values()) if (!s.stopping) stopSession(s);
    },

    /** Nothing holds the chat any more. */
    dropChat(chatId: string): void {
      chatProjects.delete(chatId);
      recorded.delete(chatId);
    },

    /** A chat went off the record (#1840): what it asked leaves the run log — ended sessions' too —
     * and a session whose CLI id is still to come writes none. */
    forgetChat(chatId: string): void {
      const ids = new Set(recorded.get(chatId));
      for (const [, s] of inChat(chatId)) {
        s.ask = "";
        const id = s.cliId ?? s.resumeId;
        if (id) ids.add(id);
      }
      eraseDelegateInstructions(dbFile(deps.dir), [...ids]);
    },

    /** liveBoundAttach (#1582): a mount takes back the chat's detached sessions (a linked chat's: under its binding), then
     * answers every open session of the chat. */
    attachBound(owner: LiveOwner): LiveBoundSnapshot {
      const b = deps.boundOf?.(owner.chatId);
      for (const [, s] of inChat(owner.chatId)) {
        if (s.mountId !== "" || s.stopping || (s.bound && !(b && sameBinding(s.bound, b)))) continue;
        s.clientId = owner.clientId;
        s.mountId = owner.mountId;
        delete s.bound;
        deps.onChange?.(s.chatId);
      }
      const list = [...sessions].filter(([, s]) => owns(s, owner) && !s.stopping && s.allowed).map(([sessionId, s]) => { // before that, only its room tells of it
        const cliId = s.cliId ?? s.resumeId;
        return {
          sessionId, cli: s.agent, busy: s.busy === true || s.queued || !s.handle, turns: s.turns, projectPath: s.projectPath,
          ...(cliId ? { receipt: receiptOf(s.agent, cliId) } : {}),
          ...(isScratch(s) ? { scratch: true as const } : {}), ...(s.mountId !== owner.mountId ? { elsewhere: true as const } : {}),
        };
      });
      const agent = b && threadAgentOf(b);
      publish(); // a chat linked just now has a thread agent from here on
      return { sessions: list, ...(agent ? { threadAgent: agent } : {}) };
    },

    /** Steer from Discord (#1583): this linked chat's session Discord steers — only under its current
     * generation, and only one of its own open sessions. */
    selectBound(owner: LiveOwner, sessionId: unknown, generation: unknown): { threadAgent: ThreadAgent } | { error: string } {
      const b = deps.boundOf?.(owner.chatId);
      if (!b || typeof generation !== "string" || b.generation !== generation) return { error: "This chat isn't linked any more." };
      const s = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (!s || !owns(s, owner) || s.stopping) return { error: "That agent session isn't in this chat." };
      steered.set(b.desktopId, { generation, sessionId: sessionId as string });
      told(s);
      return { threadAgent: { sessionId: sessionId as string, cli: s.agent } };
    },

    /** Whether `sessionId` is `b`'s thread agent now, or why it can't be steered (#1585). Read before boundSend, so a plan
     * pauses only for a steer that goes in. */
    boundCheck(b: LiveBinding, sessionId: string): BoundAckResult {
      const s = boundTarget(b, sessionId);
      return isSession(s) ? { ok: true } : s;
    },

    /** A Discord steer (#1585): `text` (and staged `images`, already checked) goes to `b`'s thread agent
     * like a desk send — counted toward claude's unread, its origin kept so its `consumed` isn't the desk's. */
    boundSend(b: LiveBinding, sessionId: string, text: string, images: readonly string[] = []): BoundAckResult {
      const s = boundTarget(b, sessionId);
      if (!isSession(s)) return s;
      if (!s.handle) return { refused: "queue-full" }; // still starting
      const first = s.images + 1;
      const full = [text, ...images.map((p, i) => `[Image #${first + i}]: ${p}`)].filter(Boolean).join("\n");
      if (!full.trim() || full.length > ASK_LIMIT) return { refused: "queue-full" };
      const wasBusy = s.busy === true;
      s.origins.push("discord"); // before the send, as in send()
      if (!s.handle.send(full)) { s.origins.pop(); return { refused: "queue-full" }; }
      if (sessions.get(sessionId) !== s) return { refused: "no-session" }; // the turn failed to dispatch
      s.images += images.length;
      accepted(sessionId, s, wasBusy);
      return { ok: true };
    },

    /** `stop` typed in the linked thread (#1585): ends `b`'s thread agent; its `ended` says so. */
    boundStop(b: LiveBinding, sessionId: string): BoundAckResult {
      const s = boundTarget(b, sessionId);
      if (!isSession(s)) return s;
      s.byDiscord = true;
      stopSession(s);
      publish();
      return { ok: true };
    },

    /** Discord's `/live-session`, `/continue` or a card tap in a linked chat (#1586): starts or resumes `b`'s session on
     * this host — in the chat holding it (`holder`), else detached under `b`. Same limits as a desk start: never two
     * of one CLI or two projects in that chat, the session cap. A resume reopens the
     * session that chat last ran (in memory), lazily: the owner's next line opens it. */
    async boundStart(b: LiveBinding, holder: LiveOwner | undefined, req: BoundStartRequest): Promise<BoundAckResult> {
      if (!deps.bindingActive?.(b)) return { refused: "stale-generation" };
      // -1: no client — a detached session's pushes go nowhere until its chat attaches it (#1582).
      const chatId = b.desktopId;
      const place = holder?.chatId === chatId && sameBinding(deps.boundOf?.(chatId), b) ? { ...holder } : { chatId, clientId: -1, mountId: "", bound: b };
      const busy = (agent: LiveCli, pin: string): boolean => {
        const mine = inChat(chatId).flatMap(([, x]) => (x.stopping ? [] : [x]));
        return mine.some((x) => x.agent === agent) ||
          (mine[0] !== undefined && mine[0].pin !== pin) || sessions.size >= LIVE_SESSION_CAP;
      };
      const base = { ...place, seq: 0, delta: [], stopping: false, queued: false, turns: 0, origins: [], images: 0, boundN: 0 };
      if (req.action === "resume") {
        const last = lastEnded.get(b.desktopId);
        const cliId = req.cliId ?? (last?.generation === b.generation ? last.cliId : undefined);
        if (!cliId) return { refused: "no-record" };
        let found: ResumableRun;
        try {
          // One validated lookup for both: a card's run, or the one this chat last ran (which may itself be a
          // bot-recorded run a card reopened — a resume keeps its row's surface).
          found = (deps.findRun ?? deps.findResumable)?.(cliId) ?? { refusal: "" };
        } catch {
          found = { refusal: "" };
        }
        if ("refusal" in found || !isLiveCli(found.run.cli)) return { refused: "no-record" };
        const { cli, projectPath, model } = found.run;
        if (!deps.enabledClis().includes(cli)) return { refused: "invalid-selection" };
        const id = found.run.sessionId;
        const pin = canonicalPath(projectPath);
        if ([...sessions.values()].some((x) => x.resumeId === id || x.cliId === id) || busy(cli, pin)) return { refused: "busy" };
        const sessionId = deps.newId();
        const s: Session = { ...base, agent: cli, projectPath, pin, resumeId: id, ...(model && deps.modelOffered?.(cli, model) ? { model } : {}) };
        register(sessionId, s);
        return launch(sessionId, s, projectPath, "", 0) ? { refused: "no-session" } : { ok: true };
      }
      const { cli, model, ask } = req;
      if (!deps.enabledClis().includes(cli)) return { refused: "invalid-selection" };
      if (model !== undefined && !cliOffersModel(deps.cliModels(), cli, model)) return { refused: "invalid-selection" };
      if (ask.length > ASK_LIMIT) return { refused: "invalid-selection" };
      const projectPath = req.projectPath || deps.scratchPath || "";
      const pin = canonicalPath(projectPath);
      if (busy(cli, pin)) return { refused: "busy" };
      // Registered before the await, as in start(): a second start meanwhile sees the slot taken.
      const sessionId = deps.newId();
      const s: Session = { ...base, agent: cli, projectPath, pin, ask: req.label || ask.trim(), ...(model ? { model } : {}) };
      register(sessionId, s);
      let allowed = false;
      try {
        allowed = await deps.projectAllowed(projectPath);
      } catch {
        // treated as not allowed
      }
      if (!allowed || s.stopping) {
        unregister(sessionId, s);
        return { refused: allowed ? "no-session" : "invalid-selection" };
      }
      // An empty ask opens it lazily: the owner's next line in the thread is its first turn.
      return launch(sessionId, s, projectPath, ask, 0, "discord") ? { refused: "no-session" } : { ok: true };
    },

    /** A Discord bot (re)started (#1585): every linked chat's thread agent is told again. */
    republishBound(): void {
      published.clear();
      publish();
    },

    /** A binding ended (unlink, `/new`, delete, prune): a detached session of it stops. One its chat holds
     * isn't detached, so it simply stays that chat's. */
    sweepBound(): void {
      for (const s of sessions.values()) {
        if (s.mountId === "" && s.bound && !s.stopping && !(deps.bindingActive?.(s.bound) ?? false)) stopSession(s);
      }
      publish(); // an unlinked chat's held sessions aren't Discord's any more
    },

    /** A session of one of the chats this client holds (`chats`) is working: a turn running or queued, or the CLI still
     * starting. An idle open session isn't work. */
    hasWorkingClient: (clientId: ClientId, chats: readonly string[]): boolean =>
      [...sessions.values()].some((s) => ((s.mountId !== "" && s.clientId === clientId) || chats.includes(s.chatId)) && !s.stopping && (s.busy === true || s.queued || !s.handle)),

    /** before-quit: SIGKILL every session's process tree now — stop()'s 5s escalation would never
     * fire on an exiting process. Records stay for the next boot's silent sweepDeadRuns. */
    forceKillAll(): void {
      for (const s of sessions.values()) {
        s.stopping = true;
        delete s.turnRun; // left running on record: the next boot calls it interrupted
        if (typeof s.handle?.pid === "number") killTree(s.handle.pid, "SIGKILL");
      }
      killPendingGroups();
    },
  };
}
