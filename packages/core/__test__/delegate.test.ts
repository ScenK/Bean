import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  delegateCommand,
  claudeTailLine,
  claudeText,
  claudeResult,
  NO_RESULT_NOTICE,
  codexTailLine,
  codexResult,
  opencodeTailLine,
  opencodeResult,
  sessionIdOf,
  runDelegate,
  defaultDelegateSpawn,
  killAllDelegates,
  DELEGATE_TIMEOUT_MS,
  gitTrailerInstruction,
  FAILED_SENTINEL_INSTRUCTION,
  OPENCODE_BROWSER_REFUSAL,
  planRefusal,
  resumeRefusal,
  failedReason,
  agyStream,
  agyResult,
  agyError,
  AGY_SIGNED_OUT,
  type DelegateCallbacks,
  DelegateUnconfirmedError,
  COMPLETION_UNCONFIRMED,
} from "../src/delegate.js";
import { AGENT_RULES, REPO_PRECEDENCE } from "../src/agent-rules.js";

// killTree's `ps` snapshot (kill-tree.ts): no descendants unless a test sets one.
const ps = vi.hoisted(() => ({ out: "" }));
vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), execFileSync: () => ps.out }));

// Every delegate prompt carries Bean's rules, the repo-precedence line and both contract suffixes.
const GIT_TRAILER_INSTRUCTION = `\n\n${AGENT_RULES}\n\n${REPO_PRECEDENCE}` + gitTrailerInstruction() + FAILED_SENTINEL_INSTRUCTION;

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  pid: number | undefined = undefined;
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

const asChild = (c: FakeChild): ChildProcess => c as unknown as ChildProcess;

function collect(): { cbs: DelegateCallbacks; outputs: string[]; dones: string[]; errors: string[] } {
  const outputs: string[] = [];
  const dones: string[] = [];
  const errors: string[] = [];
  return {
    outputs, dones, errors,
    cbs: {
      onOutput: (l) => outputs.push(l),
      onDone: (r) => dones.push(r),
      onError: (e) => errors.push(e.message),
    },
  };
}

describe("delegateCommand", () => {
  it("adds the file:// link rule only for fileLinks requests, on every CLI", () => {
    for (const cli of ["claude", "codex", "opencode", "agy"] as const) {
      const on = delegateCommand({ cli, projectPath: "/p", prompt: "fix", fileLinks: true }).args.join("\n");
      expect(on).toContain("file:///abs/path");
      expect(delegateCommand({ cli, projectPath: "/p", prompt: "fix" }).args.join("\n")).not.toContain("file:///");
    }
  });

  it("maps claude to headless -p with stream-json and permission bypass", () => {
    const { command, args } = delegateCommand({ cli: "claude", projectPath: "/p", prompt: "fix the bug" });
    expect(command).toBe("claude");
    expect(args).toEqual([
      "-p", "fix the bug" + GIT_TRAILER_INSTRUCTION,
      "--output-format", "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
      "--no-chrome",
    ]);
  });

  it("maps opencode to headless run with auto approval", () => {
    const { command, args } = delegateCommand({ cli: "opencode", projectPath: "/p", prompt: "fix the bug" });
    expect(command).toBe("opencode");
    expect(args).toEqual(["run", "--auto", "--format", "json", "--", "fix the bug" + GIT_TRAILER_INSTRUCTION]);
  });

  it("passes the prompt after -- so a dash-leading task is not parsed as a flag", () => {
    const { args } = delegateCommand({ cli: "opencode", projectPath: "/p", prompt: "- fix the bug" });
    expect(args.slice(-2)).toEqual(["--", "- fix the bug" + GIT_TRAILER_INSTRUCTION]);
  });

  it("appends --model with the verbatim model string", () => {
    const { args } = delegateCommand({ cli: "opencode", projectPath: "/p", prompt: "fix", model: "github-copilot/claude-sonnet-5" });
    expect(args).toEqual(["run", "--auto", "--format", "json", "--model", "github-copilot/claude-sonnet-5", "--", "fix" + GIT_TRAILER_INSTRUCTION]);
  });

  it("omits --model when no model was picked", () => {
    const { args } = delegateCommand({ cli: "claude", projectPath: "/p", prompt: "fix" });
    expect(args).not.toContain("--model");
  });
});

describe("delegateCommand resume", () => {
  it("claude continues the session with --resume", () => {
    const { args } = delegateCommand({ cli: "claude", projectPath: "/p", prompt: "more", resume: "c-1" });
    expect(args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 2)).toEqual(["--resume", "c-1"]);
  });

  it("codex uses the exec resume subcommand with the id before the prompt", () => {
    const { args } = delegateCommand({ cli: "codex", projectPath: "/p", prompt: "more", resume: "t-1" });
    expect(args.slice(0, 3)).toEqual(["exec", "resume", "--json"]);
    expect(args.slice(-3)).toEqual(["--", "t-1", "more" + GIT_TRAILER_INSTRUCTION]);
  });

  it("opencode continues the session with --session", () => {
    const { args } = delegateCommand({ cli: "opencode", projectPath: "/p", prompt: "more", resume: "ses_1" });
    expect(args).toEqual(["run", "--auto", "--format", "json", "--session", "ses_1", "--", "more" + GIT_TRAILER_INSTRUCTION]);
  });

  it("adds no resume args without an id", () => {
    for (const cli of ["claude", "codex", "opencode"] as const) {
      const { args } = delegateCommand({ cli, projectPath: "/p", prompt: "x" });
      expect(args).not.toContain("--resume");
      expect(args).not.toContain("resume");
      expect(args).not.toContain("--session");
    }
  });
});

describe("sessionIdOf", () => {
  it("claude: only from the system/init event, not an error result echoing the id", () => {
    expect(sessionIdOf("claude", { type: "system", subtype: "init", session_id: "c-1" })).toBe("c-1");
    expect(sessionIdOf("claude", { type: "result", is_error: true, session_id: "c-1" })).toBeUndefined();
  });

  it("codex: from thread.started", () => {
    expect(sessionIdOf("codex", { type: "thread.started", thread_id: "t-1" })).toBe("t-1");
    expect(sessionIdOf("codex", { type: "turn.started" })).toBeUndefined();
  });

  it("opencode: from any event's sessionID", () => {
    expect(sessionIdOf("opencode", { type: "step_start", sessionID: "ses_1" })).toBe("ses_1");
    expect(sessionIdOf("opencode", { type: "step_start" })).toBeUndefined();
  });
});

describe("opencode --format json events", () => {
  it("tails text and tool_use parts; the text is the result", () => {
    const text = { type: "text", sessionID: "s", part: { type: "text", text: "done" } };
    const tool = { type: "tool_use", sessionID: "s", part: { type: "tool", tool: "bash" } };
    expect(opencodeTailLine(text)).toBe("done");
    expect(opencodeTailLine(tool)).toBe("▸ bash");
    expect(opencodeTailLine({ type: "step_finish", part: {} })).toBeUndefined();
    expect(opencodeResult(text)).toBe("done");
    expect(opencodeResult(tool)).toBeUndefined();
  });
});

describe("delegateCommand codex", () => {
  it("maps codex to exec with json, sandbox bypass, and git-repo-check skip", () => {
    expect(delegateCommand({ cli: "codex", projectPath: "/p", prompt: "fix it" })).toEqual({
      command: "codex",
      args: ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "--", "fix it" + GIT_TRAILER_INSTRUCTION],
    });
  });

  it("passes the prompt after -- so a dash-leading task is not parsed as a flag", () => {
    const { args } = delegateCommand({ cli: "codex", projectPath: "/p", prompt: "--help me" });
    expect(args[args.length - 2]).toBe("--");
    expect(args[args.length - 1]).toBe("--help me" + GIT_TRAILER_INSTRUCTION);
  });

  it("appends --model with the verbatim model string", () => {
    const { args } = delegateCommand({ cli: "codex", projectPath: "/p", prompt: "go", model: "gpt-5.6-sol" });
    expect(args).toContain("--model");
    expect(args).toContain("gpt-5.6-sol");
  });

  it("maps effort onto each CLI's native flag (claude --effort, codex -c, opencode --variant, agy --effort)", () => {
    expect(delegateCommand({ cli: "claude", projectPath: "/p", prompt: "go", model: "haiku", effort: "high" }).args)
      .toEqual(expect.arrayContaining(["--model", "haiku", "--effort", "high"]));
    expect(delegateCommand({ cli: "codex", projectPath: "/p", prompt: "go", model: "gpt-6.2-sol", effort: "xhigh" }).args)
      .toEqual(expect.arrayContaining(["--model", "gpt-6.2-sol", "-c", 'model_reasoning_effort="xhigh"']));
    expect(delegateCommand({ cli: "opencode", projectPath: "/p", prompt: "go", model: "github-copilot/gpt-6.2-sol", effort: "low" }).args)
      .toEqual(expect.arrayContaining(["--model", "github-copilot/gpt-6.2-sol", "--variant", "low"]));
    expect(delegateCommand({ cli: "agy", projectPath: "/p", prompt: "go", model: "gemini-4-neon", effort: "high" }).args)
      .toEqual(expect.arrayContaining(["--model", "gemini-4-neon", "--effort", "high"]));
  });
});

