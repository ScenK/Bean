import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSessionRegistry, startLiveEngine, type LiveSessionSink } from "../src/chatops/live-sessions.js";
import { createLiveRenderer } from "../src/chatops/live-render.js";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { CODEX_SIGNED_OUT } from "../src/codex-live-session.js";
import { OPENCODE_SIGNED_OUT } from "../src/opencode-live-session.js";
import { RESUME_REJECTED, type LiveSessionCallbacks, type LiveSessionHandle, type LiveSessionRequest, type LiveSessionSpawnFn } from "../src/live-session.js";
import type { ChildProcess } from "node:child_process";
import { closeDb, openDb } from "../src/db.js";
import { dbFile } from "../src/config.js";

// killTree's `ps` snapshot (kill-tree.ts): no descendants unless a test sets one.
const ps = vi.hoisted(() => ({ out: "" }));
// The default StartFn's real spawn, recorded (only the dispatch test uses it).
const spawned = vi.hoisted(() => [] as { command: string; args: string[]; opts: { stdio?: unknown; env?: Record<string, string | undefined> } }[]);
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  execFileSync: () => ps.out,
  spawn: (command: string, args: string[], opts: never) => {
    spawned.push({ command, args, opts });
    return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), pid: process.pid, kill: () => true });
  },
}));

// Fresh temp dir per call — keeps each test's run records (run-queue.ts) isolated.
function tmp(): string {
  return mkdtempSync(join(tmpdir(), "bean-live-sessions-"));
}

function fakeStart() {
  const sent: string[] = [];
  let cbs!: LiveSessionCallbacks;
  let stopped = false;
  const startFn = (req: LiveSessionRequest, callbacks: LiveSessionCallbacks): LiveSessionHandle => {
    cbs = callbacks;
    sent.push(req.prompt);
    return {
      pid: 1,
      send: (t) => sent.push(t),
      interrupt: () => false,
      stop: () => { stopped = true; queueMicrotask(() => cbs.onExit(undefined)); },
    };
  };
  return { startFn, sent, cbs: () => cbs, wasStopped: () => stopped };
}

