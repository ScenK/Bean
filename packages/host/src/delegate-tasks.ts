import { spawn } from "node:child_process";
import {
  runDelegate, HEAD_SHARE, HOST_DELEGATE_FINAL_MAX, recordRun, releaseRun, updateRunPid, enqueueOutbox, outboxDir, dbFile,
  interruptedRunNotice, BEAN_GIT_IDENTITY, resumeRefusal, DelegateUnconfirmedError,
  isValidSessionId, isLiveSessionId, isLiveCli, recordDelegateSession, takeChatRuns, resumeCommand, shQuote, spawnEnv,
} from "@bean/core";
import type { CliModelSelection, CliName, DelegateReceipt, DelegateRunRow, DelegateUpdate, ProposedDelegate, DelegateCallbacks, DelegateHandle, DelegateRequest, DelegateSpawnFn } from "@bean/core";
import type { PrivateRuns } from "./private-runs.js";
import { NO_CHAT } from "./shell-ops.js";

export type { DelegateReceipt };

// `mountId` = the chat that started it (set by main), so the window routes it there even while
// that chat is hidden. `chatId` = that chat's own id, on `started`.
export type DelegateEvent = { mountId?: string; chatId?: string } & DelegateUpdate;

/** Host-internal start options (chat-sessions) — never from the renderer's request. */
export interface DelegateStartOpts {
  /** A cardless continuation: resume this CLI session strictly (`strictResume`, never fresh). */
  resume?: string;
  /** The continuation's card, carried on its `started` push. */
  continued?: ProposedDelegate;
  /** False = no browser even if the skill now says `browser: true` (a continuation never widens). */
  browserAllowed?: boolean;
  /** The run reported a valid CLI session id: what a task grant anchors on. */
  onSession?: (s: { sessionId: string; cli: CliName; model?: string; browser: boolean; projectPath: string }) => void;
  /** The task settled (before its event is sent); true = a live grant anchors it (`granted`). */
  onEnd?: (e: Extract<DelegateEvent, { type: "done" | "failed" | "cancelled" }>) => boolean;
}

export interface DelegateStartRequest {
  projectPath: string;
  prompt: string;
  // ProposedDelegate.instruction — can be a full multi-step composed prompt, not just a short
  // label. Carried only for reporting an interrupted run back to chat after a restart (see
  // interruptedRunNotice, which builds a short display version from it); never sent to the
  // delegated CLI itself.
  instruction: string;
  model?: string; // literal configured model id (models.ts)
  effort?: string; // optional reasoning effort (clis.json)
  // The CLI the card showed. Set → that CLI or nothing: a resolve that lands elsewhere (disabled
  // since render, or it no longer offers `model`) fails the task instead of running another CLI.
  cli?: CliName;
  // The proposal's skill. Main re-resolves it to decide browser access — the renderer never
  // sends a trusted browser flag, so a forged or unknown name just grants nothing.
  skillName?: string;
  // Set by main, never trusted from the renderer: the chat is off the record, now or once. Its run leaves nothing on disk
  // (no run record, `delegate_runs` row or outbox notice); `privateRuns` keeps its session for Continue live.
  offRecord?: boolean;
  // The chat and the card it was started from (#1886); a new chat's own privacy (#1891, room-adapters.ts OffRecord).
  chatId?: string;
  cardId?: string;
  incognito?: boolean;
  notSaved?: boolean;
  // The chat (mount) that started it, set by main. Its release stops the task only when it runs for no chat (`chatId`).
  mountId?: string;
}

