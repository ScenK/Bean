import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  parseBindingEnded, parseBoundReady, parseBoundStart, parseBoundSteer, parseBoundStop, type BoundAck, type BoundAckResult, type BoundLive, type BoundLiveEvent, type BoundStart, type BoundSteer, type BoundStop, parseChatopsActivity, parseDeskAck, parseDeskSaved, parseReleaseAck, type ReleaseAckResult, type ReleaseLive, parseMirrorStatus, type BindingEnded, parseRoutineRunning, parseRoutineTrigger, type MirrorStatus,
  type ChatopsActivity, type DeskAckResult, type DeskContinue, type DeskContinueBody, type DeskContinueLink, type DeskContinueLinkBody, type DeskContinueResult, type DeskResume, type DeskTurn, type RoutineTrigger, type RoutineTriggerAnswer, type RoutineTriggerResult, type RoutineRunningResult,
} from "@bean/core";

export type ChatopsBot = "discord" | "teams";
/** `running` is the process; `enabled` is the user's switch — the two come apart while a crashed
 * bot waits on a retry, and after it has given up entirely. The Start/Stop toggle must follow
 * `enabled`, not `running`: a bot that's enabled but dead still needs an off switch, or its
 * intent is stuck on and it autostarts every boot with no way to say no. */
export interface ChatopsState {
  running: boolean; enabled: boolean; error?: string;
  /** Teams only, when the server hosts its own dev tunnel: the Azure Bot messaging endpoint to
   * paste. The bot is the only place this URL exists, so the UI is how an end user learns it. */
  endpoint?: string;
}
export type ChatopsEvent = { bot: ChatopsBot } & ChatopsState;

export interface SpawnedProcess {
  stderr: { on(event: "data", cb: (chunk: Buffer) => void): void } | null;
  /** Node gives `code === null` when the child died from a signal, with the name in `signal` —
   * both are needed to tell "we killed it" from "the OS killed it". */
  on(event: "exit", cb: (code: number | null, signal: string | null) => void): void;
  /** IPC messages from the bot (process.send) — its activity for the status bubbles. */
  on(event: "message", cb: (msg: unknown) => void): void;
  /** IPC to the bot (desk turns, desk resumes, sprout-trigger answers). The callback reports a
   * send that never left this process. */
  send(msg: DeskTurn | DeskResume | DeskContinue | DeskContinueLink | RoutineTriggerResult | RoutineRunningResult | BoundLive | BoundLiveEvent | BoundAck | ReleaseLive, cb: (err: Error | null) => void): boolean;
  kill(): void;
}

/** A `{ type: "tunnel", url }` IPC message from the Teams server (devtunnel.ts) as the messaging
 * endpoint to show — only an https devtunnels.ms origin gets through the process boundary. */
export function parseTunnelEndpoint(msg: unknown): string | undefined {
  if (typeof msg !== "object" || msg === null) return undefined;
  const { type, url } = msg as Record<string, unknown>;
  if (type !== "tunnel" || typeof url !== "string") return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname.endsWith(".devtunnels.ms") ? `${u.origin}/api/messages` : undefined;
  } catch {
    return undefined;
  }
}

const SERVER_ENTRY: Record<ChatopsBot, string> = {
  discord: "packages/discord/dist/server.js",
  teams: "packages/teams/dist/server.js",
};

/** A server that dies seconds after spawning is usually losing a race, not misconfigured —
 * most often Teams hitting EADDRINUSE against an orphan from the previous bundle that
 * `exitWhenOrphaned()` is still reaping. Retry a couple of times before leaving the row red;
 * deterministic failures (bad token, missing config) just burn the budget and settle on the
 * same error.
 *
 * The delay is deliberately longer than `exitWhenOrphaned()`'s 5s poll period
 * (core/src/chatops/orphan-guard.ts): the orphan can hold the port for up to one full tick after
 * its parent dies, so a budget that expires inside that window would give up while the only
 * thing wrong is a port that's about to free itself. Two retries 5s apart clear it with margin.
 * ponytail: fixed delay, no backoff — three tries doesn't need a curve. */
const MAX_START_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5_000;
/** Past this, a run counts as having served rather than failed to start, so its crash gets a
 * fresh retry budget instead of being charged to the original start. */