function fakeSink() {
  const posts: string[] = [];
  const edits: [string, string][] = [];
  let typings = 0;
  const sink: LiveSessionSink = {
    post: async (text) => { posts.push(text); return `msg-${posts.length}`; },
    edit: async (id, text) => { edits.push([id, text]); },
    typing: () => { typings++; },
  };
  return { sink, posts, edits, typingCount: () => typings };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const flushTicks = async (reg: { /* just to satisfy lint */ } | unknown, ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

describe("LiveSessionRegistry", () => {
  it("passes resume through, and a rejected resume ends with the explicit notice and frees the project", async () => {
    const reqs: LiveSessionRequest[] = [];
    let cbs!: LiveSessionCallbacks;
    const startFn = (req: LiveSessionRequest, c: LiveSessionCallbacks): LiveSessionHandle => {
      reqs.push(req);
      cbs = c;
      return { pid: process.pid, send: () => {}, interrupt: () => false, stop: () => {} };
    };
    const reg = new LiveSessionRegistry(startFn as never, { dir: tmp() });
    const onEnded = vi.fn();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", resume: "s1", sink: fakeSink().sink, onEnded });
    expect(reqs[0]?.resume).toBe("s1");
    cbs.onExit(new Error(RESUME_REJECTED));
    await vi.waitFor(() => expect(onEnded).toHaveBeenCalledWith(RESUME_REJECTED));
    expect(reg.start({ channelId: "c2", projectPath: "/p", instruction: "go", sink: fakeSink().sink })).toBe("started");
  });

  it("a lazy resume (no instruction) sends no opening turn and no typing; claude's record moves on the first send", () => {
    const reqs: LiveSessionRequest[] = [];
    const sent: string[] = [];
    let pid: number | undefined;
    const startFn = (req: LiveSessionRequest): LiveSessionHandle => {
      reqs.push(req);
      return { get pid() { return pid; }, send: (t) => { sent.push(t); pid = 4242; return true; }, interrupt: () => false, stop: () => {} };
    };
    const dir = tmp();
    const reg = new LiveSessionRegistry(startFn as never, { dir });
    const s = fakeSink();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "", resume: "s1", sink: s.sink });
    expect(reqs[0]?.prompt).toBe("");
    expect(s.typingCount()).toBe(0);
    const record = () => JSON.parse(readFileSync(join(dir, "runs", readdirSync(join(dir, "runs"))[0]!), "utf8")).pid;
    expect(record()).toBe(process.pid);
    reg.send("c", "what changed?");
    expect(sent).toEqual(["what changed?"]);
    expect(s.typingCount()).toBe(1);
    expect(record()).toBe(4242);
  });

  it("a send whose turn failed to dispatch (the engine ended it inside send) leaves no typing behind (#1451)", async () => {
    let cbs!: LiveSessionCallbacks;
    const startFn = (_req: LiveSessionRequest, c: LiveSessionCallbacks): LiveSessionHandle => {
      cbs = c;
      return { pid: process.pid, send: () => { cbs.onExit(new Error("spawn failed")); return true; }, interrupt: () => false, stop: () => {} };
    };
    const reg = new LiveSessionRegistry(startFn as never, { dir: tmp() });
    const s = fakeSink();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "", resume: "s1", sink: s.sink });
    expect(reg.send("c", "hi")).toBe(true);
    expect(reg.has("c")).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.typingCount()).toBe(0);
  });

  it("start binds the channel; a second start on the same channel is refused", () => {
    const f = fakeStart();
    const reg = new LiveSessionRegistry(f.startFn as never, { dir: tmp() });
    const { sink } = fakeSink();
    expect(reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink })).toBe("started");
    expect(reg.has("c")).toBe(true);
    expect(reg.start({ channelId: "c", projectPath: "/p", instruction: "again", sink })).toBe("channel");
  });

  it("onActivity reports start and a death as failed (without its stderr) keyed by channel", () => {
    const f = fakeStart();
    const seen: unknown[] = [];
    const reg = new LiveSessionRegistry(f.startFn as never, { dir: tmp(), onActivity: (e) => seen.push(e) });
    reg.start({ channelId: "c", projectPath: "/work/api", instruction: "go", sink: fakeSink().sink });
    f.cbs().onExit(new Error("boom"));
    expect(seen).toEqual([
      { type: "live", phase: "start", id: "c", name: "api" },
      { type: "live", phase: "failed", id: "c", name: "api" },
    ]);
  });

  it("pings typing on turn start and repeats it until the turn completes", async () => {
    const f = fakeStart();
    const reg = new LiveSessionRegistry(f.startFn as never, { dir: tmp() });
    const { sink, typingCount } = fakeSink();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink });
    expect(typingCount()).toBe(1); // opening turn
    await vi.advanceTimersByTimeAsync(4000);
    expect(typingCount()).toBe(2); // re-ping while the turn is still in flight
    f.cbs().onTurnComplete({ result: "done" });
    const after = typingCount();
    await vi.advanceTimersByTimeAsync(8000);
    expect(typingCount()).toBe(after); // stopped once the turn finished
    reg.send("c", "next"); // a new turn re-lights it
    expect(typingCount()).toBe(after + 1);
  });

  it("an engine-reported turn start after a completed turn relights typing and keeps re-pinging", async () => {
    const f = fakeStart();
    const reg = new LiveSessionRegistry(f.startFn as never, { dir: tmp() });
    const { sink, typingCount } = fakeSink();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink });
    f.cbs().onTurnComplete({ result: "done" });
    const after = typingCount();
    f.cbs().onTurnStart?.(); // a queued message answered as its own turn (claude's next system/init)
    expect(typingCount()).toBe(after + 1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(typingCount()).toBe(after + 2);
  });

  it("open mode lets anyone steer; restricted gates to starter + co-drivers", () => {
    const reg = new LiveSessionRegistry(fakeStart().startFn as never, { dir: tmp() });
    const { sink } = fakeSink();

    reg.start({ channelId: "open", projectPath: "/a", instruction: "go", sink, starterId: "owner", steering: "open" });
    expect(reg.canSteer("open", "owner")).toBe(true);
    expect(reg.canSteer("open", "rando")).toBe(true); // war-room

    reg.start({ channelId: "r", projectPath: "/b", instruction: "go", sink, starterId: "owner", steering: "restricted" });
    expect(reg.isStarter("r", "owner")).toBe(true);
    expect(reg.canSteer("r", "owner")).toBe(true);
    expect(reg.canSteer("r", "rando")).toBe(false);

    expect(reg.addCoDriver("r", "rando")).toBe(true);
    expect(reg.canSteer("r", "rando")).toBe(true);
    expect(reg.addCoDriver("r", "rando")).toBe(false); // already a co-driver
    expect(reg.addCoDriver("r", "owner")).toBe(false); // starter isn't a co-driver
    expect(reg.coDrivers("r")).toEqual(["rando"]);

    expect(reg.removeCoDriver("r", "rando")).toBe(true);
    expect(reg.canSteer("r", "rando")).toBe(false);

    expect(reg.canSteer("gone", "owner")).toBe(false); // no session
    expect(reg.isStarter("r", "")).toBe(false); // empty owner never matches

    // Restricted but no starterId → downgrade to open, else nobody could steer.
    reg.start({ channelId: "noowner", projectPath: "/c", instruction: "go", sink, steering: "restricted" });
    expect(reg.canSteer("noowner", "anyone")).toBe(true);
    expect(reg.isStarter("noowner", "")).toBe(false);
  });

  it("two channels run sessions on one project at once, each with its own run record", () => {
    const dir = tmp();
    const aliveStart = (): LiveSessionHandle => ({ pid: process.pid, send: () => true, interrupt: () => false, stop: () => {} });
    const regA = new LiveSessionRegistry(aliveStart as never, { dir });
    const regB = new LiveSessionRegistry(aliveStart as never, { dir });
    const { sink } = fakeSink();
    expect(regA.start({ channelId: "a", projectPath: "/p", instruction: "go", sink })).toBe("started");
    expect(regB.start({ channelId: "b", projectPath: "/p", instruction: "go", sink })).toBe("started");
    expect(regA.start({ channelId: "a", projectPath: "/q", instruction: "go", sink })).toBe("channel"); // still one per channel
    expect(readdirSync(join(dir, "runs"))).toHaveLength(2);
  });

  it("releases the session's run record once it ends", async () => {
    const dir = tmp();
    const f = fakeStart();
    const reg = new LiveSessionRegistry(f.startFn as never, { dir });
    const { sink } = fakeSink();
    reg.start({ channelId: "a", projectPath: "/p", instruction: "go", sink });
    f.cbs().onExit(undefined);
    expect(readdirSync(join(dir, "runs"))).toEqual([]);
  });

  it("posts buffered output on the throttle tick, then edits the same message", async () => {
    const f = fakeStart();
    const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
    const s = fakeSink();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: s.sink });
    f.cbs().onOutput("line one");
    await flushTicks(reg, 1001);
    expect(s.posts).toEqual(["line one"]);
    f.cbs().onOutput("line two");
    await flushTicks(reg, 1001);
    expect(s.edits).toEqual([["msg-1", "line one\nline two"]]);
  });

  it("proseOnly renders onText and drops onOutput; unset renders onOutput and drops onText", async () => {
    for (const proseOnly of [true, false]) {
      const f = fakeStart();
      const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp(), ...(proseOnly ? { proseOnly } : {}) });
      const s = fakeSink();
      const said: string[] = [];
      reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: s.sink, onAgentText: (t) => said.push(t) });
      f.cbs().onOutput("Checking. · ▸ Bash");
      f.cbs().onText?.("Checking.");
      f.cbs().onOutput("▸ Read");
      f.cbs().onTurnComplete({ result: "done", durationMs: 1000 });
      await flushTicks(reg, 1001);
      expect(s.posts).toEqual([proseOnly ? "Checking.\n— turn done (1.0s)" : "Checking. · ▸ Bash\n▸ Read\n— turn done (1.0s)"]);
      // onAgentText (#1002) sees exactly what the stream shows, unthrottled.
      expect(said).toEqual(proseOnly ? ["Checking."] : ["Checking. · ▸ Bash", "▸ Read"]);
    }
  });

  it("rolls over to a new message when the buffer exceeds the limit", async () => {
    const f = fakeStart();
    const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
    const s = fakeSink();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: s.sink });
    f.cbs().onOutput("a".repeat(1500));
    await flushTicks(reg, 1001);
    f.cbs().onOutput("b".repeat(1500));
    await flushTicks(reg, 1001);
    // first message finalized at <=1900 chars, remainder became a new post
    expect(s.posts.length + s.edits.length).toBeGreaterThanOrEqual(2);
    const rendered = [...s.posts, ...s.edits.map(([, t]) => t)];
    expect(Math.max(...rendered.map((t) => t.length))).toBeLessThanOrEqual(1900);
  });

  describe("rollover before a table (#1085)", () => {
    const table = (rows: number): string =>
      ["| name | value |", "| --- | --- |", ...Array.from({ length: rows }, (_, i) => `| row${i} | ${"v".repeat(20)} |`)].join("\n");
    const run = async (text: string): Promise<string[]> => {
      const f = fakeStart();
      const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
      const s = fakeSink();
      reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: s.sink });
      f.cbs().onOutput(text);
      await flushTicks(reg, 1001);
      return s.posts;
    };

    it("cuts at the table's start when the newline cut lands inside it", async () => {
      const intro = "x".repeat(1500);
      const posts = await run(`${intro}\n${table(30)}`);
      expect(posts).toEqual([intro, table(30)]);
    });

    it("keeps the newline cut for a table that starts the message", async () => {
      const posts = await run(table(80));
      expect(posts.length).toBe(2);
      expect(posts[0]?.length).toBeLessThanOrEqual(1900);
      expect(`${posts[0]}\n${posts[1]}`).toBe(table(80));
    });

    it("keeps the newline cut for pipe-led lines without a delimiter row", async () => {
      const intro = "x".repeat(1500);
      const pipes = Array.from({ length: 30 }, (_, i) => `| line ${i} |`).join("\n");
      const posts = await run(`${intro}\n${pipes}`);
      expect(posts[0]?.startsWith(`${intro}\n| line 0 |`)).toBe(true);
      expect(posts[0]?.length).toBeLessThanOrEqual(1900);
    });
  });

  it("turn completion appends a footer, reports the result, and the next turn starts a fresh message", async () => {
    const f = fakeStart();
    const results: string[] = [];
    const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
    const s = fakeSink();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: s.sink, onTurnResult: (r) => results.push(r) });
    f.cbs().onOutput("working");
    f.cbs().onTurnComplete({ result: "all done", durationMs: 2000, costUsd: 0.01 });
    await flushTicks(reg, 1001);
    expect(results).toEqual(["all done"]);
    expect(s.posts[0]).toContain("working");
    expect(s.posts[0]).toContain("turn done");
    f.cbs().onOutput("next turn output");
    await flushTicks(reg, 1001);
    expect(s.posts[1]).toBe("next turn output"); // fresh message, not an edit
  });

  describe("agent-generated images (#1409)", () => {
    function imageSink(failOn?: string) {
      const log: string[] = [];
      const sink: LiveSessionSink = {
        post: async (text) => { log.push(`post:${text}`); return `m${log.length}`; },
        edit: async (id, text) => { log.push(`edit:${text}`); },
        sendFile: async (path) => {
          if (path === failOn) throw new Error("413");
          log.push(`file:${path}`);
        },
      };
      return { sink, log };
    }

    it("uploads a completed turn's images after its sealed text, before the next turn's text", async () => {
      const f = fakeStart();
      const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
      const s = imageSink();
      reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: s.sink });
      f.cbs().onOutput("drawing");
      await flushTicks(reg, 1001); // the running message is posted first
      f.cbs().onTurnComplete({ result: "ok", images: ["/a.png", "/b.png"] });
      f.cbs().onOutput("turn two");
      await flushTicks(reg, 1001);
      expect(s.log).toEqual(["post:drawing", "edit:drawing\n— turn done", "file:/a.png", "file:/b.png", "post:turn two"]);
    });

    it("a failed turn's images go out too; a failed upload is logged, not retried, and never re-posts text", async () => {
      const f = fakeStart();
      const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
      const s = imageSink("/a.png");
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: s.sink });
      f.cbs().onTurnComplete({ result: "", failed: "boom", images: ["/a.png", "/b.png"] });
      await flushTicks(reg, 3003);
      expect(s.log).toEqual(["post:— turn failed: boom", "file:/b.png"]);
      expect(err).toHaveBeenCalledWith(expect.stringContaining("/a.png"));
      err.mockRestore();
    });

    it("without sendFile (Teams) posts the saved path line instead", async () => {
      const f = fakeStart();
      const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
      const s = fakeSink();
      reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: s.sink });
      f.cbs().onTurnComplete({ result: "ok", images: ["/a.png"] });
      await flushTicks(reg, 1001);
      expect(s.posts).toEqual(["— turn done", "(image saved to /a.png — this surface can't display it)"]);
    });
  });

  it("send forwards to the handle; stop tears down and fires onEnded once", async () => {
    const f = fakeStart();
    const notices: string[] = [];
    const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
    const s = fakeSink();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: s.sink, onEnded: (n) => notices.push(n) });
    reg.send("c", "a hint");
    expect(f.sent).toContain("a hint");
    expect(reg.stop("c")).toBe(true);
    await flushTicks(reg, 1);
    expect(f.wasStopped()).toBe(true);
    expect(reg.has("c")).toBe(false);
    expect(notices).toHaveLength(1);
    expect(reg.stop("c")).toBe(false);
  });

  it("a crash exit produces an error notice", async () => {
    const f = fakeStart();
    const notices: string[] = [];
    const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
    const s = fakeSink();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: s.sink, onEnded: (n) => notices.push(n) });
    f.cbs().onExit(new Error("claude exited with code 1"));
    await flushTicks(reg, 1);
    expect(reg.has("c")).toBe(false);
    expect(notices[0]).toContain("code 1");
  });

  it("retries a rolled-over chunk without losing it when the sink rejects once (bug 1 regression)", async () => {
    const f = fakeStart();
    const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
    const posts: string[] = [];
    let postCallCount = 0;
    const sink: LiveSessionSink = {
      post: async (text) => {
        postCallCount++;
        if (postCallCount === 1) throw new Error("rate limited");
        posts.push(text);
        return `msg-${posts.length}`;
      },
      edit: async () => {},
    };
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink });
    // Buffer exceeds MSG_LIMIT (1900), forcing a rollover split at the newline.
    const original = `${"a".repeat(1500)}\n${"b".repeat(1500)}`;
    f.cbs().onOutput(original);
    await flushTicks(reg, 1001); // first attempt: post() rejects — head must survive for retry
    await flushTicks(reg, 1001); // second attempt: post() succeeds, rollover completes
    // Nothing lost: the posted chunks rejoin into the exact original content.
    expect(posts.join("\n")).toBe(original);
    expect(postCallCount).toBeGreaterThan(1); // confirms a retry actually happened
  });

  it("teardown waits for an in-flight flush before firing onEnded (bug 2 regression)", async () => {
    const f = fakeStart();
    const notices: string[] = [];
    const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
    const posts: string[] = [];
    const edits: string[] = [];
    let postCallCount = 0;
    let resolveFirstPost!: () => void;
    const sink: LiveSessionSink = {
      post: async (text) => {
        postCallCount++;
        if (postCallCount === 1) {
          // A controllable deferred: this call stays pending until we resolve it below,
          // simulating a real network post that's in flight when the process exits.
          await new Promise<void>((resolve) => { resolveFirstPost = resolve; });
        }
        posts.push(text);
        return `msg-${posts.length}`;
      },
      edit: async (_id, text) => { edits.push(text); },
    };
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink, onEnded: (n) => notices.push(n) });

    f.cbs().onOutput("first chunk");
    // Throttle tick fires: flushSession calls sink.post("first chunk"), which now hangs.
    await flushTicks(reg, 1001);
    expect(postCallCount).toBe(1);

    // More output arrives while that post is still in flight.
    f.cbs().onOutput("second chunk arrived mid-flush");

    // The process exits right now — onExit is driven independently of the throttle timer.
    f.cbs().onExit(undefined);

    // The in-flight flush hasn't resolved yet, so onEnded must not have fired.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(notices).toHaveLength(0);

    // Let the in-flight sink.post resolve; teardown should then force a final flush of the
    // content that arrived mid-flush before firing onEnded.
    resolveFirstPost();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(notices).toHaveLength(1);
    expect([...posts, ...edits].join("\n")).toContain("second chunk arrived mid-flush");
  });

  it("preserves output that arrives while a turn-closing send is in flight (bug 3 regression)", async () => {
    const f = fakeStart();
    const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
    const posts: string[] = [];
    let postCallCount = 0;
    let resolveFirstPost!: () => void;
    const sink: LiveSessionSink = {
      post: async (text) => {
        postCallCount++;
        if (postCallCount === 1) {
          await new Promise<void>((resolve) => { resolveFirstPost = resolve; });
        }
        posts.push(text);
        return `msg-${posts.length}`;
      },
      edit: async () => {},
    };
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink });

    f.cbs().onOutput("turn one output");
    f.cbs().onTurnComplete({ result: "done", durationMs: 100 }); // seals turn one

    // Throttle tick dispatches the turn-closing send, which hangs.
    await flushTicks(reg, 1001);
    expect(postCallCount).toBe(1);

    // The next turn's first output arrives while that closing send is still in flight.
    f.cbs().onOutput("turn two output");

    resolveFirstPost();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    // The turn-one send must contain exactly turn one's content, uncorrupted by the append.
    expect(posts[0]).toContain("turn one output");
    expect(posts[0]).not.toContain("turn two output");

    // Turn two's output must not be silently dropped by the turn-close reset — the next
    // flush delivers it as a fresh message.
    await flushTicks(reg, 1001);
    expect(posts[1]).toBe("turn two output");
  });

  describe("turn seals (#564): a reply never lands in an earlier turn's message", () => {
    const FOOTER = "— turn done (0.1s)";
    const done = { result: "ok", durationMs: 100 };
    // A sink whose `n`th post (1-based) hangs until release() — a send in flight.
    function deferredSink(hangOn: { post?: number; edit?: number }) {
      const posts: string[] = [];
      const edits: [string, string][] = [];
      let postCalls = 0;
      let editCalls = 0;
      let release!: () => void;
      const gate = () => new Promise<void>((r) => { release = r; });
      const sink: LiveSessionSink = {
        post: async (text) => {
          if (++postCalls === hangOn.post) await gate();
          posts.push(text);
          return `msg-${posts.length}`;
        },
        edit: async (id, text) => {
          if (++editCalls === hangOn.edit) await gate();
          edits.push([id, text]);
        },
      };
      return { sink, posts, edits, release: () => release() };
    }
    const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

    it("next-turn output before the tick starts its own message", async () => {
      const f = fakeStart();
      const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
      const { sink, posts, edits } = fakeSink();
      reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink });
      f.cbs().onOutput("one");
      f.cbs().onTurnComplete(done);
      f.cbs().onOutput("two");
      await flushTicks(reg, 1001);
      expect(posts).toEqual([`one\n${FOOTER}`, "two"]);
      expect(edits).toEqual([]);
    });

    it("a turn ending during an ordinary edit keeps its footer in that message", async () => {
      const f = fakeStart();
      const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
      const d = deferredSink({ edit: 1 });
      reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: d.sink });
      f.cbs().onOutput("a");
      await flushTicks(reg, 1001); // post "a" → msg-1
      f.cbs().onOutput("b");
      await flushTicks(reg, 1001); // edit msg-1 → "a\nb", hangs
      f.cbs().onTurnComplete(done);
      d.release();
      await settle();
      await flushTicks(reg, 1001); // the sealed turn's final edit
      f.cbs().onOutput("next");
      await flushTicks(reg, 1001);
      expect(d.posts).toEqual(["a", "next"]);
      expect(d.edits.at(-1)).toEqual(["msg-1", `a\nb\n${FOOTER}`]);
    });

    it("two turns ending during one closing send stay three messages", async () => {
      const f = fakeStart();
      const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
      const d = deferredSink({ post: 1 });
      reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: d.sink });
      f.cbs().onOutput("t1");
      f.cbs().onTurnComplete(done);
      await flushTicks(reg, 1001); // closing post hangs
      f.cbs().onOutput("t2");
      f.cbs().onTurnComplete(done);
      f.cbs().onOutput("t3");
      f.cbs().onTurnComplete(done);
      d.release();
      await settle();
      expect(d.posts).toEqual([`t1\n${FOOTER}`, `t2\n${FOOTER}`, `t3\n${FOOTER}`]);
    });

    it.each([
      { split: "newline", first: `${"a".repeat(1500)}\n${"b".repeat(1500)}`, next: `${"c".repeat(50)}\n${"d".repeat(500)}`,
        want: ["a".repeat(1500), `${"b".repeat(1500)}\n${FOOTER}`, `${"c".repeat(50)}\n${"d".repeat(500)}`] },
      { split: "hard", first: "x".repeat(2500), next: "y".repeat(300),
        want: ["x".repeat(1900), `${"x".repeat(600)}\n${FOOTER}`, "y".repeat(300)] },
    ])("rebases seals appended during an unsealed rollover ($split split)", async ({ first, next, want }) => {
      const f = fakeStart();
      const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
      const d = deferredSink({ post: 1 });
      reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: d.sink });
      f.cbs().onOutput(first);
      await flushTicks(reg, 1001); // rollover head post hangs
      f.cbs().onTurnComplete(done);
      f.cbs().onOutput(next);
      d.release();
      await settle();
      expect(d.posts).toEqual(want);
      expect(d.edits).toEqual([]);
      for (const p of d.posts) expect(p.length).toBeLessThanOrEqual(1900);
    });

    it("a failed send mid-drain resumes from committed progress at teardown, no duplicates", async () => {
      const f = fakeStart();
      const notices: string[] = [];
      const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
      const posts: string[] = [];
      let calls = 0;
      const sink: LiveSessionSink = {
        post: async (text) => {
          if (++calls === 2) throw new Error("rate limited");
          posts.push(text);
          return `msg-${posts.length}`;
        },
        edit: async () => {},
      };
      reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink, onEnded: (n) => notices.push(n) });
      f.cbs().onOutput(`${"a".repeat(1500)}\n${"b".repeat(1500)}`);
      f.cbs().onTurnComplete(done);
      f.cbs().onOutput("t2");
      f.cbs().onTurnComplete(done);
      await flushTicks(reg, 1001); // rollover head posts; the sealed tail's post rejects
      expect(posts).toEqual(["a".repeat(1500)]);
      f.cbs().onExit(undefined);
      await settle();
      expect(posts).toEqual(["a".repeat(1500), `${"b".repeat(1500)}\n${FOOTER}`, `t2\n${FOOTER}`]);
      expect(notices).toEqual(["Live session ended."]);
    });

    describe("proseOnly (#620): one bubble per agent message", () => {
      const prose = (d: { sink: LiveSessionSink }) => {
        const f = fakeStart();
        const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp(), proseOnly: true });
        reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: d.sink });
        return { reg, text: (t: string) => f.cbs().onText?.(t), cbs: f.cbs };
      };

      it("two messages before one tick become two posts in order, the footer on the last", async () => {
        const s = fakeSink();
        const { reg, text, cbs } = prose(s);
        text("A");
        text("B");
        cbs().onTurnComplete(done);
        await flushTicks(reg, 1001);
        expect(s.posts).toEqual(["A", `B\n${FOOTER}`]);
        expect(s.edits).toEqual([]);
      });

      it("a message arriving during an in-flight post gets its own bubble; the unchanged seal skips its edit", async () => {
        const d = deferredSink({ post: 1 });
        const { reg, text, cbs } = prose(d);
        text("A");
        await flushTicks(reg, 1001); // post "A" hangs
        text("B");
        d.release();
        await settle();
        await flushTicks(reg, 1001);
        expect(d.posts).toEqual(["A", "B"]);
        expect(d.edits).toEqual([]);
        cbs().onTurnComplete(done);
        await flushTicks(reg, 1001);
        expect(d.edits).toEqual([["msg-2", `B\n${FOOTER}`]]);
      });

      it("a turn completing during a post puts the footer on that bubble", async () => {
        const d = deferredSink({ post: 1 });
        const { reg, text, cbs } = prose(d);
        text("A");
        await flushTicks(reg, 1001); // post "A" hangs
        cbs().onTurnComplete(done);
        d.release();
        await settle();
        await flushTicks(reg, 1001);
        expect(d.posts).toEqual(["A"]);
        expect(d.edits).toEqual([["msg-1", `A\n${FOOTER}`]]);
      });

      it("next-turn text before the flush starts its own bubble", async () => {
        const s = fakeSink();
        const { reg, text, cbs } = prose(s);
        text("A");
        cbs().onTurnComplete(done);
        text("B");
        await flushTicks(reg, 1001);
        expect(s.posts).toEqual([`A\n${FOOTER}`, "B"]);
        expect(s.edits).toEqual([]);
      });

      it("a tools-only turn posts its footer alone; a failed turn's footer lands on the last bubble", async () => {
        const s = fakeSink();
        const { reg, text, cbs } = prose(s);
        cbs().onTurnComplete(done);
        text("A");
        text("B");
        cbs().onTurnComplete({ result: "", failed: "boom" });
        await flushTicks(reg, 1001);
        expect(s.posts).toEqual([FOOTER, "A", "B\n— turn failed: boom"]);
      });

      it("a message over the limit rolls over, then the next message is its own bubble", async () => {
        const s = fakeSink();
        const { reg, text } = prose(s);
        text("x".repeat(2500));
        text("B");
        await flushTicks(reg, 1001);
        expect(s.posts).toEqual(["x".repeat(1900), "x".repeat(600), "B"]);
      });
    });
  });

  it("forceKillAll SIGKILLs every active session's process group immediately", () => {
    let nextPid = 100;
    const startFn = (): LiveSessionHandle => ({ pid: nextPid++, send: () => {}, interrupt: () => false, stop: () => {} });
    const reg = new LiveSessionRegistry(startFn as never, { dir: tmp() });
    const { sink } = fakeSink();
    reg.start({ channelId: "a", projectPath: "/p", instruction: "go", sink });
    reg.start({ channelId: "b", projectPath: "/p", instruction: "go", sink });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    reg.forceKillAll();

    expect(killSpy).toHaveBeenCalledWith(-100, "SIGKILL");
    expect(killSpy).toHaveBeenCalledWith(-101, "SIGKILL");
    expect(killSpy).toHaveBeenCalledTimes(2);
    killSpy.mockRestore();
  });

  it("forceKillAll SIGKILLs a session child's tool process groups too", () => {
    ps.out = "100 1 100\n200 100 200\n";
    const startFn = (): LiveSessionHandle => ({ pid: 100, send: () => {}, interrupt: () => false, stop: () => {} });
    const reg = new LiveSessionRegistry(startFn as never, { dir: tmp() });
    reg.start({ channelId: "a", projectPath: "/p", instruction: "go", sink: fakeSink().sink });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    reg.forceKillAll();

    expect(killSpy.mock.calls).toEqual([[-100, "SIGKILL"], [-200, "SIGKILL"]]);
    ps.out = "";
    killSpy.mockRestore();
  });

  it("forceKillAll tolerates a kill on an already-dead process", () => {
    const startFn = (): LiveSessionHandle => ({ pid: 42, send: () => {}, interrupt: () => false, stop: () => {} });
    const reg = new LiveSessionRegistry(startFn as never, { dir: tmp() });
    const { sink } = fakeSink();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => { throw new Error("ESRCH"); });

    expect(() => reg.forceKillAll()).not.toThrow();
    killSpy.mockRestore();
  });

  it("retries the final teardown flush on transient failure, delivering the content once it succeeds", async () => {
    const f = fakeStart();
    const notices: string[] = [];
    const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
    const posts: string[] = [];
    let attempt = 0;
    const sink: LiveSessionSink = {
      post: async (text) => {
        attempt++;
        if (attempt < 3) throw new Error("rate limited");
        posts.push(text);
        return `msg-${posts.length}`;
      },
      edit: async () => {},
    };
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink, onEnded: (n) => notices.push(n) });

    f.cbs().onOutput("final words");
    f.cbs().onExit(undefined); // no timer left afterward to retry a failed send on its own

    for (let i = 0; i < 3; i++) await Promise.resolve();
    expect(notices).toHaveLength(0); // first attempt failed — still retrying, not given up

    await vi.advanceTimersByTimeAsync(501); // between attempt 1 and 2 (also fails)
    await vi.advanceTimersByTimeAsync(501); // between attempt 2 and 3 (succeeds)

    expect(posts).toEqual(["final words"]);
    expect(notices).toEqual(["Live session ended."]);
  });

  it("gives up after bounded retries and reports the final output may be incomplete", async () => {
    const f = fakeStart();
    const notices: string[] = [];
    const reg = new LiveSessionRegistry(f.startFn as never, { throttleMs: 1000, dir: tmp() });
    const sink: LiveSessionSink = {
      post: async () => { throw new Error("always fails"); },
      edit: async () => {},
    };
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink, onEnded: (n) => notices.push(n) });

    f.cbs().onOutput("final words");
    f.cbs().onExit(undefined);

    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(501);

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("may be incomplete");
  });

  it("the default engine runs opencode per turn (no stdin, PWD = project), not claude", () => {
    spawned.length = 0;
    const reg = new LiveSessionRegistry(undefined, { dir: tmp() });
    expect(reg.start({ channelId: "o", projectPath: "/proj", instruction: "go", cli: "opencode", sink: fakeSink().sink })).toBe("started");
    expect(spawned[0]).toMatchObject({ command: "opencode", opts: { stdio: ["ignore", "pipe", "pipe"], env: { PWD: "/proj" } } });
    expect(spawned[0]!.args.slice(0, 4)).toEqual(["run", "--auto", "--format", "json"]);
  });

  it("startLiveEngine hands an injected spawn to every engine; absent cli = claude", () => {
    const cbs: LiveSessionCallbacks = { onOutput: () => {}, onTurnStart: () => {}, onTurnComplete: () => {}, onExit: () => {} };
    for (const [cli, command] of [[undefined, "claude"], ["claude", "claude"], ["codex", "codex"], ["opencode", "opencode"]] as const) {
      const calls: string[] = [];
      const children: EventEmitter[] = [];
      const spawnFn: LiveSessionSpawnFn = (cmd) => {
        calls.push(cmd);
        const c = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
        children.push(c);
        return c as unknown as ChildProcess;
      };
      spawned.length = 0;
      startLiveEngine({ cli, projectPath: "/p", prompt: "go" }, cbs, spawnFn, 60_000);
      expect(calls, String(cli)).toEqual([command]);
      expect(spawned).toEqual([]);
      for (const c of children) c.emit("exit", 0, null);
    }
  });

  it("per-turn CLIs keep the run record on the bot pid; claude moves it to the child", () => {
    const child = (): LiveSessionHandle => ({ pid: 4242, send: () => true, interrupt: () => false, stop: () => {} });
    for (const [cli, pid] of [["codex", process.pid], ["opencode", process.pid], ["claude", 4242]] as const) {
      const dir = tmp();
      const reg = new LiveSessionRegistry(child as never, { dir });
      expect(reg.start({ channelId: "a", projectPath: "/p", instruction: "go", cli, sink: fakeSink().sink })).toBe("started");
      const [file] = readdirSync(join(dir, "runs"));
      expect(JSON.parse(readFileSync(join(dir, "runs", file!), "utf8")).pid).toBe(pid);
    }
  });

  it("passes cli through; a failed turn renders its footer, skips history; send refusal propagates", async () => {
    let req!: LiveSessionRequest;
    let cbs!: LiveSessionCallbacks;
    const startFn = (r: LiveSessionRequest, c: LiveSessionCallbacks): LiveSessionHandle => {
      req = r; cbs = c;
      return { pid: process.pid, send: (t) => t !== "too much", interrupt: () => false, stop: () => {} };
    };
    const reg = new LiveSessionRegistry(startFn as never, { dir: tmp(), throttleMs: 100 });
    const s = fakeSink();
    const results: string[] = [];
    const onEnded = vi.fn();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", cli: "codex", sink: s.sink, onTurnResult: (r) => results.push(r), onEnded });
    expect(req.cli).toBe("codex");
    cbs.onTurnComplete({ result: "", failed: "model overloaded" });
    await flushTicks(reg, 100);
    expect(s.posts.at(-1)).toBe("— turn failed: model overloaded");
    expect(results).toEqual([]);
    expect(reg.send("c", "ok")).toBe(true);
    expect(reg.send("c", "too much")).toBe(false);
    cbs.onExit(new Error(CODEX_SIGNED_OUT));
    await vi.waitFor(() => expect(onEnded).toHaveBeenCalledWith(CODEX_SIGNED_OUT));
  });

  it("shows opencode's end messages verbatim", async () => {
    let cbs!: LiveSessionCallbacks;
    const startFn = (_r: LiveSessionRequest, c: LiveSessionCallbacks): LiveSessionHandle => {
      cbs = c;
      return { pid: process.pid, send: () => true, interrupt: () => false, stop: () => {} };
    };
    const reg = new LiveSessionRegistry(startFn as never, { dir: tmp() });
    const onEnded = vi.fn();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", cli: "opencode", sink: fakeSink().sink, onEnded });
    cbs.onExit(new Error(OPENCODE_SIGNED_OUT));
    await vi.waitFor(() => expect(onEnded).toHaveBeenCalledWith(OPENCODE_SIGNED_OUT));
  });
});