export interface DelegateTasksDeps {
  /** `cli` overrides the Settings preference (the routine adapter never passes it). */
  resolveCli: (model?: string, cli?: CliName, effort?: string) => CliModelSelection | undefined;
  /** `from` = the chat it runs for (none for a mount in no chat), and whether that is off the record. */
  send: (event: DelegateEvent, from: { chatId?: string; offRecord: boolean }) => void;
  /** Where an off-the-record chat's sessions are kept. */
  privateRuns?: PrivateRuns;
  /** A task's CLI session id is known. */
  onSession?: (taskId: string, sessionId: string) => void;
  newId: () => string;
  // Finder-launched Electron gets launchd's minimal PATH; detectClis already resolves the
  // login shell's real PATH for CLI detection — reuse that same string here so the actual
  // spawn can find claude/opencode/codex too (see .memory/safety-packaged-app-path-detection.md).
  resolvedPath?: string;
  // ~/.bean — for the cross-process run record (run-queue.ts) and the outbox
  // notice an interrupted run leaves for the chat window to pick up after a restart.
  dir: string;
  /** Where a "" (no project) request runs — the renderer doesn't know Bean's scratch path. */
  scratchPath?: string;
  /** A configured project's path (projects.json re-read per start), or Bean's scratch workspace.
   * The renderer's projectPath is never trusted as a spawn cwd on its own. */
  projectAllowed: (path: string) => Promise<boolean>;
  /** Whether this skill's frontmatter says `browser: true` (re-read from disk at launch). */
  skillBrowser?: (skillName: string) => Promise<boolean>;
  run?: (req: DelegateRequest, cbs: DelegateCallbacks, spawnFn?: DelegateSpawnFn, timeoutMs?: number) => DelegateHandle;
}

const NOT_CONFIGURED = "That project isn't configured in Bean.";
const isTerminal = (e: DelegateEvent): boolean => e.type === "done" || e.type === "failed" || e.type === "cancelled";

// Finder-launched Electron gets launchd's minimal PATH; pass the login shell's resolved PATH
// (see .memory/safety-packaged-app-path-detection.md) so a spawned claude/opencode/codex can find
// its own dependencies. Exported so main.ts's routine delegate-step adapter reuses the exact
// same spawn instead of duplicating this PATH-injection logic.
export function resolvedPathSpawnFn(resolvedPath: string | undefined): DelegateSpawnFn | undefined {
  return resolvedPath
    ? (command, args, cwd) =>
        spawn(command, args, {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
          env: spawnEnv({ PATH: resolvedPath, ...BEAN_GIT_IDENTITY, PWD: cwd }), // PWD: see core defaultDelegateSpawn
        })
    : undefined;
}

export { resolveDelegateSelection } from "@bean/core";

/** A start, from its checks to its end. `offRecord` is read at each write: the chat may go off the record meanwhile. Never unset. */
interface Slot { mountId?: string; chatId?: string; cancelled: boolean; offRecord: boolean }
/** The chat a start is for: what chat-sessions.ts `chatOf` answers. */
const chatKey = (s: Pick<Slot, "mountId" | "chatId">): string => s.chatId ?? `${NO_CHAT}${s.mountId ?? ""}`;

interface Task {
  slot: Slot;
  cancel: DelegateHandle["cancel"];
  cancelling: boolean;
  projectPath: string;
  instruction: string;
  mountId?: string;
  /** What a cancelled event carries: the receipt and the agent's final message so far. */
  ending: (given?: string) => { receipt?: DelegateReceipt; final?: string; originalLength?: number };
  /** The CLI session it drives (a continuation's from the start) — busy for a continuation. */
  sessionId?: string;
  onEnd?: DelegateStartOpts["onEnd"];
}

