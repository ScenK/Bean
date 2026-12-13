import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachStdio, buildHandshake, createAttachments, encodeFrame, frameReader, listenRemote, type HostHandlers } from "@bean/host";
import type { CoreStatus } from "../src/channels.js";
import { IPC } from "../src/channels.js";
import { createRemoteCore, createRemoteHomePoll, HOME_POLL_MS, ORPHAN_START_MS, registerRemoteIpc, type SshChild } from "../src/remote-core.js";

const SHELL_A = "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const SHELL_B = "4a2d3c5b-6e7f-4a81-9bac-1d2e3f4a5b6c";
const MOUNT = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";

// `ssh <host> bean-core attach`, minus ssh: the child's stdio is `bean-core attach`'s.
function bridge(path: string): SshChild & { closed: Promise<void> } {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const onClose: (() => void)[] = [];
  let done = false;
  const exit = (): void => { if (!done) { done = true; for (const fn of onClose) fn(); } };
  const closed = attachStdio(path, stdin, stdout).catch(() => {}).then(exit);
  return {
    stdin, stdout, stderr, closed,
    on: (event: string, fn: () => void) => { if (event === "close") onClose.push(fn); },
    // ssh killed / the network gone: the child exits; the core only notices by the missing heartbeat.
    kill: () => { stdin.destroy(); stdout.destroy(); exit(); },
  } as unknown as SshChild & { closed: Promise<void> };
}

const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
};