describe("LiveSessionRegistry session ids (delegate_runs)", () => {
  const rows = (dir: string): unknown[] =>
    openDb(dbFile(dir)).prepare("SELECT surface, cli, session_id, project_path, instruction FROM delegate_runs").all().map((r) => ({ ...r }));
  const dirs: string[] = [];
  const setup = (opts: { surface?: "discord" | "teams" } = {}) => {
    const dir = tmp();
    dirs.push(dir);
    const f = fakeStart();
    return { dir, f, reg: new LiveSessionRegistry(f.startFn as never, { dir, ...opts }) };
  };
  afterEach(() => { for (const d of dirs.splice(0)) closeDb(dbFile(d)); });

  it("records a fresh session once under the registry's surface with the user's ask, then reports the id", () => {
    const { dir, f, reg } = setup({ surface: "teams" });
    const onSessionId = vi.fn();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "SKILL BODY ## Task fix it", ask: "fix it", sink: fakeSink().sink, onSessionId });
    f.cbs().onSessionId?.("sess-1");
    expect(rows(dir)).toEqual([{ surface: "teams", cli: "claude", session_id: "sess-1", project_path: "/p", instruction: "fix it" }]);
    expect(onSessionId).toHaveBeenCalledExactlyOnceWith("sess-1");
  });

  it("records nothing for a resume (its row already exists)", () => {
    const { dir, f, reg } = setup({ surface: "discord" });
    const onSessionId = vi.fn();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", resume: "sess-1", sink: fakeSink().sink, onSessionId });
    f.cbs().onSessionId?.("sess-1");
    expect(rows(dir)).toEqual([]);
    expect(onSessionId).not.toHaveBeenCalled();
  });

  it("a failed write reports no id", () => {
    const { dir, f, reg } = setup({ surface: "discord" });
    openDb(dbFile(dir)).exec("DROP TABLE delegate_runs");
    const onSessionId = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: fakeSink().sink, onSessionId });
    f.cbs().onSessionId?.("sess-1");
    expect(onSessionId).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("records nothing without a surface", () => {
    const { dir, f, reg } = setup();
    const onSessionId = vi.fn();
    reg.start({ channelId: "c", projectPath: "/p", instruction: "go", sink: fakeSink().sink, onSessionId });
    f.cbs().onSessionId?.("sess-1");
    expect(rows(dir)).toEqual([]);
    expect(onSessionId).not.toHaveBeenCalled();
  });
});

