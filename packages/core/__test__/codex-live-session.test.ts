import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX_SIGNED_OUT, CODEX_THREAD_BUSY, CODEX_THREAD_MISMATCH, startCodexLiveSession } from "../src/codex-live-session.js";
import { killPendingGroups } from "../src/kill-tree.js";
import { withCliRules } from "../src/agent-rules.js";
import { TURN_QUEUE_LIMIT } from "../src/turn-live-session.js";
import { RESUME_REJECTED, type TurnSummary } from "../src/live-session.js";

// killTree's `ps` snapshot (kill-tree.ts): no descendants.
vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), execFileSync: () => "" }));

const TID = "019a6b1e-7c3d-7f00-9a1b-2c3d4e5f6a7b";

interface Fake { child: ChildProcess; stdout: PassThrough; stderr: PassThrough; args: string[]; pid: number }

function harness(opts: { resume?: string; idleMs?: number; prompt?: string; fileLinks?: boolean; frameTurn?: (t: string) => string } = {}) {
  const spawned: Fake[] = [];
  let pid = 100;
  const spawnFn = (command: string, args: string[]): ChildProcess => {
    expect(command).toBe("codex");
    const child = new EventEmitter() as unknown as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdout, stderr, pid: ++pid, kill: vi.fn() });
    spawned.push({ child, stdout, stderr, args, pid });
    return child;
  };
  const outputs: string[] = [];
  const texts: string[] = [];
  const turns: TurnSummary[] = [];
  const exits: (Error | undefined)[] = [];
  const ids: string[] = [];
  const consumed: number[] = [];
  const hooks: { onTurn?: (s: TurnSummary) => void; turnStarts: number } = { turnStarts: 0 };
  let clock = 0;
  const handle = startCodexLiveSession(
    { cli: "codex", projectPath: "/p", prompt: opts.prompt ?? "go", ...(opts.resume ? { resume: opts.resume } : {}), ...(opts.fileLinks ? { fileLinks: true } : {}), ...(opts.frameTurn ? { frameTurn: opts.frameTurn } : {}) },
    {
      onOutput: (l) => outputs.push(l), onText: (t) => texts.push(t), onExit: (e) => exits.push(e), onSessionId: (id) => ids.push(id),
      onTurnStart: () => { hooks.turnStarts++; },
      onConsumed: (n) => consumed.push(n),
      onTurnComplete: (s) => { turns.push(s); hooks.onTurn?.(s); },
    },
    spawnFn, opts.idleMs ?? 60_000, () => clock,
  );
  const last = (): Fake => spawned.at(-1)!;
  const emit = (ev: object, f: Fake = last()): void => { f.stdout.write(JSON.stringify(ev) + "\n"); };
  const close = async (code: number | null, f: Fake = last()): Promise<void> => {
    await new Promise((r) => setImmediate(r)); // let stream data land before close
    f.child.emit("close", code);
  };
  const completeTurn = async (text: string, f: Fake = last(), tid = TID): Promise<void> => {
    emit({ type: "thread.started", thread_id: tid }, f);
    emit({ type: "turn.started" }, f);
    emit({ type: "item.completed", item: { type: "agent_message", text } }, f);
    emit({ type: "turn.completed", usage: {} }, f);
    clock += 6100;
    await close(0, f);
  };
  return { handle, spawned, last, emit, close, completeTurn, outputs, texts, turns, exits, ids, hooks, consumed };
}

let killSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => { killSpy = vi.spyOn(process, "kill").mockImplementation(() => true); });
// The stop's SIGKILL escalation outlives the test: sweep it while process.kill is still mocked.
afterEach(() => { killPendingGroups(); killSpy.mockRestore(); vi.useRealTimers(); });

