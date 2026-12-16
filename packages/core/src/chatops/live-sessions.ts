import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { ChatopsActivitySink } from "./activity.js";
import {
  startLiveSession,
  RESUME_REJECTED, type LiveCli, type LiveSessionCallbacks, type LiveSessionHandle, type LiveSessionRequest, type LiveSessionSpawnFn, type TurnSummary,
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

/** Surface-agnostic "post or edit a plain text message". Chatops builds this on top of
 * BotEffects: post = postCard({content}), edit = updateCard(id, {content}). */
export interface LiveSessionSink {
  post: (text: string) => Promise<string>;
  edit: (id: string, text: string) => Promise<void>;
  /** Optional "typing…" ping. The registry calls it when a turn begins and repeats it on an
   * interval until that turn completes — so the surface shows a live indicator during the
   * agent's think/stream gap. Surfaces that omit it simply get no indicator. */
  typing?: () => void;
  /** Upload a local file (an agent-generated image). Absent = the saved path is posted instead. */
  sendFile?: (path: string) => Promise<void>;
}

/** One image out, the same on every chatops path: an upload where the surface has one (Discord),
 * else the saved path as text (Teams — no file hosting, see project-image-support). */
export function deliverImage(
  out: { sendFile?: (path: string) => Promise<void>; post: (text: string) => Promise<unknown> }, path: string,
): Promise<unknown> {
  return out.sendFile ? out.sendFile(path) : out.post(`(image saved to ${path} — this surface can't display it)`);
}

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

// Headroom under Discord's 2000-char message cap (embeds/formatting stay clear of the edge).
const MSG_LIMIT = 1900;
const DEFAULT_THROTTLE_MS = 1500;
// A surface typing indicator (Teams' lasts only a few seconds) needs re-pinging to stay lit
// across a long agent turn.
const TYPING_PING_MS = 4000;

/** Drops a delivered `buf` prefix (plus the one separator newline after it) and rebases every
 * remaining seal by what was removed. Called only after the send succeeds — a failed send
 * leaves buf/seals untouched for the retry, and a delivered chunk is never resent. */
function consumePrefix(s: ActiveSession, n: number): string[] {
  const removed = s.buf[n] === "\n" ? n + 1 : n;
  s.buf = s.buf.slice(removed);
  s.seals = s.seals.filter((x) => x > n).map((x) => x - removed);
  // A turn's images are due once its sealed text has been delivered; taken out of state before the
  // upload, so a failed one is never retried into a duplicate.
  const due = s.turnImages.filter((t) => t.seal <= n).flatMap((t) => t.paths);
  s.turnImages = s.turnImages.filter((t) => t.seal > n).map((t) => ({ ...t, seal: t.seal - removed }));
  return due;
}

const pipeLed = (line: string): boolean => line.trimStart().startsWith("|");
const isDelimiterRow = (line: string): boolean =>
  line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").every((c) => /^\s*:?-+:?\s*$/.test(c));

/** Where a rollover at the newline `at` should cut instead: the newline before the table block
 * (consecutive `|`-led lines including a delimiter row) that `at` falls inside, so the table's
 * tail isn't stranded without its header. Unchanged when `at` isn't inside a table or the table
 * starts the message (nothing earlier to cut at). */
function rolloverCut(buf: string, at: number): number {
  if (buf[at] !== "\n") return at;
  const lines = buf.split("\n");
  let k = 0; // the line ending at `at`
  for (let off = 0; off + (lines[k] ?? "").length < at; k++) off += (lines[k] ?? "").length + 1;
  if (!pipeLed(lines[k] ?? "") || !pipeLed(lines[k + 1] ?? "")) return at;
  let first = k;
  while (first > 0 && pipeLed(lines[first - 1] ?? "")) first--;
  let last = k + 1;
  while (last + 1 < lines.length && pipeLed(lines[last + 1] ?? "")) last++;
  const head = lines.slice(0, first).join("\n");
  // A blank head would post an empty message (Discord rejects it): treat it as offset 0.
  return head.trim() && lines.slice(first, last + 1).some(isDelimiterRow) ? head.length : at;
}

function turnFooter(s: TurnSummary): string {
  if (s.failed !== undefined) return `— turn failed: ${s.failed}`;
  const parts: string[] = [];
  if (s.durationMs !== undefined) parts.push(`${(s.durationMs / 1000).toFixed(1)}s`);
  if (s.costUsd !== undefined) parts.push(`$${s.costUsd.toFixed(4)}`);
  return `— turn done${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
}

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
  sink: LiveSessionSink;
  /** Images steered so far: `[Image #N]` labels keep counting for the session's life. */
  images: number;
  timer: ReturnType<typeof setInterval>;
  /** Current turn's text not yet finalized into a full message — the source of truth;
   * a failed post/edit just leaves it dirty for the next tick. */
  buf: string;
  msgId: string | undefined;
  /** The text last delivered to `msgId` — a seal or rollover whose text is unchanged skips its edit. */
  sent: string;
  dirty: boolean;
  rendering: boolean;
  /** The currently in-flight flushSession() run, if any — teardown awaits this before its
   * own final flush so an in-progress send isn't silently dropped by the rendering guard. */
  inFlight?: Promise<void>;
  /** Strictly increasing offsets into `buf`, each the end of a finished message: a completed turn
   * (pushed the moment the turn ends, so the next turn's output can never be edited into it), or
   * in proseOnly mode the previous agent message when the next one arrives. Rebased by
   * consumePrefix whenever a delivered prefix leaves `buf`. */
  seals: number[];
  /** Agent-generated images of a completed or failed turn, keyed by that turn's seal (rebased with
   * the seals) — posted right after the turn's text, never before it. */
  turnImages: { seal: number; paths: string[] }[];
  /** Repeats sink.typing() while a turn is in flight; cleared on turn complete / teardown. */
  typingTimer?: ReturnType<typeof setInterval>;
  onEnded?: (notice: string) => void;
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
      sink: input.sink,
      images: 0,
      timer: setInterval(() => void this.flush(input.channelId), this.opts.throttleMs ?? DEFAULT_THROTTLE_MS),
      buf: "", msgId: undefined, sent: "", dirty: false, rendering: false, seals: [], turnImages: [],
      onEnded: input.onEnded,
    };
    this.byChannel.set(input.channelId, s);
    const append = (line: string): void => {
      s.buf += (s.buf ? "\n" : "") + line;
      s.dirty = true;
    };
    // One session per channel, so the channel id doubles as the session's activity id.
    this.opts.onActivity?.({ type: "live", phase: "start", id: input.channelId, name: basename(input.projectPath) || "live session" });
    s.handle = this.startFn(
      { cli: input.cli, projectPath: input.projectPath, prompt: input.instruction, model: input.model, ...(input.effort ? { effort: input.effort } : {}), resume: input.resume },
      {
        onOutput: (line) => {
          if (this.opts.proseOnly) return;
          append(line);
          input.onAgentText?.(line);
        },
        onText: (text) => {
          if (!this.opts.proseOnly) return;
          input.onAgentText?.(text);
          // One bubble per agent message: the previous message (if any is still unsealed) is final.
          if (s.buf.length > (s.seals[s.seals.length - 1] ?? 0)) s.seals.push(s.buf.length);
          append(text);
        },
        onTurnStart: () => this.startTyping(s),
        onSessionId: (id) => this.recordSession(input, runId, id),
        onTurnComplete: (summary) => {
          this.stopTyping(s);
          if (summary.failed === undefined) input.onTurnResult?.(summary.result);
          s.buf += (s.buf ? "\n" : "") + turnFooter(summary);
          s.dirty = true;
          s.seals.push(s.buf.length);
          if (summary.images?.length) s.turnImages.push({ seal: s.buf.length, paths: summary.images });
        },
        onExit: (err) => this.teardown(input.channelId, err),
      },
      undefined,
      this.opts.idleTimeoutMs,
    );
    this.trackPid(s);
    if (input.instruction) this.startTyping(s); // the opening instruction is already in flight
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

  // Lit while a turn runs (start / send) until onTurnComplete or teardown clears it.
  private startTyping(s: ActiveSession): void {
    if (!s.sink.typing || s.typingTimer) return;
    s.sink.typing();
    s.typingTimer = setInterval(() => s.sink.typing?.(), TYPING_PING_MS);
  }

  private stopTyping(s: ActiveSession): void {
    if (s.typingTimer) {
      clearInterval(s.typingTimer);
      s.typingTimer = undefined;
    }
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
    this.startTyping(s);
    return true;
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
    clearInterval(s.timer);
    this.stopTyping(s);
    this.byChannel.delete(channelId);
    // Safe to release here (not in forceKillAll — see its doc comment): teardown only ever
    // runs from onExit, i.e. once the child has actually confirmed dead, same as
    // RunRegistry's free()/cancel() reasoning.
    releaseRun(this.opts.dir, s.runId);
    if (this.opts.surface) recordAuditEnd(dbFile(this.opts.dir), s.runId, err ? "failed" : "done");
    this.opts.onActivity?.({ type: "live", phase: err ? "failed" : "end", id: channelId, name: basename(s.projectPath) || "live session" });
    // Wait for any flush already in flight before the final flush — otherwise flushSession's
    // own rendering guard makes this a no-op and content buffered during that window is lost.
    const wait = s.inFlight ?? Promise.resolve();
    void wait.then(async () => {
      if (s.buf) s.dirty = true; // force a final flush of anything still unsent
      const delivered = await this.finalFlush(s);
      const base = err && VERBATIM_END.has(err.message) ? err.message
        : err ? `Live session died: ${err.message}` : "Live session ended.";
      s.onEnded?.(delivered ? base : `${base} (last output may be incomplete — Discord kept rejecting it)`);
    });
  }

  // The interval is already cleared and the session already removed from byChannel by the
  // time teardown calls this — there's no later tick left to retry a transient send failure
  // on, so this is the only remaining chance to deliver the session's last output. Retries a
  // bounded number of times rather than indefinitely: a genuinely broken sink (revoked token,
  // deleted channel) must not hang teardown forever.
  private async finalFlush(s: ActiveSession, attempts = 5, delayMs = 500): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
      await this.flushSession(s);
      if (!s.dirty) return true;
      if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return false;
  }

  private async flush(channelId: string): Promise<void> {
    const s = this.byChannel.get(channelId);
    if (s) await this.flushSession(s);
  }

  // Each upload caught on its own: one failure (logged) never stops the rest or re-posts the text.
  private async sendImages(s: ActiveSession, paths: string[]): Promise<void> {
    for (const p of paths) {
      try {
        await deliverImage(s.sink, p);
      } catch (err) {
        console.error(`[live] image upload failed (${p}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private flushSession(s: ActiveSession): Promise<void> {
    if (!s.dirty || s.rendering) return s.inFlight ?? Promise.resolve();
    s.rendering = true;
    s.dirty = false;
    const run = (async () => {
      try {
        // Every bound is re-read from s.buf/s.seals before each send. Output and seals can be
        // appended during any await, but only past the end — this flush is the one thing that
        // removes a prefix — so offsets taken before an await still hold after it.
        for (;;) {
          const end = s.seals[0] ?? s.buf.length;
          if (end > MSG_LIMIT) {
            // Rollover: send the head of the current message, the rest starts a new one.
            const cut = s.buf.lastIndexOf("\n", MSG_LIMIT);
            const at = cut > 0 ? rolloverCut(s.buf, cut) : MSG_LIMIT;
            const head = s.buf.slice(0, at);
            if (s.msgId === undefined) await s.sink.post(head);
            else if (head !== s.sent) await s.sink.edit(s.msgId, head);
            s.msgId = undefined;
            await this.sendImages(s, consumePrefix(s, at)); // none due: a rollover cuts before its seal
          } else if (s.seals.length > 0) {
            // A completed turn: deliver exactly its content as that message's final text.
            const text = s.buf.slice(0, end);
            if (s.msgId === undefined) {
              if (text) await s.sink.post(text);
            } else if (text !== s.sent) await s.sink.edit(s.msgId, text);
            s.msgId = undefined;
            await this.sendImages(s, consumePrefix(s, end));
          } else {
            // The turn still running: s.buf is the CURRENT message's full cumulative content,
            // resent whole every tick (post the first time, edit thereafter) — never trimmed here.
            const text = s.buf; // captured: output can append during the await
            if (text) {
              if (s.msgId !== undefined) await s.sink.edit(s.msgId, text);
              else s.msgId = await s.sink.post(text);
              s.sent = text;
            }
            break;
          }
        }
      } catch {
        // Rate limit or transient send failure: buffer is the source of truth — retry next tick.
        s.dirty = true;
      } finally {
        s.rendering = false;
      }
    })();
    s.inFlight = run;
    return run;
  }
}