describe("remote core over the attach bridge (#811)", () => {
  let dir: string;
  let close: (() => void) | undefined;
  afterEach(() => {
    close?.();
    close = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function serve() {
    dir = mkdtempSync(join(tmpdir(), "bean-remote-core-"));
    chmodSync(dir, 0o700);
    const mounts = new Map<string, number>();
    const attachments = createAttachments({
      holder: (id) => mounts.get(id),
      ofClient: (c) => [...mounts].filter(([, v]) => v === c).map(([k]) => k),
      abortTurn: () => {}, expire: () => {}, release: (c) => { for (const [k, v] of mounts) if (v === c) mounts.delete(k); },
      working: () => false,
    });
    const push = attachments.push(() => {});
    const released: string[] = [];
    const handlers = {
      chat: {
        attach: (c: number, m: string) => { mounts.set(m, c); },
        release: (_c: number, m: string) => { released.push(m); mounts.delete(m); },
        chat: async (c: number, m: string, req: { message: string }) => {
          if (mounts.get(m) !== c) throw new Error("not your chat");
          push(m, "delegate", { taskId: "t1", type: "started", mountId: m });
          return { reply: `echo: ${req.message}` };
        },
        sproutRun: async (c: number, m: string, name: string) => {
          if (mounts.get(m) !== c) throw new Error("not your chat");
          push(m, "sprout", { mountId: m, jobId: "job-1", name });
          return { jobId: "job-1" };
        },
      },
      getModel: () => "gpt-test",
      translate: async (text: string) => `译: ${text}`,
    } as unknown as HostHandlers;
    const server = await listenRemote(dir, { handshake: buildHandshake("1.0.0", "linux", []), attachments, handlers });
    close = server.close;
    return { path: server.path, push, released, attachments };
  }

  function shell(path: string, shellId: string) {
    const statuses: CoreStatus[] = [];
    const pushes: Array<{ mountId: string; kind: string; payload: unknown }> = [];
    const working: boolean[] = [];
    const events: Array<{ kind: string; payload: unknown }> = [];
    const children: Array<ReturnType<typeof bridge>> = [];
    const core = createRemoteCore({
      label: "me@box",
      spawn: () => { const c = bridge(path); children.push(c); return c; },
      shellId,
      setupCommand: "ssh-copy-id me@box",
      onPush: (mountId, kind, payload) => pushes.push({ mountId, kind, payload }),
      onEvent: (kind, payload) => events.push({ kind, payload }),
      onStatus: (s) => statuses.push(s),
      onWorking: (w) => working.push(w),
      retryMs: [20],
    });
    const state = (): string | undefined => (core.status() as { state?: string }).state;
    return { core, statuses, pushes, working, events, children, state };
  }

  it("attaches, runs a chat turn, gets its events, and holds keep-awake while work runs", async () => {
    const { path } = await serve();
    const a = shell(path, SHELL_A);
    a.core.connect();
    await until(() => a.state() === "attached");
    expect(a.core.handshake()).toMatchObject({ core: "1.0.0", platform: "linux" });
    await a.core.call("chatAttach", [MOUNT]);
    expect(await a.core.call("chat", [{ history: [], message: "hi" }, MOUNT])).toEqual({ reply: "echo: hi" });
    await until(() => a.pushes.length === 1);
    expect(a.pushes[0]).toMatchObject({ mountId: MOUNT, kind: "delegate", payload: { taskId: "t1", type: "started" } });
    expect(a.working).toEqual([true]);
    await expect(a.core.call("chatOpenPath", ["/etc/hosts", MOUNT])).rejects.toThrow(/not allowed/);
    a.core.detach();
  });

  it("a bot's start/stop on the core reaches the attached shell (#1330), with no chat mounted", async () => {
    const { path, attachments } = await serve();
    attachments.event("chatops", { bot: "discord", running: true, enabled: true }); // nobody attached: dropped
    const a = shell(path, SHELL_A);
    a.core.connect();
    await until(() => a.state() === "attached");
    attachments.event("chatops", { bot: "discord", running: false, enabled: false });
    await until(() => a.events.length === 1);
    expect(a.events).toEqual([{ kind: "chatops", payload: { bot: "discord", running: false, enabled: false } }]);
    a.core.detach();
  });

  it("a bubble's translate (#1322) runs over the wire; a bad argument or no connection is refused", async () => {
    const { path } = await serve();
    const a = shell(path, SHELL_A);
    await expect(a.core.call("translate", ["hi"])).rejects.toThrow("Not connected to me@box — reconnecting.");
    a.core.connect();
    await until(() => a.state() === "attached");
    expect(await a.core.call("translate", ["hi"])).toBe("译: hi");
    await expect(a.core.call("translate", [42])).rejects.toThrow(/Malformed arguments for translate/);
    a.core.detach();
  });

  it("a killed tunnel shows reconnecting, fails calls at once, and resumes with the missed events", async () => {
    const { path, push } = await serve();
    const a = shell(path, SHELL_A);
    a.core.connect();
    await until(() => a.state() === "attached");
    await a.core.call("chatAttach", [MOUNT]);
    a.children[0]!.kill();
    await until(() => a.statuses.some((s) => s.kind === "remote" && s.state === "reconnecting"));
    // Never attached before → no setup hint once it has been; it was attached, so none here.
    expect(a.statuses.find((s) => s.kind === "remote" && s.state === "reconnecting")).not.toHaveProperty("command");
    push(MOUNT, "delegate", { taskId: "t2", type: "done", mountId: MOUNT });
    await until(() => a.state() === "attached");
    await until(() => a.pushes.some((p) => (p.payload as { taskId?: string }).taskId === "t2"));
    a.core.detach();
  });

  it("a chat's sprout run (#922) starts over the wire and its end arrives after a dropped link", async () => {
    const { path, push } = await serve();
    const a = shell(path, SHELL_A);
    a.core.connect();
    await until(() => a.state() === "attached");
    await a.core.call("chatAttach", [MOUNT]);
    expect(await a.core.call("chatSproutRun", ["digest", "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b", MOUNT])).toEqual({ jobId: "job-1" });
    a.children[0]!.kill();
    await until(() => a.state() === "reconnecting");
    push(MOUNT, "sprout", { mountId: MOUNT, jobId: "job-1", status: "ok", text: "digest finished ✓" });
    await until(() => a.state() === "attached");
    await until(() => a.pushes.some((p) => (p.payload as { status?: string }).status === "ok"));
    expect(a.pushes.filter((p) => p.kind === "sprout").map((p) => p.payload)).toEqual([
      { mountId: MOUNT, jobId: "job-1", name: "digest" },
      { mountId: MOUNT, jobId: "job-1", status: "ok", text: "digest finished ✓" },
    ]);
    a.core.detach();
  });

  it("a second shell displaces the first, which waits for Take back", async () => {
    const { path } = await serve();
    const a = shell(path, SHELL_A);
    const b = shell(path, SHELL_B);
    a.core.connect();
    await until(() => a.state() === "attached");
    b.core.connect();
    await until(() => a.state() === "revoked");
    await until(() => b.state() === "attached");
    await new Promise((r) => setTimeout(r, 100));
    expect(a.state()).toBe("revoked"); // no reconnect of its own
    expect(a.children).toHaveLength(1);
    a.core.takeBack();
    await until(() => a.state() === "attached");
    await until(() => b.state() === "revoked");
    a.core.detach();
    b.core.detach();
  });

  it("a never-attached host shows ssh's error and the one-time setup command", async () => {
    const stderr = new PassThrough();
    const onClose: (() => void)[] = [];
    const child = {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr,
      on: (event: string, fn: () => void) => { if (event === "close") onClose.push(fn); },
      kill: () => {},
    } as unknown as SshChild;
    const statuses: CoreStatus[] = [];
    const core = createRemoteCore({
      label: "me@box", spawn: () => child, shellId: SHELL_A, setupCommand: "ssh-copy-id me@box",
      onPush: () => {}, onStatus: (s) => statuses.push(s), onWorking: () => {}, retryMs: [60_000],
    });
    core.connect();
    stderr.write("me@box: Permission denied (publickey).\n");
    await new Promise((r) => setTimeout(r, 0));
    for (const fn of onClose) fn();
    expect(core.status()).toEqual({
      kind: "remote", host: "me@box", state: "reconnecting",
      message: "me@box: Permission denied (publickey).", command: "ssh-copy-id me@box",
    });
    core.detach();
  });

  it("a contract version mismatch is a blocking state, not a retry loop", async () => {
    const stdout = new PassThrough();
    let spawned = 0;
    const core = createRemoteCore({
      label: "me@box",
      spawn: () => {
        spawned++;
        return { stdin: new PassThrough(), stdout, stderr: new PassThrough(), on: () => {}, kill: () => {} } as unknown as SshChild;
      },
      shellId: SHELL_A, setupCommand: "x", cli: "ssh me@box", onPush: () => {}, onStatus: () => {}, onWorking: () => {}, retryMs: [1],
    });
    core.connect();
    stdout.write(encodeFrame({ type: "error", handshake: { contract: 999, core: "9", platform: "linux", capabilities: [] }, message: "mismatch" })!);
    await new Promise((r) => setTimeout(r, 20));
    // The recovery (#838): the box's own update needs no attach.
    expect(core.status()).toMatchObject({
      state: "mismatch", message: expect.stringContaining("v999"), command: "ssh me@box bean-core update --yes", cli: "ssh me@box",
    });
    expect(spawned).toBe(1);
  });
});

// A scripted core: each spawn is a child whose frames the test reads and answers by hand.
function scripted() {
  const kids: Array<{ frames: Record<string, unknown>[]; send: (m: unknown) => void; exit: () => void }> = [];
  const spawn = (): SshChild => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const onClose: (() => void)[] = [];
    const frames: Record<string, unknown>[] = [];
    stdin.on("data", frameReader((m) => frames.push(m as Record<string, unknown>), () => {}));
    let gone = false;
    const exit = (): void => { if (!gone) { gone = true; for (const fn of onClose) fn(); } };
    kids.push({ frames, send: (m) => stdout.write(encodeFrame(m)!), exit });
    return {
      stdin, stdout, stderr: new PassThrough(),
      on: (event: string, fn: () => void) => { if (event === "close") onClose.push(fn); },
      kill: exit,
    } as unknown as SshChild;
  };
  const attached = { type: "attached", handshake: buildHandshake("1", "linux", []), generation: 1, clientId: -1 };
  return { kids, spawn, attached };
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
const START = { projectPath: "/p", prompt: "do it", instruction: "do it" };
const started = (seq: number, taskId: string) =>
  ({ type: "push", mountId: MOUNT, seq, kind: "delegate", payload: { taskId, type: "started", projectPath: "/p", instruction: "do it", mountId: MOUNT } });

describe("a delegate start whose reply a drop lost (#811 review)", () => {
  const make = (spawn: () => SshChild) => createRemoteCore({
    label: "me@box", spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {}, onWorking: () => {}, retryMs: [1],
  });

  it("resolves with the task id from the `started` the core sent before the drop", async () => {
    const { kids, spawn, attached } = scripted();
    const core = make(spawn);
    core.connect();
    kids[0]!.send(attached);
    await tick();
    const start = core.call("delegateStart", [START, MOUNT]);
    kids[0]!.send(started(1, "t9"));
    await tick();
    kids[0]!.exit(); // the reply never comes
    await expect(start).resolves.toBe("t9");
    core.detach();
  });

  it("resolves from the resume replay after a reconnect, and never re-sends the start", async () => {
    const { kids, spawn, attached } = scripted();
    const core = make(spawn);
    core.connect();
    kids[0]!.send(attached);
    await tick();
    const start = core.call("delegateStart", [START, MOUNT]);
    await tick();
    kids[0]!.exit();
    await new Promise((r) => setTimeout(r, 20));
    expect(kids).toHaveLength(2);
    kids[1]!.send(attached);
    kids[1]!.send(started(1, "t7"));
    await expect(start).resolves.toBe("t7");
    expect(kids[1]!.frames.some((f) => f.type === "call")).toBe(false);
    core.detach();
  });

  it("a scratch-workspace start (no project) matches the core's resolved scratch path", async () => {
    const { kids, spawn, attached } = scripted();
    const core = make(spawn);
    core.connect();
    kids[0]!.send(attached);
    await tick();
    const start = core.call("delegateStart", [{ ...START, projectPath: "" }, MOUNT]);
    await tick();
    kids[0]!.exit();
    await new Promise((r) => setTimeout(r, 20));
    kids[1]!.send(attached);
    kids[1]!.send({ ...started(1, "t5"), payload: { taskId: "t5", type: "started", projectPath: "/home/me/.bean/scratch", instruction: "do it", mountId: MOUNT } });
    await expect(start).resolves.toBe("t5");
    core.detach();
  });

  it("a configured project still has to match its own path", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const { kids, spawn, attached } = scripted();
      const core = make(spawn);
      core.connect();
      kids[0]!.send(attached);
      await vi.advanceTimersByTimeAsync(5);
      const start = core.call("delegateStart", [START, MOUNT]);
      start.catch(() => {});
      kids[0]!.exit();
      await vi.advanceTimersByTimeAsync(5);
      kids[1]!.send(attached);
      kids[1]!.send({ ...started(1, "tX"), payload: { taskId: "tX", type: "started", projectPath: "/other", instruction: "do it", mountId: MOUNT } });
      await vi.advanceTimersByTimeAsync(ORPHAN_START_MS + 5);
      await expect(start).rejects.toThrow(/never confirmed/);
      core.detach();
    } finally { vi.useRealTimers(); }
  });

  it("other in-flight calls fail at once; a start the core never ran fails after the grace", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const { kids, spawn, attached } = scripted();
      const core = make(spawn);
      core.connect();
      kids[0]!.send(attached);
      await vi.advanceTimersByTimeAsync(5);
      const start = core.call("delegateStart", [START, MOUNT]);
      const model = core.call("getModel", []);
      start.catch(() => {});
      kids[0]!.exit();
      await expect(model).rejects.toThrow(/Lost the connection/);
      await vi.advanceTimersByTimeAsync(5);
      kids[1]!.send(attached);
      await vi.advanceTimersByTimeAsync(ORPHAN_START_MS + 5);
      await expect(start).rejects.toThrow(/never confirmed/);
      core.detach();
    } finally { vi.useRealTimers(); }
  });
});