// The renderer on its own (#1584): what a host-held session's Discord view reuses.
describe("createLiveRenderer", () => {
  function logSink(failUploads: string[] = []) {
    const log: string[] = [];
    let typings = 0;
    const sink: LiveSessionSink = {
      post: async (text) => { log.push(`post:${text}`); return `msg-${log.length}`; },
      edit: async (id, text) => { log.push(`edit:${id}:${text}`); },
      typing: () => { typings++; },
      sendFile: async (path) => {
        if (failUploads.includes(path)) throw new Error("upload rejected");
        log.push(`file:${path}`);
      },
    };
    return { sink, log, typings: () => typings };
  }

  it("throttles: nothing goes out before a tick, then one post and one edit per tick", async () => {
    const s = logSink();
    const r = createLiveRenderer(s.sink, { throttleMs: 1000 });
    r.line("one");
    r.line("two");
    await vi.advanceTimersByTimeAsync(999);
    expect(s.log).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(s.log).toEqual(["post:one\ntwo"]);
    r.line("three");
    r.line("four");
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.log).toEqual(["post:one\ntwo", "edit:msg-1:one\ntwo\nthree\nfour"]);
    await vi.advanceTimersByTimeAsync(5000); // nothing new → no more sends
    expect(s.log).toHaveLength(2);
    await r.ended();
  });

  it("a finished turn gets its final edit with the footer; prose messages seal into their own bubbles", async () => {
    const s = logSink();
    const r = createLiveRenderer(s.sink, { throttleMs: 1000 });
    r.text("Looking.");
    await vi.advanceTimersByTimeAsync(1001);
    r.text("Found it.");
    r.turn({ result: "Found it.", durationMs: 2500, costUsd: 0.01 });
    await vi.advanceTimersByTimeAsync(1001);
    expect(s.log).toEqual(["post:Looking.", "post:Found it.\n— turn done (2.5s, $0.0100)"]);
    await r.ended();
  });

  it("ended() stops the ticks and delivers what's still buffered, waiting out a send in flight", async () => {
    const s = logSink();
    let release!: () => void;
    const slow: LiveSessionSink = { ...s.sink, post: (text) => new Promise((res) => { release = () => res("msg-1"); s.log.push(`post:${text}`); }) };
    const r = createLiveRenderer(slow, { throttleMs: 1000 });
    r.line("first");
    await vi.advanceTimersByTimeAsync(1001); // post in flight
    r.line("second"); // arrives mid-send
    const done = r.ended();
    release();
    await expect(done).resolves.toBe(true);
    expect(s.log).toEqual(["post:first", "edit:msg-1:first\nsecond"]);
    r.line("late");
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.log).toHaveLength(2); // no ticks after ended()
  });

  it("ended() resolves false when the surface keeps rejecting the last output", async () => {
    const r = createLiveRenderer({ post: async () => { throw new Error("429"); }, edit: async () => {} }, { throttleMs: 1000 });
    r.line("lost");
    const done = r.ended();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(done).resolves.toBe(false);
  });

  it("typing: lit on turnStart, re-pinged while the turn runs, cleared by turn() and ended()", async () => {
    const s = logSink();
    const r = createLiveRenderer(s.sink, { throttleMs: 1000 });
    r.turnStart();
    r.turnStart(); // already lit: no double ping
    expect(s.typings()).toBe(1);
    await vi.advanceTimersByTimeAsync(8000);
    expect(s.typings()).toBe(3);
    r.turn({ result: "ok" });
    await vi.advanceTimersByTimeAsync(8000);
    expect(s.typings()).toBe(3);
    r.turnStart();
    expect(s.typings()).toBe(4);
    await r.ended();
    await vi.advanceTimersByTimeAsync(8000);
    expect(s.typings()).toBe(4);
  });

  it("a turn's images go out after its text; a failed upload is logged and skipped", async () => {
    const s = logSink(["/a.png"]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = createLiveRenderer(s.sink, { throttleMs: 1000 });
    r.text("drew two");
    r.turn({ result: "drew two", images: ["/a.png", "/b.png"] });
    r.text("next turn");
    await vi.advanceTimersByTimeAsync(1001);
    expect(s.log).toEqual(["post:drew two\n— turn done", "file:/b.png", "post:next turn"]);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("/a.png"));
    err.mockRestore();
    await r.ended();
  });
});
