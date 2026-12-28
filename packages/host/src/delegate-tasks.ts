import { spawn } from "node:child_process";
import {
  runDelegate, HEAD_SHARE, HOST_DELEGATE_FINAL_MAX, recordRun, releaseRun, updateRunPid, enqueueOutbox, outboxDir, dbFile,
  interruptedRunNotice, BEAN_GIT_IDENTITY, resumeRefusal, DelegateUnconfirmedError,
  isValidSessionId, isLiveSessionId, isLiveCli, recordDelegateSession, eraseDelegateInstructions, resumeCommand, shQuote, spawnEnv,
} from "@bean/core";
import type { CliModelSelection, CliName, LiveCli, ProposedDelegate, DelegateCallbacks, DelegateHandle, DelegateRequest, DelegateSpawnFn } from "@bean/core";

/** The started CLI session, for the delegate card's Copy chip: `label` is `claude · 3f2a…`,
 * `command` is `cd '<projectPath>' && claude --resume <id>`. Never put into chat text.
 * `sessionId` + `agent` are set only when the card may offer Continue live (a live CLI with its id
 * shape); the id is opaque to the renderer, which hands it back and main re-checks everything. */
export interface DelegateReceipt { label: string; command: string; sessionId?: string; agent?: LiveCli }

// `mountId` = the chat that started it (set by main), so the window routes it there even while
// that chat is hidden.
export type DelegateEvent = { mountId?: string } & (
  // projectPath/instruction label the avatar's status bubble (task-status.ts); chat ignores them.
  // `cli` = the agent it runs, for the chat's work (#1792); an older core omits it.
  // `continued` = a cardless continuation's card (#1113): this push is replayed after a remote
  // reconnect, so the chat gets the card (Stop, outcome) even when the chat reply carrying it was lost.
  | { taskId: string; type: "started"; cli?: CliName; projectPath: string; instruction: string; continued?: ProposedDelegate }
  | { taskId: string; type: "output"; line: string }
  // `granted` = the chat's live task grant (chat-sessions) anchors this run's session: its card may
  // say follow-ups continue it. `resumeRefused` = a cardless continuation couldn't resume — nothing ran.
  // `images` = absolute paths of images the agent generated (codex/agy, #1408) — paths only; the
  // renderer loads them through chatPreviewFile. An older shell ignores it.
  | { taskId: string; type: "done"; result: string; receipt?: DelegateReceipt; granted?: true; images?: string[] }
  // `final` = the agent's final message (trimmed; past HOST_DELEGATE_FINAL_MAX, its raw head+tail), for the outcome
  // turn to judge (#1131); `originalLength` = its length before that clip (set only when clipped).
  // `completionUnconfirmed` = claude answered but never exited and was stopped (DelegateUnconfirmedError):
  // no automatic follow-up may run on it.
  | { taskId: string; type: "failed"; message: string; final?: string; originalLength?: number; receipt?: DelegateReceipt; granted?: true; resumeRefused?: true; completionUnconfirmed?: true; images?: string[] }
  | { taskId: string; type: "cancelled"; final?: string; originalLength?: number; receipt?: DelegateReceipt; granted?: true }
);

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
  // Set by main from the sender window's 🕶 chip, never trusted from the renderer: an
  // off-the-record chat's run still gets its `delegate_runs` row (resume/Continue live need the
  // session id) but with an empty instruction.
  offRecord?: boolean;
  // The chat (mount) that started it, set by main — its release stops the task.
  mountId?: string;
}