describe("registerRemoteIpc", () => {
  it("sends remote-safe ops over the wire, tracks chat mounts, and refuses the rest", async () => {
    const handles = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const ons = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const call = vi.fn(async (op: string) => (op === "getModel" ? "gpt" : undefined));
    const mounts = new Map<string, number>();
    const onConfigSaved = vi.fn();
    const remote = registerRemoteIpc(
      { handle: (c, f) => { handles.set(c, f); }, on: (c, f) => { ons.set(c, f); } },
      { core: { call, handshake: () => undefined }, mounts, onConfigSaved },
    );
    const e = { sender: { id: 7 } };
    expect(await handles.get(IPC.getModel)!(e)).toBe("gpt");
    await handles.get(IPC.translate)!(e, "hi");
    expect(call).toHaveBeenCalledWith("translate", ["hi"]);
    // A Settings save is a patch over the wire; the windows refetch their CLI catalogs after it.
    await handles.get(IPC.saveConfig)!(e, { model: "m" });
    expect(call).toHaveBeenCalledWith("saveConfig", [{ model: "m" }]);
    expect(onConfigSaved).toHaveBeenCalledTimes(1);
    ons.get(IPC.chatAttach)!(e, MOUNT);
    expect(mounts.get(MOUNT)).toBe(7);
    await expect(Promise.resolve().then(() => handles.get(IPC.listNotes)!(e))).rejects.toThrow(/remote core/);
    await expect(Promise.resolve().then(() => handles.get(IPC.handshake)!(e))).rejects.toThrow(/reconnecting/);
    // Host-bound channels fail the contract (no capabilities), before anything is sent.
    await expect(Promise.resolve().then(() => handles.get(IPC.chatOpenPath)!(e, "/x", MOUNT))).rejects.toThrow(/capability/);
    call.mockClear();
    remote.reattach();
    expect(call).toHaveBeenCalledWith("chatAttach", [MOUNT]);
    remote.releaseClient(7);
    expect(call).toHaveBeenCalledWith("chatRelease", [MOUNT]);
    expect(mounts.size).toBe(0);
  });
});