export function createDelegateTasks(deps: DelegateTasksDeps) {
  const run = deps.run ?? runDelegate;
  const spawnFn = resolvedPathSpawnFn(deps.resolvedPath);
  const tasks = new Map<string, Task>();
  // Sessions a continuation is resuming while its start is still in its async checks (before `tasks`).
  const reserved = new Set<string>();
  // Starts per chat (mount) still in their async checks (before `tasks`): already work for that chat.
  const starting = new Map<string, number>();
  // Starts still in their async checks, keyed by task id: a cancel that lands meanwhile marks them so
  // `launch` spawns nothing once the checks resolve (mirrors live-tasks' pending session + `stopping`).
  const pending = new Map<string, Slot>();
  // Sessions recorded per chat, until `dropChat`: its saved transcript may not name them yet.
  const recorded = new Map<string, Set<string>>();

  const tell = (event: DelegateEvent, slot: Slot | undefined): void =>
    deps.send(event, { ...(slot?.chatId !== undefined ? { chatId: slot.chatId } : {}), offRecord: slot?.offRecord === true });

  // Release only once the delegate's own close event has actually fired (done/failed/cancelled
  // all only reach here after that — see delegate.ts's settle()/onCancelled wiring) — i.e. once
  // the child process is *confirmed* dead, not just asked to stop. interruptAll() below
  // deliberately does NOT go through this path.
  const emit = (event: DelegateEvent): void => {
    const task = tasks.get(event.taskId);
    if (event.type !== "started" && !task) return;
    // While stopping, drop output but let any terminal event settle the task: core lets a
    // timeout that fired before Stop win (onError, never onCancelled), and that failure is
    // the only terminal event this run will ever get.
    if (task?.cancelling && !isTerminal(event)) return;
    let granted = false;
    if (isTerminal(event)) {
      if (task) releaseRun(deps.dir, event.taskId);
      tasks.delete(event.taskId);
      granted = task?.onEnd?.(event as Extract<DelegateEvent, { type: "done" | "failed" | "cancelled" }>) === true;
    }
    const sent = granted ? { ...event, granted: true as const } : event;
    tell(task?.mountId ? { ...sent, mountId: task.mountId } : sent, task?.slot);
  };

  /** The chats these ran for are going: not a Stop (`teardown`). */
  const cancelWhere = (pick: (s: Slot) => boolean): void => {
    for (const p of pending.values()) if (pick(p)) p.cancelled = true;
    for (const [taskId, t] of [...tasks]) {
      if (t.cancelling || !pick(t.slot)) continue;
      t.cancelling = true;
      t.cancel((given) => emit({ taskId, type: "cancelled", teardown: true, ...t.ending(given) }));
    }
  };

  const projectOf = (req: Pick<DelegateStartRequest, "projectPath">): string => req.projectPath || deps.scratchPath || "";
  /** The CLI and model a request runs on, or why it can't. */
  const choose = (req: Pick<DelegateStartRequest, "cli" | "model" | "effort">): CliModelSelection | string => {
    const choice = deps.resolveCli(req.model, req.cli, req.effort);
    if (!choice) return "No enabled delegate CLI found — enable one in Settings.";
    return req.cli && choice.cli !== req.cli ? `${req.cli} is turned off in Settings${req.model ? ` or doesn't offer ${req.model}` : ""} — nothing was run.` : choice;
  };

  // One start: checks, spawn, register. `start` wraps it with the resume reservation.
  const launch = async (asked: DelegateStartRequest, opts: DelegateStartOpts): Promise<string> => {
    const taskId = deps.newId();
    // "" = no project (a `/` terminal skill with none configured): run in Bean's scratch workspace.
    const req = { ...asked, projectPath: projectOf(asked) };
    const slot: Slot = { ...(req.mountId ? { mountId: req.mountId } : {}), ...(req.chatId !== undefined ? { chatId: req.chatId } : {}), cancelled: false, offRecord: req.offRecord === true };
    const fail = (message: string): string => {
      setImmediate(() => tell({ taskId, type: "failed", message, ...(req.mountId ? { mountId: req.mountId } : {}) }, slot));
      return taskId;
    };
    pending.set(taskId, slot);
    let allowed: boolean;
    let browser: boolean | "" | undefined;
    try {
      allowed = await deps.projectAllowed(req.projectPath).catch(() => false);
      // Runs on one project overlap freely: each agent isolates itself in its own worktree.
      browser = allowed && opts.browserAllowed !== false && req.skillName && deps.skillBrowser ? await deps.skillBrowser(req.skillName) : false;
    } finally {
      pending.delete(taskId);
    }
    // Stopped (its chat ended, quitting) while the checks ran: nothing was spawned.
    if (slot.cancelled) {
      setImmediate(() => tell({ taskId, type: "cancelled", teardown: true, ...(req.mountId ? { mountId: req.mountId } : {}) }, slot));
      return taskId;
    }
    if (!allowed) return fail(NOT_CONFIGURED);
    const choice = choose(req);
    if (typeof choice === "string") return fail(choice);
    if (!slot.offRecord) recordRun(deps.dir, taskId, req.projectPath, process.pid);
    // What the run reports before run() returns (an immediate refusal): told once the task is registered, right after `started`.
    let early: DelegateEvent[] | undefined = [];
    const report = (e: DelegateEvent): void => { if (early) early.push(e); else emit(e); };
    // Set up before run(): its callbacks can fire synchronously.
    let receipt: { receipt?: DelegateReceipt } = {};
    let last: string | undefined; // the agent's latest prose: the fallback when core gives no final message
    // Raw, no marker: the original's head and tail (HEAD_SHARE split, so the renderer's smaller head+tail
    // trim falls inside each part and drops the seam); it counts the omission from `originalLength`.
    const final = (given?: string): { final?: string; originalLength?: number } => {
      const f = (given ?? last)?.trim();
      if (!f) return {};
      if (f.length <= HOST_DELEGATE_FINAL_MAX) return { final: f };
      const head = Math.floor(HOST_DELEGATE_FINAL_MAX * HEAD_SHARE);
      return { final: `${f.slice(0, head)}${f.slice(f.length - (HOST_DELEGATE_FINAL_MAX - head))}`, originalLength: f.length };
    };
    const handle = run(
      {
        cli: choice.cli,
        projectPath: req.projectPath,
        prompt: req.prompt,
        ...(choice.model ? { model: choice.model } : {}),
        ...(choice.effort ? { effort: choice.effort } : {}),
        ...(browser ? { browser: true } : {}),
        ...(opts.resume ? { resume: opts.resume, strictResume: true } : {}),
        fileLinks: true, // desktop chat renders file:/// links as previews
      },
      {
        onOutput: (line) => report({ taskId, type: "output", line }),
        onText: (text) => { last = text; },
        onDone: (result, _sessionId, images) => report({ taskId, type: "done", result, ...receipt, ...(images?.length ? { images } : {}) }),
        onError: (err, given, images) => {
          const refused = opts.resume !== undefined && err.message === resumeRefusal(choice.cli);
          report({
            taskId, type: "failed", message: err.message, ...final(given), ...receipt, ...(refused ? { resumeRefused: true as const } : {}),
            ...(err instanceof DelegateUnconfirmedError ? { completionUnconfirmed: true as const } : {}),
            ...(images?.length ? { images } : {}),
          });
        },
        onSessionStart: (_pid, sessionId) => {
          const row: DelegateRunRow = {
            surface: "desktop", cli: choice.cli, sessionId, projectPath: req.projectPath, instruction: req.instruction,
            ...(choice.model ? { model: choice.model } : {}),
          };
          if (!slot.offRecord) recordDelegateSession(dbFile(deps.dir), row);
          if (isValidSessionId(sessionId)) {
            const chat = chatKey(slot);
            if (slot.offRecord) deps.privateRuns?.add(chat, [row]);
            else recorded.set(chat, (recorded.get(chat) ?? new Set()).add(sessionId));
            deps.onSession?.(taskId, sessionId);
            receipt = { receipt: {
              label: `${choice.cli} · ${sessionId.slice(0, 4)}…`,
              command: `cd ${shQuote(req.projectPath)} && ${resumeCommand(choice.cli, sessionId)}`,
              ...(isLiveCli(choice.cli) && isLiveSessionId(choice.cli, sessionId) ? { sessionId, agent: choice.cli } : {}),
            } };
            const t = tasks.get(taskId);
            if (t) t.sessionId = sessionId;
            opts.onSession?.({ sessionId, cli: choice.cli, ...(choice.model ? { model: choice.model } : {}), browser: !!browser, projectPath: req.projectPath });
          }
        },
      },
      spawnFn,
    );
    // The record was created against this process's own pid (nothing else to track before
    // the child existed); switch it to the child's real pid so a later interruptAll() can
    // leave it in place and boot cleanup tracks *that child*, not this (possibly
    // about-to-exit) process. See run-queue.ts's doc comment.
    if (handle.pid !== undefined) updateRunPid(deps.dir, taskId, handle.pid);
    tasks.set(taskId, {
      slot,
      cancel: handle.cancel,
      cancelling: false, projectPath: req.projectPath, instruction: req.instruction, mountId: req.mountId,
      ending: (given) => ({ ...receipt, ...final(given) }),
      ...(opts.resume ? { sessionId: opts.resume } : {}),
      ...(opts.onEnd ? { onEnd: opts.onEnd } : {}),
    });
    emit({ taskId, type: "started", cli: choice.cli, projectPath: req.projectPath, instruction: req.instruction, ...(req.chatId !== undefined ? { chatId: req.chatId } : {}), ...(opts.continued ? { continued: opts.continued } : {}) });
    const held = early;
    early = undefined;
    for (const e of held) emit(e);
    return taskId;
  };

  return {
    /** Why a start would be refused now, before anything shows it; `start` checks again. */
    async refusal(req: Pick<DelegateStartRequest, "projectPath" | "cli" | "model" | "effort">): Promise<string | undefined> {
      if (!(await deps.projectAllowed(projectOf(req)).catch(() => false))) return NOT_CONFIGURED;
      const choice = choose(req);
      return typeof choice === "string" ? choice : undefined;
    },

    async start(asked: DelegateStartRequest, opts: DelegateStartOpts = {}): Promise<string> {
      const { resume } = opts;
      const m = asked.mountId;
      if (m !== undefined) starting.set(m, (starting.get(m) ?? 0) + 1);
      if (resume !== undefined) reserved.add(resume);
      try { return await launch(asked, opts); } finally {
        if (resume !== undefined) reserved.delete(resume);
        if (m !== undefined) {
          const n = (starting.get(m) ?? 1) - 1;
          if (n > 0) starting.set(m, n);
          else starting.delete(m);
        }
      }
    },

    /** This chat has a delegate running, stopping, or still starting. */
    hasMount: (mountId: string): boolean => starting.has(mountId) || [...tasks.values()].some((t) => t.mountId === mountId),

    cancel(taskId: string): void {
      const t = tasks.get(taskId);
      if (!t) return;
      if (t.cancelling) return;
      t.cancelling = true;
      t.cancel((given) => emit({ taskId, type: "cancelled", ...t.ending(given) }));
    },

    /** A running (or stopping) task drives this CLI session — a second writer must not resume it. */
    busy: (sessionId: string): boolean => reserved.has(sessionId) || [...tasks.values()].some((t) => t.sessionId === sessionId),

    /** A window left (its mount was released). A run of a chat goes on without it (#1926); one for no chat has nobody to tell. */
    cancelMount: (mountId: string): void => cancelWhere((s) => s.mountId === mountId && s.chatId === undefined),

    /** The chat is over (an off-the-record one that was left, or deleted): its runs stop, whichever window started them. */
    cancelChat: (chatId: string): void => cancelWhere((s) => s.chatId === chatId),

    /** This Bean may not run anything any more: every run stops, one still starting included. */
    cancelAll: (): void => cancelWhere(() => true),

    /** The chat (`chatOf` in chat-sessions.ts) went off the record: what its runs left on disk goes, and what still runs or starts
     * there writes nothing more. */
    forgetChat(chat: string): void {
      for (const slot of pending.values()) if (chatKey(slot) === chat) slot.offRecord = true;
      for (const [taskId, { slot }] of tasks) {
        if (chatKey(slot) !== chat) continue;
        slot.offRecord = true;
        releaseRun(deps.dir, taskId);
      }
      deps.privateRuns?.add(chat, takeChatRuns(dbFile(deps.dir), chat, [...(recorded.get(chat) ?? [])]));
      recorded.delete(chat);
    },

    /** Nothing holds the chat any more. */
    dropChat: (chat: string): void => { recorded.delete(chat); },

    // Called only when Bean itself is quitting (before-quit) — unlike cancelChat(), doesn't wait
    // for the child to confirm termination or emit any chat event (the window is closing right
    // along with it); instead leaves a durable outbox notice so the chat window can report the
    // interruption next launch (see main.ts's startup claimOutbox("chat")). An off-the-record chat's leaves none:
    // that chat is gone by then.
    //
    // Deliberately does NOT release the run record: this process is about to exit, with no way
    // to know whether the delegate child (sent SIGTERM below) has actually stopped by then. The
    // record already tracks the child's own pid (see start()), so the next desktop boot sweeps it
    // once that child is verifiably gone, and a headless boot kills it.
    //
    // Also deliberately synchronous (releaseRun/enqueueOutbox are sync-internally, see their doc
    // comments): main.ts calls this directly from a plain `before-quit` listener with no
    // preventDefault/async-gating — it must be guaranteed to have written everything to disk by
    // the time it returns, not just "eventually" (Electron's before-quit doesn't reliably await
    // async work, and a preventDefault-then-requeue dance is its own source of flakiness).
    interruptAll(): void {
      for (const p of pending.values()) p.cancelled = true;
      for (const [, t] of [...tasks]) {
        t.cancelling = true;
        t.cancel(() => {});
        if (t.slot.offRecord) continue;
        const { full, display } = interruptedRunNotice(t.projectPath, t.instruction);
        void enqueueOutbox(outboxDir(deps.dir), { transport: "chat", body: full, displayBody: display }, deps.newId);
      }
      tasks.clear();
    },
  };
}
