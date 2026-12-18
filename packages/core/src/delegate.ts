import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { CliName } from "./launcher.js";
import { escalateKill, killPendingGroups, killTree, signalGroups, treeGroups } from "./kill-tree.js";
import { spawnEnv } from "./spawn-env.js";
import { BEAN_GIT_IDENTITY, failedReason, withCliRules } from "./agent-rules.js";
import { isCodexSessionId } from "./delegate-runs.js";
import { agentImages } from "./agent-images.js";

export interface DelegateRequest {
  cli: CliName;
  projectPath: string;
  prompt: string;
  model?: string; // literal --model value (clis.json); flag omitted when unset
  /** Optional reasoning effort (clis.json); flag omitted when unset. */
  effort?: string;
  /** This CLI's own session id to continue (thread sessions); runDelegate falls back to a
   * fresh run if the CLI rejects it. */
  resume?: string;
  /** Cardless continuations: never start fresh. A missing or unusable `resume`, a rejected id, or a
   * session id that differs from `resume` settles as an error (`resumeRefusal`) with no re-spawn. */
  strictResume?: boolean;
  /** From the resolved skill's `browser: true` frontmatter only — never from instruction text
   * or a renderer/model-supplied flag. claude gets `--chrome` (else `--no-chrome`); codex
   * and agy already have browser tools; opencode is refused before spawn. */
  browser?: boolean;
  /** "plan" = enforced read-only: the CLI can read the project but cannot write, run a shell,
   * reach the network, load MCP servers or open a browser (overrides `browser`). claude and codex
   * only (denial probes in #908); opencode and agy are refused before spawn. Never falls back to the
   * ordinary mode — the resume retry re-spawns with the same request. */
  mode?: "plan";
  /** Desktop chat only: ask for clickable `file:///` links (FILE_LINKS_INSTRUCTION). */
  fileLinks?: boolean;
  /** Non-owner chatops runs only (#1253): appends the advisory project-boundary rule for this path. */
  scopedProjectPath?: string;
}

// Moved to agent-rules.ts; re-exported for existing importers.
export { BEAN_GIT_IDENTITY, gitTrailerInstruction, FAILED_SENTINEL_INSTRUCTION, failedReason } from "./agent-rules.js";

export const OPENCODE_BROWSER_REFUSAL = "This skill needs the browser; opencode can't — pick a claude or codex model.";
/** Read-only (`mode: "plan"`) runs exist only on claude and codex; every other CLI is refused. */
export const planRefusal = (cli: CliName): string =>
  `Read-only runs need claude or codex; ${cli} can't be locked down — pick a claude or codex model.`;
const PLAN_CLIS: readonly CliName[] = ["claude", "codex"];
/** A strict resume that couldn't continue the session (see `DelegateRequest.strictResume`). */
export const resumeRefusal = (cli: CliName): string => `Couldn't resume the earlier ${cli} session — nothing ran.`;

/** agy's sign-in failure, replacing its stderr (which carries the OAuth URL). */
export const AGY_SIGNED_OUT = "Antigravity is signed out on the host — run `agy` once on that machine.";
const AGY_AUTH_ERROR = /authentication failed or timed out/i;

// claude plan mode: an allowlist of read-only tools (no Bash, Write/Edit, WebFetch/WebSearch,
// Task, Skill, …), no MCP server from any config or plugin, no browser, and no hooks — user,
// project and plugin hooks run shell commands outside the tool allowlist. Verified 2026-11 on
// claude 2.1.325: init reports tools [Glob, Grep, Read] and mcp_servers [], no hook fires.
const CLAUDE_PLAN_ARGS = [
  "--permission-mode", "plan",
  "--settings", '{"disableAllHooks":true}',
  "--tools", "Read,Glob,Grep",
  "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
  "--no-chrome",
];

// codex read-only: the sandbox blocks writes (.git included) and network; --ignore-user-config
// drops the user's mcp_servers/plugins/hooks (a `-c mcp_servers={}` override merges, it doesn't
// replace) and leaves the project untrusted, so its .codex/config.toml MCP servers don't load
// either; --ignore-rules drops saved execpolicy allow rules, which run a matching command
// outside the sandbox (a `curl` rule reached the network without it). Verified 2026-11 on codex-cli 0.169.0. `exec resume` rejects --sandbox: fresh runs only.
const CODEX_PLAN_ARGS = [
  "exec", "--json",
  "--sandbox", "read-only",
  "--skip-git-repo-check",
  "--ignore-user-config",
  "--ignore-rules",
  "-c", 'web_search="disabled"',
  "--disable", "plugins", "--disable", "apps",
  "--disable", "browser_use", "--disable", "computer_use", "--disable", "in_app_browser",
];