export interface DelegateTasksDeps {
  /** `cli` overrides the Settings preference (the routine adapter never passes it). */
  resolveCli: (model?: string, cli?: CliName, effort?: string) => CliModelSelection | undefined;
  send: (event: DelegateEvent) => void;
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

/** A start, from its checks to its end. `offRecord` is read when its session is recorded: the chat may go off the record meanwhile. */
interface Slot { mountId?: string; cancelled: boolean; offRecord: boolean }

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
  // Sessions recorded per chat (mount), until its release: its saved transcript may not name them yet.
  const recorded = new Map<string, Set<string>>();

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
    deps.send(task?.mountId ? { ...sent, mountId: task.mountId } : sent);
  };

  const cancelWhere = (pick: (t: { mountId?: string }) => boolean): void => {
    for (const p of pending.values()) if (pick(p)) p.cancelled = true;
    for (const [taskId, t] of [...tasks]) {
      if (t.cancelling || !pick(t)) continue;
      t.cancelling = true;
      t.cancel((given) => emit({ taskId, type: "cancelled", ...t.ending(given) }));
    }
  };

  // One start: checks, spawn, register. `start` wraps it with the resume reservation.
  const launch = async (asked: DelegateStartRequest, opts: DelegateStartOpts): Promise<string> => {
    const taskId = deps.newId();
    // "" = no project (a `/` terminal skill with none configured): run in Bean's scratch workspace.
    const req = { ...asked, projectPath: asked.projectPath || deps.scratchPath || "" };
    const fail = (message: string): string => {
      setImmediate(() => deps.send({ taskId, type: "failed", message, ...(req.mountId ? { mountId: req.mountId } : {}) }));
      return taskId;
    };
    const slot: Slot = { ...(req.mountId ? { mountId: req.mountId } : {}), cancelled: false, offRecord: req.offRecord === true };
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
    // Stopped (chat released, window closed, quitting) while the checks ran: nothing was spawned.
    if (slot.cancelled) {
      setImmediate(() => deps.send({ taskId, type: "cancelled", ...(req.mountId ? { mountId: req.mountId } : {}) }));
      return taskId;
    }
    if (!allowed) return fail("That project isn't configured in Bean.");
    const choice = deps.resolveCli(req.model, req.cli, req.effort);
    if (!choice) return fail("No enabled delegate CLI found — enable one in Settings.");
    if (req.cli && choice.cli !== req.cli) {
      return fail(`${req.cli} is turned off in Settings${req.model ? ` or doesn't offer ${req.model}` : ""} — nothing was run.`);
    }
    recordRun(deps.dir, taskId, req.projectPath, process.pid);
    // Set by onDone/onError if the delegate settles synchronously during spawn (e.g. an
    // immediate failure) — before `tasks.set` below has run, so emit()'s terminal-release
    // above finds no task yet and releases nothing; handled explicitly after `run()` returns.
    let settled = false;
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
        onOutput: (line) => emit({ taskId, type: "output", line }),
        onText: (text) => { last = text; },
        onDone: (result, _sessionId, images) => { settled = true; emit({ taskId, type: "done", result, ...receipt, ...(images?.length ? { images } : {}) }); },
        onError: (err, given, images) => {
          settled = true;
          const refused = opts.resume !== undefined && err.message === resumeRefusal(choice.cli);
          emit({
            taskId, type: "failed", message: err.message, ...final(given), ...receipt, ...(refused ? { resumeRefused: true as const } : {}),
            ...(err instanceof DelegateUnconfirmedError ? { completionUnconfirmed: true as const } : {}),
            ...(images?.length ? { images } : {}),
          });
        },
        onSessionStart: (_pid, sessionId) => {
          recordDelegateSession(dbFile(deps.dir), {
            surface: "desktop", cli: choice.cli, sessionId, projectPath: req.projectPath, instruction: slot.offRecord ? "" : req.instruction,
            ...(choice.model ? { model: choice.model } : {}),
          });
          if (isValidSessionId(sessionId)) {
            if (req.mountId) recorded.set(req.mountId, (recorded.get(req.mountId) ?? new Set()).add(sessionId));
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
    if (settled) {
      releaseRun(deps.dir, taskId);
      return taskId;
    }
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
    emit({ taskId, type: "started", cli: choice.cli, projectPath: req.projectPath, instruction: req.instruction, ...(opts.continued ? { continued: opts.continued } : {}) });
    return taskId;
  };

  return {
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

    cancelAll: (): void => cancelWhere(() => true),

    /** A running (or stopping) task drives this CLI session — a second writer must not resume it. */
    busy: (sessionId: string): boolean => reserved.has(sessionId) || [...tasks.values()].some((t) => t.sessionId === sessionId),

    /** A chat (mount) was released: stop just the tasks it started. */
    cancelMount(mountId: string): void {
      recorded.delete(mountId);
      cancelWhere((t) => t.mountId === mountId);
    },

    /** A chat (mount) went off the record (#1840): what it asked leaves the run log, and its runs still starting write none. */
    forgetMount(mountId: string): void {
      for (const slot of [...pending.values(), ...[...tasks.values()].map((t) => t.slot)]) if (slot.mountId === mountId) slot.offRecord = true;
      eraseDelegateInstructions(dbFile(deps.dir), [...(recorded.get(mountId) ?? [])]);
    },

    // Called only when Bean itself is quitting (before-quit) — unlike cancelAll(), doesn't wait
    // for the child to confirm termination or emit any chat event (the window is closing right
    // along with it); instead leaves a durable outbox notice so the chat window can report the
    // interruption next launch (see main.ts's startup claimOutbox("chat")).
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
        const { full, display } = interruptedRunNotice(t.projectPath, t.instruction);
        void enqueueOutbox(outboxDir(deps.dir), { transport: "chat", body: full, displayBody: display }, deps.newId);
      }
      tasks.clear();
    },
  };
}