describe("claudeTailLine", () => {
  it("turns assistant text blocks into a tail line", () => {
    const event = { type: "assistant", message: { content: [{ type: "text", text: "Looking at router.ts" }] } };
    expect(claudeTailLine(event)).toBe("Looking at router.ts");
  });

  it("turns tool_use blocks into a ▸-prefixed tail line", () => {
    const event = { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: {} }] } };
    expect(claudeTailLine(event)).toBe("▸ Edit");
  });

  it("joins mixed blocks with a separator", () => {
    const event = {
      type: "assistant",
      message: { content: [{ type: "text", text: "Fixing" }, { type: "tool_use", name: "Bash", input: {} }] },
    };
    expect(claudeTailLine(event)).toBe("Fixing · ▸ Bash");
  });

  it("returns undefined for non-assistant events and empty content", () => {
    expect(claudeTailLine({ type: "system", subtype: "init" })).toBeUndefined();
    expect(claudeTailLine({ type: "assistant", message: { content: [] } })).toBeUndefined();
    expect(claudeTailLine("not an object")).toBeUndefined();
  });
});

describe("claudeText", () => {
  it("joins one assistant event's text blocks, dropping tool blocks", () => {
    const e = { type: "assistant", message: { content: [
      { type: "text", text: " Let me look. " }, { type: "tool_use", name: "Bash" }, { type: "text", text: "Found it." },
    ] } };
    expect(claudeText(e)).toBe("Let me look.\n\nFound it.");
    expect(claudeText({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }, { type: "text", text: "  " }] } })).toBeUndefined();
    expect(claudeText({ type: "result", result: "x" })).toBeUndefined();
  });
});

describe("runDelegate onText", () => {
  const run = (cli: "claude" | "codex" | "opencode", lines: object[]): string[] => {
    const child = new FakeChild();
    const texts: string[] = [];
    runDelegate({ cli, projectPath: "/p", prompt: "go" }, { ...collect().cbs, onText: (t) => texts.push(t) }, () => asChild(child));
    child.stdout.emit("data", Buffer.from(lines.map((l) => JSON.stringify(l)).join("\n") + "\n"));
    child.emit("close", 0);
    return texts;
  };

  it("fires once per agent message with prose only, never a tool line", () => {
    expect(run("claude", [
      { type: "assistant", message: { content: [{ type: "text", text: "Checking." }, { type: "tool_use", name: "Bash" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read" }] } },
      { type: "result", result: "done" },
    ])).toEqual(["Checking."]);
    expect(run("codex", [
      { type: "item.completed", item: { type: "agent_message", text: " working " } },
      { type: "item.completed", item: { type: "command_execution", command: "ls" } },
      { type: "item.completed", item: { type: "agent_message", text: "  " } },
    ])).toEqual(["working"]);
    expect(run("opencode", [
      { type: "tool_use", part: { tool: "bash" } },
      { type: "text", part: { text: "all done" } },
    ])).toEqual(["all done"]);
  });

  it("is silent after cancel", () => {
    const child = new FakeChild();
    const texts: string[] = [];
    const h = runDelegate({ cli: "codex", projectPath: "/p", prompt: "go" }, { ...collect().cbs, onText: (t) => texts.push(t) }, () => asChild(child));
    h.cancel();
    child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "late" } }) + "\n"));
    expect(texts).toEqual([]);
  });
});

describe("claudeResult", () => {
  it("extracts the final result string from a result event", () => {
    expect(claudeResult({ type: "result", subtype: "success", result: "All tests pass." })).toBe("All tests pass.");
  });

  it("returns undefined for anything else", () => {
    expect(claudeResult({ type: "assistant", message: { content: [] } })).toBeUndefined();
    expect(claudeResult({ type: "result", result: 42 })).toBeUndefined();
    expect(claudeResult(null)).toBeUndefined();
  });
});

describe("codexTailLine", () => {
  it("returns agent_message text on item.completed", () => {
    const e = { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "I'll run that command now." } };
    expect(codexTailLine(e)).toBe("I'll run that command now.");
  });

  it("turns completed command_execution into a ▸-prefixed line", () => {
    const e = { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "/bin/zsh -lc 'echo hello-bean'", exit_code: 0, status: "completed" } };
    expect(codexTailLine(e)).toBe("▸ /bin/zsh -lc 'echo hello-bean'");
  });

  it("ignores item.started, reasoning items, and turn events", () => {
    expect(codexTailLine({ type: "item.started", item: { type: "command_execution", command: "x" } })).toBeUndefined();
    expect(codexTailLine({ type: "item.completed", item: { type: "reasoning" } })).toBeUndefined();
    expect(codexTailLine({ type: "item.completed", item: { type: "error", message: "`[features].x` is deprecated" } })).toBeUndefined();
    expect(codexTailLine({ type: "turn.completed", usage: {} })).toBeUndefined();
    expect(codexTailLine({ type: "thread.started", thread_id: "t" })).toBeUndefined();
  });
});

describe("codexResult", () => {
  it("extracts agent_message text", () => {
    const e = { type: "item.completed", item: { type: "agent_message", text: "DONE hello" } };
    expect(codexResult(e)).toBe("DONE hello");
  });

  it("returns undefined for non-message items and other events", () => {
    expect(codexResult({ type: "item.completed", item: { type: "command_execution", command: "x" } })).toBeUndefined();
    expect(codexResult({ type: "turn.completed" })).toBeUndefined();
    expect(codexResult(null)).toBeUndefined();
  });
});