describe("translate against an older core (#1322)", () => {
  it("surfaces the core's unknown-op refusal", async () => {
    const { kids, spawn, attached } = scripted();
    const core = createRemoteCore({
      label: "me@box", spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {}, onWorking: () => {}, retryMs: [1],
    });
    core.connect();
    kids[0]!.send(attached);
    await tick();
    const res = core.call("translate", ["hi"]);
    await tick();
    const frame = kids[0]!.frames.find((f) => f.op === "translate");
    expect(frame).toMatchObject({ args: ["hi"] });
    kids[0]!.send({ type: "result", id: frame!.id, ok: false, error: "translate is not allowed over a remote attach." });
    await expect(res).rejects.toThrow("translate is not allowed over a remote attach.");
    core.detach();
  });
});

describe("a chat sprout start whose reply a drop lost (#922)", () => {
  const make = (spawn: () => SshChild) => createRemoteCore({
    label: "me@box", spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {}, onWorking: () => {}, retryMs: [1],
  });
  const THREAD = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
  const admitted = (seq: number, jobId: string, name: string) =>
    ({ type: "push", mountId: MOUNT, seq, kind: "sprout", payload: { mountId: MOUNT, jobId, name } });

  it("resolves with the job id from the replayed admission, never re-sending the start", async () => {
    const { kids, spawn, attached } = scripted();
    const core = make(spawn);
    core.connect();
    kids[0]!.send(attached);
    await tick();
    const start = core.call("chatSproutRun", ["digest", THREAD, MOUNT]);
    await tick();
    kids[0]!.exit();
    await new Promise((r) => setTimeout(r, 20));
    kids[1]!.send(attached);
    kids[1]!.send(admitted(1, "job-7", "digest"));
    await expect(start).resolves.toEqual({ jobId: "job-7" });
    expect(kids[1]!.frames.some((f) => f.type === "call")).toBe(false);
    core.detach();
  });

  it("another sprout's admission or a delegate's start doesn't answer it: it fails after the grace", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const { kids, spawn, attached } = scripted();
      const core = make(spawn);
      core.connect();
      kids[0]!.send(attached);
      await vi.advanceTimersByTimeAsync(5);
      const start = core.call("chatSproutRun", ["digest", THREAD, MOUNT]);
      start.catch(() => {});
      kids[0]!.exit();
      await vi.advanceTimersByTimeAsync(5);
      kids[1]!.send(attached);
      kids[1]!.send(admitted(1, "job-8", "other"));
      kids[1]!.send(started(2, "t1"));
      await vi.advanceTimersByTimeAsync(ORPHAN_START_MS + 5);
      await expect(start).rejects.toThrow(/never confirmed/);
      core.detach();
    } finally { vi.useRealTimers(); }
  });
});

