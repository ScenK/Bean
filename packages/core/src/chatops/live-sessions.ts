import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { ChatopsActivitySink } from "./activity.js";
import {
  startLiveSession,
  RESUME_REJECTED, type LiveCli, type LiveSessionCallbacks, type LiveSessionHandle, type LiveSessionRequest, type LiveSessionSpawnFn,
} from "../live-session.js";
import { codexTurnAdapter } from "../codex-live-session.js";
import { opencodeTurnAdapter } from "../opencode-live-session.js";
import { agyTurnAdapter } from "../agy-live-session.js";
import { startTurnLiveSession } from "../turn-live-session.js";
import { recordRun, releaseRun, updateRunPid } from "../run-queue.js";
import { dbFile } from "../config.js";
import { isLiveSessionId, recordDelegateSession } from "../delegate-runs.js";
import { markAuditInterrupted, recordAuditEnd, recordAuditSession, recordAuditStart, type AuditStart } from "../run-audit.js";
import { killPendingGroups, killTree } from "../kill-tree.js";
import { createLiveRenderer, type LiveRenderer, type LiveSessionSink } from "./live-render.js";

export { deliverImage, type LiveSessionSink } from "./live-render.js";

/** Who may steer an active session:
 * - `"open"` — war-room: anyone who can post in the channel sends the agent a turn.
 * - `"restricted"` — only the starter and co-drivers they've added. */
export type SteeringMode = "open" | "restricted";

export interface LiveSessionStart {
  channelId: string;
  projectPath: string;
  /** The opening turn. "" (a resume) = the session waits for the channel's first message. */
  instruction: string;
  /** The user's own ask for the session's `delegate_runs` row — never the composed skill prompt.
   * Absent = `instruction`. */
  ask?: string;
  model?: string;
  effort?: string;
  /** Engine; absent = claude. */
  cli?: LiveCli;
  /** Session id to continue (see LiveSessionRequest.resume). */
  resume?: string;
  /** Surface user-id of whoever tapped Start — the session's owner. Defaults to "" (no owner)
   * for callers that don't care, which only matters under "restricted". */
  starterId?: string;
  /** Defaults to "open" so callers that don't opt in keep the original war-room behavior. */
  steering?: SteeringMode;
  sink: LiveSessionSink;
  /** Each completed (not failed) turn's final result — callers append it to conversation history. */
  onTurnResult?: (result: string) => void;
  /** Fires exactly once, after cleanup, with a human-readable end notice. */
  onEnded?: (notice: string) => void;
  /** A fresh session's CLI id, once its `delegate_runs` row is written (never on a resume, a
   * failed write, or without the registry's `surface`). */
  onSessionId?: (sessionId: string) => void;
  /** The session's `run_audit` row (with the registry's `surface`): who proposed and started it,
   * where, and the skill. The starter is `starterId` + `audit.starterName`. */
  audit?: Pick<AuditStart, "askedBy" | "channelName" | "skill"> & { starterName?: string };
  /** Each piece of agent output as it streams — prose in proseOnly mode, else raw lines — for a
   * card's "where it stopped" line (a stopped turn never reaches onTurnResult). */
  onAgentText?: (text: string) => void;
}

type StartFn = (
  req: LiveSessionRequest,
  cbs: LiveSessionCallbacks,
  spawnFn?: LiveSessionSpawnFn,
  idleTimeoutMs?: number,
) => LiveSessionHandle;

const TURN_ADAPTERS = { codex: codexTurnAdapter, opencode: opencodeTurnAdapter, agy: agyTurnAdapter };

/** Picks the engine by cli (absent = claude): claude's long-lived process, or the shared
 * per-turn engine. An injected spawnFn (e.g. the desktop's resolved-PATH spawn) reaches either;
 * absent = each engine's own default. */
export const startLiveEngine: StartFn = (req, cbs, spawnFn, idleTimeoutMs) =>
  req.cli === undefined || req.cli === "claude"
    ? startLiveSession(req, cbs, spawnFn, idleTimeoutMs)
    : startTurnLiveSession(TURN_ADAPTERS[req.cli], req, cbs, spawnFn, idleTimeoutMs);

