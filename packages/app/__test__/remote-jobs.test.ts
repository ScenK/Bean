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
    jobs.onPush(M, "live", live({ type: "started", projectPath: "/p" }));
    jobs.onPush(M, "live", live({ type: "ended", reason: "failed", error: "crashed in /home/me/secret" }));
    expect(jobs.list()[1]).toMatchObject({ state: "failed", line: "Failed — details in the chat" });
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
    jobs.onPush(M, "plan", { planId: "j", mountId: M });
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
    jobs.beanTurn(M, undefined, true);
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
      jobs.beanTurn(M, undefined, true);
      expect(jobs.list().length).toBe(2);
      jobs.beanTurn(M, { id: "t1" });
      jobs.onStatus(remote(state));
      expect(jobs.list()).toEqual([]);
      jobs.beanTurn(M, undefined, true); // told right after the drop
      expect(jobs.list()).toEqual([]);
    }
    jobs.onStatus(remote("attached"));
    jobs.beanTurn(M, undefined, true);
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

  describe("chats no window here has (#1926)", () => {
    const [C, C2, C3] = ["a0000000-0000-4000-8000-000000000001", "a0000000-0000-4000-8000-000000000002", "a0000000-0000-4000-8000-000000000003"];
    let held: Set<string>;
    const row = (working: boolean, id = C) => ({ id, title: "secret title", updatedAt: "2026-01-01T00:00:00.000Z", agents: [], starred: false, groupName: null, activity: { working, live: false, awaiting: false } });
    const tell = (working: boolean, id = C): void => jobs.onRoomList({ kind: "upsert", row: row(working, id) });
    const start = (taskId = "t1"): void => jobs.onPush(M, "delegate", { taskId, type: "started", projectPath: "/p", instruction: "x", mountId: M });
    beforeEach(() => {
      held = new Set([C]);
      jobs = createRemoteJobs({ send: (l) => sent.push(l), chatOf: (m) => (m === M ? C : undefined), holds: (c) => held.has(c) });
    });
    const close = (): void => { held.delete(C); jobs.releaseMount(M); };

    it("window closed mid-run: one bubble for the chat, held awake, until the run finishes", () => {
      start();
      tell(true);
      expect(ids()).toEqual(["t1"]); // the window's own bubble says it
      close();
      expect(sent.at(-1)).toEqual([expect.objectContaining({ id: `room:${C}`, state: "running", line: "Working…", detail: "", chatId: C })]);
      expect(JSON.stringify(sent.at(-1))).not.toContain("secret");
      expect(remoteWorking(sent.at(-1)!)).toBe(true);
      tell(true);
      expect(ids()).toEqual([`room:${C}`]);
      tell(false);
      expect(sent.at(-1)).toEqual([]);
      expect(remoteWorking(sent.at(-1)!)).toBe(false);
    });

    it("a plan that only waits says so and keeps nothing awake; work beside it does (#1948)", () => {
      const plan = (state: "checkpoint" | "paused" | undefined, working = false): void =>
        jobs.onRoomList({ kind: "upsert", row: { ...row(working, C2), activity: { working, live: false, awaiting: state !== undefined, ...(state ? { plan: state } : {}) } } });
      plan("checkpoint");
      expect(sent.at(-1)).toEqual([expect.objectContaining({ id: `room:${C2}`, line: "Waiting for approval", waiting: true, chatId: C2 })]);
      expect(remoteWorking(sent.at(-1)!)).toBe(false);
      plan("paused");
      expect(sent.at(-1)![0]).toMatchObject({ line: "Plan paused", waiting: true });
      plan("paused", true);
      expect(sent.at(-1)![0]).toMatchObject({ line: "Working…" });
      expect(sent.at(-1)![0]!.waiting).toBeUndefined();
      expect(remoteWorking(sent.at(-1)!)).toBe(true);
      plan("paused");
      expect(remoteWorking(sent.at(-1)!)).toBe(false);
      held.add(C2); // a window opens the chat: it shows the plan itself
      jobs.tagChats();
      expect(sent.at(-1)).toEqual([]);
      held.delete(C2);
      jobs.seedRooms([{ ...row(false, C2), activity: { working: false, live: false, awaiting: true, plan: "paused" } }]);
      expect(sent.at(-1)).toEqual([expect.objectContaining({ id: `room:${C2}`, line: "Plan paused", waiting: true })]);
      plan(undefined);
      expect(sent.at(-1)).toEqual([]);
    });

    it("a plan's command in a chat a window here has shows no second bubble, but keeps this machine awake until it waits (#1948)", () => {
      const awake: boolean[] = [];
      jobs = createRemoteJobs({ send: (l, working) => { sent.push(l); awake.push(working); }, holds: () => true });
      tell(true);
      expect([sent.at(-1), awake.at(-1)]).toEqual([[], true]);
      jobs.onRoomList({ kind: "upsert", row: { ...row(false), activity: { working: false, live: false, awaiting: true, plan: "checkpoint" } } });
      expect([sent.at(-1), awake.at(-1)]).toEqual([[], false]);
      tell(true);
      tell(false);
      expect(awake.at(-1)).toBe(false);
      tell(true);
      jobs.onStatus(remote("revoked"));
      expect(awake.at(-1)).toBe(false);
    });

    it("work told after the window went shows too; a deleted chat's bubble goes; other changes and junk do nothing", () => {
      close();
      tell(true);
      tell(true, C2);
      expect(ids()).toEqual([`room:${C}`, `room:${C2}`]);
      for (const junk of [null, { kind: "refresh" }, { kind: "upsert", row: { id: C } }]) jobs.onRoomList(junk);
      expect(ids()).toEqual([`room:${C}`, `room:${C2}`]);
      jobs.onRoomList({ kind: "delete", id: C });
      expect(ids()).toEqual([`room:${C2}`]);
    });

    it("reopened, the chat's own delegate bubble takes over from the chat's", () => {
      tell(true);
      close();
      held.add(C);
      start("t2");
      expect(ids()).toEqual(["t2"]);
    });

    it("a reattach seeds from the chat list: what ended meanwhile goes, what a sweep took comes back", () => {
      start();
      tell(true);
      jobs.onStatus(remote("reconnecting"));
      vi.advanceTimersByTime(REMOTE_STALE_MS);
      expect(ids()).toEqual([]);
      jobs.onStatus(remote("attached"));
      jobs.seedRooms([row(true), row(false, C2), row(true, C3)]);
      expect(ids()).toEqual([`room:${C}`, `room:${C3}`]);
      jobs.seedRooms([{ id: C, title: "an older core says nothing" }]);
      expect(ids()).toEqual([`room:${C}`, `room:${C3}`]);
      jobs.seedRooms([row(false)]);
      expect(ids()).toEqual([]);
      start();
      jobs.seedRooms([row(false)]);
      expect(ids()).toEqual([]);
    });

    it("a reattach keeps the delegate of a chat the list doesn't name (off the record)", () => {
      start();
      jobs.seedRooms([row(false, C2)]);
      expect(ids()).toEqual(["t1"]);
    });

    it("goes at once when another machine takes the core", () => {
      tell(true, C2);
      jobs.onStatus(remote("revoked"));
      expect(sent.at(-1)).toEqual([]);
    });
  });

  it("a Bean turn: Thinking… while in flight, gone on success, a sticky per-chat error on failure", () => {
    jobs.beanTurn(M, { id: "t1" });
    jobs.beanTurn(M, { id: "t1" }); // told again: a reconnect, or a Stop
    expect(jobs.list()).toEqual([expect.objectContaining({ kind: "chat", line: "Thinking…", mountId: M, state: "running" })]);
    jobs.beanTurn(M, undefined);
    expect(jobs.list()).toEqual([]);
    jobs.beanTurn(M, undefined, true);
    jobs.beanTurn(M, undefined, true);
    expect(jobs.list()).toEqual([expect.objectContaining({ id: `chat:error:${M}`, state: "failed", count: 2, mountId: M,
      line: "Failed — details in the chat", detail: "" })]);
    vi.advanceTimersByTime(60_000);
    expect(jobs.list().length).toBe(1);
    jobs.dismiss(`chat:error:${M}`);
    jobs.dismiss(42); // not a string: ignored
    expect(jobs.list()).toEqual([]);
  });
});