describe("remote Home count (#961)", () => {
  it("only the latest read counts: an older reply that lands after a newer one is dropped", async () => {
    const replies: Array<(n: unknown) => void> = [];
    const call = vi.fn(() => new Promise<unknown>((r) => { replies.push(r); }));
    const onCount = vi.fn();
    const poll = createRemoteHomePoll({ call, onCount });
    poll.attached(); // read 1
    poll.check(); // read 2 (a post's nudge)
    replies[1]!(0); // the drained count lands first
    replies[0]!(1); // the stale count
    await Promise.resolve();
    expect(onCount.mock.calls).toEqual([[0]]);
    poll.detached();
  });

  it("asks on attach and on a bounded poll while attached; a reply from an earlier connection is discarded", async () => {
    vi.useFakeTimers();
    try {
      const replies: Array<(n: unknown) => void> = [];
      const call = vi.fn(() => new Promise<unknown>((r) => { replies.push(r); }));
      const onCount = vi.fn();
      const poll = createRemoteHomePoll({ call, onCount });
      poll.check(); // not attached: no call
      expect(call).not.toHaveBeenCalled();
      poll.attached();
      expect(call).toHaveBeenCalledWith("homePending", []);
      poll.detached();
      poll.attached(); // a reconnect: the first reply is stale
      replies[0]!(4);
      replies[1]!(2);
      await Promise.resolve();
      expect(onCount.mock.calls).toEqual([[2]]);
      vi.advanceTimersByTime(HOME_POLL_MS);
      expect(call).toHaveBeenCalledTimes(3);
      replies[2]!("lots"); // malformed: ignored
      await Promise.resolve();
      expect(onCount).toHaveBeenCalledTimes(1);
      poll.detached();
      vi.advanceTimersByTime(HOME_POLL_MS * 3);
      expect(call).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
