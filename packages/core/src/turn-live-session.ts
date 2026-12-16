// Shared per-turn live-session engine for CLIs with no multi-turn stdin protocol (codex,
// opencode, agy): one spawn per turn, every turn resuming the same CLI session. Each CLI plugs in a
// small TurnAdapter (codex-, opencode-, agy-live-session.ts); claude's long-lived
// stream-json process (live-session.ts) is separate. Unlike runDelegate, a rejected resume never
// falls back to a fresh run. See .memory/project-live-sessions.md.

import { spawn, type ChildProcess } from "node:child_process";
import { BEAN_GIT_IDENTITY } from "./delegate.js";
import { withCliRules } from "./agent-rules.js";
import { escalateKill } from "./kill-tree.js";
import { spawnEnv } from "./spawn-env.js";
import {
  LIVE_SESSION_IDLE_MS, RESUME_REJECTED, reportSessionId,
  type LiveSessionCallbacks, type LiveSessionHandle, type LiveSessionRequest, type LiveSessionSpawnFn, type TurnSummary,
} from "./live-session.js";

export const TURN_QUEUE_FULL = "That's more than I can queue for the next turn — wait for this turn to finish, then send it.";
/** Aggregate cap for messages merged into the next turn while one is running. */
export const TURN_QUEUE_LIMIT = 4000;

/** What one stdout event means to the engine; any subset may be set. */
export interface TurnEvent {
  /** The session this turn runs in (proves it started). */
  sessionId?: string;
  /** The turn finished successfully. */
  completed?: boolean;
  /** A chat-safe failure reason (never raw provider text that could echo secrets). */
  failure?: string;
  /** Latest final-answer candidate; the last one wins. */
  result?: string;
  /** One running-tail line for chat. */
  tail?: string;
  /** One completed agent message's prose (trimmed, non-blank) — LiveSessionCallbacks.onText. */
  text?: string;
}

export interface TurnAdapter {
  command: string;
  args: (req: { prompt: string; model?: string; effort?: string; resume?: string }) => string[];
  /** Checked before spawning a resume; false → RESUME_REJECTED without a spawn. */
  validResume: (id: string) => boolean;
  /** A fresh stdout-event parser per turn (agy buffers prose deltas by step across events). */
  parser: () => (event: unknown) => TurnEvent;
  /** The CLI's stderr when it refused the resume id. */
  rejected: RegExp;
  /** A replacement failure reason (e.g. signed out), from the turn's failure and stderr tail. */
  failureText?: (failure: string | undefined, stderr: string) => string | undefined;
  /** The session reported a different id than the one resumed. */
  mismatch: string;
  /** Soft-stops the turn's child and returns the process groups to SIGKILL after 5s. */
  stop: (pid: number) => number[];
  /** End notices the registry shows as-is (not as "Live session died: …"). */
  endMessages: string[];
  /** Images the agent generated this turn (agentImages); synchronous so no queued turn starts first. */
  images?: (turn: { sessionId: string; reply: string; sinceMs: number }) => string[];
}

// stdin "ignore": opencode blocks forever on an open stdin pipe. `PWD`: opencode takes its working
// dir from an inherited PWD over the spawn cwd (#247).
const defaultTurnSpawn: LiveSessionSpawnFn = (command, args, cwd) =>
  spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true, env: spawnEnv({ ...BEAN_GIT_IDENTITY, PWD: cwd }) });