describe("runDelegate", () => {
  afterEach(() => vi.useRealTimers());

  it("spawns in the project directory", () => {
    const child = new FakeChild();
    const seen: { command: string; args: string[]; cwd: string }[] = [];
    runDelegate(
      { cli: "opencode", projectPath: "/my/project", prompt: "go" },
      collect().cbs,
      (command, args, cwd) => { seen.push({ command, args, cwd }); return asChild(child); },
    );
    expect(seen).toEqual([{ command: "opencode", args: ["run", "--auto", "--format", "json", "--", "go" + GIT_TRAILER_INSTRUCTION], cwd: "/my/project" }]);
  });

  it("claude: streams tail lines and resolves onDone with the result event", () => {
    const child = new FakeChild();
    const { cbs, outputs, dones } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child));
    child.stdout.emit("data", Buffer.from(
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit" }] } }) + "\n" +
      JSON.stringify({ type: "result", subtype: "success", result: "Fixed it." }) + "\n",
    ));
    child.emit("close", 0);
    expect(outputs).toEqual(["▸ Edit", "✓ Finished — closing Claude Code…"]);
    expect(dones).toEqual(["Fixed it."]);
  });

  it("claude: falls back to accumulated raw output when no result event arrives", () => {
    const child = new FakeChild();
    const { cbs, dones } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child));
    child.stdout.emit("data", Buffer.from("not json at all\n"));
    child.emit("close", 0);
    expect(dones).toEqual(["not json at all"]);
  });

  it("claude: with no result event, falls back to the last assistant prose — never the raw stream JSON", () => {
    const child = new FakeChild();
    const { cbs, dones } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child));
    child.stdout.emit("data", Buffer.from([
      JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Bash", input: { command: "cat ~/.secret" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "SECRET-TOOL-OUTPUT" }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Almost done." }] } }),
    ].join("\n") + "\n"));
    child.emit("close", 0);
    expect(dones).toEqual(["Almost done."]);
  });

  it.each(["claude", "codex", "opencode"] as const)("%s: a JSON-only stream with no answer resolves a plain notice", (cli) => {
    const child = new FakeChild();
    const { cbs, dones } = collect();
    runDelegate({ cli, projectPath: "/p", prompt: "go" }, cbs, () => asChild(child));
    child.stdout.emit("data", Buffer.from([
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } }),
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "ls", aggregated_output: "TOOL-OUTPUT" } }),
      JSON.stringify({ type: "tool_use", part: { tool: "bash", state: { output: "TOOL-OUTPUT" } } }),
    ].join("\n") + "\n"));
    child.emit("close", 0);
    expect(dones).toEqual([NO_RESULT_NOTICE]);
  });

  it("claude: passes unparsable lines through as raw tail output", () => {
    const child = new FakeChild();
    const { cbs, outputs } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child));
    child.stdout.emit("data", Buffer.from("warning: something\n"));
    expect(outputs).toEqual(["warning: something"]);
  });

  it("parses codex --json output: streams tails, resolves the last agent_message as result", () => {
    const child = new FakeChild();
    const spawnFn = vi.fn(() => asChild(child));
    const { cbs, outputs, dones } = collect();
    runDelegate({ cli: "codex", projectPath: "/p", prompt: "go" }, cbs, spawnFn);
    const lines = [
      '{"type":"thread.started","thread_id":"t1"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"working on it"}}',
      '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"ls","exit_code":0,"status":"completed"}}',
      '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"DONE hello"}}',
      '{"type":"turn.completed","usage":{}}',
    ];
    child.stdout.emit("data", Buffer.from(lines.join("\n") + "\n"));
    child.emit("close", 0);
    expect(outputs).toEqual(["working on it", "▸ ls", "DONE hello"]);
    expect(dones).toEqual(["DONE hello"]);
  });

  it("opencode: parses --format json across chunk boundaries; last text is the result", () => {
    const child = new FakeChild();
    const { cbs, outputs, dones } = collect();
    runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child));
    const tool = JSON.stringify({ type: "tool_use", sessionID: "ses_1", part: { tool: "bash" } });
    const text = JSON.stringify({ type: "text", sessionID: "ses_1", part: { text: "all done" } });
    child.stdout.emit("data", Buffer.from(tool + "\n" + text.slice(0, 10)));
    child.stdout.emit("data", Buffer.from(text.slice(10)));
    child.emit("close", 0);
    expect(outputs).toEqual(["▸ bash", "all done"]);
    expect(dones).toEqual(["all done"]);
  });

  it("hands the started session id to onDone", () => {
    const child = new FakeChild();
    const sessions: (string | undefined)[] = [];
    runDelegate(
      { cli: "claude", projectPath: "/p", prompt: "go" },
      { ...collect().cbs, onDone: (_r, id) => sessions.push(id) },
      () => asChild(child),
    );
    child.stdout.emit("data", Buffer.from(
      JSON.stringify({ type: "system", subtype: "init", session_id: "c-9" }) + "\n" +
      JSON.stringify({ type: "result", result: "ok", session_id: "c-9" }) + "\n",
    ));
    child.emit("close", 0);
    expect(sessions).toEqual(["c-9"]);
  });

  it("a rejected resume re-spawns fresh once, says so, and reports the new session", () => {
    const first = new FakeChild();
    const second = new FakeChild();
    second.pid = 4242;
    const children = [first, second];
    const argsSeen: string[][] = [];
    const started: (number | undefined)[] = [];
    const sessions: (string | undefined)[] = [];
    const startedIds: string[] = [];
    const { cbs, outputs, dones, errors } = collect();
    runDelegate(
      { cli: "codex", projectPath: "/p", prompt: "go", resume: "gone" },
      { ...cbs, onDone: (r, id) => { dones.push(r); sessions.push(id); }, onSessionStart: (pid, id) => { started.push(pid); startedIds.push(id); } },
      (_c, args) => { argsSeen.push(args); return asChild(children.shift()!); },
    );
    first.stderr.emit("data", Buffer.from("Error: no rollout found for thread id gone\n"));
    first.emit("close", 1);
    expect(argsSeen[1]).not.toContain("resume");
    expect(started).toEqual([]); // the rejected attempt never started a session
    second.stdout.emit("data", Buffer.from(
      '{"type":"thread.started","thread_id":"t-new"}\n' +
      '{"type":"item.completed","item":{"type":"agent_message","text":"fresh answer"}}\n',
    ));
    second.emit("close", 0);
    expect(errors).toEqual([]);
    expect(outputs[0]).toContain("started fresh");
    expect(dones).toHaveLength(1);
    expect(dones[0]).toMatch(/^\(Couldn't resume the earlier codex session.*\n\nfresh answer$/s);
    expect(sessions).toEqual(["t-new"]);
    expect(started).toEqual([4242]);
    expect(startedIds).toEqual(["t-new"]);
  });

  it("onSessionStart gets the id exactly once, even when opencode repeats it, before a timeout", () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      const ids: string[] = [];
      const { cbs, errors } = collect();
      runDelegate(
        { cli: "opencode", projectPath: "/p", prompt: "go" },
        { ...cbs, onSessionStart: (_pid, id) => ids.push(id) },
        () => asChild(child),
        1_000,
      );
      child.stdout.emit("data", Buffer.from(
        '{"type":"step_start","sessionID":"ses_1"}\n{"type":"text","sessionID":"ses_1","part":{"text":"hi"}}\n',
      ));
      vi.advanceTimersByTime(1_000);
      child.emit("close", null);
      expect(ids).toEqual(["ses_1"]);
      expect(errors[0]).toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a resumed session that started and then failed is a real error, not a fresh retry", () => {
    const child = new FakeChild();
    const spawnFn = vi.fn(() => asChild(child));
    const { cbs, errors } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go", resume: "c-1" }, cbs, spawnFn);
    child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "system", subtype: "init", session_id: "c-1" }) + "\n"));
    child.emit("close", 1);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
  });

  it("reports a non-zero exit as onError with the stderr tail", () => {
    const child = new FakeChild();
    const { cbs, errors, dones } = collect();
    runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child));
    child.stderr.emit("data", Buffer.from("boom: no api key\n"));
    child.emit("close", 1);
    expect(dones).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("code 1");
    expect(errors[0]).toContain("boom: no api key");
  });

  it("reports a spawn error (ENOENT) as onError", () => {
    const child = new FakeChild();
    const { cbs, errors } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child));
    child.emit("error", new Error("spawn claude ENOENT"));
    expect(errors).toEqual(["spawn claude ENOENT"]);
  });

  it("cancel kills the child and settles silently only after close", () => {
    const child = new FakeChild();
    const { cbs, outputs, dones, errors } = collect();
    const handle = runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child));
    let cancelled = false;
    handle.cancel(() => { cancelled = true; });
    expect(child.killed).toBe(true);
    expect(cancelled).toBe(false);
    child.emit("close", 143);
    expect(cancelled).toBe(true);
    expect(outputs).toEqual([]);
    expect(dones).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("cancel escalates to SIGKILL when the child does not close", () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const signals: NodeJS.Signals[] = [];
    child.kill = (signal?: NodeJS.Signals | number) => { signals.push(signal as NodeJS.Signals); return true; };
    const handle = runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, collect().cbs, () => asChild(child));
    handle.cancel();

    expect(signals).toEqual(["SIGTERM"]);
    vi.advanceTimersByTime(5_000);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("codex cancel and timeout send SIGINT first (so codex reaps its tool process groups), then SIGKILL", () => {
    vi.useFakeTimers();
    for (const stop of ["cancel", "timeout"] as const) {
      const child = new FakeChild();
      const signals: NodeJS.Signals[] = [];
      child.kill = (signal?: NodeJS.Signals | number) => { signals.push(signal as NodeJS.Signals); return true; };
      const handle = runDelegate({ cli: "codex", projectPath: "/p", prompt: "go" }, collect().cbs, () => asChild(child), 60_000);
      if (stop === "cancel") handle.cancel();
      else vi.advanceTimersByTime(60_000);
      expect(signals).toEqual(["SIGINT"]);
      vi.advanceTimersByTime(5_000);
      expect(signals).toEqual(["SIGINT", "SIGKILL"]);
      child.emit("close", null);
    }
  });

  it("killAllDelegates SIGINTs a codex group and leaves a detached SIGKILL watchdog behind", () => {
    killAllDelegates();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const codex = new FakeChild();
    codex.pid = 4242;
    const watchdog = new FakeChild();
    let unref = false;
    (watchdog as unknown as { unref: () => void }).unref = () => { unref = true; };
    const spawns: [string, string[]][] = [];
    const spawnFn = (command: string, args: string[]): ChildProcess => {
      spawns.push([command, args]);
      return asChild(spawns.length === 1 ? codex : watchdog);
    };
    runDelegate({ cli: "codex", projectPath: "/p", prompt: "go" }, collect().cbs, spawnFn);

    killAllDelegates();
    expect(killSpy.mock.calls).toEqual([[-4242, "SIGINT"]]);
    expect(spawns[1]).toEqual(["/bin/sh", ["-c", "sleep 3; kill -KILL -- -4242 2>/dev/null"]]);
    expect(unref).toBe(true);
    killSpy.mockRestore();
  });

  // opencode reaps its tool process group on neither SIGTERM nor SIGINT (#246): pid 4242 is the
  // CLI, 5001 a tool command in its own group.
  const TOOL_TREE = "4242 1 4242\n5001 4242 5001\n";

  it("opencode cancel and timeout SIGTERM every group in its tree, then SIGKILL them even after opencode closed", () => {
    vi.useFakeTimers();
    ps.out = TOOL_TREE;
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    for (const how of ["cancel", "timeout"] as const) {
      killSpy.mockClear();
      const child = new FakeChild();
      child.pid = 4242;
      const { cbs, errors } = collect();
      let cancelled = false;
      const handle = runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child), 60_000);
      if (how === "cancel") handle.cancel(() => { cancelled = true; });
      else vi.advanceTimersByTime(60_000);
      expect(killSpy.mock.calls).toEqual([[-4242, "SIGTERM"], [-5001, "SIGTERM"]]);
      child.emit("close", null); // opencode exits at once; the tool ignored SIGTERM
      expect(how === "cancel" ? cancelled : errors.length === 1).toBe(true);
      vi.advanceTimersByTime(5_000);
      expect(killSpy.mock.calls.slice(2)).toEqual([[-4242, "SIGKILL"], [-5001, "SIGKILL"]]);
    }
    ps.out = "";
    killSpy.mockRestore();
  });

  it("codex keeps SIGINT on its own group; the SIGKILL backstop widens to its saved tool groups", () => {
    vi.useFakeTimers();
    ps.out = TOOL_TREE;
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const child = new FakeChild();
    child.pid = 4242;
    runDelegate({ cli: "codex", projectPath: "/p", prompt: "go" }, collect().cbs, () => asChild(child)).cancel();
    expect(killSpy.mock.calls).toEqual([[-4242, "SIGINT"]]);
    child.emit("close", 1);
    vi.advanceTimersByTime(5_000);
    expect(killSpy.mock.calls.slice(1)).toEqual([[-4242, "SIGKILL"], [-5001, "SIGKILL"]]);
    ps.out = "";
    killSpy.mockRestore();
  });

  it("killAllDelegates during the grace period reaches groups whose opencode already closed", () => {
    vi.useFakeTimers();
    killAllDelegates();
    ps.out = TOOL_TREE;
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const child = new FakeChild();
    child.pid = 4242;
    runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, collect().cbs, () => asChild(child)).cancel();
    child.emit("close", null);
    killSpy.mockClear();
    killAllDelegates();
    expect(killSpy.mock.calls).toEqual([[-4242, "SIGKILL"], [-5001, "SIGKILL"]]);
    vi.advanceTimersByTime(5_000);
    expect(killSpy).toHaveBeenCalledTimes(2); // swept, so the escalation timer stays quiet
    ps.out = "";
    killSpy.mockRestore();
  });

  it("killAllDelegates SIGKILLs a running opencode's whole tree, and a codex watchdog covers its tool groups", () => {
    killAllDelegates();
    ps.out = TOOL_TREE;
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const opencode = new FakeChild();
    opencode.pid = 4242;
    runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, collect().cbs, () => asChild(opencode));
    const codex = new FakeChild();
    codex.pid = 4242;
    const watchdog = new FakeChild();
    (watchdog as unknown as { unref: () => void }).unref = () => {};
    const spawns: string[][] = [];
    runDelegate({ cli: "codex", projectPath: "/p", prompt: "go" }, collect().cbs, (_c, args) => {
      spawns.push(args);
      return asChild(spawns.length === 1 ? codex : watchdog);
    });

    killAllDelegates();
    expect(killSpy.mock.calls).toEqual([[-4242, "SIGKILL"], [-5001, "SIGKILL"], [-4242, "SIGINT"]]);
    expect(spawns[1]).toEqual(["-c", "sleep 3; kill -KILL -- -4242 -5001 2>/dev/null"]);
    ps.out = "";
    killSpy.mockRestore();
  });

  it("killAllDelegates SIGKILLs every running delegate at once, skipping settled ones", () => {
    killAllDelegates(); // drop anything earlier tests left running
    const signalsOf = (c: FakeChild): NodeJS.Signals[] => {
      const s: NodeJS.Signals[] = [];
      c.kill = (signal?: NodeJS.Signals | number) => { s.push(signal as NodeJS.Signals); return true; };
      return s;
    };
    const a = new FakeChild(), b = new FakeChild(), done = new FakeChild();
    const sa = signalsOf(a), sb = signalsOf(b), sd = signalsOf(done);
    runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, collect().cbs, () => asChild(a));
    runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, collect().cbs, () => asChild(b));
    runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, collect().cbs, () => asChild(done));
    done.emit("close", 0);

    killAllDelegates();
    expect(sa).toEqual(["SIGKILL"]);
    expect(sb).toEqual(["SIGKILL"]);
    expect(sd).toEqual([]);
    killAllDelegates();
    expect(sa).toEqual(["SIGKILL"]); // cleared after the first sweep
  });

  it("killAllDelegates survives a delegate whose spawn threw", () => {
    killAllDelegates();
    expect(() => runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, collect().cbs, () => { throw new Error("bad arg"); })).toThrow();
    const c = new FakeChild();
    const signals: NodeJS.Signals[] = [];
    c.kill = (signal?: NodeJS.Signals | number) => { signals.push(signal as NodeJS.Signals); return true; };
    runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, collect().cbs, () => asChild(c));
    expect(() => killAllDelegates()).not.toThrow();
    expect(signals).toEqual(["SIGKILL"]);
  });

  it("timeout waits for close before reporting onError", () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const { cbs, errors } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child), 60_000);
    vi.advanceTimersByTime(60_000);
    expect(child.killed).toBe(true);
    expect(errors).toEqual([]);
    child.emit("close", 143);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("timed out");
  });

  it("timeout escalates to SIGKILL when the child does not close", () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const signals: NodeJS.Signals[] = [];
    child.kill = (signal?: NodeJS.Signals | number) => { signals.push(signal as NodeJS.Signals); return true; };
    const { cbs, errors } = collect();
    runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child), 60_000);

    vi.advanceTimersByTime(60_000);
    expect(signals).toEqual(["SIGTERM"]);
    expect(errors).toEqual([]);

    vi.advanceTimersByTime(5_000);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(errors).toEqual([]);

    child.emit("close", null);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("timed out");
  });

  it("timeout still reports even if cancel is called before close", () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const { cbs, errors } = collect();
    const handle = runDelegate({ cli: "opencode", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child), 60_000);
    vi.advanceTimersByTime(60_000);
    handle.cancel(() => { throw new Error("cancel should not win after timeout"); });
    child.emit("close", 143);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("timed out");
  });

  it("exports a 30-minute default timeout", () => {
    expect(DELEGATE_TIMEOUT_MS).toBe(30 * 60_000);
  });
});