// Ended notices shown as-is, not as "Live session died: …".
const VERBATIM_END = new Set([RESUME_REJECTED, ...Object.values(TURN_ADAPTERS).flatMap((a) => a.endMessages)]);

interface ActiveSession {
  handle: LiveSessionHandle;
  /** This session's run record (run-queue.ts), for crash cleanup. */
  runId: string;
  /** claude's child pid the record was moved to (claude only — see trackPid). */
  pid?: number;
  cli: LiveCli;
  projectPath: string;
  starterId: string;
  steering: SteeringMode;
  /** Extra user-ids the starter has granted steering to (restricted mode only). */
  coDrivers: Set<string>;
  /** Images steered so far: `[Image #N]` labels keep counting for the session's life. */
  images: number;
  render: LiveRenderer;
  onEnded?: (notice: string) => void;
  /** A turn is running (from its start or a send until its `result`) — a hand-over waits for idle (#1589). */
  busy: boolean;
  /** release()'s waiters, settled once the process has exited (teardown). */
  exited: (() => void)[];
}

export interface LiveSessionRegistryOptions {
  /** ~/.bean, for the cross-process run record (run-queue.ts) delegate runs also write. */
  dir: string;
  throttleMs?: number;
  idleTimeoutMs?: number;
  newId?: () => string;
  /** Session start/end for the desktop app's status bubbles (see activity.ts). */
  onActivity?: ChatopsActivitySink;
  /** Records each fresh session's CLI id in bean.db's `delegate_runs` under this surface. Absent =
   * no rows (and no onSessionId). */
  surface?: "discord" | "teams";
  /** Render the agent's prose (onText) instead of its tail lines (onOutput) — no `▸ tool` lines.
   * Set by Discord and Teams; unset keeps the tail. */
  proseOnly?: boolean;
}

/** channelId → active live session. One session per channel; while bound, the bot routes
 * that channel's messages to the session instead of converse(). Sessions and delegate runs may
 * share a project. */
export class LiveSessionRegistry {
  private byChannel = new Map<string, ActiveSession>();

  constructor(
    private startFn: StartFn = startLiveEngine,
    private opts: LiveSessionRegistryOptions,
  ) {}

  private newId(): string {
    return this.opts.newId?.() ?? randomUUID();
  }

  has(channelId: string): boolean {
    return this.byChannel.has(channelId);
  }

  /** The running session's CLI, or undefined when the channel has none. */
  cli(channelId: string): LiveCli | undefined {
    return this.byChannel.get(channelId)?.cli;
  }

  /** True if `userId` started the session in this channel. */
  isStarter(channelId: string, userId: string): boolean {
    const s = this.byChannel.get(channelId);
    return !!s && s.starterId === userId && userId !== "";
  }

  /** Whether `userId` is allowed to send this channel's session a turn (or stop it). Open mode:
   * anyone. Restricted: the starter or a co-driver. No session → false. */
  canSteer(channelId: string, userId: string): boolean {
    const s = this.byChannel.get(channelId);
    if (!s) return false;
    if (s.steering === "open") return true;
    return s.starterId === userId || s.coDrivers.has(userId);
  }

  /** Grant steering to `userId` (restricted mode). Returns false if there's no session or the
   * id is already the starter / already a co-driver. */
  addCoDriver(channelId: string, userId: string): boolean {
    const s = this.byChannel.get(channelId);
    if (!s || userId === "" || userId === s.starterId || s.coDrivers.has(userId)) return false;
    s.coDrivers.add(userId);
    return true;
  }

  /** Revoke a co-driver. Returns false if there's no session or they weren't one. */
  removeCoDriver(channelId: string, userId: string): boolean {
    return this.byChannel.get(channelId)?.coDrivers.delete(userId) ?? false;
  }

  coDrivers(channelId: string): string[] {
    return [...(this.byChannel.get(channelId)?.coDrivers ?? [])];
  }

