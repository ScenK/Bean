import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { killPendingGroups } from "../src/kill-tree.js";
import { claudeTurnSummary, liveSessionCommand, userTurnLine, startLiveSession, LIVE_SESSION_IDLE_MS, RESUME_REJECTED, type TurnSummary } from "../src/live-session.js";
import { withCliRules } from "../src/agent-rules.js";

// killTree's `ps` snapshot (kill-tree.ts): no descendants unless a test sets one. Never the real
// `ps`, and the SIGKILL backstop is swept after each test, so no real process group is signalled.
const ps = vi.hoisted(() => ({ out: "" }));
vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), execFileSync: () => ps.out }));
// Every test runs with process.kill mocked (a test's own spy reuses this one), and the SIGKILL sweep
// runs under a fresh mock after a test restored its spy: no real process group is ever signalled.
beforeEach(() => { vi.spyOn(process, "kill").mockImplementation(() => true); });
afterEach(() => {
  ps.out = "";
  vi.spyOn(process, "kill").mockImplementation(() => true);
  killPendingGroups();
  vi.mocked(process.kill).mockRestore();
});

describe("liveSessionCommand", () => {
  it("builds the multi-turn stream-json claude invocation with permissions bypassed and the browser on", () => {
    const { command, args } = liveSessionCommand({ projectPath: "/p", prompt: "hi" });
    expect(command).toBe("claude");
    expect(args).toEqual([
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--replay-user-messages",
      "--dangerously-skip-permissions",
      "--chrome",
    ]);
  });

  it("keeps --chrome and --replay-user-messages on a resumed session", () => {
    const { args } = liveSessionCommand({ projectPath: "/p", prompt: "", resume: "3f2a-uuid" });
    expect(args).toContain("--chrome");
    expect(args).toContain("--replay-user-messages");
  });

  it("appends --resume <id> when continuing a session", () => {
    const { args } = liveSessionCommand({ projectPath: "/p", prompt: "hi", resume: "3f2a-uuid" });
    expect(args.slice(-2)).toEqual(["--resume", "3f2a-uuid"]);
  });

  it("appends --model verbatim when set", () => {
    const { args } = liveSessionCommand({ projectPath: "/p", prompt: "hi", model: "sonnet" });
    expect(args.slice(-2)).toEqual(["--model", "sonnet"]);
  });
});

describe("userTurnLine", () => {
  it("emits one newline-terminated stream-json user message", () => {
    const line = userTurnLine("fix the bug");
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "fix the bug" }] },
    });
  });
});

describe("claudeTurnSummary", () => {
  it("an error result is a failed turn, never an answer (#1455)", () => {
    expect(claudeTurnSummary({ type: "result", subtype: "error_during_execution", is_error: true, result: "" })?.failed).toBe("error_during_execution");
    expect(claudeTurnSummary({ type: "result", is_error: true, result: "API Error: 500" })?.failed).toBe("API Error: 500");
    expect(claudeTurnSummary({ type: "result", subtype: "success", result: "ok" })?.failed).toBeUndefined();
  });

  it("extracts result, duration, and cost from a result event", () => {
    expect(claudeTurnSummary({ type: "result", result: "done", duration_ms: 1200, total_cost_usd: 0.004 }))
      .toEqual({ result: "done", durationMs: 1200, costUsd: 0.004 });
  });

  it("tolerates a result event missing optional fields", () => {
    expect(claudeTurnSummary({ type: "result" })).toEqual({ result: "", durationMs: undefined, costUsd: undefined });
  });

  it("returns undefined for non-result events", () => {
    expect(claudeTurnSummary({ type: "assistant" })).toBeUndefined();
    expect(claudeTurnSummary(null)).toBeUndefined();
  });
});

function fakeChild(): {
  child: ChildProcess; stdin: PassThrough; stdout: PassThrough; stderr: PassThrough;
  emit: (ev: string, ...a: unknown[]) => void;
} {
  const child = new EventEmitter() as unknown as ChildProcess & EventEmitter;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, { stdin, stdout, stderr, pid: 4242, kill: vi.fn() });
  return { child, stdin, stdout, stderr, emit: (ev, ...a) => child.emit(ev, ...a) };
}

