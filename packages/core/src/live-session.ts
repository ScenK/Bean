// Multi-turn interactive counterpart to delegate.ts's one-shot runDelegate: a long-lived
// `claude -p` process fed user turns over stdin (stream-json), streaming events back on
// stdout, driven remotely from a chatops channel. Permissions are deliberately bypassed (true bypass).

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { BEAN_GIT_IDENTITY, claudeTailLine, claudeText, sessionIdOf } from "./delegate.js";
import { withCliRules } from "./agent-rules.js";
import { spawnEnv } from "./spawn-env.js";
import { escalateKill, killTree } from "./kill-tree.js";

/** CLIs that can host a live session, claude first (the default engine): claude (one long-lived
 * stream-json process), codex, opencode and agy (one spawn per turn, turn-live-session.ts). */
export type LiveCli = "claude" | "codex" | "opencode" | "agy";
export const LIVE_CLIS: readonly LiveCli[] = ["claude", "codex", "opencode", "agy"];

export function isLiveCli(cli: unknown): cli is LiveCli {
  return LIVE_CLIS.includes(cli as LiveCli);
}

export interface LiveSessionRequest {
  /** Engine; absent = claude. */
  cli?: LiveCli;
  projectPath: string;
  /** The opening instruction — the first user turn. "" = lazy (Continue live): nothing spawns
   * until the first send(), which becomes the opening turn. */
  prompt: string;
  /** Literal --model value (clis.json); flag omitted when unset. */
  model?: string;
  /** Optional reasoning effort (clis.json); flag omitted when unset. */
  effort?: string;
  /** Session id to continue (claude `--resume`, codex `exec resume`, opencode `--session`, agy `--conversation`). Only pass an id Bean recorded in delegate_runs. */
  resume?: string;
  /** Desktop chat only: ask for clickable `file:///` links (FILE_LINKS_INSTRUCTION). */
  fileLinks?: boolean;
  /** Applied to a sent turn's text at dispatch — claude on send, per-turn CLIs when the (possibly
   * merged, queued) turn spawns, so what it adds never counts against TURN_QUEUE_LIMIT. Never to
   * `prompt`. The desktop host frames its catch-up delta here (#1451). */
  frameTurn?: (text: string) => string;
}

/** A resumed session the host rejected (expired or removed id) — claude exits before
 * `system/init`; nothing ran, so the turn that tried to open it was never answered. */
export const RESUME_REJECTED = "Couldn't reopen that session (expired or removed on the host). Nothing was sent.";

export function liveSessionCommand(req: LiveSessionRequest): { command: string; args: string[] } {
  const modelArgs = req.model ? ["--model", req.model] : [];
  const effortArgs = req.effort ? ["--effort", req.effort] : [];
  return {
    command: "claude",
    args: [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      // Echoes each stdin user message (`isReplay`) when it enters the model's context — the
      // moment onConsumed reports, which can be mid-turn (#745).
      "--replay-user-messages",
      "--dangerously-skip-permissions",
      // Always the browser (#597): live sessions are steered turn by turn, so a `browser: true`
      // skill sent into one must find Claude in Chrome. Headless claude loads it only with the flag.
      "--chrome",
      ...modelArgs,
      ...effortArgs,
      ...(req.resume ? ["--resume", req.resume] : []),
    ],
  };
}

/** A stream-json control request that ends the running turn but keeps the process; claude answers
 * with a `result` of subtype `error_during_execution`. */
export function interruptLine(): string {
  return JSON.stringify({ type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } }) + "\n";
}

/** One stdin line = one user turn, per claude's stream-json input protocol. */
export function userTurnLine(text: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
}

/** Per-turn completion event — claude emits one `result` event at the end of every turn. */
export interface TurnSummary {
  result: string;
  durationMs?: number;
  costUsd?: number;
  /** Set when the turn failed (per-turn CLIs): the session stays bound, nothing goes to history. */
  failed?: string;
  /** Set when interrupt() cut the turn short: the session stays, ready for the next turn. */
  interrupted?: true;
  /** Absolute paths of images the agent generated this turn (codex/agy, completed or failed turns
   * only; agent-images.ts). Absent when there are none. */
  images?: string[];
}