describe("browser skills", () => {
  it("claude gets --chrome with browser and --no-chrome without, on resume too", () => {
    expect(delegateCommand({ cli: "claude", projectPath: "/p", prompt: "x", browser: true }).args).toContain("--chrome");
    expect(delegateCommand({ cli: "claude", projectPath: "/p", prompt: "x" }).args).toContain("--no-chrome");
    const resumed = delegateCommand({ cli: "claude", projectPath: "/p", prompt: "x", resume: "c-1", browser: true }).args;
    expect(resumed).toContain("--chrome");
    expect(resumed).not.toContain("--no-chrome");
  });

  it("codex argv is unchanged by browser", () => {
    const req = { cli: "codex" as const, projectPath: "/p", prompt: "x" };
    expect(delegateCommand({ ...req, browser: true })).toEqual(delegateCommand(req));
  });

  it("opencode + browser is refused before spawn, with no timer left behind", () => {
    vi.useFakeTimers();
    const spawnFn = vi.fn();
    const { cbs, errors, dones } = collect();
    const handle = runDelegate({ cli: "opencode", projectPath: "/p", prompt: "x", browser: true }, cbs, spawnFn);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(errors).toEqual([OPENCODE_BROWSER_REFUSAL]);
    expect(dones).toEqual([]);
    expect(handle.pid).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("plan (read-only) mode", () => {
  const P = GIT_TRAILER_INSTRUCTION;

  it("claude: plan permission mode, no hooks, read-only tool allowlist, no MCP, no browser, no bypass", () => {
    const { command, args } = delegateCommand({ cli: "claude", projectPath: "/p", prompt: "look", mode: "plan", model: "opus" });
    expect(command).toBe("claude");
    expect(args).toEqual([
      "-p", "look" + P,
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "plan",
      "--settings", '{"disableAllHooks":true}',
      "--tools", "Read,Glob,Grep",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--no-chrome",
      "--model", "opus",
    ]);
  });

  it("claude: browser can't turn Chrome on, and resume keeps every plan flag", () => {
    const args = delegateCommand({ cli: "claude", projectPath: "/p", prompt: "x", mode: "plan", browser: true, resume: "c-1" }).args;
    expect(args).not.toContain("--chrome");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 2)).toEqual(["--resume", "c-1"]);
    expect(args).toEqual(expect.arrayContaining(["--permission-mode", "plan", '{"disableAllHooks":true}', "--strict-mcp-config", "--no-chrome"]));
  });

  it("codex: read-only sandbox, no user config/rules/MCP/plugins/browser/web search, never resumed", () => {
    const { command, args } = delegateCommand({ cli: "codex", projectPath: "/p", prompt: "-look", mode: "plan", model: "gpt-x", resume: "t-1", browser: true });
    expect(command).toBe("codex");
    expect(args).toEqual([
      "exec", "--json",
      "--sandbox", "read-only",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "--ignore-rules",
      "-c", 'web_search="disabled"',
      "--disable", "plugins", "--disable", "apps",
      "--disable", "browser_use", "--disable", "computer_use", "--disable", "in_app_browser",
      "--model", "gpt-x",
      "--", "-look" + P,
    ]);
  });

  it("no plan argv ever carries a bypass flag", () => {
    for (const cli of ["claude", "codex"] as const) {
      const { args } = delegateCommand({ cli, projectPath: "/p", prompt: "x", mode: "plan", resume: "r" });
      expect(args.filter((a) => a.startsWith("--dangerously"))).toEqual([]);
    }
  });

  it("opencode: delegateCommand throws rather than build the bypass argv", () => {
    expect(() => delegateCommand({ cli: "opencode", projectPath: "/p", prompt: "x", mode: "plan" })).toThrow(planRefusal("opencode"));
  });

  it("opencode: refused before spawn, with no timer left behind", () => {
    vi.useFakeTimers();
    const spawnFn = vi.fn();
    const { cbs, errors, dones } = collect();
    const handle = runDelegate({ cli: "opencode", projectPath: "/p", prompt: "x", mode: "plan" }, cbs, spawnFn);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(errors).toEqual([planRefusal("opencode")]);
    expect(dones).toEqual([]);
    expect(handle.pid).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("claude: a rejected resume retries fresh, still in plan mode", () => {
    const first = new FakeChild();
    const second = new FakeChild();
    const children = [first, second];
    const spawnFn = vi.fn((_c: string, _a: string[], _cwd: string) => asChild(children.shift()!));
    const { cbs } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go", resume: "gone", mode: "plan" }, cbs, spawnFn);
    first.emit("close", 1);
    expect(spawnFn).toHaveBeenCalledTimes(2);
    const retry = spawnFn.mock.calls[1]![1];
    expect(retry).not.toContain("--resume");
    expect(retry).toEqual(expect.arrayContaining(["--permission-mode", "plan", '{"disableAllHooks":true}', "--tools", "Read,Glob,Grep"]));
    expect(retry).not.toContain("--dangerously-skip-permissions");
    second.emit("close", 0);
  });

  it("claude: an API refusal printed as the final message reaches the error", () => {
    const child = new FakeChild();
    const { cbs, errors } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go" }, cbs, vi.fn(() => asChild(child)));
    child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "result", is_error: true, result: "Fable 5.2 requires usage credits." }) + "\n"));
    child.emit("close", 1);
    expect(errors[0]).toBe("claude exited with code 1 - Fable 5.2 requires usage credits.");
  });

  it("codex: a failed plan run is an error, not a resume retry", () => {
    const child = new FakeChild();
    const spawnFn = vi.fn((_c: string, _a: string[], _cwd: string) => asChild(child));
    const { cbs, errors } = collect();
    runDelegate({ cli: "codex", projectPath: "/p", prompt: "go", resume: "t-1", mode: "plan" }, cbs, spawnFn);
    child.emit("close", 1);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(errors[0]).toMatch(/^codex exited with code 1/);
  });
});