describe("startCodexLiveSession", () => {
  it("reports each agent message's prose via onText, without the ▸ shell line; silent while stopping", async () => {
    const h = harness();
    h.emit({ type: "thread.started", thread_id: TID });
    h.emit({ type: "item.completed", item: { type: "agent_message", text: " Looking. " } });
    h.emit({ type: "item.completed", item: { type: "command_execution", command: "ls" } });
    await new Promise((r) => setImmediate(r));
    expect(h.texts).toEqual(["Looking."]);
    expect(h.outputs).toEqual(["Looking.", "▸ shell"]);
    h.handle.stop();
    h.emit({ type: "item.completed", item: { type: "agent_message", text: "late" } });
    await new Promise((r) => setImmediate(r));
    expect(h.texts).toEqual(["Looking."]);
  });

  it("onText is silent after a resume mismatch", async () => {
    const h = harness({ resume: TID });
    h.emit({ type: "thread.started", thread_id: "019a6b1e-0000-7f00-9a1b-2c3d4e5f6a7b" });
    h.emit({ type: "item.completed", item: { type: "agent_message", text: "other session" } });
    await new Promise((r) => setImmediate(r));
    expect(h.texts).toEqual([]);
  });

  it("asks a desktop (fileLinks) session for file:// links on the opening turn only", async () => {
    const h = harness({ fileLinks: true });
    expect(h.spawned[0]!.args.at(-1)).toBe(withCliRules("go", "live", { fileLinks: true }));
    await h.completeTurn("ok");
    h.handle.send("next");
    expect(h.spawned[1]!.args.at(-1)).toBe("next");
  });

  it("runs a fresh turn, then resumes the emitted thread — `--` before the prompt, no FAILED sentinel", async () => {
    const h = harness();
    expect(h.spawned[0]!.args.slice(0, 4)).toEqual(["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check"]);
    expect(h.spawned[0]!.args.at(-2)).toBe("--");
    expect(h.spawned[0]!.args.at(-1)).toBe(withCliRules("go", "live"));
    expect(h.spawned[0]!.args.at(-1)).not.toContain("FAILED:");
    await h.completeTurn("found it");
    expect(h.turns).toEqual([{ result: "found it", durationMs: 6100 }]);
    expect(h.handle.send("next")).toBe(true);
    expect(h.spawned[1]!.args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(h.spawned[1]!.args.slice(-3)).toEqual(["--", TID, "next"]);
    await h.completeTurn("again");
    expect(h.ids).toEqual([TID]); // once per session, not per turn
  });

  it("a send() from inside onTurnComplete starts exactly one next turn; queued turns fire onTurnStart", async () => {
    const h = harness();
    h.hooks.onTurn = () => { h.handle.send("a"); h.handle.send("b"); };
    await h.completeTurn("one");
    expect(h.spawned).toHaveLength(2);
    expect(h.spawned[1]!.args.at(-1)).toBe("a");
    h.hooks.onTurn = undefined;
    await h.completeTurn("two");
    expect(h.spawned).toHaveLength(3);
    expect(h.spawned[2]!.args.at(-1)).toBe("b");
    expect(h.hooks.turnStarts).toBe(3);
  });

  it("frameTurn runs at each sent turn's spawn — a merged queue framed once, past TURN_QUEUE_LIMIT — never on the opening prompt (#1451)", async () => {
    const framed: string[] = [];
    const big = "d".repeat(TURN_QUEUE_LIMIT * 3);
    const h = harness({ frameTurn: (t) => { framed.push(t); return `${big}\n\n${t}`; } });
    expect(h.spawned[0]!.args.at(-1)).toBe(withCliRules("go", "live"));
    expect(h.handle.send("a")).toBe(true);
    expect(h.handle.send("b")).toBe(true);
    expect(framed).toEqual([]); // queued, not yet dispatched
    await h.completeTurn("one");
    expect(framed).toEqual(["a\n\nb"]);
    expect(h.spawned[1]!.args.at(-1)).toBe(`${big}\n\na\n\nb`);
    await h.completeTurn("two");
    h.handle.send("c"); // idle: dispatched inside send
    expect(framed).toEqual(["a\n\nb", "c"]);
    expect(h.spawned[2]!.args.at(-1)).toBe(`${big}\n\nc`);
  });

  it("a synchronous spawn failure on a sent or queued turn ends the session with that error — never throws (#1451)", async () => {
    for (const queued of [false, true]) {
      const h = harness();
      const spawnErr = new Error("The argument 'args[3]' must be a string without null bytes.");
      if (!queued) await h.completeTurn("one"); // idle: the send spawns its turn itself
      else expect(h.handle.send("queued")).toBe(true);
      const real = h.spawned.length;
      // Every later spawn throws, as node's spawn does on a NUL byte in an argument.
      (h as unknown as { spawned: unknown[] }).spawned.push = () => { throw spawnErr; };
      if (!queued) expect(() => h.handle.send("next\u0000")).not.toThrow();
      else await h.completeTurn("one", h.spawned[real - 1]);
      expect(h.exits).toEqual([spawnErr]);
    }
  });

  it("onConsumed: 1 for the opening turn, the accepted-send count at a merged turn's spawn", async () => {
    const h = harness();
    expect(h.consumed).toEqual([1]);
    expect(h.handle.send("a")).toBe(true);
    expect(h.handle.send("b")).toBe(true);
    expect(h.handle.send("x".repeat(TURN_QUEUE_LIMIT))).toBe(false); // refused: adds nothing
    expect(h.handle.send("c")).toBe(true);
    expect(h.consumed).toEqual([1]); // nothing until the merged turn spawns
    await h.completeTurn("one");
    expect(h.consumed).toEqual([1, 3]);
    await h.completeTurn("two");
    expect(h.handle.send("d")).toBe(true); // idle send: its own turn
    expect(h.consumed).toEqual([1, 3, 1]);
  });

  it("onConsumed: a lazy first send counts 1; a spawn that throws emits nothing; stop drops the queue", async () => {
    const lazy = harness({ prompt: "", resume: TID });
    expect(lazy.consumed).toEqual([]);
    lazy.handle.send("hi");
    expect(lazy.consumed).toEqual([1]);

    const exits: (Error | undefined)[] = [];
    const throwing = startCodexLiveSession(
      { cli: "codex", projectPath: "/p", prompt: "" },
      { onOutput: () => {}, onTurnComplete: () => {}, onExit: (e) => exits.push(e), onConsumed: () => { throw new Error("must not fire"); } },
      () => { throw new Error("spawn failed"); },
    );
    expect(() => throwing.send("hi")).not.toThrow(); // ends the session instead (#1451)
    expect(exits.map((e) => e?.message)).toEqual(["spawn failed"]);

    const h = harness();
    h.handle.send("queued");
    h.handle.stop();
    h.spawned[0]!.child.emit("close", 1);
    expect(h.consumed).toEqual([1]);
    expect(h.spawned).toHaveLength(1);
  });

  it("renders a shell command as `▸ shell`, never the raw command", async () => {
    const h = harness();
    h.emit({ type: "thread.started", thread_id: TID });
    h.emit({ type: "item.completed", item: { type: "command_execution", command: "/bin/zsh -lc 'cat /Users/x/secret'" } });
    h.emit({ type: "item.completed", item: { type: "agent_message", text: "done" } });
    await new Promise((r) => setImmediate(r));
    expect(h.outputs).toEqual(["▸ shell", "done"]);
  });

  it("merges messages sent mid-turn into one next turn, spawned only after close, and refuses overflow", async () => {
    const h = harness();
    expect(h.handle.send("a")).toBe(true);
    expect(h.handle.send("b")).toBe(true);
    expect(h.handle.send("x".repeat(TURN_QUEUE_LIMIT))).toBe(false);
    expect(h.spawned).toHaveLength(1);
    expect(h.handle.pid).toBe(h.spawned[0]!.pid);
    await h.completeTurn("one");
    expect(h.spawned).toHaveLength(2);
    expect(h.spawned[1]!.args.at(-1)).toBe("a\n\nb");
    expect(h.handle.pid).toBe(h.spawned[1]!.pid);
  });

  it("stop mid-turn SIGINTs the group, then SIGKILLs after 5s; no turn footer, clean exit after close", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.emit({ type: "thread.started", thread_id: TID });
    h.handle.send("queued");
    h.handle.stop();
    expect(killSpy).toHaveBeenCalledWith(-h.spawned[0]!.pid, "SIGINT");
    vi.advanceTimersByTime(5_000);
    expect(killSpy).toHaveBeenCalledWith(-h.spawned[0]!.pid, "SIGKILL");
    h.spawned[0]!.child.emit("close", 1);
    expect(h.turns).toEqual([]);
    expect(h.exits).toEqual([undefined]);
    expect(h.spawned).toHaveLength(1); // the queued text was dropped
  });

  it("stop between turns ends at once; idle expiry ends it too", async () => {
    const h = harness();
    await h.completeTurn("one");
    h.handle.stop();
    expect(h.exits).toEqual([undefined]);

    vi.useFakeTimers();
    const hung = harness({ idleMs: 1_000 });
    vi.advanceTimersByTime(1_000); // a silent turn still idles out (SIGINT), ending on close
    expect(killSpy).toHaveBeenCalledWith(-hung.spawned[0]!.pid, "SIGINT");
    hung.last().child.emit("close", 1);
    expect(hung.exits).toEqual([undefined]);

    const idle = harness({ idleMs: 1_000 });
    idle.emit({ type: "thread.started", thread_id: TID });
    idle.emit({ type: "turn.completed" });
    await vi.advanceTimersByTimeAsync(0);
    idle.last().child.emit("close", 0);
    vi.advanceTimersByTime(1_000);
    expect(idle.exits).toEqual([undefined]);
  });

  it("a fresh turn 1 that dies before thread.started ends the session; a later failure stays bound", async () => {
    const dead = harness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    dead.last().stderr.write("boom at /Users/x/secret\n");
    await dead.close(1);
    expect(dead.exits[0]?.message).toBe("codex exited with code 1"); // stderr never reaches chat
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();

    const h = harness();
    await h.completeTurn("one");
    h.handle.send("two");
    h.emit({ type: "thread.started", thread_id: TID });
    h.emit({ type: "turn.failed", error: { message: "model overloaded" } });
    await h.close(1);
    expect(h.turns.at(-1)).toMatchObject({ result: "", failed: "model overloaded" });
    expect(h.exits).toEqual([]);
    expect(h.handle.send("three")).toBe(true);
    expect(h.spawned).toHaveLength(3);
  });

  it("interrupt mid-turn reports an interrupted turn, keeps the session, and drains the queue", async () => {
    vi.useFakeTimers();
    const h = harness();
    expect(h.handle.interrupt()).toBe(true); // before thread.started: still a running turn
    h.emit({ type: "thread.started", thread_id: TID });
    h.handle.send("queued");
    await vi.advanceTimersByTimeAsync(0);
    expect(killSpy).toHaveBeenCalledWith(-h.spawned[0]!.pid, "SIGINT");
    h.last().stderr.write("killed\n");
    h.spawned[0]!.child.emit("close", 130);
    expect(h.turns).toEqual([{ result: "", durationMs: 0, interrupted: true }]);
    expect(h.exits).toEqual([]);
    expect(h.spawned).toHaveLength(2); // the queued text ran as the next turn, resuming the thread
    expect(h.spawned[1]!.args.slice(-3)).toEqual(["--", TID, "queued"]);
    vi.useRealTimers();
    await h.completeTurn("next", h.spawned[1]!);
    expect(h.turns.at(-1)).toEqual({ result: "next", durationMs: 6100 }); // no leak into turn 2
    expect(h.handle.interrupt()).toBe(false); // idle between turns
  });

  it("interrupt after the turn completed keeps the normal summary", async () => {
    const h = harness();
    h.emit({ type: "thread.started", thread_id: TID });
    h.emit({ type: "item.completed", item: { type: "agent_message", text: "done" } });
    h.emit({ type: "turn.completed", usage: {} });
    await new Promise((r) => setImmediate(r));
    h.handle.interrupt();
    await h.close(130);
    expect(h.turns).toEqual([{ result: "done", durationMs: 0 }]);
  });

  it("interrupting a fresh turn 1 before its thread id ends the session cleanly", async () => {
    const h = harness();
    h.handle.interrupt();
    await h.close(130);
    expect(h.turns).toEqual([]);
    expect(h.exits).toEqual([undefined]);
  });

  it("an auth failure renders the signed-out message", async () => {
    const h = harness();
    h.last().stderr.write("Error: 401 Unauthorized\n");
    await h.close(1);
    expect(h.exits[0]?.message).toBe(CODEX_SIGNED_OUT);
  });

  it("a thread held by another codex (e.g. a TUI resume) renders the busy message", async () => {
    const h = harness({ resume: TID });
    h.last().stderr.write(`Error: thread/resume: thread/resume failed: thread ${TID} already has an active writer (code -32600)\n`);
    await h.close(1);
    expect(h.exits[0]?.message).toBe(CODEX_THREAD_BUSY);
  });

  it("a resumed turn 1 with no rollout is RESUME_REJECTED, never a fresh session", async () => {
    const h = harness({ resume: TID });
    expect(h.spawned[0]!.args.slice(-3, -1)).toEqual(["--", TID]);
    h.last().stderr.write(`thread/resume failed: no rollout found for thread id ${TID}\n`);
    await h.close(1);
    expect(h.exits[0]?.message).toBe(RESUME_REJECTED);
    expect(h.spawned).toHaveLength(1);
    expect(h.ids).toEqual([]);
  });

  it("a lazy resume spawns nothing until the first send, then resumes with that text", async () => {
    const h = harness({ resume: TID, prompt: "" });
    expect(h.spawned).toHaveLength(0);
    h.handle.send("what changed?");
    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0]!.args.slice(-3, -1)).toEqual(["--", TID]);
    expect(h.spawned[0]!.args.at(-1)).toBe(withCliRules("what changed?", "live"));
  });

  it("a lazy resume rejected on its first send is RESUME_REJECTED, never a fresh session", async () => {
    const h = harness({ resume: TID, prompt: "" });
    h.handle.send("hi");
    h.last().stderr.write(`thread/resume failed: no rollout found for thread id ${TID}\n`);
    await h.close(1);
    expect(h.exits[0]?.message).toBe(RESUME_REJECTED);
    h.handle.send("again");
    expect(h.spawned).toHaveLength(1);
  });

  it("a lazy resume idles out with no spawn", () => {
    vi.useFakeTimers();
    const h = harness({ resume: TID, prompt: "", idleMs: 1000 });
    vi.advanceTimersByTime(1001);
    expect(h.exits).toEqual([undefined]);
    expect(h.spawned).toHaveLength(0);
  });

  it("a resume reports the matching thread id once", async () => {
    const h = harness({ resume: TID });
    await h.completeTurn("where things stand");
    expect(h.ids).toEqual([TID]);
  });

  it("a resume that emits a different thread is stopped, its output suppressed", async () => {
    const h = harness({ resume: TID });
    h.emit({ type: "thread.started", thread_id: "019a0000-0000-7000-8000-000000000000" });
    h.emit({ type: "item.completed", item: { type: "agent_message", text: "hello from a new thread" } });
    await new Promise((r) => setImmediate(r));
    expect(killSpy).toHaveBeenCalledWith(-h.spawned[0]!.pid, "SIGINT");
    await h.close(1);
    expect(h.outputs).toEqual([]);
    expect(h.turns).toEqual([]);
    expect(h.exits[0]?.message).toBe(CODEX_THREAD_MISMATCH);
    expect(h.ids).toEqual([]);
  });

  it("refuses a non-UUID resume id before spawning", async () => {
    const h = harness({ resume: "my-thread-name" });
    await Promise.resolve();
    expect(h.spawned).toHaveLength(0);
    expect(h.exits[0]?.message).toBe(RESUME_REJECTED);
  });
});
