import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DelegateEvent } from "../src/delegate-tasks.js";
import type { LiveEvent } from "../src/live-tasks.js";
import { applyBoundLiveJob, applyDelegateJob, applyLiveJob, createRoutineBubbles, createTaskStatus, FINISHED_LINGER_MS, type TaskJob } from "../src/task-status.js";

afterEach(() => { vi.useRealTimers(); });

describe("createTaskStatus", () => {
  it("creates, patches, lingers a finished job briefly, then drops it", () => {
    vi.useFakeTimers();
    const sent: TaskJob[][] = [];
    const s = createTaskStatus((j) => sent.push(j));
    s.upsert("a", { kind: "routine", name: "nightly", steps: ["one", "two"], step: 0 });
    s.upsert("a", { step: 1, line: "two" });
    s.upsert("ghost", { line: "no kind/name, never created" });
    expect(s.list()).toMatchObject([{ id: "a", step: 1, line: "two", state: "running" }]);

    s.finish("a", "done", "Done");
    expect(s.list()[0]!.state).toBe("done");
    vi.advanceTimersByTime(FINISHED_LINGER_MS - 1);
    expect(s.list()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(s.list()).toEqual([]);
    expect(sent.at(-1)).toEqual([]);
  });

  it("another shell's off-the-record job is in the list, not in this computer's bubbles, and its failure doesn't stay (#1971)", () => {
    vi.useFakeTimers();
    const s = createTaskStatus(() => {});
    s.upsert("run", { kind: "delegate", name: "repo", chatId: "c" });
    s.upsert("over", { kind: "delegate", name: "repo", chatId: "c" });
    s.finish("over", "failed", "boom");
    s.upsert("other", { kind: "delegate", name: "other" });
    s.goPrivate("phone", (j) => j.chatId === "c");
    expect(s.list().map((j) => j.id)).toEqual(["run", "other"]);
    expect(s.visibleFor("local").map((j) => j.id)).toEqual(["other"]);
    expect(s.visibleFor("phone").map((j) => j.id)).toEqual(["run", "other"]);
    s.finish("run", "failed", "boom");
    s.error("chat:error:c", { kind: "chat", name: "Chat", line: "x", ownerShellId: "phone", private: true });
    vi.advanceTimersByTime(FINISHED_LINGER_MS);
    expect(s.list().map((j) => j.id)).toEqual(["other"]);
    // This computer's own shows here, and its failure waits to be seen.
    s.error("chat:error:d", { kind: "chat", name: "Chat", line: "x", ownerShellId: "local", private: true });
    expect(s.visibleFor("local").map((j) => j.id)).toEqual(["other", "chat:error:d"]);
  });

  it("a rerun during the linger cancels the pending removal", () => {
    vi.useFakeTimers();
    const s = createTaskStatus(() => {});
    s.upsert("a", { kind: "routine", name: "nightly" });
    s.finish("a", "failed", "Failed");
    s.upsert("a", { kind: "routine", name: "nightly", state: "running" });
    vi.advanceTimersByTime(FINISHED_LINGER_MS * 2);
    expect(s.list()).toMatchObject([{ id: "a", state: "running" }]);
  });

  it("keeps a failure until dismissed; a non-sticky failure (user Stop) still lingers out", () => {
    vi.useFakeTimers();
    const s = createTaskStatus(() => {});
    s.upsert("a", { kind: "delegate", name: "repo" });
    s.finish("a", "failed", "boom");
    s.upsert("b", { kind: "delegate", name: "repo" });
    s.finish("b", "failed", "Stopped", false);
    vi.advanceTimersByTime(FINISHED_LINGER_MS * 10);
    expect(s.list().map((j) => j.id)).toEqual(["a"]);
    s.dismiss("a");
    expect(s.list()).toEqual([]);
  });

  it("merges repeated errors on one id into a counted bubble", () => {
    const s = createTaskStatus(() => {});
    s.error("bot:discord", { kind: "bot", name: "Discord", line: "crash 1" });
    s.error("bot:discord", { kind: "bot", name: "Discord", line: "crash 2" });
    expect(s.list()).toMatchObject([{ id: "bot:discord", state: "failed", count: 2, line: "crash 2" }]);
  });

  it("tags a chat's jobs with its thread, once it has one, and keeps it after the mount is gone (#1887)", () => {
    const sent: TaskJob[][] = [];
    const threads = new Map<string, string>();
    const s = createTaskStatus((j) => sent.push(j), undefined, (m) => threads.get(m));
    s.upsert("a", { kind: "live", name: "x", mountId: "m1" });
    expect(sent.at(-1)![0]!.chatId).toBeUndefined(); // not saved yet
    threads.set("m1", "t1");
    s.tagChats();
    expect(sent.at(-1)).toMatchObject([{ id: "a", mountId: "m1", chatId: "t1" }]);
    const pushes = sent.length;
    s.tagChats();
    expect(sent).toHaveLength(pushes); // nothing new to tell
    threads.clear(); // released with its window
    s.finish("a", "failed", "boom");
    expect(sent.at(-1)).toMatchObject([{ chatId: "t1", state: "failed" }]);
    threads.set("m2", "t2");
    s.upsert("a", { mountId: "m2" });
    expect(s.list()[0]!.chatId).toBe("t2");
    applyBoundLiveJob(s, "s1", "claude", "general", "c1", "studio");
    s.upsert("a", { mountId: undefined });
    expect(s.list()[0]!.chatId).toBeUndefined();
  });

});

describe("createRoutineBubbles", () => {
  const start = (id: string, name: string, routine: string) =>
    ({ type: "start" as const, id, runId: `run-${id}`, name, routine, detail: "", steps: ["one", "two"], startedAt: 1 });

  it("a Stop marks that sprout's running bubbles Stopping…, step events can't overwrite it, and a stopped finish lingers out", () => {
    vi.useFakeTimers();
    const s = createTaskStatus(() => {});
    const b = createRoutineBubbles(s);
    b.onStatus(start("routine:r:1", "fix the login bug", "r"));
    b.onStatus(start("routine:r:2", "add a test", "r"));
    b.onStatus(start("routine:other", "other", "other"));
    expect(s.list()[0]).toMatchObject({ name: "fix the login bug", routine: "r" });

    b.stopping("r");
    b.onStatus({ type: "step", id: "routine:r:1", step: 1, line: "two" });
    b.onStatus({ type: "step", id: "routine:other", step: 1, line: "two" });
    expect(s.list().map((j) => j.line)).toEqual(["Stopping…", "Stopping…", "two"]);

    b.onStatus({ type: "finish", id: "routine:r:1", state: "failed", line: "Stopped", stopped: true });
    expect(s.list()[0]).toMatchObject({ state: "failed", line: "Stopped", runId: "run-routine:r:1" });
    vi.advanceTimersByTime(FINISHED_LINGER_MS);
    expect(s.list().map((j) => j.id)).toEqual(["routine:r:2", "routine:other"]);
  });

  it("a Stop for one run marks only its bubble; an unknown run or another sprout's marks none", () => {
    const s = createTaskStatus(() => {});
    const b = createRoutineBubbles(s);
    for (const id of ["routine:r:1", "routine:r:2"]) b.onStatus(start(id, id, "r"));
    b.onStatus(start("routine:other", "other", "other"));
    b.stopping("r", "routine:r:gone");
    b.stopping("r", "routine:other");
    expect(s.list().map((j) => j.line)).toEqual(["one", "one", "one"]);
    b.stopping("r", "routine:r:2");
    b.onStatus({ type: "step", id: "routine:r:1", step: 1, line: "two" });
    expect(s.list().map((j) => j.line)).toEqual(["two", "Stopping…", "one"]);
  });

  it("an ordinary failed finish stays sticky; a rerun of a stopped id takes step events again", () => {
    vi.useFakeTimers();
    const s = createTaskStatus(() => {});
    const b = createRoutineBubbles(s);
    b.onStatus(start("routine:r", "r", "r"));
    b.stopping("r");
    b.onStatus({ type: "finish", id: "routine:r", state: "done", line: "Done · 2 steps" }); // stop landed too late
    b.onStatus(start("routine:r", "r", "r"));
    b.onStatus({ type: "step", id: "routine:r", step: 1, line: "two" });
    expect(s.list()[0]!.line).toBe("two");
    b.onStatus({ type: "finish", id: "routine:r", state: "failed", line: "Finished with a failed step" });
    vi.advanceTimersByTime(FINISHED_LINGER_MS * 2);
    expect(s.list()).toMatchObject([{ state: "failed" }]);
  });
});

describe("job projections", () => {
  it("task-status.ts stays browser-safe: no node:* imports, value imports type-only", () => {
    const src = readFileSync(new URL("../src/task-status.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
    expect(src.match(/^import (?!type ).*$/gm) ?? []).toEqual([]);
  });

  it("applyDelegateJob: start (with or without a mount), output, done / failed / user Stop", () => {
    vi.useFakeTimers();
    const s = createTaskStatus(() => {});
    const d = (e: DelegateEvent): void => applyDelegateJob(s, e);
    d({ taskId: "a", type: "started", projectPath: "/work/repo/", instruction: "fix it", mountId: "m1" });
    d({ taskId: "b", type: "started", projectPath: "", instruction: "look" });
    expect(s.list()).toMatchObject([
      { id: "a", kind: "delegate", name: "repo", line: "Starting…", detail: "fix it", state: "running", mountId: "m1" },
      { id: "b", name: "delegate" },
    ]);
    expect(s.list()[1]!.mountId).toBeUndefined();
    d({ taskId: "a", type: "output", line: "  step one \n" });
    d({ taskId: "a", type: "output", line: "   " });
    expect(s.list()[0]!.line).toBe("step one");
    d({ taskId: "a", type: "done", result: "ok" });
    d({ taskId: "b", type: "failed", message: "boom" });
    d({ taskId: "c", type: "cancelled" }); // unknown id: dropped
    expect(s.list().map((j) => [j.id, j.state, j.line])).toEqual([["a", "done", "Done"], ["b", "failed", "boom"]]);
    d({ taskId: "b", type: "started", projectPath: "/r", instruction: "again" });
    d({ taskId: "b", type: "cancelled" });
    vi.advanceTimersByTime(FINISHED_LINGER_MS);
    expect(s.list()).toEqual([]); // done and the user's Stop linger out
  });

  const base = { sessionId: "s1", agent: "claude" as const, mountId: "m1", seq: 0 };
  const live = (s: ReturnType<typeof createTaskStatus>, e: Record<string, unknown>): void =>
    applyLiveJob(s, { ...base, ...e } as LiveEvent);

  it("a linked chat's session bubble names its thread and opens through it, not the mount it started in (#1588)", () => {
    const s = createTaskStatus(() => {});
    live(s, { type: "started", projectPath: "/work/repo", handedOver: 0 });
    applyBoundLiveJob(s, "s1", "claude", "Fix CI", "th-1", "studio");
    const [job] = s.list();
    expect(job).toMatchObject({ name: "Claude Code · #Fix CI · on studio", synced: { surface: "discord", conversationId: "th-1" } });
    expect(job!.mountId).toBeUndefined(); // the chat may be gone (detached) by the click
    live(s, { type: "turn-start" });
    expect(s.list()[0]).toMatchObject({ line: "Working…", name: "Claude Code · #Fix CI · on studio" });
    expect(s.list()[0]!.mountId).toBeUndefined();
  });

  it("applyLiveJob: a fresh start works, a turn's end waits, the next turn works again", () => {
    const s = createTaskStatus(() => {});
    live(s, { type: "started", projectPath: "/work/repo", handedOver: 0 });
    expect(s.list()).toMatchObject([{ id: "live:s1", kind: "live", agent: "claude", name: "Claude Code · repo", line: "Starting…", state: "running", mountId: "m1", waiting: false }]);
    live(s, { type: "output", line: " Read file " });
    expect(s.list()[0]).toMatchObject({ line: "Read file", waiting: false });
    live(s, { type: "turn", result: "ok" });
    expect(s.list()[0]).toMatchObject({ line: "Waiting for you", waiting: true, state: "running" });
    live(s, { type: "turn-start" });
    expect(s.list()[0]).toMatchObject({ line: "Working…", waiting: false });
    live(s, { type: "turn", result: "", failed: "x" });
    expect(s.list()[0]).toMatchObject({ line: "Turn failed", waiting: true });
    live(s, { type: "turn", result: "", interrupted: true });
    expect(s.list()[0]!.line).toBe("Turn stopped");
    live(s, { type: "text", text: "prose" }); // chat-only
    expect(s.list()[0]!.line).toBe("Turn stopped");
  });

  it("applyLiveJob: a lazy resume starts waiting; ended finishes not waiting", () => {
    vi.useFakeTimers();
    const s = createTaskStatus(() => {});
    live(s, { type: "started", projectPath: "", handedOver: 0, waiting: true });
    expect(s.list()[0]).toMatchObject({ name: "Claude Code · scratch", line: "Waiting for you", waiting: true, state: "running" });
    live(s, { type: "ended", reason: "stopped" });
    expect(s.list()[0]).toMatchObject({ state: "done", line: "Session ended", waiting: false });
    vi.advanceTimersByTime(FINISHED_LINGER_MS);
    expect(s.list()).toEqual([]);
    live(s, { sessionId: "s2", type: "started", projectPath: "/r", handedOver: 0 });
    live(s, { sessionId: "s2", type: "turn", result: "" });
    live(s, { sessionId: "s2", type: "ended", reason: "failed" });
    vi.advanceTimersByTime(FINISHED_LINGER_MS * 2);
    expect(s.list()).toMatchObject([{ id: "live:s2", state: "failed", line: "Session died", waiting: false }]);
  });

  it("error() carries a mount, so a chat's failure opens that chat", () => {
    const s = createTaskStatus(() => {});
    s.error("chat:error:m1", { kind: "chat", name: "Chat", line: "boom", mountId: "m1" });
    s.error("chat:error:m1", { kind: "chat", name: "Chat", line: "boom 2", mountId: "m1" });
    expect(s.list()).toMatchObject([{ id: "chat:error:m1", state: "failed", count: 2, line: "boom 2", mountId: "m1" }]);
  });
});