describe("FAILED: sentinel", () => {
  it("failedReason reads only the first line, CRLF-safe", () => {
    expect(failedReason("FAILED: browser — tools not available\r\nmore")).toBe("browser — tools not available");
    expect(failedReason("  \nFAILED: x")).toBe("x");
    expect(failedReason("All good.\nFAILED: not really")).toBeUndefined();
    expect(failedReason("FAILED:")).toMatch(/could not complete/);
    expect(failedReason("FAILED:")).not.toMatch(/delegate/); // chat steps share it
    expect(failedReason("")).toBeUndefined();
  });

  const finish = (cli: "claude" | "codex", lines: string[], extra: Partial<Parameters<typeof runDelegate>[0]> = {}) => {
    const child = new FakeChild();
    const c = collect();
    runDelegate({ cli, projectPath: "/p", prompt: "go", ...extra }, c.cbs, () => asChild(child));
    const text = lines.join("\n") + "\n";
    // Chunked mid-line: the sentinel must survive split reads.
    child.stdout.emit("data", Buffer.from(text.slice(0, 15)));
    child.stdout.emit("data", Buffer.from(text.slice(15)));
    child.emit("close", 0);
    return c;
  };
  const claudeResultLine = (r: string): string => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: r });
  const codexMsg = (t: string): string => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: t } });

  it("exit 0 with a FAILED: first line is onError with the reason", () => {
    const { errors, dones } = finish("claude", [claudeResultLine("FAILED: browser unreachable\r\nTried Edge.")]);
    expect(errors).toEqual(["browser unreachable"]);
    expect(dones).toEqual([]);
  });

  it("onError and onCancelled carry the final answer, not just the latest prose (#1131)", () => {
    const report = "FAILED: no push token\n\nDone: fixed the bug, tests pass. Not done: the push.";
    const assistant = (t: string): string => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
    const child = new FakeChild();
    const finals: (string | undefined)[] = [];
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go" }, { onOutput: () => {}, onDone: () => {}, onError: (_e, f) => finals.push(f) }, () => asChild(child));
    child.stdout.emit("data", Buffer.from([assistant("Checking."), claudeResultLine(report)].join("\n") + "\n"));
    child.emit("close", 0);
    expect(finals).toEqual([report]);

    const stopped = new FakeChild();
    const h = runDelegate({ cli: "claude", projectPath: "/p", prompt: "go" }, { onOutput: () => {}, onDone: () => {}, onError: () => {} }, () => asChild(stopped));
    stopped.stdout.emit("data", Buffer.from(assistant("Half way: fixed A.") + "\n"));
    let cancelled: string | undefined;
    h.cancel((f) => { cancelled = f; });
    stopped.emit("close", null);
    expect(cancelled).toBe("Half way: fixed A.");
  });

  it("no sentinel, or FAILED: mid-text, is success", () => {
    expect(finish("claude", [claudeResultLine("Posted it.")]).dones).toEqual(["Posted it."]);
    expect(finish("claude", [claudeResultLine("Posted.\nEarlier step FAILED: retried")]).errors).toEqual([]);
  });

  it("codex: a later final message supersedes an earlier FAILED one", () => {
    const { errors, dones } = finish("codex", [codexMsg("FAILED: first try"), codexMsg("Done after all.")]);
    expect(errors).toEqual([]);
    expect(dones).toEqual(["Done after all."]);
  });

  it("the resume notice doesn't mask the sentinel, and a semantic failure is not retried", () => {
    const first = new FakeChild();
    const second = new FakeChild();
    const children = [first, second];
    const spawnFn = vi.fn(() => asChild(children.shift()!));
    const { cbs, errors, dones } = collect();
    runDelegate({ cli: "codex", projectPath: "/p", prompt: "go", resume: "gone" }, cbs, spawnFn);
    first.emit("close", 1); // rejected resume → one fresh retry
    second.stdout.emit("data", Buffer.from('{"type":"thread.started","thread_id":"t2"}\n' + codexMsg("FAILED: login needed") + "\n"));
    second.emit("close", 0);
    expect(errors).toEqual(["login needed"]);
    expect(dones).toEqual([]);
    expect(spawnFn).toHaveBeenCalledTimes(2);
  });
});

// opencode takes its working dir from an inherited PWD over the spawn cwd (#247).
it("default delegate spawn sets PWD to the spawn cwd", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bean-pwd-")));
  const child = defaultDelegateSpawn(process.execPath, ["-e", "process.stdout.write(process.env.PWD ?? '')"], cwd);
  let out = "";
  child.stdout?.on("data", (d) => { out += String(d); });
  await new Promise((resolve) => child.on("close", resolve));
  expect(out).toBe(cwd);
});