export function startTurnLiveSession(
  adapter: TurnAdapter,
  req: LiveSessionRequest,
  cbs: LiveSessionCallbacks,
  spawnFn: LiveSessionSpawnFn = defaultTurnSpawn,
  idleTimeoutMs: number = LIVE_SESSION_IDLE_MS,
  now: () => number = Date.now,
): LiveSessionHandle {
  const cli = adapter.command;
  // The session every turn resumes; set by the first turn's session id on a fresh session.
  let sessionId = req.resume;
  let child: ChildProcess | undefined;
  let turns = 0;
  let pending = "";
  // Accepted sends merged into `pending` — onConsumed's count when their turn spawns.
  let pendingCount = 0;
  let exited = false;
  let stopping = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let reported = false;
  // The running turn's interrupt (set per runTurn, so its flag never leaks into the next turn).
  let interruptTurn: (() => void) | undefined;

  const finish = (err?: Error): void => {
    if (exited) return;
    exited = true;
    pending = "";
    pendingCount = 0;
    clearTimeout(idleTimer);
    cbs.onExit(err);
  };

  // The SIGKILL backstop deliberately outlives the child's close: a CLI can exit at once on the
  // soft signal while its tool, in its own group, ignores it (kill-tree.ts).
  const interrupt = (c: ChildProcess): void => {
    if (typeof c.pid === "number") escalateKill(adapter.stop(c.pid));
    else c.kill("SIGKILL");
  };

  const beginStop = (): void => {
    if (exited || stopping) return;
    stopping = true;
    pending = "";
    pendingCount = 0;
    if (child) interrupt(child);
    else finish();
  };

  // A sent turn — framed at dispatch (req.frameTurn; the opening prompt never is). A synchronous spawn
  // failure (e.g. a NUL byte in the argv) ends the session visibly rather than throwing out of send()
  // or a queued turn's close handler. The opening turn still throws to its starter.
  const dispatch = (text: string, count: number): void => {
    try {
      runTurn(req.frameTurn?.(text) ?? text, count);
    } catch (err) {
      child = undefined;
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const armIdle = (): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(beginStop, idleTimeoutMs);
  };

  /** `count`: the sends `text` carries (onConsumed, reported once the turn has spawned). */
  const runTurn = (text: string, count: number): void => {
    // Armed during a turn too (reset on output), so a hung silent child can't hold the channel.
    armIdle();
    turns++;
    const first = turns === 1;
    const prompt = first ? withCliRules(text, "live", { fileLinks: req.fileLinks }) : text;
    const startedAt = now();
    const sinceMs = Date.now(); // wall clock, compared against file mtimes
    let sawSession = false;
    let mismatch = false;
    let completed = false;
    let interrupted = false;
    let failure: string | undefined;
    let result = "";
    let stdoutBuf = "";
    let stderrBuf = "";
    const parse = adapter.parser();

    const c = spawnFn(cli, adapter.args({ prompt, model: req.model, effort: req.effort, resume: sessionId }), req.projectPath);
    child = c;
    interruptTurn = () => {
      if (interrupted) return;
      interrupted = true;
      if (!stopping && !mismatch) interrupt(c);
    };
    cbs.onTurnStart?.();
    cbs.onConsumed?.(count);

    const handleLine = (line: string): void => {
      if (!line.trim() || child !== c || mismatch) return;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      const e = parse(event);
      if (e.sessionId !== undefined) {
        sawSession = true;
        if (!sessionId) sessionId = e.sessionId;
        else if (e.sessionId !== sessionId) {
          // A different session than the one we resumed: stop it and show none of its output.
          mismatch = true;
          if (!stopping) interrupt(c);
          return;
        }
        if (!reported) {
          reported = true;
          reportSessionId(cbs, sessionId);
        }
      }
      if (e.completed) completed = true;
      if (e.failure !== undefined) failure ??= e.failure;
      if (e.result !== undefined) result = e.result;
      if (stopping) return;
      if (e.text) cbs.onText?.(e.text);
      if (!e.tail) return;
      cbs.onOutput(e.tail);
      armIdle();
    };

    c.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      for (let i = stdoutBuf.indexOf("\n"); i !== -1; i = stdoutBuf.indexOf("\n")) {
        handleLine(stdoutBuf.slice(0, i));
        stdoutBuf = stdoutBuf.slice(i + 1);
      }
    });
    // Drained even though only its tail is used: a full stderr pipe blocks the child.
    c.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf = (stderrBuf + chunk.toString("utf8")).slice(-4000);
    });

    c.on("error", (err: Error) => {
      if (child !== c) return;
      child = undefined;
      finish(err);
    });
    c.on("close", (code: number | null) => {
      if (child !== c) return;
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      child = undefined;
      // Checked first: our own stop exits non-zero, and a stop reports no turn footer.
      if (stopping) { finish(); return; }
      if (mismatch) { finish(new Error(adapter.mismatch)); return; }
      const durationMs = now() - startedAt;
      // completed wins: the turn finished before the kill landed.
      const cut = interrupted && !completed;
      // A fresh session killed before it reported an id has nothing to resume: end it cleanly.
      if (cut && !sessionId) { finish(); return; }
      const override = adapter.failureText?.(failure, stderrBuf);
      const failed = override ?? failure;
      // stderr stays in the host log: it carries paths and diagnostics, and chat is shared.
      const died = `${cli} exited with code ${code ?? "null"}`;
      if (!cut && code !== 0 && stderrBuf.trim()) console.warn(`bean: ${cli} live turn failed: ${stderrBuf.trim().split("\n").slice(-5).join("\n")}`);
      if (!cut && first && !sawSession) {
        // Nothing to keep: the resume was rejected, or a fresh session never started.
        finish(new Error(
          override
          ?? (req.resume && adapter.rejected.test(stderrBuf) ? RESUME_REJECTED : failed ?? died),
        ));
        return;
      }
      // completed wins over an earlier failure event (codex reports retried stream errors too).
      const summary: TurnSummary = completed ? { result, durationMs } : cut ? { result: "", durationMs, interrupted: true } : {
        result: "", durationMs,
        failed: failed ?? (code === 0 ? `${cli} exited without finishing the turn` : died),
      };
      // From the raw reply, which the failed summary above blanks.
      const images = !cut && sessionId ? adapter.images?.({ sessionId, reply: result, sinceMs }) ?? [] : [];
      if (images.length > 0) summary.images = images;
      cbs.onTurnComplete(summary);
      // After the callback (its typing stop must precede the next turn's start); a send() from
      // inside it may already have started that turn, or a stop() ended the session.
      if (exited || stopping || child) return;
      if (pending) {
        const next = pending;
        const count = pendingCount;
        pending = "";
        pendingCount = 0;
        dispatch(next, count);
      } else armIdle();
    });
  };

  if (req.resume && !adapter.validResume(req.resume)) {
    queueMicrotask(() => finish(new Error(RESUME_REJECTED)));
  } else if (req.prompt) runTurn(req.prompt, 1);
  else armIdle(); // lazy (Continue live): the first send() is turn 1

  return {
    get pid() { return child?.pid; },
    send: (text) => {
      if (exited || stopping) return true;
      if (!child) { dispatch(text, 1); return true; }
      const merged = pending ? `${pending}\n\n${text}` : text;
      if (merged.length > TURN_QUEUE_LIMIT) return false;
      pending = merged;
      pendingCount++;
      return true;
    },
    interrupt: () => {
      if (exited || stopping || !child || !interruptTurn) return false;
      interruptTurn();
      return true;
    },
    stop: beginStop,
  };
}