/** `codex exec [resume <id>]` argv, shared by delegate runs and codex live sessions (one spawn
 * per turn). `prompt` is passed as-is — callers append their own rules (withCliRules). */
export function codexExecArgs(req: { prompt: string; model?: string; effort?: string; resume?: string }): string[] {
  return [
    // `codex exec resume <id> <prompt>` accepts these flags too (not --sandbox; codex-cli 0.160).
    "exec",
    ...(req.resume ? ["resume"] : []),
    "--json",
    // Full bypass, matching the claude branch below: headless runs can't answer
    // approval prompts, and the workspace-write sandbox blocks network (git push).
    "--dangerously-bypass-approvals-and-sandbox",
    // codex exec refuses non-git dirs; Bean's scratch workspace isn't a repo.
    "--skip-git-repo-check",
    ...(req.model ? ["--model", req.model] : []),
    ...(req.effort ? ["-c", `model_reasoning_effort="${req.effort}"`] : []),
    // `--` terminates option parsing so a prompt starting with "-"/"--" (a markdown
    // bullet, "---" frontmatter, "--help") is read as text, not parsed as a codex flag.
    "--",
    ...(req.resume ? [req.resume] : []),
    req.prompt,
  ];
}

// Headless one-shot delegation, unlike launcher.ts's interactive TUI launches.
export function delegateCommand(req: DelegateRequest): { command: string; args: string[] } {
  const modelArgs = req.model ? ["--model", req.model] : [];
  const claudeEffortArgs = req.effort ? ["--effort", req.effort] : [];
  const codexEffortArgs = req.effort ? ["-c", `model_reasoning_effort="${req.effort}"`] : [];
  const prompt = withCliRules(req.prompt, "delegate", { fileLinks: req.fileLinks, scopedProjectPath: req.scopedProjectPath });
  const resume = req.resume;
  if (req.mode === "plan") {
    if (req.cli === "claude") {
      return {
        command: "claude",
        args: ["-p", prompt, "--output-format", "stream-json", "--verbose", ...CLAUDE_PLAN_ARGS, ...(resume ? ["--resume", resume] : []), ...modelArgs, ...claudeEffortArgs],
      };
    }
    if (req.cli === "codex") return { command: "codex", args: [...CODEX_PLAN_ARGS, ...modelArgs, ...codexEffortArgs, "--", prompt] };
    throw new Error(planRefusal(req.cli)); // runDelegate refuses before this; never fall back to the bypass argv
  }
  if (req.cli === "claude") {
    return {
      command: "claude",
      args: [
        "-p", prompt,
        "--output-format", "stream-json",
        "--verbose",
        // True bypass, same as live-session.ts: headless runs can't answer permission prompts,
        // and `--permission-mode auto`'s classifier doesn't run headless (verified 2026-07,
        // v2.1.214 — every would-ask action is denied), so an allowlist stalls night routines.
        "--dangerously-skip-permissions",
        // Explicit both ways: headless claude only loads Claude in Chrome with --chrome (2.1.287),
        // and --no-chrome guards against a future default turning it on for every delegate.
        req.browser ? "--chrome" : "--no-chrome",
        ...(resume ? ["--resume", resume] : []),
        ...modelArgs,
        ...claudeEffortArgs,
      ],
    };
  }
  switch (req.cli) {
    case "codex": return { command: "codex", args: codexExecArgs({ prompt, model: req.model, effort: req.effort, resume }) };
    case "opencode": return { command: "opencode", args: opencodeRunArgs({ prompt, model: req.model, effort: req.effort, resume }) };
    case "agy": return { command: "agy", args: agyPrintArgs({ prompt, model: req.model, effort: req.effort, resume }) };
  }
}

/** `agy -p=<prompt>` argv (agy 1.5.14). `-p=` as one token is the only form that keeps a
 * "-"-leading prompt (a bullet, "---" frontmatter) from being parsed as a flag. Full permission
 * bypass, as on claude/codex: headless runs can't answer prompts. `prompt` is passed as-is. */
export function agyPrintArgs(req: { prompt: string; model?: string; effort?: string; resume?: string }): string[] {
  return [
    `-p=${req.prompt}`,
    "--output-format", "stream-json",
    "--dangerously-skip-permissions",
    ...(req.model ? ["--model", req.model] : []),
    ...(req.effort ? ["--effort", req.effort] : []),
    ...(req.resume ? ["--conversation", req.resume] : []),
  ];
}

/** `opencode run [--session <id>]` argv, shared by delegate runs and opencode live sessions (one
 * spawn per turn). `prompt` is passed as-is — callers append their own rules (withCliRules). */