describe("startLiveSession", () => {
  it("writes the opening prompt (with git trailer) as the first stdin turn", () => {
    const f = fakeChild();
    const written: string[] = [];
    f.stdin.on("data", (c: Buffer) => written.push(c.toString("utf8")));
    startLiveSession({ projectPath: "/p", prompt: "investigate" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: () => {} }, () => f.child);
    const first = JSON.parse(written.join("").split("\n")[0]!);
    expect(first.message.content[0].text).toBe(withCliRules("investigate", "live"));
    expect(first.message.content[0].text).not.toContain("FAILED:");
  });

  it("asks a desktop (fileLinks) session for file:// links in the opening turn", () => {
    const f = fakeChild();
    const written: string[] = [];
    f.stdin.on("data", (c: Buffer) => written.push(c.toString("utf8")));
    startLiveSession({ projectPath: "/p", prompt: "investigate", fileLinks: true }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: () => {} }, () => f.child);
    const first = JSON.parse(written.join("").split("\n")[0]!);
    expect(first.message.content[0].text).toBe(withCliRules("investigate", "live", { fileLinks: true }));
  });

  it("streams assistant tail lines and per-turn summaries, and send() writes further turns", () => {
    const f = fakeChild();
    // Attach the stdin listener before startLiveSession's constructor write, same as the
    // opening-prompt test above — a PassThrough only replays buffered writes to a listener
    // added after the fact on a later tick, so a listener attached post-hoc would miss it.
    const written: string[] = [];
    f.stdin.on("data", (c: Buffer) => written.push(c.toString("utf8")));
    const outputs: string[] = [];
    const turns: unknown[] = [];
    const handle = startLiveSession({ projectPath: "/p", prompt: "go" }, { onOutput: (l) => outputs.push(l), onTurnComplete: (s) => turns.push(s), onExit: () => {} }, () => f.child);
    f.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "looking" }] } }) + "\n");
    f.stdout.write(JSON.stringify({ type: "result", result: "found it", duration_ms: 10 }) + "\n");
    expect(outputs).toEqual(["looking"]);
    expect(turns).toEqual([{ result: "found it", durationMs: 10, costUsd: undefined }]);
    handle.send("next hint");
    const lines = written.join("").split("\n").filter((l) => l.trim());
    expect(JSON.parse(lines[lines.length - 1]!).message.content[0].text).toBe("next hint");
  });

  it("frameTurn wraps each sent turn as it's written, never the opening prompt (#1451)", () => {
    const f = fakeChild();
    const written: string[] = [];
    f.stdin.on("data", (c: Buffer) => written.push(c.toString("utf8")));
    const handle = startLiveSession({ projectPath: "/p", prompt: "go", frameTurn: (t) => `[delta]\n\n${t}` },
      { onOutput: () => {}, onTurnComplete: () => {}, onExit: () => {} }, () => f.child);
    handle.send("next");
    const texts = written.join("").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l).message.content[0].text as string);
    expect(texts[0]).not.toContain("[delta]");
    expect(texts.at(-1)).toBe("[delta]\n\nnext");
  });

  it("onText carries an assistant message's prose without tool lines, and is silent while stopping", () => {
    const f = fakeChild();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const outputs: string[] = [];
    const texts: string[] = [];
    const handle = startLiveSession({ projectPath: "/p", prompt: "go" }, {
      onOutput: (l) => outputs.push(l), onText: (t) => texts.push(t), onTurnComplete: () => {}, onExit: () => {},
    }, () => f.child);
    const say = (content: object[]): void => { f.stdout.write(JSON.stringify({ type: "assistant", message: { content } }) + "\n"); };
    say([{ type: "text", text: "Checking." }, { type: "tool_use", name: "Bash" }]);
    say([{ type: "tool_use", name: "Read" }]);
    expect(outputs).toEqual(["Checking. · ▸ Bash", "▸ Read"]);
    expect(texts).toEqual(["Checking."]);
    handle.stop();
    say([{ type: "text", text: "late" }]);
    expect(texts).toEqual(["Checking."]);
    killSpy.mockRestore();
  });

  it("stop() SIGTERMs the process group and close then reports a clean exit", () => {
    const f = fakeChild();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    let exitErr: Error | undefined | null = null;
    const handle = startLiveSession({ projectPath: "/p", prompt: "go" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: (e) => { exitErr = e; } }, () => f.child);
    handle.stop();
    expect(killSpy).toHaveBeenCalledWith(-4242, "SIGTERM");
    f.emit("close", null);
    expect(exitErr).toBeUndefined();
    killSpy.mockRestore();
  });

  it("stop() reaps a tool the agent backgrounded in its own group: SIGTERM now, SIGKILL after 5s even once claude closed", () => {
    vi.useFakeTimers();
    const f = fakeChild();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const exits: (Error | undefined)[] = [];
    const handle = startLiveSession({ projectPath: "/p", prompt: "go" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: (e) => exits.push(e) }, () => f.child);
    ps.out = "4242 1 4242\n900 4242 900\n901 900 900\n"; // e.g. a test Electron and its helper
    handle.stop();
    expect(killSpy).toHaveBeenCalledWith(-4242, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(-900, "SIGTERM");
    f.emit("close", null);
    expect(exits).toEqual([undefined]);
    vi.advanceTimersByTime(5_000);
    expect(killSpy).toHaveBeenCalledWith(-900, "SIGKILL");
    killSpy.mockRestore();
    vi.useRealTimers();
  });

  it("a non-zero exit without stop() reports an error", () => {
    const f = fakeChild();
    let exitErr: Error | undefined;
    startLiveSession({ projectPath: "/p", prompt: "go" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: (e) => { exitErr = e; } }, () => f.child);
    f.emit("close", 1);
    expect(exitErr?.message).toContain("code 1");
  });

  it("a signal-killed exit with no stop() call reports an error, not a clean end", () => {
    const f = fakeChild();
    let exitErr: Error | undefined | null = null;
    startLiveSession({ projectPath: "/p", prompt: "go" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: (e) => { exitErr = e; } }, () => f.child);
    // An external kill (an operator's `kill -9`, an OOM reaper) — not our own stop() path.
    // Node reports this the same way (code: null) as our own SIGTERM/SIGKILL escalation;
    // only `stopping` tells them apart.
    f.emit("close", null, "SIGKILL");
    expect(exitErr).toBeInstanceOf(Error);
    expect(exitErr?.message).toContain("SIGKILL");
  });

  it("drains stderr and includes its tail in a non-zero exit's error", () => {
    const f = fakeChild();
    let exitErr: Error | undefined;
    startLiveSession({ projectPath: "/p", prompt: "go" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: (e) => { exitErr = e; } }, () => f.child);
    f.stderr.write("some warning\nfatal: something broke\n");
    f.emit("close", 1);
    expect(exitErr?.message).toContain("code 1");
    expect(exitErr?.message).toContain("fatal: something broke");
  });

  it("draining stderr never crashes or blocks a clean exit", () => {
    const f = fakeChild();
    let exitErr: Error | undefined | null = null;
    startLiveSession({ projectPath: "/p", prompt: "go" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: (e) => { exitErr = e; } }, () => f.child);
    // A long-lived session can accumulate far more than the 4000-char tail buffer keeps.
    f.stderr.write("x".repeat(10_000));
    f.emit("close", 0);
    expect(exitErr).toBeUndefined();
  });

  it("kills the session after the idle timeout", () => {
    vi.useFakeTimers();
    const f = fakeChild();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    startLiveSession({ projectPath: "/p", prompt: "go" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: () => {} }, () => f.child, 1000);
    vi.advanceTimersByTime(1001);
    expect(killSpy).toHaveBeenCalledWith(-4242, "SIGTERM");
    killSpy.mockRestore();
    vi.useRealTimers();
  });
});