describe("agy", () => {
  const P = GIT_TRAILER_INSTRUCTION;
  const CONV = "c90b8b9c-97a9-44cb-a2cf-cf0e28b56144";
  const line = (o: unknown): string => JSON.stringify(o) + "\n";
  const init = (id: string): string => line({ event: "init", conversation_id: id, init: { cwd: "/p", permission_mode: "always-proceed" } });
  const step = (s: Record<string, unknown>): string => line({ event: "step_update", step_update: { conversation_id: CONV, ...s } });
  const result = (r: Record<string, unknown>): string => line({ event: "result", result: { conversation_id: CONV, ...r } });
  const emit = (c: FakeChild, ...lines: string[]): void => { c.stdout.emit("data", Buffer.from(lines.join(""))); };

  it("delegateCommand: the prompt glued to -p=, stream-json, bypass, model, conversation", () => {
    expect(delegateCommand({ cli: "agy", projectPath: "/p", prompt: "--- frontmatter\n- bullet", model: "gemini-3.8-flash-high", resume: CONV }))
      .toEqual({ command: "agy", args: [
        `-p=--- frontmatter\n- bullet${P}`,
        "--output-format", "stream-json", "--dangerously-skip-permissions",
        "--model", "gemini-3.8-flash-high", "--conversation", CONV,
      ] });
    expect(delegateCommand({ cli: "agy", projectPath: "/p", prompt: "-x" }).args).toEqual([
      `-p=-x${P}`, "--output-format", "stream-json", "--dangerously-skip-permissions",
    ]);
  });

  it("sessionIdOf reads init's conversation_id only", () => {
    expect(sessionIdOf("agy", JSON.parse(init(CONV)))).toBe(CONV);
    expect(sessionIdOf("agy", JSON.parse(result({ status: "SUCCESS", response: "x" })))).toBeUndefined();
  });

  it("agyStream: one ▸ tool per tool step, never its command; prose once per agent_response on DONE", () => {
    const next = agyStream();
    const ev = (s: string) => next(JSON.parse(s));
    expect(ev(step({ step_index: 1, state: "DONE", step_type: "agent_response" }))).toEqual({}); // thinking only
    expect(ev(step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "rm -rf x" } } })))
      .toEqual({ tail: "▸ run_command" });
    expect(ev(step({ step_index: 2, state: "DONE", step_type: "tool", tool_name: "run_command" }))).toEqual({});
    expect(ev(step({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "PO" }))).toEqual({});
    expect(ev(step({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "NG" }))).toEqual({});
    expect(ev(step({ step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "\n" }))).toEqual({ tail: "PONG", text: "PONG" });
    expect(agyResult(JSON.parse(result({ status: "SUCCESS", response: "PONG\n" })))).toBe("PONG\n");
    expect(agyResult(JSON.parse(result({ status: "ERROR", response: "", error: "boom" })))).toBeUndefined();
    expect(agyError(JSON.parse(result({ status: "ERROR", response: "", error: "boom" })))).toBe("boom");
  });

  it("a run streams tool tails and ends with result.response and its conversation id", () => {
    const child = new FakeChild();
    const outputs: string[] = [];
    const texts: string[] = [];
    const done: [string, string | undefined][] = [];
    runDelegate({ cli: "agy", projectPath: "/p", prompt: "go" }, {
      onOutput: (l) => outputs.push(l), onText: (t) => texts.push(t), onDone: (r, id) => done.push([r, id]), onError: () => {},
    }, () => asChild(child));
    emit(child, init(CONV),
      step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command" }),
      step({ step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "All done." }),
      result({ status: "SUCCESS", response: "All done.\n" }));
    child.emit("close", 0);
    expect(outputs).toEqual(["▸ run_command", "All done."]);
    expect(texts).toEqual(["All done."]);
    expect(done).toEqual([["All done.\n", CONV]]);
  });

  it("a resume agy doesn't have: started fresh notice, and the new id is recorded", () => {
    const child = new FakeChild();
    const outputs: string[] = [];
    const done: [string, string | undefined][] = [];
    const starts: string[] = [];
    const spawnFn = vi.fn((_c: string, _a: string[], _cwd: string) => asChild(child));
    runDelegate({ cli: "agy", projectPath: "/p", prompt: "go", resume: "11111111-2222-3333-4444-555555555555" }, {
      onOutput: (l) => outputs.push(l), onDone: (r, id) => done.push([r, id]), onError: () => {},
      onSessionStart: (_pid, id) => starts.push(id),
    }, spawnFn);
    expect(spawnFn.mock.calls[0]![1]).toEqual(expect.arrayContaining(["--conversation", "11111111-2222-3333-4444-555555555555"]));
    emit(child, init(CONV), result({ status: "SUCCESS", response: "OK" }));
    child.stderr.emit("data", Buffer.from('warning: conversation "11111111-2222-3333-4444-555555555555" not found\n'));
    child.emit("close", 0);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(outputs).toEqual(["(Couldn't resume the earlier agy session, so this run started fresh.)"]);
    expect(done).toEqual([["(Couldn't resume the earlier agy session, so this run started fresh.)\n\nOK", CONV]]);
    expect(starts).toEqual([CONV]);
  });

  it("a resume of the same conversation carries no notice; a non-UUID id is never passed", () => {
    const child = new FakeChild();
    const done: string[] = [];
    runDelegate({ cli: "agy", projectPath: "/p", prompt: "go", resume: CONV }, { onOutput: () => {}, onDone: (r) => done.push(r), onError: () => {} }, () => asChild(child));
    emit(child, init(CONV), result({ status: "SUCCESS", response: "OK" }));
    child.emit("close", 0);
    expect(done).toEqual(["OK"]);

    const spawnFn = vi.fn((_c: string, _a: string[], _cwd: string) => asChild(new FakeChild()));
    runDelegate({ cli: "agy", projectPath: "/p", prompt: "go", resume: "--help" }, { onOutput: () => {}, onDone: () => {}, onError: () => {} }, spawnFn);
    expect(spawnFn.mock.calls[0]![1]).not.toContain("--conversation");
  });

  it("signed out: the signed-out message, no URL or stderr anywhere in the error, no resume retry", () => {
    const child = new FakeChild();
    const spawnFn = vi.fn((_c: string, _a: string[], _cwd: string) => asChild(child));
    const { cbs, errors, dones } = collect();
    runDelegate({ cli: "agy", projectPath: "/p", prompt: "go", resume: CONV }, cbs, spawnFn);
    // Recorded from agy 1.5.14 with an empty HOME (state/challenge shortened).
    child.stderr.emit("data", Buffer.from(
      "\nAuthentication required. Please visit the URL to log in:\n" +
      "  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge=cDeT&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=RAoM\n\n" +
      "Waiting for authentication (timeout 60s)...\nOr, paste the authorization code here and press Enter:\n" +
      "Error: authentication timed out.\nerror: authentication failed or timed out\n",
    ));
    emit(child, line({ event: "result", result: { conversation_id: "", status: "ERROR", response: "", error: "authentication failed or timed out", finished_reason: "error" } }));
    child.emit("close", 1);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(dones).toEqual([]);
    expect(errors).toEqual([AGY_SIGNED_OUT]);
    expect(errors.join("")).not.toMatch(/https?:|accounts\.google/);
  });

  it("an ERROR result fails the run with its reason, never the stderr tail, even on exit 0", () => {
    const child = new FakeChild();
    const { cbs, errors, dones } = collect();
    runDelegate({ cli: "agy", projectPath: "/p", prompt: "go" }, cbs, () => asChild(child));
    child.stderr.emit("data", Buffer.from("secret-ish stderr\n"));
    emit(child, init(CONV), result({ status: "ERROR", response: "", error: "quota exceeded" }));
    child.emit("close", 0);
    expect(dones).toEqual([]);
    expect(errors).toEqual(["agy exited with code 0 - quota exceeded"]);
  });

  it("plan mode is refused before spawn; a browser skill runs unchanged", () => {
    const spawnFn = vi.fn((_c: string, _a: string[], _cwd: string) => asChild(new FakeChild()));
    const { cbs, errors } = collect();
    runDelegate({ cli: "agy", projectPath: "/p", prompt: "x", mode: "plan" }, cbs, spawnFn);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(errors).toEqual([planRefusal("agy")]);
    expect(delegateCommand({ cli: "agy", projectPath: "/p", prompt: "x", browser: true }))
      .toEqual(delegateCommand({ cli: "agy", projectPath: "/p", prompt: "x" }));
  });
});