  /** Starts a session, or returns `"channel"` when this channel already has one. */
  start(input: LiveSessionStart): "started" | "channel" {
    if (this.byChannel.has(input.channelId)) return "channel";
    const runId = this.newId();
    // Record before audit row: boot's reconcileAuditRuns reads rows first, then live records.
    recordRun(this.opts.dir, runId, input.projectPath, process.pid);
    if (this.opts.surface) {
      const { starterName, ...who } = input.audit ?? {};
      recordAuditStart(dbFile(this.opts.dir), {
        ...who, runId, surface: this.opts.surface, conversationId: input.channelId, trigger: "live",
        ...(input.starterId || starterName ? { confirmedBy: { id: input.starterId || undefined, name: starterName } } : {}),
        projectPath: input.projectPath, cli: input.cli ?? "claude", ...(input.model ? { model: input.model } : {}),
        instruction: input.ask ?? input.instruction,
      });
      if (input.resume) recordAuditSession(dbFile(this.opts.dir), runId, input.resume);
    }
    const s: ActiveSession = {
      handle: undefined as unknown as LiveSessionHandle,
      runId,
      cli: input.cli ?? "claude",
      projectPath: input.projectPath,
      starterId: input.starterId ?? "",
      // A restricted session with no owner would lock everyone out (no id can match ""), so
      // downgrade to open — the surface didn't supply an identity to gate on.
      steering: input.steering === "restricted" && !input.starterId ? "open" : (input.steering ?? "open"),
      coDrivers: new Set(),
      images: 0,
      render: createLiveRenderer(input.sink, { throttleMs: this.opts.throttleMs }),
      onEnded: input.onEnded,
      busy: !!input.instruction,
      exited: [],
    };
    this.byChannel.set(input.channelId, s);
    // One session per channel, so the channel id doubles as the session's activity id.
    this.opts.onActivity?.({ type: "live", phase: "start", id: input.channelId, name: basename(input.projectPath) || "live session" });
    s.handle = this.startFn(
      { cli: input.cli, projectPath: input.projectPath, prompt: input.instruction, model: input.model, ...(input.effort ? { effort: input.effort } : {}), resume: input.resume },
      {
        onOutput: (line) => {
          if (this.opts.proseOnly) return;
          s.render.line(line);
          input.onAgentText?.(line);
        },
        onText: (text) => {
          if (!this.opts.proseOnly) return;
          input.onAgentText?.(text);
          s.render.text(text);
        },
        onTurnStart: () => { s.busy = true; s.render.turnStart(); },
        onSessionId: (id) => this.recordSession(input, runId, id),
        onTurnComplete: (summary) => {
          s.busy = false;
          s.render.turn(summary);
          if (summary.failed === undefined) input.onTurnResult?.(summary.result);
        },
        onExit: (err) => this.teardown(input.channelId, err),
      },
      undefined,
      this.opts.idleTimeoutMs,
    );
    this.trackPid(s);
    if (input.instruction) s.render.turnStart(); // the opening instruction is already in flight
    return "started";
  }

  // The record was created against this process's own pid (nothing else to track before the
  // child exists); switch it to the child's real pid so crash cleanup tracks *that child*, not
  // this process — same reasoning as RunRegistry.start(). A lazy resume spawns claude on its first
  // send, so this runs after start and after each send.
  // Per-turn CLIs (codex, opencode, agy) spawn one child per turn, so their record stays on this
  // (bot) process for the whole session: a dead between-turns child's pid would get swept.
  // ponytail: if the bot hard-crashes mid-turn, boot cleanup misses that one detached turn;
  // per-turn pid tracking would need a multi-pid record.
  private trackPid(s: ActiveSession): void {
    const pid = s.handle.pid;
    if (s.cli !== "claude" || typeof pid !== "number" || pid === s.pid) return;
    s.pid = pid;
    updateRunPid(this.opts.dir, s.runId, pid);
  }

  // A resume continues a session that already has its row (same rule as the desktop's live-tasks).
  private recordSession(input: LiveSessionStart, runId: string, id: string): void {
    const cli = input.cli ?? "claude";
    const { surface } = this.opts;
    if (!surface || id === input.resume || !isLiveSessionId(cli, id)) return;
    recordAuditSession(dbFile(this.opts.dir), runId, id);
    const ok = recordDelegateSession(dbFile(this.opts.dir), {
      surface, cli, sessionId: id, projectPath: input.projectPath, instruction: input.ask ?? input.instruction,
    });
    if (ok) input.onSessionId?.(id);
  }