export function claudeTurnSummary(event: unknown): TurnSummary | undefined {
  const e = event as { type?: unknown; subtype?: unknown; is_error?: unknown; result?: unknown; duration_ms?: unknown; total_cost_usd?: unknown } | null;
  if (e?.type !== "result") return undefined;
  const result = typeof e.result === "string" ? e.result : "";
  // An error result (`is_error`, or an `error_*` subtype) is a failed turn, not an answer (#1455: a plan
  // must never advance on it). The engine turns an interrupt's error_during_execution into `interrupted`.
  const errored = e.is_error === true || (typeof e.subtype === "string" && e.subtype.startsWith("error"));
  return {
    result,
    durationMs: typeof e.duration_ms === "number" ? e.duration_ms : undefined,
    costUsd: typeof e.total_cost_usd === "number" ? e.total_cost_usd : undefined,
    ...(errored ? { failed: result.trim() || (typeof e.subtype === "string" ? e.subtype : "the turn errored") } : {}),
  };
}

export interface LiveSessionCallbacks {
  onOutput: (line: string) => void;
  /** One completed agent message's prose (trimmed, never blank, no tool lines); never while
   * stopping. Prose-only surfaces (Discord) render this instead of onOutput. */
  onText?: (text: string) => void;
  /** A turn began without a fresh send() (per-turn CLIs: a queued, merged turn) — relight typing. */
  onTurnStart?: () => void;
  /** The agent picked up `count` sent messages (the opening one included): claude when it echoes
   * one into the running turn's context, per-turn CLIs when a turn carrying merged sends spawns.
   * Never while stopping. Unlike onTurnStart, it can fire mid-turn. */
  onConsumed?: (count: number) => void;
  onTurnComplete: (summary: TurnSummary) => void;
  /** The CLI's own session id, once per engine: after the event that proves the session started,
   * and on a resume only when it matches the resumed id. A throw is swallowed (bookkeeping). */
  onSessionId?: (id: string) => void;
  /** Fires exactly once. undefined = clean end (stop/idle/exit 0); Error = crash. */
  onExit: (err?: Error) => void;
}

export interface LiveSessionHandle {
  /** False when the text was refused (per-turn CLIs: the merged next turn would overflow its cap). */
  send: (text: string) => boolean;
  /** Ends the running turn and keeps the session; its summary carries `interrupted`. False when
   * no turn is running (nothing done). */
  interrupt: () => boolean;
  stop: () => void;
  pid: number | undefined;
}

/** Calls `onSessionId` with a session id, swallowing its errors so bookkeeping can't break a session. */
export function reportSessionId(cbs: LiveSessionCallbacks, id: string): void {
  try {
    cbs.onSessionId?.(id);
  } catch (err) {
    console.warn("bean: live session id callback failed:", err instanceof Error ? err.name : "error");
  }
}

export type LiveSessionSpawnFn = (command: string, args: string[], cwd: string) => ChildProcess;

// stdin is "pipe" (delegate uses "ignore") — the whole point is writing further turns.
const defaultLiveSpawn: LiveSessionSpawnFn = (command, args, cwd) =>
  spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], detached: true, env: spawnEnv(BEAN_GIT_IDENTITY) });

export const LIVE_SESSION_IDLE_MS = 30 * 60_000;

// A tool the agent backgrounds (a dev server, a test Electron) runs in its own process group, so a
// plain group kill on End orphaned it. Signal every descendant's group, with a SIGKILL backstop that
// outlives the CLI's own exit (kill-tree.ts), as the other live-session CLIs do.
const stopLiveTree = (pid: number): void => escalateKill(killTree(pid, "SIGTERM"));