describe("runDelegate strictResume (cardless continuations never start fresh)", () => {
  const AGY_ID = "11111111-2222-3333-4444-555555555555";
  const started: Record<string, string> = {
    claude: JSON.stringify({ type: "system", subtype: "init", session_id: "OTHER" }),
    codex: JSON.stringify({ type: "thread.started", thread_id: "OTHER" }),
    opencode: JSON.stringify({ type: "step_start", sessionID: "OTHER" }),
    agy: JSON.stringify({ event: "init", conversation_id: "99999999-2222-3333-4444-555555555555" }),
  };
  const resumeId = (cli: string): string => (cli === "agy" ? AGY_ID : "s-1");

  for (const cli of ["claude", "codex", "opencode", "agy"] as const) {
    it(`${cli}: a rejected id settles as an error with zero fresh spawns`, () => {
      const child = new FakeChild();
      const spawnFn = vi.fn(() => asChild(child));
      const { cbs, errors, dones } = collect();
      runDelegate({ cli, projectPath: "/p", prompt: "go", resume: resumeId(cli), strictResume: true }, cbs, spawnFn);
      child.stderr.emit("data", Buffer.from("no such session\n"));
      child.emit("close", 1);
      expect(spawnFn).toHaveBeenCalledTimes(1);
      expect(dones).toEqual([]);
      expect(errors).toEqual([resumeRefusal(cli)]);
    });

    it(`${cli}: another session id than the requested one is stopped and refused`, () => {
      const child = new FakeChild();
      const spawnFn = vi.fn(() => asChild(child));
      const starts: string[] = [];
      const { cbs, errors, dones, outputs } = collect();
      runDelegate(
        { cli, projectPath: "/p", prompt: "go", resume: resumeId(cli), strictResume: true },
        { ...cbs, onSessionStart: (_pid, id) => starts.push(id) },
        spawnFn,
      );
      child.stdout.emit("data", Buffer.from(started[cli] + "\n"));
      expect(child.killed).toBe(true);
      child.emit("close", 0);
      expect(spawnFn).toHaveBeenCalledTimes(1);
      expect(starts).toEqual([]);
      expect(outputs).toEqual([]);
      expect(dones).toEqual([]);
      expect(errors).toEqual([resumeRefusal(cli)]);
    });
  }

  it("the same session id runs to done, with no notice", () => {
    const child = new FakeChild();
    const sessions: (string | undefined)[] = [];
    const { cbs, errors } = collect();
    runDelegate(
      { cli: "codex", projectPath: "/p", prompt: "go", resume: "t-1", strictResume: true },
      { ...cbs, onDone: (r, id) => sessions.push(r, id) },
      () => asChild(child),
    );
    child.stdout.emit("data", Buffer.from(
      '{"type":"thread.started","thread_id":"t-1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"more"}}\n',
    ));
    child.emit("close", 0);
    expect(errors).toEqual([]);
    expect(sessions).toEqual(["more", "t-1"]);
  });

  it("an exit 0 without any session start is refused, not reported done", () => {
    const child = new FakeChild();
    const { cbs, errors, dones } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go", resume: "c-1", strictResume: true }, cbs, () => asChild(child));
    child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "result", result: "ok", session_id: "c-1" }) + "\n"));
    child.emit("close", 0);
    expect(dones).toEqual([]);
    expect(errors).toEqual([resumeRefusal("claude")]);
  });

  it("refuses before spawning: no resume, agy non-UUID id, codex plan (fresh-only)", () => {
    const spawnFn = vi.fn(() => asChild(new FakeChild()));
    const { cbs, errors } = collect();
    runDelegate({ cli: "claude", projectPath: "/p", prompt: "go", strictResume: true }, cbs, spawnFn);
    runDelegate({ cli: "agy", projectPath: "/p", prompt: "go", resume: "not-a-uuid", strictResume: true }, cbs, spawnFn);
    runDelegate({ cli: "codex", projectPath: "/p", prompt: "go", resume: "t-1", mode: "plan", strictResume: true }, cbs, spawnFn);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(errors).toEqual([resumeRefusal("claude"), resumeRefusal("agy"), resumeRefusal("codex")]);
  });

  it("a cancel while a refused run is stopping settles as cancelled, once", () => {
    const child = new FakeChild();
    const cancelled = vi.fn();
    const { cbs, errors } = collect();
    const handle = runDelegate({ cli: "codex", projectPath: "/p", prompt: "go", resume: "t-1", strictResume: true }, cbs, () => asChild(child));
    child.stdout.emit("data", Buffer.from('{"type":"thread.started","thread_id":"t-2"}\n'));
    handle.cancel(cancelled);
    child.emit("close", null);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
  });
});

it("a scoped (non-owner) request's prompt carries the project boundary; an unscoped one doesn't (#1253)", () => {
  const scoped = delegateCommand({ cli: "claude", projectPath: "/p/web", prompt: "go", scopedProjectPath: "/p/web" });
  expect(scoped.args.join(" ")).toContain("only the project at /p/web");
  expect(delegateCommand({ cli: "claude", projectPath: "/p/web", prompt: "go" }).args.join(" ")).not.toContain("only the project at");
});

