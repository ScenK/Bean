import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { failedReason } from "./agent-rules.js";
import { dbFile, scratchDir } from "./config.js";
import { runDelegate, type DelegateSpawnFn } from "./delegate.js";
import { isValidSessionId, recordDelegateSession } from "./delegate-runs.js";
import { runShellCommand, STOPPED_BY_YOU } from "./command-step.js";
import type { CliName } from "./launcher.js";
import type { CliModelSelection } from "./models.js";
import { composePrompt } from "./prompt.js";
import type { RoutineHostDeps } from "./routine-host.js";
import {
  ROUTINE_STEP_TIMEOUT_MS, priorOutputsData,
  type CommandStepRequest, type DelegateStepRequest, type DelegateStepResult,
} from "./routine-runner.js";
import { recordRun, releaseRun, updateRunPid } from "./run-queue.js";
import { withBoardOut } from "./signal-writes.js";
import { withDeliverDir } from "./work-files.js";
import { withWorkOut } from "./work-out.js";
import { spawnEnv } from "./spawn-env.js";

export interface RoutineStepDeps {
  /** ~/.bean — scratch workspace, run records and the delegate_runs log. */
  dir: string;
  /** The step's CLI/model/effort: a pinned `cli` must throw (never swap harness); undefined = no CLI. */
  selectCli: (req: { cli?: CliName; model?: string; effort?: string }) => CliModelSelection | undefined;
  /** Delegate spawn (the desktop injects its login-shell PATH); absent = core's default. */
  spawnFn?: DelegateSpawnFn;
  /** PATH for command steps (see safety-packaged-app-path-detection). */
  path: string;
}

const stepRuns = new Set<string>();
/** Whether a run record is a step of a sprout running in this process: part of that sprout, not work of its own. */
export const isSproutStepRun = (runId: string): boolean => stepRuns.has(runId);

/** The delegate/command step adapters every routine host passes to `createRoutineHost`.
 *
 * Delegate: runDelegate's callback shape → a promise, prior outputs folded into the prompt,
 * scratch workspace when the step has no project, 15-minute routine step timeout (runDelegate's
 * own default is the interactive 30). Watch-fired todo runs (req.todoId set): a project-less step
 * gets its own scratch subdir (removed afterwards) so concurrent todos don't share a workspace or
 * pile up clones. Every step's child is recorded in run-queue.ts for crash cleanup — never a lock.
 * `hold.scratch` (gated routines): the scratch subdir outlives the step; the host removes it when the run
 * ends.
 *
 * Command: same cwd rules, no run record (a check is short-lived and reads the tree). */