  /** The running session's identity (its run id), or undefined when the channel has none. A
   * caller that awaits between its checks and its send compares this to know it's still the same
   * session — a replacement session may have a different starter and co-drivers. */
  generation(channelId: string): string | undefined {
    return this.byChannel.get(channelId)?.runId;
  }

  /** Reserves `count` image numbers on this channel's session; returns the first (1-based), or
   * undefined when there's no session. */
  takeImageNumbers(channelId: string, count: number): number | undefined {
    const s = this.byChannel.get(channelId);
    if (!s) return undefined;
    s.images += count;
    return s.images - count + 1;
  }

  /** False when the session refused the text (a per-turn CLI's next-turn queue is full). */
  send(channelId: string, text: string): boolean {
    const s = this.byChannel.get(channelId);
    if (!s) return true;
    if (!s.handle.send(text)) return false;
    // A turn that failed to dispatch ended the session inside send() (onExit → teardown): no typing for it.
    if (this.byChannel.get(channelId) !== s) return true;
    this.trackPid(s);
    s.busy = true;
    s.render.turnStart();
    return true;
  }

  /** A turn is running (or a sent message is still owed its answer) in this channel's session. */
  busy(channelId: string): boolean {
    return this.byChannel.get(channelId)?.busy ?? false;
  }

  /** Stops the channel's session and resolves once its process has exited (true), or at once when there's
   * none (false) — the hand-over (#1589) records it as the desk's only after this. */
  release(channelId: string): Promise<boolean> {
    const s = this.byChannel.get(channelId);
    if (!s) return Promise.resolve(false);
    const done = new Promise<boolean>((resolve) => s.exited.push(() => resolve(true)));
    s.handle.stop();
    return done;
  }

  stop(channelId: string): boolean {
    const s = this.byChannel.get(channelId);
    if (!s) return false;
    s.handle.stop(); // teardown happens via onExit once the process is confirmed dead
    return true;
  }

  stopAll(): void {
    for (const [, s] of this.byChannel) s.handle.stop();
  }

  /** Immediately SIGKILLs every active session's current child's process tree (its tool commands
   * run in their own groups — kill-tree.ts), plus any stop escalation still pending — for a process-exit shutdown
   * path, where there's no time to wait for stop()'s graceful SIGTERM-then-escalate dance (the
   * setTimeout it schedules for the SIGKILL fallback would never get to fire before this
   * process itself exits, leaving the child permissions-bypassed and orphaned).
   *
   * Deliberately does NOT release the run record: this process is exiting right after, with no
   * way to confirm the SIGKILL above has actually landed by then. Boot cleanup handles it once
   * the killed process is verifiably gone — same path RunRegistry.interruptAll() uses. */
  forceKillAll(): void {
    if (this.opts.surface) markAuditInterrupted(dbFile(this.opts.dir), [...this.byChannel.values()].map((s) => s.runId));
    for (const [, s] of this.byChannel) {
      if (typeof s.handle.pid === "number") killTree(s.handle.pid, "SIGKILL");
    }
    killPendingGroups();
  }

  private teardown(channelId: string, err?: Error): void {
    const s = this.byChannel.get(channelId);
    if (!s) return;
    const delivery = s.render.ended(); // stops ticks + typing now; delivers what's left
    this.byChannel.delete(channelId);
    for (const settle of s.exited.splice(0)) settle();
    // Safe to release here (not in forceKillAll — see its doc comment): teardown only ever
    // runs from onExit, i.e. once the child has actually confirmed dead, same as
    // RunRegistry's free()/cancel() reasoning.
    releaseRun(this.opts.dir, s.runId);
    if (this.opts.surface) recordAuditEnd(dbFile(this.opts.dir), s.runId, err ? "failed" : "done");
    this.opts.onActivity?.({ type: "live", phase: err ? "failed" : "end", id: channelId, name: basename(s.projectPath) || "live session" });
    void delivery.then((delivered) => {
      const base = err && VERBATIM_END.has(err.message) ? err.message
        : err ? `Live session died: ${err.message}` : "Live session ended.";
      s.onEnded?.(delivered ? base : `${base} (last output may be incomplete — Discord kept rejecting it)`);
    });
  }
}