// #1505: claude answered, then an MCP child (pid 5001, its own group) kept it from exiting.
describe("runDelegate claude exit grace", () => {
  const MCP_TREE = "4242 1 4242\n5001 4242 5001\n";
  const line = (e: unknown): Buffer => Buffer.from(JSON.stringify(e) + "\n");
  const init = { type: "system", subtype: "init", session_id: "s-1" };
  const endTurn = (text: string, extra: Record<string, unknown> = {}): unknown =>
    ({ type: "assistant", parent_tool_use_id: null, message: { stop_reason: "end_turn", content: [{ type: "text", text }] }, ...extra });
  const toolUse = { type: "assistant", parent_tool_use_id: null, message: { stop_reason: "tool_use", content: [{ type: "tool_use", name: "Bash" }] } };

  let killSpy: ReturnType<typeof vi.spyOn>;
  const setup = (opts: { resume?: string; strictResume?: boolean; timeoutMs?: number } = {}) => {
    vi.useFakeTimers();
    ps.out = MCP_TREE;
    killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const children: FakeChild[] = [];
    const errs: { err: Error; final?: string }[] = [];
    const dones: { result: string; sessionId?: string }[] = [];
    const outputs: string[] = [];
    const handle = runDelegate(
      { cli: "claude", projectPath: "/p", prompt: "go", ...opts },
      {
        onOutput: (l) => outputs.push(l),
        onDone: (result, sessionId) => dones.push({ result, ...(sessionId ? { sessionId } : {}) }),
        onError: (err, final) => errs.push({ err, ...(final !== undefined ? { final } : {}) }),
      },
      () => { const c = new FakeChild(); c.pid = 4242; children.push(c); return asChild(c); },
      opts.timeoutMs,
    );
    return { handle, children, child: children[0]!, errs, dones, outputs };
  };
  // Sweep pending SIGKILL escalations while process.kill is still stubbed: 4242/5001 are fake pids.
  const teardown = (): void => {
    killAllDelegates();
    killSpy?.mockRestore();
    ps.out = "";
    vi.useRealTimers();
  };
  afterEach(teardown);

  it("a result with no exit settles onDone after resultMs and stops the whole tree", () => {
    const { child, dones, outputs } = setup();
    child.stdout.emit("data", Buffer.concat([line(init), line({ type: "result", subtype: "success", is_error: false, result: "Done." })]));
    expect(outputs).toContain("✓ Finished — closing Claude Code…");
    vi.advanceTimersByTime(4_999);
    expect(dones).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(dones).toEqual([{ result: "Done.", sessionId: "s-1" }]);
    expect(killSpy.mock.calls).toEqual([[-4242, "SIGTERM"], [-5001, "SIGTERM"]]);
    child.emit("close", null);
    vi.advanceTimersByTime(5_000);
    expect(killSpy.mock.calls.slice(2)).toEqual([[-4242, "SIGKILL"], [-5001, "SIGKILL"]]);
    expect(dones).toHaveLength(1);
  });

  it("an error result (is_error or an error_* subtype) with no exit settles onError after resultMs", () => {
    for (const result of [{ is_error: true, subtype: "success" }, { subtype: "error_max_turns" }]) {
      const { child, errs, dones, outputs } = setup();
      child.stdout.emit("data", Buffer.concat([line(init), line({ type: "result", result: "Out of turns.", ...result })]));
      expect(outputs).not.toContain("✓ Finished — closing Claude Code…");
      vi.advanceTimersByTime(5_000);
      expect(dones).toEqual([]);
      expect(errs).toHaveLength(1);
      expect(errs[0]!.err.message).toContain("reported an error and never exited");
      expect(errs[0]!.final).toBe("Out of turns.");
      teardown();
    }
  });

  it("an error result before init on a non-strict resume starts fresh once, never twice", () => {
    const { children, errs, dones, outputs } = setup({ resume: "old" });
    children[0]!.stdout.emit("data", line({ type: "result", is_error: true, result: "No conversation found" }));
    vi.advanceTimersByTime(5_000);
    expect(children).toHaveLength(2);
    expect(outputs.at(-1)).toContain("started fresh");
    children[0]!.emit("exit", 1); // the stale attempt's late exit arms nothing
    children[1]!.stdout.emit("data", line({ type: "result", is_error: true, result: "Still broken" }));
    vi.advanceTimersByTime(10_000);
    expect(children).toHaveLength(2);
    expect(dones).toEqual([]);
    expect(errs).toHaveLength(1);
  });

  it("a strict resume's pre-init error result refuses after resultMs, no fresh start", () => {
    const { children, errs } = setup({ resume: "old", strictResume: true });
    children[0]!.stdout.emit("data", line({ type: "result", is_error: true, result: "No conversation found" }));
    vi.advanceTimersByTime(5_000);
    expect(children).toHaveLength(1);
    expect(errs.map((e) => e.err.message)).toEqual([resumeRefusal("claude")]);
  });

  it("after the parent exits, a pipe held open by a grandchild drains buffered stdout, then settles", () => {
    const { child, dones } = setup();
    child.stdout.emit("data", line(init));
    child.emit("exit", 0);
    vi.advanceTimersByTime(1_500);
    // The last line, unterminated and split mid-character, arrives during the drain and restarts it.
    const tail = Buffer.from(JSON.stringify({ type: "result", subtype: "success", result: "Fertig — ✓" }));
    const cut = tail.indexOf("✓") + 1;
    child.stdout.emit("data", tail.subarray(0, cut));
    vi.advanceTimersByTime(1_500);
    expect(dones).toEqual([]);
    child.stdout.emit("data", tail.subarray(cut));
    vi.advanceTimersByTime(1_999);
    expect(dones).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(dones).toEqual([{ result: "Fertig — ✓", sessionId: "s-1" }]);
    expect(killSpy.mock.calls).toContainEqual([-4242, "SIGTERM"]);
  });

  it("a top-level end_turn with no result fails unconfirmed after endTurnMs, keeping the full final message", () => {
    const { child, errs, dones } = setup();
    child.stdout.emit("data", Buffer.concat([line(init), line(endTurn("All done.\n\nPR: #12"))]));
    vi.advanceTimersByTime(20_000);
    child.stdout.emit("data", line({ type: "system", subtype: "status" })); // any later event restarts the clock
    vi.advanceTimersByTime(29_999);
    expect(errs).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(dones).toEqual([]);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.err).toBeInstanceOf(DelegateUnconfirmedError);
    expect(errs[0]!.err.message).toBe(COMPLETION_UNCONFIRMED);
    expect(errs[0]!.final).toBe("All done.\n\nPR: #12");
    expect(killSpy.mock.calls).toEqual([[-4242, "SIGTERM"], [-5001, "SIGTERM"]]);
  });

  it("a sub-agent's end_turn, a missing or null stop_reason, a renewed tool_use or a late result never fail unconfirmed", () => {
    const quiet: unknown[][] = [
      [endTurn("sub-agent", { parent_tool_use_id: "toolu_1" })],
      [{ type: "assistant", message: { content: [{ type: "text", text: "no stop reason" }] } }],
      [{ type: "assistant", parent_tool_use_id: null, message: { stop_reason: null, content: [{ type: "text", text: "null" }] } }],
      [endTurn("thinking aloud"), toolUse],
    ];
    for (const events of quiet) {
      const { child, errs, dones } = setup();
      child.stdout.emit("data", Buffer.concat([line(init), ...events.map(line)]));
      vi.advanceTimersByTime(120_000);
      expect(errs).toEqual([]);
      expect(dones).toEqual([]);
      teardown();
    }
    const { child, errs, dones } = setup();
    child.stdout.emit("data", Buffer.concat([line(init), line(endTurn("Done."))]));
    vi.advanceTimersByTime(10_000);
    child.stdout.emit("data", line({ type: "result", subtype: "success", result: "Done." }));
    vi.advanceTimersByTime(60_000);
    expect(errs).toEqual([]);
    expect(dones).toEqual([{ result: "Done.", sessionId: "s-1" }]);
  });

  it("cancel during the result grace clears it and settles only as cancelled", () => {
    const { child, handle, errs, dones } = setup();
    child.stdout.emit("data", Buffer.concat([line(init), line({ type: "result", subtype: "success", result: "Done." })]));
    const cancelled: (string | undefined)[] = [];
    handle.cancel((f) => cancelled.push(f));
    vi.advanceTimersByTime(10_000);
    expect(dones).toEqual([]);
    child.emit("close", null);
    expect(cancelled).toEqual(["Done."]);
    expect(errs).toEqual([]);
  });

  it("cancel after the parent exited (pipe still held) stops the tree and settles cancelled once", () => {
    const { child, handle, errs, dones } = setup();
    child.stdout.emit("data", Buffer.concat([line(init), line(endTurn("Partial."))]));
    child.emit("exit", 0);
    const cancelled: (string | undefined)[] = [];
    handle.cancel((f) => cancelled.push(f));
    expect(killSpy.mock.calls).toEqual([[-4242, "SIGTERM"], [-5001, "SIGTERM"]]);
    vi.advanceTimersByTime(2_000);
    expect(cancelled).toEqual(["Partial."]);
    child.emit("close", 0);
    vi.advanceTimersByTime(60_000);
    expect(cancelled).toHaveLength(1);
    expect(errs).toEqual([]);
    expect(dones).toEqual([]);
  });

  it("a timeout during the post-exit drain settles as the timeout", () => {
    const { child, errs, dones } = setup({ timeoutMs: 60_000 });
    child.stdout.emit("data", line(init));
    vi.advanceTimersByTime(59_000);
    child.emit("exit", 0);
    vi.advanceTimersByTime(1_000); // the timeout
    vi.advanceTimersByTime(1_000); // the drain
    expect(dones).toEqual([]);
    expect(errs.map((e) => e.err.message)).toEqual(["delegate timed out after 1 minutes"]);
  });

  it("the real exit code decides once the process exits: a grace never overrides it", () => {
    // A success `result`, then exit 1 inside the result grace: a failure, not a success.
    let r = setup();
    r.child.stdout.emit("data", Buffer.concat([line(init), line({ type: "result", subtype: "success", result: "Done." })]));
    vi.advanceTimersByTime(4_000);
    r.child.emit("exit", 1);
    r.child.stdout.emit("data", line({ type: "system", subtype: "status" })); // late output rearms no grace
    vi.advanceTimersByTime(2_000);
    expect(r.dones).toEqual([]);
    expect(r.errs.map((e) => e.err.message)).toEqual(["claude exited with code 1 - Done."]);
    teardown();
    // An end_turn, then a clean exit at 29 s with the pipe still held: done, not unconfirmed.
    r = setup();
    r.child.stdout.emit("data", Buffer.concat([line(init), line(endTurn("All done."))]));
    vi.advanceTimersByTime(29_000);
    r.child.emit("exit", 0);
    vi.advanceTimersByTime(30_000);
    expect(r.errs).toEqual([]);
    expect(r.dones).toEqual([{ result: "All done.", sessionId: "s-1" }]);
  });

  it("an error result still fails when the process then exits 0", () => {
    const { child, errs, dones } = setup();
    child.stdout.emit("data", Buffer.concat([line(init), line({ type: "result", is_error: true, result: "API error" })]));
    child.emit("exit", 0);
    child.emit("close", 0);
    expect(dones).toEqual([]);
    expect(errs.map((e) => e.err.message)).toEqual(["claude reported an error - API error"]);
  });

  it("after a cancel or timeout, a grandchild's output no longer extends the drain", () => {
    for (const how of ["cancel", "timeout"] as const) {
      const { child, handle, errs } = setup({ timeoutMs: 60_000 });
      child.stdout.emit("data", line(init));
      child.emit("exit", 0);
      const cancelled: (string | undefined)[] = [];
      if (how === "cancel") handle.cancel((f) => cancelled.push(f));
      // Output every second: before the stop it keeps the drain open (the timeout case), after it, not.
      const stopAt = how === "cancel" ? 0 : 60_000;
      for (let t = 0; t < stopAt + 3_000; t += 900) {
        vi.advanceTimersByTime(900);
        child.stdout.emit("data", Buffer.from("noise\n"));
      }
      expect(how === "cancel" ? cancelled : errs.map((e) => e.err.message)).toEqual(
        how === "cancel" ? [undefined] : ["delegate timed out after 1 minutes"],
      );
      teardown();
    }
  });

  it("after the quit sweep, a late exit or close neither retries a resume nor fires a callback", () => {
    const { children, errs, dones, outputs } = setup({ resume: "old" });
    killAllDelegates();
    children[0]!.emit("exit", 1);
    children[0]!.emit("close", 1);
    vi.advanceTimersByTime(DELEGATE_TIMEOUT_MS);
    expect(children).toHaveLength(1);
    expect([...errs, ...dones, ...outputs]).toEqual([]);
  });

  it("killAllDelegates during the grace SIGKILLs the tree and fires no callback", () => {
    const { child, errs, dones } = setup();
    child.stdout.emit("data", Buffer.concat([line(init), line({ type: "result", subtype: "success", result: "Done." })]));
    killAllDelegates();
    expect(killSpy.mock.calls).toEqual([[-4242, "SIGKILL"], [-5001, "SIGKILL"]]);
    vi.advanceTimersByTime(60_000);
    expect(dones).toEqual([]);
    expect(errs).toEqual([]);
  });
});