const STABLE_MS = 10_000;
/** How long a desk request waits for the bot's ack (the echo post, not the turn; a resume's bind).
 * No auto-resend: a lost ack may still have run the turn, and a resend would run it twice. */
const DESK_ACK_TIMEOUT_MS = 15_000;
/** Bound request ids a bot process remembers, to drop a duplicate (#1585). */
const BOUND_SEEN_MAX = 500;

export interface ChatopsServersDeps {
  repoRoot: string;
  resolvedPath: string;
  send: (event: ChatopsEvent) => void;
  serverEntries?: Record<ChatopsBot, string>;
  extraEnv?: NodeJS.ProcessEnv;
  /** Called with the set of bots the user has switched on, whenever that intent changes.
   * Intent, not liveness: a crash or `stopAll()` at quit leaves the set alone, so the host can
   * restart them on the next boot. Only an explicit start/stop moves a bot in or out. */
  onEnabledChange?: (enabled: ChatopsBot[]) => void;
  /** What a running bot is doing (turns, delegate runs, live sessions), already validated. */
  onActivity?: (bot: ChatopsBot, e: ChatopsActivity) => void;
  /** A bot's conversation history changed (a conversation id only, never text). */
  onSaved?: (bot: ChatopsBot, conversationId: string) => void;
  /** How a bound desk mirror went (#1578): ids and a fixed code only. Discord only. */
  onMirrorStatus?: (s: MirrorStatus) => void;
  /** A `/new` ended a thread's desktop binding (#1580): ids only. Discord only. */
  onBindingEnded?: (e: BindingEnded) => void;
  /** The Discord bot routes linked threads now (#1585): the host re-sends every thread agent. */
  onBoundReady?: () => void;
  /** The Discord bot's bound steer or stop (#1585), ids only. Absent, or throwing, answers `no-session`. */
  onBoundRequest?: (req: BoundSteer | BoundStop | BoundStart) => BoundAckResult | Promise<BoundAckResult>;
  /** A bot asks the app (the scheduler host) to run or check a sprout from a tapped card (#637).
   * Absent, or throwing, answers `unavailable`. */
  onRoutineTrigger?: (bot: ChatopsBot, req: RoutineTrigger) => Promise<RoutineTriggerAnswer>;
  /** A bot's background_work asks which sprouts are running now (#924). Absent, throwing or
   * undefined (not the scheduler host) answers with no counts. */
  onRoutineRunning?: () => { name: string; runs: number }[] | undefined;
  spawnFn?: (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => SpawnedProcess;
  /** A bot's config file (`discord.json` / `teams.json` in the data directory). A bot whose file
   * is missing is not spawned — it would only exit on its first line and burn the retry budget. */
  configFile?: (bot: ChatopsBot) => string;
  existsFn?: (path: string) => boolean;
  nowFn?: () => number;
  delayFn?: (cb: () => void, ms: number) => void;
}

export function createChatopsServers(deps: ChatopsServersDeps) {
  const doSpawn: NonNullable<ChatopsServersDeps["spawnFn"]> = deps.spawnFn ?? ((command, args, cwd, env) => spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe", "ipc"] }));
  const exists = deps.existsFn ?? existsSync;
  const serverEntries = deps.serverEntries ?? SERVER_ENTRY;
  const now = deps.nowFn ?? Date.now;
  const delay = deps.delayFn ?? ((cb, ms) => { setTimeout(cb, ms); });
  const procs = new Map<ChatopsBot, SpawnedProcess>();
  // Liveness only — `enabled` is the separate source of truth for intent, folded in by view().
  const liveness: Record<ChatopsBot, Omit<ChatopsState, "enabled">> = { discord: { running: false }, teams: { running: false } };
  const enabled = new Set<ChatopsBot>();
  const attempts = new Map<ChatopsBot, number>();
  // Desk turns awaiting their ack, per bot (an ack only settles its own bot's requests).
  const pending: Record<ChatopsBot, Map<string, { settle: (r: DeskAckResult | DeskContinueResult | ReleaseAckResult | Error) => void }>> = { discord: new Map(), teams: new Map() };
  // Set once by stopAll() at host shutdown. A retry timer can outlive the kill it was scheduled by, and
  // respawning then would recreate exactly the launchd orphan stopAll() exists to prevent —
  // see .memory/safety-chatops-servers-must-die-with-the-app.md.
  let shuttingDown = false;

  const view = (bot: ChatopsBot): ChatopsState => ({ ...liveness[bot], enabled: enabled.has(bot) });
  const emit = (bot: ChatopsBot): void => deps.send({ bot, ...view(bot) });
  const enable = (bot: ChatopsBot): void => {
    if (enabled.has(bot)) return;
    enabled.add(bot);
    deps.onEnabledChange?.([...enabled]);
  };

  const spawnBot = (bot: ChatopsBot): void => {
    if (procs.has(bot)) return;
    // Record the intent before anything can fail. A missing dist is a build problem, not a
    // decision — and if the in-memory set disagreed with the persisted file, the UI would offer
    // Start for a bot that is already in chatops-enabled.json, leaving no way to clear it: the
    // failing autostart would repeat every boot with Stop permanently out of reach.
    enable(bot);
    const entry = join(deps.repoRoot, serverEntries[bot]);
    if (!exists(entry)) {
      liveness[bot] = { running: false, error: `Not built — run "pnpm --filter @bean/${bot} build" first.` };
      emit(bot);
      return;
    }
    const config = deps.configFile?.(bot);
    if (config && !exists(config)) {
      liveness[bot] = { running: false, error: `Not set up — create ${config} (see packages/${bot}/README.md).` };
      emit(bot);
      return;
    }
    attempts.set(bot, (attempts.get(bot) ?? 0) + 1);
    const spawnedAt = now();
    // This process's bound request ids already answered (#1585), oldest first.
    const boundSeen = new Set<string>();
    let lastErr = "";
    // Run under the host's own runtime (not a system "node") so the packaged app needs no local
    // Node install — under Electron, ELECTRON_RUN_AS_NODE makes execPath behave as `node <entry>`;
    // under plain Node it is ignored.
    const child = doSpawn(process.execPath, [entry], deps.repoRoot, {
      ...process.env, ...deps.extraEnv, PATH: deps.resolvedPath, ELECTRON_RUN_AS_NODE: "1",
    });
    // Forwarded, prefixed, to the host's stderr: the desktop shell tees console.error into main.log
    // (#1092); under bean-core it reaches the service manager. `lastErr` still drives liveness.
    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString().trim();
      if (!text) return;
      lastErr = text;
      console.error(`[${bot}] ${text}`);
    });
    // A child process is a trust boundary: only well-formed activity gets through.
    child.on("message", (msg) => {
      const endpoint = parseTunnelEndpoint(msg);
      if (endpoint) {
        liveness[bot] = { ...liveness[bot], endpoint };
        emit(bot);
        return;
      }
      const ack = parseDeskAck(msg) ?? (bot === "discord" ? parseReleaseAck(msg) : undefined);
      if (ack) {
        const { type: _type, requestId, ...result } = ack;
        pending[bot].get(requestId)?.settle(result);
        return;
      }
      const trigger = parseRoutineTrigger(msg);
      if (trigger) {
        const unavailable: RoutineTriggerAnswer = { status: "refused", reason: "unavailable" };
        void Promise.resolve()
          .then(() => deps.onRoutineTrigger?.(bot, trigger) ?? unavailable)
          .catch((err: unknown) => { console.error(`bean: ${bot} sprout trigger failed`, err); return unavailable; })
          .then((a) => {
            // Back to the process that asked: a bot that restarted meanwhile has no tap waiting.
            try {
              child.send({ type: "routine-trigger-result", requestId: trigger.requestId, ...a }, () => {});
            } catch { /* channel closed — that bot is gone */ }
          });
        return;
      }
      const askRunning = parseRoutineRunning(msg);
      if (askRunning) {
        let running: { name: string; runs: number }[] | undefined;
        try { running = deps.onRoutineRunning?.(); } catch (err) { console.error(`bean: ${bot} running sprouts failed`, err); }
        try {
          child.send({ type: "routine-running-result", requestId: askRunning.requestId, ...(running ? { running } : {}) }, () => {});
        } catch { /* channel closed — that bot is gone */ }
        return;
      }
      if (bot === "discord" && parseBoundReady(msg)) {
        deps.onBoundReady?.();
        return;
      }
      const bound = bot === "discord" ? parseBoundSteer(msg) ?? parseBoundStop(msg) ?? parseBoundStart(msg) : undefined;
      if (bound) {
        // A repeated request id is the same line again: it never reaches the session twice.
        if (boundSeen.has(bound.requestId)) return;
        boundSeen.add(bound.requestId);
        if (boundSeen.size > BOUND_SEEN_MAX) boundSeen.delete(boundSeen.values().next().value as string);
        const answer = (r: BoundAckResult = { refused: "no-session" }): void => {
          try {
            child.send({ type: "bound-ack", requestId: bound.requestId, ...r }, () => {});
          } catch { /* channel closed — that bot is gone */ }
        };
        const failed = (err: unknown): void => { console.error(`bean: ${bot} bound request failed`, err); answer(); };
        let r: BoundAckResult | Promise<BoundAckResult> | undefined;
        try { r = deps.onBoundRequest?.(bound); } catch (err) { failed(err); return; }
        // A start awaits the project check (#1586); a steer or stop answers at once.
        if (r instanceof Promise) r.then(answer, failed);
        else answer(r);
        return;
      }
      const saved = parseDeskSaved(msg);
      if (saved) {
        deps.onSaved?.(bot, saved.conversationId);
        return;
      }
      const ended = bot === "discord" ? parseBindingEnded(msg) : undefined;
      if (ended) {
        deps.onBindingEnded?.(ended);
        return;
      }
      const mirror = bot === "discord" ? parseMirrorStatus(msg) : undefined;
      if (mirror) {
        deps.onMirrorStatus?.(mirror);
        return;
      }
      const e = parseChatopsActivity(msg);
      if (e) deps.onActivity?.(bot, e);
    });
    procs.set(bot, child);
    liveness[bot] = { running: true };
    emit(bot);
    child.on("exit", (code, signal) => {
      procs.delete(bot);
      for (const p of [...pending[bot].values()]) p.settle(new Error(`${bot} bot exited`));
      // These are daemons: they run until told otherwise, so *any* exit we didn't ask for is
      // abnormal and the code carries no useful signal about intent. We are the only ones who
      // take a bot out of `enabled` or set `shuttingDown`, so those two flags alone identify the
      // exits we asked for. Both servers catch SIGTERM and exit(0) — so an external `kill` looks
      // identical to a clean shutdown, and a code-shaped test would let it leave the bot enabled,
      // silent and offline. Same trap as `code === null` for signal deaths.
      const deliberate = shuttingDown || !enabled.has(bot);
      const crashed = !deliberate;
      if (now() - spawnedAt >= STABLE_MS) attempts.set(bot, 0);
      liveness[bot] = crashed
        ? { running: false, error: lastErr || (signal ? `killed by ${signal}` : `exited unexpectedly (code ${code})`) }
        : { running: false };
      emit(bot);
      // `crashed` already excludes the deliberate exits; this is just the budget check. The
      // timer callback re-tests both flags, since a stop() can land during the delay.
      const retriable = crashed && (attempts.get(bot) ?? 0) < MAX_START_ATTEMPTS;
      if (retriable) delay(() => { if (!shuttingDown && enabled.has(bot)) spawnBot(bot); }, RETRY_DELAY_MS);
    });
  };