describe("startLiveSession resume", () => {
  const rejection = JSON.stringify({ type: "result", is_error: true, result: "", errors: ["No conversation found"] }) + "\n";

  for (const code of [0, 1]) {
    it(`a resumed session that exits (code ${code}) before init reports the explicit failure, not a turn`, () => {
      const f = fakeChild();
      const spawn = vi.fn(() => f.child);
      const onExit = vi.fn();
      const onTurnComplete = vi.fn();
      startLiveSession({ projectPath: "/p", prompt: "go", resume: "s1" }, { onOutput: () => {}, onTurnComplete, onExit }, spawn);
      f.stdout.write(rejection);
      f.emit("close", code, null);
      expect(onTurnComplete).not.toHaveBeenCalled();
      expect(onExit).toHaveBeenCalledWith(new Error(RESUME_REJECTED));
      expect(spawn).toHaveBeenCalledTimes(1); // no fresh fallback
    });
  }

  it("a lazy resume (no prompt) spawns nothing until the first send, then opens with that text", () => {
    const f = fakeChild();
    const written: string[] = [];
    f.stdin.on("data", (c: Buffer) => written.push(c.toString("utf8")));
    const spawn = vi.fn(() => f.child);
    const onTurnStart = vi.fn();
    const h = startLiveSession({ projectPath: "/p", prompt: "", resume: "s1" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: () => {}, onTurnStart }, spawn);
    expect(spawn).not.toHaveBeenCalled();
    expect(h.pid).toBeUndefined();
    h.send("what changed?");
    expect(onTurnStart).toHaveBeenCalledTimes(1); // no earlier result to relight from: the send is the turn's start
    expect(spawn).toHaveBeenCalledWith("claude", expect.arrayContaining(["--resume", "s1"]), "/p");
    expect(h.pid).toBe(4242);
    const first = JSON.parse(written.join("").split("\n")[0]!);
    expect(first.message.content[0].text).toBe(withCliRules("what changed?", "live"));
    h.send("and then?");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(onTurnStart).toHaveBeenCalledTimes(1); // a mid-turn send isn't another turn start
  });

  it("a lazy resume rejected on its first send fails with RESUME_REJECTED and never starts fresh", () => {
    const f = fakeChild();
    const spawn = vi.fn(() => f.child);
    const onExit = vi.fn();
    const h = startLiveSession({ projectPath: "/p", prompt: "", resume: "s1" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit }, spawn);
    h.send("hi");
    f.stdout.write(rejection);
    f.emit("close", 1, null);
    expect(onExit).toHaveBeenCalledWith(new Error(RESUME_REJECTED));
    h.send("again");
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("a lazy resume that idles out or is stopped before any send ends cleanly with no spawn", () => {
    vi.useFakeTimers();
    const spawn = vi.fn();
    const idle = vi.fn();
    startLiveSession({ projectPath: "/p", prompt: "", resume: "s1" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: idle }, spawn, 1000);
    vi.advanceTimersByTime(1001);
    expect(idle).toHaveBeenCalledWith(undefined);
    const stopped = vi.fn();
    startLiveSession({ projectPath: "/p", prompt: "", resume: "s1" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: stopped }, spawn).stop();
    expect(stopped).toHaveBeenCalledWith(undefined);
    expect(spawn).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("after init, a resumed session behaves like any other", () => {
    const f = fakeChild();
    const onExit = vi.fn();
    const onTurnComplete = vi.fn();
    startLiveSession({ projectPath: "/p", prompt: "go", resume: "s1" }, { onOutput: () => {}, onTurnComplete, onExit }, () => f.child);
    f.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }) + "\n");
    f.stdout.write(JSON.stringify({ type: "result", result: "where things stand" }) + "\n");
    f.emit("close", 0, null);
    expect(onTurnComplete).toHaveBeenCalledWith(expect.objectContaining({ result: "where things stand" }));
    expect(onExit).toHaveBeenCalledWith(undefined);
  });
});

describe("startLiveSession onSessionId", () => {
  const init = (id: string): string => JSON.stringify({ type: "system", subtype: "init", session_id: id }) + "\n";
  const start = (resume?: string) => {
    const f = fakeChild();
    const ids: string[] = [];
    startLiveSession(
      { projectPath: "/p", prompt: "go", ...(resume ? { resume } : {}) },
      { onOutput: () => {}, onTurnComplete: () => {}, onExit: () => {}, onSessionId: (id) => ids.push(id) },
      () => f.child,
    );
    return { f, ids };
  };

  it("fires once from system/init; a later turn's init doesn't re-fire it", () => {
    const { f, ids } = start();
    f.stdout.write(init("sess-a"));
    f.stdout.write(JSON.stringify({ type: "result", result: "ok" }) + "\n");
    f.stdout.write(init("sess-a"));
    expect(ids).toEqual(["sess-a"]);
  });

  it("a resume fires with the matching id only; a rejected or mismatched resume never fires", () => {
    const ok = start("sess-a");
    ok.f.stdout.write(init("sess-a"));
    expect(ok.ids).toEqual(["sess-a"]);

    const rejected = start("sess-a");
    rejected.f.stdout.write(JSON.stringify({ type: "result", is_error: true, session_id: "sess-a" }) + "\n");
    rejected.f.emit("close", 1, null);
    expect(rejected.ids).toEqual([]);

    const other = start("sess-a");
    other.f.stdout.write(init("sess-b"));
    expect(other.ids).toEqual([]);
  });

  it("a throwing callback doesn't break the session", () => {
    const f = fakeChild();
    const turns: unknown[] = [];
    startLiveSession(
      { projectPath: "/p", prompt: "go" },
      { onOutput: () => {}, onTurnComplete: (t) => turns.push(t), onExit: () => {}, onSessionId: () => { throw new Error("db"); } },
      () => f.child,
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.stdout.write(init("sess-a"));
    f.stdout.write(JSON.stringify({ type: "result", result: "ok" }) + "\n");
    warn.mockRestore();
    expect(turns).toHaveLength(1);
  });
});

describe("startLiveSession onTurnStart", () => {
  const ev = (o: object): string => JSON.stringify(o) + "\n";
  const init = ev({ type: "system", subtype: "init", session_id: "s1" });
  const assistant = ev({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } });
  const result = ev({ type: "result", result: "ok" });
  const start = (resume?: string) => {
    const f = fakeChild();
    const onTurnStart = vi.fn();
    const handle = startLiveSession(
      { projectPath: "/p", prompt: "go", ...(resume ? { resume } : {}) },
      { onOutput: () => {}, onTurnStart, onTurnComplete: () => {}, onExit: () => {} },
      () => f.child,
    );
    return { f, onTurnStart, handle };
  };

  it("fires once, on the init that opens a queued turn after a result", () => {
    const { f, onTurnStart } = start();
    f.stdout.write(init + assistant + result);
    expect(onTurnStart).not.toHaveBeenCalled(); // the opening turn already lit typing
    f.stdout.write(init + assistant + result);
    expect(onTurnStart).toHaveBeenCalledTimes(1);
  });

  it("falls back to the first assistant event when no init follows the result", () => {
    const { f, onTurnStart } = start();
    f.stdout.write(init + result + assistant + assistant);
    expect(onTurnStart).toHaveBeenCalledTimes(1);
  });

  it("ignores other events after a result (system/thinking_tokens)", () => {
    const { f, onTurnStart } = start();
    f.stdout.write(init + result + ev({ type: "system", subtype: "thinking_tokens" }));
    expect(onTurnStart).not.toHaveBeenCalled();
  });

  it("a resume rejected before init never fires it", () => {
    const { f, onTurnStart } = start("s1");
    f.stdout.write(ev({ type: "result", is_error: true, result: "" }) + assistant);
    f.emit("close", 1, null);
    expect(onTurnStart).not.toHaveBeenCalled();
  });

  it("never fires after stop()", () => {
    const { f, onTurnStart, handle } = start();
    f.stdout.write(init);
    handle.stop();
    f.stdout.write(result + init + assistant);
    expect(onTurnStart).not.toHaveBeenCalled();
  });
});

describe("startLiveSession onConsumed", () => {
  const ev = (o: object): string => JSON.stringify(o) + "\n";
  const init = ev({ type: "system", subtype: "init", session_id: "s1" });
  const replay = ev({ type: "user", isReplay: true, message: { role: "user", content: [{ type: "text", text: "hint" }] } });
  const start = (resume?: string) => {
    const f = fakeChild();
    const onConsumed = vi.fn();
    const outputs: string[] = [];
    const onText = vi.fn();
    const handle = startLiveSession(
      { projectPath: "/p", prompt: "go", ...(resume ? { resume } : {}) },
      { onOutput: (l) => outputs.push(l), onText, onConsumed, onTurnComplete: () => {}, onExit: () => {} },
      () => f.child,
    );
    return { f, onConsumed, outputs, onText, handle };
  };

  it("a replay echo fires onConsumed(1) and reaches neither onOutput nor onText", () => {
    const { f, onConsumed, outputs, onText } = start();
    f.stdout.write(init + replay + replay);
    expect(onConsumed.mock.calls).toEqual([[1], [1]]);
    expect(outputs).toEqual([]);
    expect(onText).not.toHaveBeenCalled();
  });

  it("tool-result and interrupt-notice user events (no isReplay) don't fire it", () => {
    const { f, onConsumed } = start();
    f.stdout.write(init
      + ev({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } })
      + ev({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }));
    expect(onConsumed).not.toHaveBeenCalled();
  });

  it("a resumed session reports the replay after init (claude emits init first)", () => {
    const { f, onConsumed } = start("s1");
    f.stdout.write(init + replay);
    expect(onConsumed.mock.calls).toEqual([[1]]);
  });

  it("never fires while stopping or after exit", () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const a = start();
    a.f.stdout.write(init);
    a.handle.stop();
    a.f.stdout.write(replay);
    expect(a.onConsumed).not.toHaveBeenCalled();
    killSpy.mockRestore();

    const b = start();
    b.f.stdout.write(init);
    b.f.emit("close", 0, null);
    b.f.stdout.write(replay);
    expect(b.onConsumed).not.toHaveBeenCalled();
  });
});

