import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { homeJob, type TaskJob } from "@bean/host";
import { createRemoteJobs, REMOTE_STALE_MS, remoteWorking } from "../src/remote-jobs.js";
import type { CoreStatus } from "../src/channels.js";

const M = "mount-1";
const remote = (state: Extract<CoreStatus, { kind: "remote" }>["state"]): CoreStatus => ({ kind: "remote", host: "me@box", state });
const live = (payload: Record<string, unknown>) => ({ sessionId: "s1", agent: "claude", mountId: M, seq: 1, ...payload });

describe("createRemoteJobs (#1440)", () => {
  let sent: TaskJob[][];
  let jobs: ReturnType<typeof createRemoteJobs>;
  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    jobs = createRemoteJobs({ send: (l) => sent.push(l) });
  });
  afterEach(() => vi.useRealTimers());
  const ids = (): string[] => jobs.list().map((j) => j.id);

  it("projects a live session onto a bubble with its agent badge, waiting after a turn, without its full path", () => {
    jobs.onPush(M, "live", live({ type: "started", projectPath: "/home/me/secret/app", handedOver: 0 }));
    expect(jobs.list()[0]).toMatchObject({ id: "live:s1", kind: "live", agent: "claude", name: "Claude Code · app", mountId: M, state: "running", detail: "" });
    jobs.onPush(M, "live", live({ type: "turn", result: "ok" }));
    expect(jobs.list()[0]).toMatchObject({ line: "Waiting for you", waiting: true });
    expect(sent.at(-1)![0]!.detail).toBe("");
  });

  it("projects a delegate without broadcasting its instruction, raw output or error", () => {
    jobs.onPush(M, "delegate", { taskId: "t1", type: "started", projectPath: "/p/app", instruction: "fix the secret thing", mountId: M });
    jobs.onPush(M, "delegate", { taskId: "t1", type: "output", line: "$ cat /home/me/secret/app/.env", mountId: M });
    expect(jobs.list()[0]).toMatchObject({ id: "t1", kind: "delegate", name: "app", line: "Working…", detail: "", mountId: M });
    jobs.onPush(M, "delegate", { taskId: "t1", type: "failed", message: "ENOENT /home/me/secret/app", mountId: M });
    expect(jobs.list()[0]).toMatchObject({ state: "failed", line: "Failed — details in the chat" });
    expect(JSON.stringify(sent)).not.toContain("secret");
    jobs.onPush(M, "live", live({ type: "started", projectPath: "/p" }));
    jobs.onPush(M, "live", live({ type: "ended", reason: "failed", error: "crashed in /home/me/secret" }));
    expect(jobs.list()[1]).toMatchObject({ state: "failed", line: "Failed — details in the chat" });
    expect(JSON.stringify(sent)).not.toContain("secret");
  });

  it("drops malformed pushes: wrong chat, unknown agent or type, missing fields", () => {
    jobs.onPush("other", "live", live({ type: "started", projectPath: "/p" }));
    jobs.onPush(M, "live", live({ type: "started", projectPath: "/p", agent: "evil" }));
    jobs.onPush(M, "live", live({ type: "bogus" }));
    jobs.onPush(M, "live", live({ type: "started" }));
    jobs.onPush(M, "delegate", { taskId: "t1", type: "started", projectPath: "/p", instruction: "x" }); // no mountId
    jobs.onPush(M, "delegate", { taskId: 5, type: "started", projectPath: "/p", instruction: "x", mountId: M });
    jobs.onPush(M, "delegate", null);
    jobs.onPush(M, "live", live({ type: "ended", reason: "failed", error: { not: "a string" } }));
    jobs.onPush(M, "sprout", { jobId: "j", name: "n", mountId: M });
    expect(jobs.list()).toEqual([]);
  });

  it("rebuilds a bubble for a later event whose acked `started` it no longer shows", () => {
    jobs.onPush(M, "live", live({ type: "output", line: "still going" }));
    expect(jobs.list()[0]).toMatchObject({ id: "live:s1", kind: "live", agent: "claude", line: "Working…", mountId: M, state: "running" });
    jobs.onPush(M, "delegate", { taskId: "t2", type: "output", line: "step", mountId: M });
    expect(jobs.list()[1]).toMatchObject({ id: "t2", kind: "delegate", line: "Working…", mountId: M });
    // Only the failure replayed: still a sticky failed bubble, not nothing.
    jobs.onPush(M, "delegate", { taskId: "t3", type: "failed", message: "boom", mountId: M });
    jobs.onPush(M, "live", { ...live({ type: "ended", reason: "failed" }), sessionId: "s2" });
    expect(jobs.list().slice(2)).toEqual([
      expect.objectContaining({ id: "t3", kind: "delegate", state: "failed", mountId: M }),
      expect.objectContaining({ id: "live:s2", kind: "live", state: "failed", mountId: M }),
    ]);
    vi.advanceTimersByTime(60_000);
    expect(jobs.list().length).toBe(4);
  });

  it("a released chat's running work goes (the core sends no `ended` for it); its failures stay", () => {
    jobs.onPush(M, "live", live({ type: "started", projectPath: "/p" }));
    jobs.onPush(M, "delegate", { taskId: "t1", type: "started", projectPath: "/p", instruction: "x", mountId: M });
    jobs.chatTurn(M)("boom");
    jobs.onPush("m2", "delegate", { taskId: "t2", type: "started", projectPath: "/p", instruction: "x", mountId: "m2" });
    jobs.releaseMount(M);
    expect(ids()).toEqual([`chat:error:${M}`, "t2"]);
  });

  it("keep-awake: a delegate or a live turn holds it, a session waiting for the user doesn't, nor does a cleared one", () => {
    jobs.onPush(M, "live", live({ type: "started", projectPath: "/p", waiting: true }));
    expect(remoteWorking(jobs.list())).toBe(false);
    jobs.onPush(M, "live", live({ type: "turn-start" }));
    expect(remoteWorking(jobs.list())).toBe(true);
    jobs.onPush(M, "live", live({ type: "turn", result: "ok" }));
    expect(remoteWorking(jobs.list())).toBe(false);
    jobs.onPush(M, "delegate", { taskId: "t1", type: "started", projectPath: "/p", instruction: "x", mountId: M });
    expect(remoteWorking(sent.at(-1)!)).toBe(true);
    jobs.onStatus(remote("reconnecting"));
    vi.advanceTimersByTime(REMOTE_STALE_MS);
    expect(remoteWorking(sent.at(-1)!)).toBe(false); // the sweep releases it too: one list, one source
    jobs.onPush(M, "delegate", { taskId: "t2", type: "started", projectPath: "/p", instruction: "x", mountId: M });
    jobs.releaseMount(M);
    expect(remoteWorking(sent.at(-1)!)).toBe(false);
  });

  it("keeps the Home bubble apart: a poll neither overwrites nor brings back work, a clear keeps Home", () => {
    jobs.onPush(M, "live", live({ type: "started", projectPath: "/p" }));
    jobs.setHome(homeJob(2, "Bean"));
    expect(ids()).toEqual(["home:posts", "live:s1"]);
    jobs.onStatus(remote("revoked"));
    expect(ids()).toEqual(["home:posts"]);
    jobs.setHome(homeJob(1, "Bean"));
    expect(ids()).toEqual(["home:posts"]);
    jobs.setHome(undefined);
    expect(ids()).toEqual([]);
  });

  it("clears every work bubble at once on revoked, busy or mismatch", () => {
    for (const state of ["revoked", "busy", "mismatch"] as const) {
      jobs.onStatus(remote("attached")); // Take back / Check again
      jobs.onPush(M, "delegate", { taskId: "t1", type: "started", projectPath: "/p", instruction: "x", mountId: M });
      jobs.chatTurn(M)("boom");
      expect(jobs.list().length).toBe(2);
      const end = jobs.chatTurn(M);
      jobs.onStatus(remote(state));
      expect(jobs.list()).toEqual([]);
      end("Lost the connection to me@box."); // its call fails right after the drop
      expect(jobs.list()).toEqual([]);
    }
    jobs.onStatus(remote("attached"));
    jobs.chatTurn(M)("boom");
    expect(jobs.list().length).toBe(1);
  });

  it("sweeps stale work only if reconnecting outlasts the core's grace; a reattach calls it off", () => {
    jobs.onPush(M, "live", live({ type: "started", projectPath: "/p" }));
    jobs.onStatus(remote("reconnecting"));
    vi.advanceTimersByTime(REMOTE_STALE_MS - 1);
    jobs.onStatus(remote("reconnecting")); // a later retry doesn't restart the clock
    jobs.onStatus(remote("attached"));
    vi.advanceTimersByTime(REMOTE_STALE_MS);
    expect(ids()).toEqual(["live:s1"]);
    jobs.onStatus(remote("reconnecting"));
    vi.advanceTimersByTime(REMOTE_STALE_MS / 2);
    jobs.onStatus(remote("reconnecting"));
    vi.advanceTimersByTime(REMOTE_STALE_MS / 2);
    expect(ids()).toEqual([]);
  });

  it("a Bean turn: Thinking… while in flight, gone on success, a sticky per-chat error on failure", () => {
    const end = jobs.chatTurn(M);
    expect(jobs.list()[0]).toMatchObject({ kind: "chat", line: "Thinking…", mountId: M, state: "running" });
    end();
    expect(jobs.list()).toEqual([]);
    jobs.chatTurn(M)("No API key");
    jobs.chatTurn(M)("ENOENT /home/me/secret/app");
    expect(jobs.list()).toEqual([expect.objectContaining({ id: `chat:error:${M}`, state: "failed", count: 2, mountId: M,
      line: "Failed — details in the chat", detail: "" })]);
    expect(JSON.stringify(sent)).not.toContain("secret");
    vi.advanceTimersByTime(60_000);
    expect(jobs.list().length).toBe(1);
    jobs.dismiss(`chat:error:${M}`);
    jobs.dismiss(42); // not a string: ignored
    expect(jobs.list()).toEqual([]);
  });
});