  // One desk request (turn or resume) and its ack: rejects when the bot isn't running, exits, or
  // doesn't ack in time.
  // An ack settles only its own request id, so its shape is the one that request's kind answers.
  const deskRequest = <R extends DeskAckResult | DeskContinueResult | ReleaseAckResult = DeskAckResult>(
    bot: ChatopsBot, msg: (requestId: string) => DeskTurn | DeskResume | DeskContinue | DeskContinueLink | ReleaseLive,
  ): Promise<R> => {
    const child = procs.get(bot);
    if (!child) return Promise.reject(new Error(`${bot} bot is not running`));
    const requestId = randomUUID();
    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => settle(new Error(`${bot} bot didn't answer`)), DESK_ACK_TIMEOUT_MS);
      const settle = (r: DeskAckResult | DeskContinueResult | ReleaseAckResult | Error): void => {
        if (!pending[bot].delete(requestId)) return;
        clearTimeout(timer);
        if (r instanceof Error) reject(r); else resolve(r as R);
      };
      pending[bot].set(requestId, { settle });
      try {
        child.send(msg(requestId), (err) => { if (err) settle(err); });
      } catch (err) {
        settle(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  return {
    status:(): Record<ChatopsBot, ChatopsState> => ({ discord: view("discord"), teams: view("teams") }),

    /** Explicit start (autostart at host boot, tray, Settings) — always gets the full retry budget.
     * Also clears `shuttingDown`: it's only set on the way out, so if the process is still here
     * asking for a bot, that exit didn't happen and retries shouldn't stay dead for the session. */
    start(bot: ChatopsBot): void {
      shuttingDown = false;
      attempts.set(bot, 0);
      spawnBot(bot);
    },

    stop(bot: ChatopsBot): void {
      // Deliberate stop = the user wants it off; drop it before the kill so neither the "exit"
      // handler nor a pending retry reads it as intent. Unlike stopAll(), this does not survive
      // a restart.
      if (enabled.delete(bot)) deps.onEnabledChange?.([...enabled]);
      attempts.set(bot, 0);
      const child = procs.get(bot);
      // No process to kill means no "exit" event, so this is the only chance to tell the UI the
      // switch moved — that's the path that turns off a bot which crashed or gave up retrying.
      if (child) child.kill(); else emit(bot);
    },

    /** Sends a turn the owner typed at the desktop into a catalogued conversation. Resolves with
     * the bot's ack (ok, or a refusal code); rejects when the bot isn't running, exits, or doesn't
     * ack in time. */
    deskTurn(bot: ChatopsBot, conversationId: string, text: string, generation?: string): Promise<DeskAckResult> {
      return deskRequest(bot, (requestId) => ({ type: "desk-turn", requestId, conversationId, text, ...(generation ? { generation } : {}) }));
    },

    /** Hand-over (#1589): asks the Discord bot to give up the session it holds in a linked thread. Same ack
     * contract as deskTurn (a lost ack rejects — the caller re-reads the session's newest row). */
    releaseLive(conversationId: string, generation: string): Promise<ReleaseAckResult> {
      return deskRequest<ReleaseAckResult>("discord", (requestId) => ({ type: "release-live", requestId, conversationId, generation }));
    },

    /** Asks the bot to reopen a catalogued conversation's ended live session (desk Continue
     * live). Same ack contract as deskTurn. */
    deskResume(bot: ChatopsBot, conversationId: string): Promise<DeskAckResult> {
      return deskRequest(bot, (requestId) => ({ type: "desk-resume", requestId, conversationId }));
    },

    /** Continue in Discord (#695): asks the bot to open a thread under a channel and carry this
     * chat over. Same ack contract as deskTurn; ok and `partial` carry the new thread's id. */
    deskContinue(bot: ChatopsBot, body: DeskContinueBody): Promise<DeskContinueResult> {
      return deskRequest<DeskContinueResult>(bot, (requestId) => ({ type: "desk-continue", requestId, ...body }));
    },

    /** Continue in Discord from a plain chat (#1579): open (or verify `threadId`) and link a thread.
     * Same ack contract as deskContinue: ok = linked, `partial` = the thread exists but isn't linked. */
    deskContinueLink(bot: ChatopsBot, body: DeskContinueLinkBody): Promise<DeskContinueResult> {
      return deskRequest<DeskContinueResult>(bot, (requestId) => ({ type: "desk-continue-link", requestId, ...body }));
    },

    /** Tells the bot a linked thread's agent changed (#1585). Fire and forget: a bot that isn't running
     * hears every thread agent again when it reports ready. */
    boundLive(bot: ChatopsBot, m: BoundLive | BoundLiveEvent): void {
      try {
        procs.get(bot)?.send(m, () => {});
      } catch { /* channel closed — that bot is gone */ }
    },

    stopAll(): void {
      shuttingDown = true;
      for (const child of procs.values()) child.kill();
    },
  };
}