export function makeRoutineSteps(deps: RoutineStepDeps): Pick<RoutineHostDeps, "delegateStep" | "commandStep"> {
  const { dir } = deps;
  const delegateStep: RoutineHostDeps["delegateStep"] = (req: DelegateStepRequest, hold) =>
    new Promise<DelegateStepResult>((resolve, reject) => {
      let choice: CliModelSelection | undefined;
      try {
        choice = deps.selectCli({ cli: req.cli, model: req.model, effort: req.effort });
      } catch (err) { reject(err); return; }
      if (!choice) { reject(new Error("No enabled delegate CLI found — enable one in Settings.")); return; }
      // Stopped before the spawn: nothing to start, nothing to record.
      if (req.signal?.aborted) { reject(new Error(STOPPED_BY_YOU)); return; }
      const cli = choice.cli;
      const model = choice.model;
      const effort = choice.effort;
      const prompt =
        (req.skill ? composePrompt(req.skill, req.instruction) : req.instruction) +
        (req.memories ? `\n\n${req.memories}` : "") +
        (req.priorOutputs ? `\n\n${priorOutputsData(req.priorOutputs)}` : "");
      const perTodo = req.todoId && !req.projectPath ? join(scratchDir(dir), req.todoId) : undefined;
      const projectPath = req.projectPath || perTodo || scratchDir(dir); // "" = Scratch, as validation allows
      const runId = randomUUID();
      recordRun(dir, runId, projectPath, process.pid);
      stepRuns.add(runId);
      if (perTodo) { mkdirSync(perTodo, { recursive: true }); hold?.scratch?.add(perTodo); }
      // The shared scratch workspace must exist for the spawn's cwd.
      if (!req.projectPath && !perTodo) mkdirSync(projectPath, { recursive: true });
      const cleanup = (): void => {
        req.signal?.removeEventListener("abort", onAbort);
        releaseRun(dir, runId);
        stepRuns.delete(runId);
        if (perTodo && !hold?.scratch) rmSync(perTodo, { recursive: true, force: true });
      };
      const handle = runDelegate(
        {
          cli,
          projectPath,
          prompt,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(req.skill?.browser ? { browser: true } : {}),
          ...(req.mode ? { mode: req.mode } : {}),
          // Only the same harness can resume; a rejected id starts fresh (runDelegate's notice).
          ...(req.resume?.cli === cli ? { resume: req.resume.sessionId } : {}),
        },
        {
          onOutput: () => {},
          onDone: (out, sessionId, images) => {
            cleanup();
            resolve({
              output: out, cli,
              ...(model ? { model } : {}),
              ...(images?.length ? { images } : {}),
              ...(sessionId && isValidSessionId(sessionId) ? { sessionId } : {}),
            });
          },
          // A failed run's images ride the rejection, so the runner still reports them; so does the
          // whole reply of one that answered `FAILED:` (any other error has its own message).
          onError: (err, final, images) => {
            cleanup();
            reject(Object.assign(err, images?.length ? { images } : {}, final !== undefined && failedReason(final) === err.message ? { reply: final } : {}));
          },
          onSessionStart: (pid, sessionId) => {
            if (pid) updateRunPid(dir, runId, pid); // a resume fallback is a new child
            recordDelegateSession(dbFile(dir), { surface: "routine", cli, sessionId, projectPath, instruction: req.instruction });
          },
        },
        deps.spawnFn,
        req.timeoutMinutes ? req.timeoutMinutes * 60_000 : ROUTINE_STEP_TIMEOUT_MS,
      );
      // Track the detached child, not this host: a crashed host's boot cleanup must kill the
      // delegate (run-queue.ts).
      if (handle.pid) updateRunPid(dir, runId, handle.pid);
      // cancel() settles only its own callback (never onDone/onError), so it must release + reject.
      function onAbort(): void { handle.cancel(() => { cleanup(); reject(new Error(STOPPED_BY_YOU)); }); }
      req.signal?.addEventListener("abort", onAbort, { once: true });
    });

  const commandStep: RoutineHostDeps["commandStep"] = async (req: CommandStepRequest, hold) => {
    const perTodo = req.todoId && !req.projectPath ? join(scratchDir(dir), req.todoId) : undefined;
    const cwd = req.projectPath || perTodo || scratchDir(dir);
    if (!req.projectPath) mkdirSync(cwd, { recursive: true });
    if (perTodo) hold?.scratch?.add(perTodo);
    // Absolute even under a relative TMPDIR: the command runs in another cwd.
    const priorFile = req.priorOutput !== undefined ? resolve(tmpdir(), `bean-prior-${randomUUID()}`) : undefined;
    try {
      if (priorFile) writeFileSync(priorFile, req.priorOutput!, { mode: 0o600, flag: "wx" });
      const { result, writes } = await withBoardOut(resolve(dir), (boardFile) => withWorkOut(resolve(dir), (workFile) => withDeliverDir(resolve(dir), hold?.staged, (deliverDir) => runShellCommand(req.command, {
        cwd,
        env: spawnEnv({ PATH: deps.path, ...req.env, ...(priorFile ? { BEAN_PRIOR_OUTPUT_FILE: priorFile } : {}), BEAN_BOARD_OUT: boardFile, BEAN_WORK_OUT: workFile, BEAN_DELIVER_DIR: deliverDir }),
        timeoutMs: req.timeoutMinutes ? req.timeoutMinutes * 60_000 : ROUTINE_STEP_TIMEOUT_MS,
        ...(req.signal ? { signal: req.signal } : {}),
      }))));
      return "unreadable" in writes || writes.length > 0 ? { ...result, writes } : result;
    } finally {
      if (priorFile) rmSync(priorFile, { force: true });
      if (perTodo && !hold?.scratch) rmSync(perTodo, { recursive: true, force: true });
    }
  };

  return { delegateStep, commandStep };
}