export function startLiveSession(
  req: LiveSessionRequest,
  cbs: LiveSessionCallbacks,
  spawnFn: LiveSessionSpawnFn = defaultLiveSpawn,
  idleTimeoutMs: number = LIVE_SESSION_IDLE_MS,
): LiveSessionHandle {
  const { command, args } = liveSessionCommand(req);
  // Unset until the opening turn: a lazy start (prompt "") spawns on the first send().
  let child: ChildProcess | undefined;

  let exited = false;
  let stopping = false;
  // A bad --resume id makes claude emit an error `result` and exit before `system/init`.
  let initSeen = false;
  // Set by a `result`; the next turn's first `system/init` (claude emits one per turn) or
  // `assistant` (fallback) clears it and reports onTurnStart — a queued message answered as its
  // own turn, after the previous `result` already stopped typing.
  let afterResult = false;
  // A user turn was written and its `result` hasn't arrived; interrupt() only acts while set.
  let turnActive = false;
  let interruptSent = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const settle = (err?: Error): void => {
    if (exited) return;
    exited = true;
    clearTimeout(idleTimer);
    clearTimeout(killTimer);
    cbs.onExit(err);
  };

  const beginStop = (): void => {
    if (exited || stopping) return;
    stopping = true;
    const c = child;
    if (!c) { settle(); return; } // never spawned: nothing to wait for
    if (typeof c.pid === "number") { stopLiveTree(c.pid); return; }
    c.kill("SIGTERM");
    killTimer = setTimeout(() => c.kill("SIGKILL"), 5_000);
  };

  const resetIdle = (): void => {
    if (exited) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(beginStop, idleTimeoutMs);
  };

  const handleLine = (line: string): void => {
    if (!line.trim() || exited) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      cbs.onOutput(line);
      return;
    }
    const e = event as { type?: unknown; subtype?: unknown } | null;
    if (e?.type === "system" && e.subtype === "init" && !initSeen) {
      initSeen = true;
      const id = sessionIdOf("claude", event);
      if (id && (!req.resume || id === req.resume)) reportSessionId(cbs, id);
    }
    // Pre-init on a resume, a `result` is claude's rejection, not a turn — the exit reports it.
    if (req.resume && !initSeen) return;
    // --replay-user-messages' echo of one sent message; tool results and interrupt notices are
    // `user` events too, but never carry isReplay. Nothing else in it is read or shown.
    if (e?.type === "user" && (event as { isReplay?: unknown }).isReplay === true) {
      if (!stopping) cbs.onConsumed?.(1);
      return;
    }
    if (afterResult && (e?.type === "assistant" || (e?.type === "system" && e.subtype === "init"))) {
      afterResult = false;
      turnActive = true;
      if (!stopping) cbs.onTurnStart?.();
    }
    const summary = claudeTurnSummary(event);
    if (summary) {
      afterResult = true;
      turnActive = false;
      if (interruptSent && e?.subtype === "error_during_execution") { summary.interrupted = true; delete summary.failed; }
      interruptSent = false;
      cbs.onTurnComplete(summary);
      resetIdle();
      return;
    }
    const text = claudeText(event);
    if (text && !stopping) cbs.onText?.(text);
    const tail = claudeTailLine(event);
    if (tail) {
      cbs.onOutput(tail);
      resetIdle();
    }
  };

  // Spawns the child and writes the opening turn (with the git trailer instruction).
  const open = (text: string): void => {
    const c = spawnFn(command, args, req.projectPath);
    child = c;
    let stdoutBuf = "";
    c.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      for (let i = stdoutBuf.indexOf("\n"); i !== -1; i = stdoutBuf.indexOf("\n")) {
        handleLine(stdoutBuf.slice(0, i));
        stdoutBuf = stdoutBuf.slice(i + 1);
      }
    });

    // Must drain stderr even though we only use it for error-reporting context: an unread pipe
    // fills its OS buffer once the child (or a hook/plugin under it) writes enough to it, which
    // then blocks the child on its next write — silently hanging a session that looks "active"
    // (same reasoning as delegate.ts's stderrBuf).
    let stderrBuf = "";
    c.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf = (stderrBuf + chunk.toString("utf8")).slice(-4000);
    });

    c.on("error", (err: Error) => settle(err));
    c.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      // code === null means a signal killed it — that's the EXPECTED shape of our own
      // stop()/idle-timeout path (SIGTERM, or SIGKILL escalation), but NOT of an external kill
      // (an operator's `kill -9`, an OOM reaper): only `stopping` tells them apart, so check it
      // rather than treating every null code as a clean end.
      if (req.resume && !initSeen && !stopping) { settle(new Error(RESUME_REJECTED)); return; }
      if (stopping || code === 0) { settle(); return; }
      const tail = stderrBuf.trim().split("\n").slice(-5).join("\n");
      const reason = code === null ? `signal ${signal ?? "unknown"}` : `code ${code}`;
      settle(new Error(`claude exited with ${reason}${tail ? ` - ${tail}` : ""}`));
    });

    c.stdin?.write(userTurnLine(withCliRules(text, "live", { fileLinks: req.fileLinks })));
    turnActive = true;
  };

  if (req.prompt) open(req.prompt);
  resetIdle();

  return {
    get pid() { return child?.pid; },
    send: (raw) => {
      if (exited || stopping) return true;
      const text = req.frameTurn?.(raw) ?? raw;
      if (child) {
        child.stdin?.write(userTurnLine(text));
        turnActive = true;
      } else {
        try {
          open(text);
        } catch (err) {
          settle(err instanceof Error ? err : new Error(String(err)));
          return true;
        }
        // A lazy start's first turn has no earlier `result` to relight from (afterResult): report it here.
        if (!stopping) cbs.onTurnStart?.();
      }
      resetIdle();
      return true;
    },
    interrupt: () => {
      if (exited || stopping || !child || !turnActive) return false;
      // One control line per turn: a repeat press while claude winds down is a no-op.
      if (!interruptSent) {
        interruptSent = true;
        child.stdin?.write(interruptLine());
      }
      return true;
    },
    stop: beginStop,
  };
}