export function opencodeRunArgs(req: { prompt: string; model?: string; effort?: string; resume?: string }): string[] {
  // --format json: the only opencode output that carries the session id (sessionID on every event).
  // `--` as in codexExecArgs: opencode's yargs otherwise parses a "-"-leading prompt as flags
  // and prints help instead of running (verified opencode 1.18.32).
  return [
    "run", "--auto", "--format", "json",
    ...(req.resume ? ["--session", req.resume] : []),
    ...(req.model ? ["--model", req.model] : []),
    ...(req.effort ? ["--variant", req.effort] : []),
    "--", req.prompt,
  ];
}

export function claudeTailLine(event: unknown): string | undefined {
  const e = event as { type?: unknown; message?: { content?: unknown } } | null;
  if (e?.type !== "assistant" || !Array.isArray(e.message?.content)) return undefined;

  const parts: string[] = [];
  for (const block of e.message.content as { type?: unknown; text?: unknown; name?: unknown }[]) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) parts.push(block.text.trim());
    else if (block?.type === "tool_use" && typeof block.name === "string") parts.push(`▸ ${block.name}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** An assistant event's prose (text blocks only) — the fallback answer when claude emits no `result`. */
export function claudeText(event: unknown): string | undefined {
  const e = event as { type?: unknown; message?: { content?: unknown } } | null;
  if (e?.type !== "assistant" || !Array.isArray(e.message?.content)) return undefined;
  const text = (e.message.content as { type?: unknown; text?: unknown }[])
    .filter((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim())
    .map((b) => (b.text as string).trim())
    .join("\n\n");
  return text || undefined;
}

/** Shown when a run exits 0 with no answer at all — never the raw stream JSON (tool calls/output). */
export const NO_RESULT_NOTICE = "(The run finished without a result.)";

export function claudeResult(event: unknown): string | undefined {
  const e = event as { type?: unknown; result?: unknown } | null;
  return e?.type === "result" && typeof e.result === "string" ? e.result : undefined;
}

/** A claude `result` event, whether it reports an error (`is_error`, or an `error_*` subtype). */
function classifyClaudeResult(event: unknown): { text?: string; isError: boolean } | undefined {
  const e = event as { type?: unknown; is_error?: unknown; subtype?: unknown } | null;
  if (e?.type !== "result") return undefined;
  const text = claudeResult(event);
  return { ...(text !== undefined ? { text } : {}), isError: e.is_error === true || (typeof e.subtype === "string" && e.subtype.startsWith("error")) };
}

/** A top-level (not sub-agent) assistant message that ended its turn with prose and no tool call:
 * claude's last word, though no `result` has come yet. */
function isFinalTurn(event: unknown): boolean {
  const e = event as { type?: unknown; parent_tool_use_id?: unknown; message?: { stop_reason?: unknown; content?: unknown } } | null;
  if (e?.type !== "assistant" || e.parent_tool_use_id != null || e.message?.stop_reason !== "end_turn") return false;
  return !hasToolUse(event) && claudeText(event) !== undefined;
}

function hasToolUse(event: unknown): boolean {
  const e = event as { type?: unknown; message?: { content?: unknown } } | null;
  return e?.type === "assistant" && Array.isArray(e.message?.content) && (e.message.content as { type?: unknown }[]).some((b) => b?.type === "tool_use");
}

/** Claude Code answered but its process never exited (an MCP child held it open), so Bean stopped it. */
export const COMPLETION_UNCONFIRMED = "Claude Code wrote a final reply but never exited — check its reply before running again.";
export class DelegateUnconfirmedError extends Error {
  constructor(message: string = COMPLETION_UNCONFIRMED) {
    super(message);
    this.name = "DelegateUnconfirmedError";
  }
}

/** Claude's exit grace (ms): after a `result` (`resultMs`), after a final end_turn message with no
 * `result` (`endTurnMs`), and after the process exited while a grandchild holds its pipes (`exitDrainMs`). */
export interface DelegateGrace { resultMs?: number; endTurnMs?: number; exitDrainMs?: number }
const CLAUDE_FINISHED = "✓ Finished — closing Claude Code…";

export function codexTailLine(event: unknown): string | undefined {
  const e = event as { type?: unknown; item?: { type?: unknown; text?: unknown; command?: unknown } } | null;
  if (e?.type !== "item.completed" || !e.item) return undefined;
  const item = e.item;
  if (item.type === "agent_message") return typeof item.text === "string" && item.text.trim() ? item.text.trim() : undefined;
  // `error` items are codex's non-fatal warnings (e.g. deprecated config keys); real failures
  // arrive as `turn.failed` / `error` events.
  if (item.type === "reasoning" || item.type === "error") return undefined;
  if (item.type === "command_execution" && typeof item.command === "string") return `▸ ${item.command}`;
  return typeof item.type === "string" ? `▸ ${item.type}` : undefined;
}

// Unlike claude's separate `result` event, codex's final answer is just the last
// agent_message — runDelegate keeps overwriting `result` so the last one wins.
export function codexResult(event: unknown): string | undefined {
  const e = event as { type?: unknown; item?: { type?: unknown; text?: unknown } } | null;
  if (e?.type !== "item.completed" || e.item?.type !== "agent_message") return undefined;
  return typeof e.item.text === "string" ? e.item.text : undefined;
}

export function opencodeTailLine(event: unknown): string | undefined {
  const e = event as { type?: unknown; part?: { text?: unknown; tool?: unknown } } | null;
  if (e?.type === "text") return typeof e.part?.text === "string" && e.part.text.trim() ? e.part.text.trim() : undefined;
  if (e?.type === "tool_use" && typeof e.part?.tool === "string") return `▸ ${e.part.tool}`;
  return undefined;
}

// Same shape as codex: the final answer is the last text part, so the last one wins.
export function opencodeResult(event: unknown): string | undefined {
  const e = event as { type?: unknown; part?: { text?: unknown } } | null;
  return e?.type === "text" && typeof e.part?.text === "string" ? e.part.text : undefined;
}

type AgyStep = { step_index?: unknown; state?: unknown; step_type?: unknown; tool_name?: unknown; text_delta?: unknown };
type AgyEvent = { event?: unknown; conversation_id?: unknown; step_update?: AgyStep; result?: { status?: unknown; response?: unknown; error?: unknown } } | null;

/** agy's raw `result.response`, whatever the status — an ERROR run's reply can still link the
 * images it made (agentImages); never shown as the answer. */
export function agyResponse(event: unknown): string | undefined {
  const e = event as AgyEvent;
  return e?.event === "result" && typeof e.result?.response === "string" ? e.result.response : undefined;
}

/** agy's final answer: `result.response` of a non-ERROR result event. */
export function agyResult(event: unknown): string | undefined {
  const e = event as AgyEvent;
  return e?.result?.status === "ERROR" ? undefined : agyResponse(event);
}

/** agy's failure reason: a result event with `status: "ERROR"` (a non-string error reads as unknown). */
export function agyError(event: unknown): string | undefined {
  const e = event as AgyEvent;
  if (e?.event !== "result" || e.result?.status !== "ERROR") return undefined;
  return typeof e.result.error === "string" && e.result.error.trim() ? e.result.error.trim() : "unknown error";
}

/** One agy run's step stream, stateful: `▸ <tool_name>` once per tool step (never its command
 * line), and an agent_response's prose once, on DONE — its `text_delta`s are buffered by step. */
export function agyStream(): (event: unknown) => { tail?: string; text?: string } {
  const toolSteps = new Set<unknown>();
  const prose = new Map<unknown, string>();
  return (event) => {
    const e = event as AgyEvent;
    const s = e?.event === "step_update" ? e.step_update : undefined;
    if (!s) return {};
    if (s.step_type === "tool") {
      if (toolSteps.has(s.step_index) || typeof s.tool_name !== "string") return {};
      toolSteps.add(s.step_index);
      return { tail: `▸ ${s.tool_name}` };
    }
    if (s.step_type !== "agent_response") return {};
    const text = (prose.get(s.step_index) ?? "") + (typeof s.text_delta === "string" ? s.text_delta : "");
    if (s.state !== "DONE") {
      prose.set(s.step_index, text);
      return {};
    }
    prose.delete(s.step_index);
    const t = text.trim();
    return t ? { tail: t, text: t } : {};
  };
}

/** The CLI's own session id, taken only from the event that proves the session actually
 * started (a rejected claude --resume still echoes the id on its error `result`). */
export function sessionIdOf(cli: CliName, event: unknown): string | undefined {
  const e = event as { type?: unknown; subtype?: unknown; session_id?: unknown; thread_id?: unknown; sessionID?: unknown; event?: unknown; conversation_id?: unknown } | null;
  const id =
    cli === "claude" ? (e?.type === "system" && e.subtype === "init" ? e.session_id : undefined)
    : cli === "codex" ? (e?.type === "thread.started" ? e.thread_id : undefined)
    : cli === "agy" ? (e?.event === "init" ? e.conversation_id : undefined)
    : e?.sessionID;
  return typeof id === "string" && id ? id : undefined;
}

export interface DelegateCallbacks {
  onOutput: (line: string) => void;
  /** One completed agent message's prose (trimmed, never blank, no tool lines) — for surfaces
   * that show the agent's words only (Discord). Fires alongside onOutput's tail lines. */
  onText?: (text: string) => void;
  /** sessionId: the CLI's own session id when it reported one — pass it back as `resume`.
   * `images`: absolute paths of images the agent generated (codex/agy; agent-images.ts), only when
   * there are some. */
  onDone: (result: string, sessionId?: string, images?: string[]) => void;
  /** `final`: the agent's final message as runDelegate read it (the text a `FAILED:` is judged
   * from, else its latest prose) — the outcome's own report (#1131). Absent when it said nothing.
   * `images`: as onDone's, for a `FAILED:` reply or a non-zero exit only. */
  onError: (err: Error, final?: string, images?: string[]) => void;
  /** The CLI reported its session started, from the child with this pid. After this point a
   * rejected-resume retry can no longer happen, so the child's pid is safe to track. Fires at
   * most once per run, so callers can keep `sessionId` for every terminal outcome (done, error,
   * cancelled, timeout) — not just onDone. */
  onSessionStart?: (pid: number | undefined, sessionId: string) => void;
}

export interface DelegateHandle {
  /** `onCancelled` gets the agent's final message so far, like onError's `final`. */
  cancel: (onCancelled?: (final?: string) => void) => void;
  // The first spawned child's pid, once known (undefined only if spawnFn's process object never got
  // one — practically always defined). Lets a caller track *this specific process*, not just
  // "whoever was calling runDelegate", for cross-restart liveness checks (see run-queue.ts's
  // updateRunPid / .memory/project-durable-run-queue.md).
  pid: number | undefined;
}

export type DelegateSpawnFn = (command: string, args: string[], cwd: string) => ChildProcess;

// `PWD: cwd` because opencode takes its working dir from an inherited `PWD` over the spawn cwd, so a
// shell-started Bean (`pnpm dev`, a bot from a terminal) ran every opencode delegate in that shell's dir.
export const defaultDelegateSpawn: DelegateSpawnFn = (command, args, cwd) =>
  spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true, env: spawnEnv({ ...BEAN_GIT_IDENTITY, PWD: cwd }) });

export const DELEGATE_TIMEOUT_MS = 30 * 60_000;

// Every unsettled delegate's immediate group-kill. Children are spawned `detached` (own process
// group), so they don't die with the host — and cancel()'s SIGTERM→5s→SIGKILL escalation never
// reaches its SIGKILL when the host exits right after. killAllDelegates() is the quit-time backstop.
const liveKills = new Set<() => void>();

// Codex runs each tool command in its OWN process group, so a group SIGTERM/SIGKILL reaches codex
// but orphans the command (a build, a `git push` …) in the project folder. Only SIGINT makes codex
// reap its tool children (it exits ~1s later, thread still resumable) — so codex gets SIGINT
// where every other CLI gets SIGTERM, with the same SIGKILL escalation behind it.
const softSignal = (cli: CliName): NodeJS.Signals => (cli === "codex" ? "SIGINT" : "SIGTERM");

/** Stop every running delegate's process group, synchronously. For app quit only: no
 * callbacks fire (the host is exiting). Covers every caller of runDelegate — chat tasks,
 * routine steps, the routine builder. SIGKILL (opencode: its whole process tree, see
 * kill-tree.ts), except codex: SIGINT now (so it reaps its tool process groups) plus a detached
 * watchdog that SIGKILLs its saved groups 3s later if codex hangs — the host is gone by then, so
 * an in-process timer would never fire. Also SIGKILLs groups still waiting on a stop's
 * escalation (their parent may already have closed and left liveKills). */
export function killAllDelegates(): void {
  for (const k of [...liveKills]) k();
  liveKills.clear();
  killPendingGroups();
}

export function runDelegate(
  req: DelegateRequest,
  callbacks: DelegateCallbacks,
  spawnFn: DelegateSpawnFn = defaultDelegateSpawn,
  timeoutMs: number = DELEGATE_TIMEOUT_MS,
  grace: DelegateGrace = {},
): DelegateHandle {
  const { resultMs = 5_000, endTurnMs = 30_000, exitDrainMs = 2_000 } = grace;
  // Refused before anything is spawned or scheduled: no timer, no liveKills entry. Settles
  // synchronously, same as a spawn failure — every caller already handles that.
  if (req.browser && req.cli === "opencode") {
    callbacks.onError(new Error(OPENCODE_BROWSER_REFUSAL));
    return { pid: undefined, cancel: () => {} };
  }
  if (req.mode === "plan" && !PLAN_CLIS.includes(req.cli)) {
    callbacks.onError(new Error(planRefusal(req.cli)));
    return { pid: undefined, cancel: () => {} };
  }
  // codex plan runs are fresh only (argv drops it), so there's no rejected resume to retry.
  let resume = req.mode === "plan" && req.cli === "codex" ? undefined : req.resume;
  const freshNotice = `(Couldn't resume the earlier ${req.cli} session, so this run started fresh.)\n\n`;
  let notice = "";
  // agy takes a conversation id only as a UUID; anything else can't be one it has.
  if (req.cli === "agy" && resume && !isCodexSessionId(resume)) {
    resume = undefined;
    notice = freshNotice;
  }
  const strict = req.strictResume === true;
  if (strict && !resume) {
    callbacks.onError(new Error(resumeRefusal(req.cli)));
    return { pid: undefined, cancel: () => {} };
  }
  let refused = false; // strict: the CLI started another session than `resume`; stopping it
  let command = "";
  let child!: ChildProcess;

  let settled = false;
  let cancelling = false;
  let timedOut = false;
  let onCancelled: ((final?: string) => void) | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let result: string | undefined;
  let lastText: string | undefined; // claude's latest assistant prose, used only when no `result` arrives
  let sessionId: string | undefined;
  let rawLines: string[] = []; // non-JSON stdout only — stream JSON never becomes the result
  let stdoutBuf = "";
  let stderrBuf = "";
  let agyFailure: string | undefined; // agy's `status: "ERROR"` result reason
  let agyReply: string | undefined; // agy's raw response even on ERROR — only for image discovery
  let sinceMs = 0; // this spawn attempt's start (wall clock), for agentImages' mtime filter
  let agyStep = agyStream();
  // This spawn attempt's exit grace (claude only) and post-exit drain; cleared on every settle,
  // retry, cancel and quit sweep.
  let resultTimer: ReturnType<typeof setTimeout> | undefined;
  let endTurnTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let exited = false; // this attempt's process exited: no grace may arm, the drain settles it
  let claudeError = false; // this attempt's claude `result` reported an error (exit 0 or not)
  const clearGrace = (): void => {
    clearTimeout(resultTimer);
    clearTimeout(endTurnTimer);
    resultTimer = endTurnTimer = undefined;
  };
  const clearAttemptTimers = (): void => {
    clearGrace();
    clearTimeout(drainTimer);
    drainTimer = undefined;
  };

  // The agent's final message so far: its final answer, else its latest prose, else raw stdout.
  const finalMessage = (): string | undefined => result ?? lastText ?? (rawLines.length > 0 ? rawLines.join("\n") : undefined);

  // Collected before settling; [] for claude/opencode. Spread as a trailing arg only when non-empty,
  // so those CLIs' callbacks are called exactly as before.
  const imagesArg = (): [string[]] | [] => {
    // agy: only its result response — earlier prose may link an older image.
    const images = agentImages({ cli: req.cli, sessionId, reply: req.cli === "agy" ? agyReply : finalMessage(), sinceMs });
    return images.length > 0 ? [images] : [];
  };

  const settle = (fn: () => void): void => {
    if (settled) return;
    settled = true;
    liveKills.delete(killNow);
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    clearAttemptTimers();
    fn();
  };

  const kill = (signal: NodeJS.Signals): void => {
    try {
      if (typeof child.pid === "number") process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      child.kill(signal);
    }
  };

  // Cancel, timeout and claude's exit grace. A pid-less child keeps the plain group kill. Every
  // other CLI snapshots its tree first (kill-tree.ts): claude/opencode/agy get SIGTERM on every group
  // (claude's MCP servers run in their own), codex keeps SIGINT on its own (it reaps its tools on
  // that). The SIGKILL backstop to the saved groups outlives the parent's close — the CLI exits at
  // once while a child may ignore SIGTERM.
  const stop = (): void => {
    const pid = child.pid;
    if (typeof pid !== "number") {
      kill(softSignal(req.cli));
      killTimer = setTimeout(() => kill("SIGKILL"), 5_000);
      return;
    }
    const groups = treeGroups(pid);
    if (req.cli === "codex") kill("SIGINT");
    else signalGroups(groups, "SIGTERM");
    escalateKill(groups);
  };

  // Guarded: a synchronous spawnFn throw leaves no child, and one throwing entry would abort the sweep.
  // Quit only: the run ends here with no callback, so a late exit/close can't retry or report.
  const killNow = (): void => {
    if (!child) return;
    settled = true;
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    clearAttemptTimers();
    const pid = child.pid;
    if (typeof pid !== "number") return kill("SIGKILL");
    if (req.cli !== "codex") {
      killTree(pid, "SIGKILL");
      return;
    }
    const groups = treeGroups(pid);
    kill("SIGINT");
    try {
      const w = spawnFn("/bin/sh", ["-c", `sleep 3; kill -KILL -- ${groups.map((g) => `-${g}`).join(" ")} 2>/dev/null`], "/");
      w.on("error", () => {});
      w.unref();
    } catch {
      kill("SIGKILL"); // no watchdog: an orphaned tool command beats an unkillable codex
    }
  };
  liveKills.add(killNow);

  const timer = setTimeout(() => {
    timedOut = true;
    clearGrace();
    stop();
  }, timeoutMs);

  const handleLine = (line: string): void => {
    if (!line.trim() || settled || cancelling || refused) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      rawLines.push(line);
      callbacks.onOutput(line);
      return;
    }
    if (!sessionId) {
      sessionId = sessionIdOf(req.cli, event);
      // agy (exit 0, new id in `init`) and any CLI that ignores the id: stop before it does work.
      if (strict && sessionId && sessionId !== resume) {
        refused = true;
        clearTimeout(timer);
        stop();
        return;
      }
      if (sessionId) callbacks.onSessionStart?.(child.pid, sessionId);
      // agy starts a fresh conversation (exit 0, its new id in `init`) on an id it doesn't have.
      if (sessionId && req.cli === "agy" && resume && sessionId !== resume) {
        notice = freshNotice;
        callbacks.onOutput(notice.trim());
      }
    }
    if (req.cli === "claude") {
      const r = classifyClaudeResult(event);
      // Claude Code may answer and then never exit (an MCP child holds it open): a `result` gets
      // `resultMs` to exit, a final end_turn message with no `result` gets `endTurnMs` (any later
      // event restarts it), then the tree is stopped and the run settles (exit grace, #1505).
      if (endTurnTimer) armEndTurn();
      if (r !== undefined) {
        if (r.text !== undefined) result = r.text;
        claudeError = r.isError;
        clearGrace();
        if (exited) return; // read during the post-exit drain: the drain settles it
        if (!r.isError) callbacks.onOutput(CLAUDE_FINISHED);
        const c = child;
        resultTimer = setTimeout(() => {
          if (child !== c || settled) return;
          stop();
          finish(r.isError ? 1 : 0, r.isError ? "reported an error and never exited" : undefined);
        }, resultMs);
        return;
      }
      if (hasToolUse(event)) clearGrace();
      else if (isFinalTurn(event) && !resultTimer && !exited) armEndTurn();
      const text = claudeText(event);
      if (text) callbacks.onText?.(text);
      lastText = text ?? lastText;
      const tail = claudeTailLine(event);
      if (tail) callbacks.onOutput(tail);
      return;
    }
    if (req.cli === "agy") {
      const failure = agyError(event);
      if (failure !== undefined) agyFailure = failure;
      const r = agyResult(event);
      if (r !== undefined) result = r;
      agyReply = agyResponse(event) ?? agyReply;
      const { tail, text } = agyStep(event);
      if (text) callbacks.onText?.(text);
      lastText = text ?? lastText;
      if (tail) callbacks.onOutput(tail);
      return;
    }
    // codex/opencode: a message is both the running tail AND the (latest) result.
    const r = req.cli === "codex" ? codexResult(event) : opencodeResult(event);
    if (r !== undefined) {
      result = r;
      if (r.trim()) callbacks.onText?.(r.trim());
    }
    const tail = req.cli === "codex" ? codexTailLine(event) : opencodeTailLine(event);
    if (tail) callbacks.onOutput(tail);
  };

  function armEndTurn(): void {
    clearTimeout(endTurnTimer);
    const c = child;
    endTurnTimer = setTimeout(() => {
      if (child !== c || settled) return;
      stop();
      const images = imagesArg();
      settle(() => callbacks.onError(new DelegateUnconfirmedError(), finalMessage(), ...images));
    }, endTurnMs);
  }

  // The run's end once its child is gone (close, the post-exit drain) or given up on (exit grace).
  // Precedence: timeout > cancel > refused > the exit itself. `how` overrides "exited with code N".
  const finish = (code: number | null, how?: string): void => {
    if (settled) return;
    if (timedOut) {
      settle(() => callbacks.onError(new Error(`delegate timed out after ${Math.round(timeoutMs / 60_000)} minutes`), finalMessage()));
      return;
    }
    if (cancelling) {
      settle(() => onCancelled?.(finalMessage()));
      return;
    }
    if (stdoutBuf.trim()) {
      const line = stdoutBuf;
      stdoutBuf = "";
      handleLine(line);
    }
    if (refused || (strict && sessionId !== resume)) {
      settle(() => callbacks.onError(new Error(resumeRefusal(req.cli))));
      return;
    }
    // Signed out: agy waits for an OAuth login, then fails. Its stderr carries the login URL, so
    // agy errors never append the stderr tail — and a resume retry would only wait again.
    if (req.cli === "agy" && AGY_AUTH_ERROR.test(`${agyFailure ?? ""}\n${stderrBuf}`)) {
      settle(() => callbacks.onError(new Error(AGY_SIGNED_OUT)));
      return;
    }
    if (code === 0 && agyFailure === undefined && !claudeError) {
      const out = finalMessage() ?? NO_RESULT_NOTICE;
      // Checked before the resume notice is prepended; never retried (a post may have gone out).
      const failed = failedReason(out);
      const images = imagesArg();
      if (failed !== undefined) settle(() => callbacks.onError(new Error(failed), out, ...images));
      else settle(() => callbacks.onDone(notice + out, sessionId, ...images));
      return;
    }
    // Died before the session started: the CLI rejected the resume id (store cleared, other
    // cwd, …). Never fail the run for that — start fresh once and say so in the result.
    if (resume && !sessionId) {
      notice = freshNotice;
      resume = undefined;
      spawnAttempt();
      callbacks.onOutput(notice.trim());
      return;
    }
    // claude prints an API refusal (credits, rate limit) as its final message, not on stderr.
    const tail = req.cli === "agy" ? agyFailure ?? "" : stderrBuf.trim().split("\n").slice(-5).join("\n") || (finalMessage() ?? "").trim().slice(-500);
    const images = imagesArg();
    const what = how ?? (code === 0 && claudeError ? "reported an error" : `exited with code ${code}`);
    settle(() => callbacks.onError(new Error(`${command} ${what}${tail ? ` - ${tail}` : ""}`), finalMessage(), ...images));
  };

  const spawnAttempt = (): void => {
    clearAttemptTimers();
    exited = false;
    claudeError = false;
    const cmd = delegateCommand({ ...req, resume });
    command = cmd.command;
    result = undefined;
    lastText = undefined;
    agyFailure = undefined;
    agyReply = undefined;
    sinceMs = Date.now();
    agyStep = agyStream();
    sessionId = undefined;
    rawLines = [];
    stdoutBuf = "";
    stderrBuf = "";
    const c = spawnFn(cmd.command, cmd.args, req.projectPath);
    child = c;

    let exitCode: number | null = null;
    const utf8 = new StringDecoder("utf8"); // a chunk may end mid-character
    // The process exited but a grandchild (an MCP server) still holds its stdout: read what's
    // buffered for `exitDrainMs` (restarted by more output), then settle without waiting for close.
    const armDrain = (): void => {
      clearTimeout(drainTimer);
      drainTimer = setTimeout(() => {
        if (child !== c || settled) return;
        stop();
        finish(exitCode);
      }, exitDrainMs);
    };

    c.stdout?.on("data", (chunk: Buffer) => {
      if (child !== c) return;
      // Bounded once a stop began: a chatty grandchild can't hold a cancel or timeout open.
      if (drainTimer && !cancelling && !timedOut) armDrain();
      stdoutBuf += utf8.write(chunk);
      for (let i = stdoutBuf.indexOf("\n"); i !== -1; i = stdoutBuf.indexOf("\n")) {
        handleLine(stdoutBuf.slice(0, i));
        stdoutBuf = stdoutBuf.slice(i + 1);
      }
    });

    c.stderr?.on("data", (chunk: Buffer) => {
      if (child !== c) return;
      stderrBuf = (stderrBuf + chunk.toString("utf8")).slice(-4000);
    });

    c.on("error", (err: Error) => {
      if (child === c) settle(() => callbacks.onError(err));
    });
    c.on("exit", (code: number | null) => {
      if (settled || child !== c) return;
      exitCode = code;
      exited = true;
      clearGrace(); // the real exit code decides now, not a grace that assumed one
      armDrain();
    });
    c.on("close", (code: number | null) => {
      if (settled || child !== c) return;
      finish(code);
    });
  };

  spawnAttempt();

  return {
    pid: child.pid,
    cancel: (done) => {
      if (settled || cancelling) return;
      cancelling = true;
      onCancelled = done;
      clearTimeout(timer);
      clearGrace(); // the post-exit drain stays: after an exit it is what settles the cancel
      if (!refused) stop(); // a refused run is already stopping; it settles as cancelled now
    },
  };
}
