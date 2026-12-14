import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codexTurnAdapter } from "../src/codex-live-session.js";
import { agyTurnAdapter } from "../src/agy-live-session.js";
import { opencodeTurnAdapter } from "../src/opencode-live-session.js";
import { killPendingGroups } from "../src/kill-tree.js";
import { startTurnLiveSession, type TurnAdapter } from "../src/turn-live-session.js";
import type { TurnSummary } from "../src/live-session.js";

vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), execFileSync: () => "" }));

const TID = "019a6b1e-7c3d-7f00-9a1b-2c3d4e5f6a7b";
const IMG = ["/img/a.png"];

function harness(base: TurnAdapter, opts: { resume?: string } = {}) {
  const spawned: { child: ChildProcess; stdout: PassThrough }[] = [];
  const calls: { sessionId: string; reply: string; sinceMs: number; spawnedAtCall: number }[] = [];
  const adapter: TurnAdapter = {
    ...base,
    images: (turn) => { calls.push({ ...turn, spawnedAtCall: spawned.length }); return IMG; },
  };
  const spawnFn = (): ChildProcess => {
    const child = new EventEmitter() as unknown as ChildProcess;
    const stdout = new PassThrough();
    Object.assign(child, { stdout, stderr: new PassThrough(), pid: 100 + spawned.length, kill: vi.fn() });
    spawned.push({ child, stdout });
    return child;
  };
  const turns: TurnSummary[] = [];
  const exits: (Error | undefined)[] = [];
  const handle = startTurnLiveSession(
    adapter,
    { cli: base.command as "codex", projectPath: "/p", prompt: "go", ...(opts.resume ? { resume: opts.resume } : {}) },
    { onOutput: () => {}, onExit: (e) => exits.push(e), onTurnComplete: (s) => turns.push(s) },
    spawnFn, 60_000, () => 0,
  );
  const emit = (ev: object): void => { spawned.at(-1)!.stdout.write(JSON.stringify(ev) + "\n"); };
  const close = async (code: number | null): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    spawned.at(-1)!.child.emit("close", code);
  };
  return { handle, spawned, calls, turns, exits, emit, close };
}

let killSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => { killSpy = vi.spyOn(process, "kill").mockImplementation(() => true); });
afterEach(() => { killPendingGroups(); killSpy.mockRestore(); });

describe("turn engine images", () => {
  it("a completed turn carries images from the raw reply; a queued turn spawns only after collection", async () => {
    const before = Date.now();
    const h = harness(codexTurnAdapter);
    h.emit({ type: "thread.started", thread_id: TID });
    h.emit({ type: "item.completed", item: { type: "agent_message", text: "made it" } });
    h.emit({ type: "turn.completed" });
    h.handle.send("next");
    await h.close(0);
    expect(h.turns[0]).toEqual({ result: "made it", durationMs: 0, images: IMG });
    expect(h.calls).toEqual([{ sessionId: TID, reply: "made it", sinceMs: expect.any(Number), spawnedAtCall: 1 }]);
    expect(h.calls[0]!.sinceMs).toBeGreaterThanOrEqual(before);
    expect(h.spawned).toHaveLength(2); // the queued turn started after the call
  });

  it("a failed turn carries images, collected from the reply the summary blanks", async () => {
    const h = harness(codexTurnAdapter);
    h.emit({ type: "thread.started", thread_id: TID });
    h.emit({ type: "item.completed", item: { type: "agent_message", text: "half" } });
    h.emit({ type: "turn.failed", error: { message: "boom" } });
    await h.close(1);
    expect(h.turns[0]).toMatchObject({ result: "", failed: "boom", images: IMG });
    expect(h.calls[0]!.reply).toBe("half");
  });

  it("agy: an ERROR result's response still reaches discovery", async () => {
    const h = harness(agyTurnAdapter);
    h.emit({ event: "init", conversation_id: TID });
    h.emit({ event: "result", result: { status: "ERROR", response: "see file:///x.png", error: "quota" } });
    await h.close(1);
    expect(h.turns[0]).toMatchObject({ result: "", failed: "quota", images: IMG });
    expect(h.calls[0]!.reply).toBe("see file:///x.png");
  });

  it("no images on interrupt, stop or a session mismatch", async () => {
    const cut = harness(codexTurnAdapter);
    cut.emit({ type: "thread.started", thread_id: TID });
    await new Promise((r) => setImmediate(r));
    cut.handle.interrupt();
    await cut.close(130);
    expect(cut.turns[0]).toEqual({ result: "", durationMs: 0, interrupted: true });

    const stopped = harness(codexTurnAdapter);
    stopped.emit({ type: "thread.started", thread_id: TID });
    await new Promise((r) => setImmediate(r));
    stopped.handle.stop();
    await stopped.close(130);
    expect(stopped.turns).toEqual([]);

    const other = harness(codexTurnAdapter, { resume: TID });
    other.emit({ type: "thread.started", thread_id: "019a6b1e-0000-7f00-9a1b-2c3d4e5f6a7b" });
    await other.close(130);
    expect(other.turns).toEqual([]);
    expect(other.exits).toHaveLength(1);

    expect([...cut.calls, ...stopped.calls, ...other.calls]).toEqual([]);
  });

  it("only codex and agy have an images hook", () => {
    expect(codexTurnAdapter.images).toBeTypeOf("function");
    expect(agyTurnAdapter.images).toBeTypeOf("function");
    expect(opencodeTurnAdapter.images).toBeUndefined();
  });
});