describe("startLiveSession interrupt", () => {
  const ev = (o: object): string => JSON.stringify(o) + "\n";
  const start = () => {
    const f = fakeChild();
    const written: string[] = [];
    f.stdin.on("data", (c: Buffer) => written.push(c.toString("utf8")));
    const turns: TurnSummary[] = [];
    const exits: (Error | undefined)[] = [];
    const handle = startLiveSession(
      { projectPath: "/p", prompt: "go" },
      { onOutput: () => {}, onTurnComplete: (s) => turns.push(s), onExit: (e) => exits.push(e) },
      () => f.child,
    );
    const controls = () => written.join("").split("\n").filter((l) => l.includes("control_request")).map((l) => JSON.parse(l));
    return { f, handle, turns, exits, controls };
  };

  it("writes exactly one control line while a turn runs; the error_during_execution result is interrupted", async () => {
    const h = start();
    expect(h.handle.interrupt()).toBe(true);
    expect(h.handle.interrupt()).toBe(true); // repeat press: no second line
    await new Promise((r) => setImmediate(r));
    expect(h.controls()).toHaveLength(1);
    expect(h.controls()[0]).toMatchObject({ type: "control_request", request: { subtype: "interrupt" } });
    expect(typeof h.controls()[0].request_id).toBe("string");
    h.f.stdout.write(ev({ type: "result", subtype: "error_during_execution", duration_ms: 5 }));
    expect(h.turns).toEqual([{ result: "", durationMs: 5, costUsd: undefined, interrupted: true }]);
    expect(h.exits).toEqual([]); // the session stays
  });

  it("returns false when idle, before a lazy open, and after stop()", () => {
    const h = start();
    h.f.stdout.write(ev({ type: "result", subtype: "success", result: "ok" }));
    expect(h.handle.interrupt()).toBe(false);
    h.handle.send("next");
    expect(h.handle.interrupt()).toBe(true);

    const lazy = startLiveSession({ projectPath: "/p", prompt: "" }, { onOutput: () => {}, onTurnComplete: () => {}, onExit: () => {} }, () => fakeChild().child);
    expect(lazy.interrupt()).toBe(false);

    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const s = start();
    s.handle.stop();
    expect(s.handle.interrupt()).toBe(false);
    killSpy.mockRestore();
  });

  it("a turn that finished before the interrupt landed stays a normal summary; the flag never leaks", () => {
    const h = start();
    h.handle.interrupt();
    h.f.stdout.write(ev({ type: "result", subtype: "success", result: "done" }));
    h.handle.send("next");
    h.f.stdout.write(ev({ type: "result", subtype: "error_during_execution" }));
    expect(h.turns.map((t) => t.interrupted)).toEqual([undefined, undefined]);
  });
});
