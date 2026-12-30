import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachStdio, buildHandshake, checkHandshake, createAttachments, encodeFrame, frameReader, listenRemote, MAX_IN_FLIGHT, type HostHandlers } from "@bean/host";
import type { CoreStatus } from "../src/channels.js";
import { IPC } from "../src/channels.js";
import { createRemoteCore, createRemoteHomePoll, HEARTBEAT_MS, HOME_POLL_MS, ORPHAN_START_MS, registerRemoteIpc, SHELL_DEVICE, type SshChild } from "../src/remote-core.js";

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
      disconnected: () => {}, expire: () => {}, release: (c) => { for (const [k, v] of mounts) if (v === c) mounts.delete(k); },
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
      retryMs: [20],
    });
    const state = (): string | undefined => (core.status() as { state?: string }).state;
    return { core, statuses, pushes, events, children, state };
  }

  it("attaches, runs a chat turn, gets its events, and gets its pushes", async () => {
    const { path } = await serve();
    const a = shell(path, SHELL_A);
    a.core.connect();
    await until(() => a.state() === "attached");
    expect(a.core.handshake()).toMatchObject({ core: "1.0.0", platform: "linux" });
    await a.core.call("chatAttach", [MOUNT]);
    expect(await a.core.call("chat", [{ history: [], message: "hi" }, MOUNT])).toEqual({ reply: "echo: hi" });
    await until(() => a.pushes.length === 1);
    expect(a.pushes[0]).toMatchObject({ mountId: MOUNT, kind: "delegate", payload: { taskId: "t1", type: "started" } });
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

  it("a burst past the core's in-flight cap queues instead of failing 'Too many calls in flight'", async () => {
    const { path } = await serve();
    const a = shell(path, SHELL_A);
    a.core.connect();
    await until(() => a.state() === "attached");
    const texts = Array.from({ length: 80 }, (_, i) => `t${i}`);
    expect(await Promise.all(texts.map((t) => a.core.call("translate", [t])))).toEqual(texts.map((t) => `译: ${t}`));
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

  it("a second shell finds the first busy, takes over on request, and a safe Take back finds it busy (#1379)", async () => {
    const { path } = await serve();
    const a = shell(path, SHELL_A);
    const b = shell(path, SHELL_B);
    a.core.connect();
    await until(() => a.state() === "attached");
    b.core.connect(); // a safe attach: A's idle time is unknown, so it keeps the core
    await until(() => b.state() === "busy");
    expect(b.core.status()).toMatchObject({ state: "busy", working: false });
    expect(b.core.status()).not.toHaveProperty("activeAt");
    await new Promise((r) => setTimeout(r, 100));
    expect(a.state()).toBe("attached");
    expect(b.children).toHaveLength(1); // no retry of its own
    b.core.takeOver();
    await until(() => a.state() === "revoked");
    await until(() => b.state() === "attached");
    expect(a.children).toHaveLength(1); // no reconnect of its own
    a.core.takeBack();
    await until(() => a.state() === "busy");
    expect(b.state()).toBe("attached");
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
      onPush: () => {}, onStatus: (s) => statuses.push(s), retryMs: [60_000],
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

  // One attach answered with `frame`: the status it leaves.
  async function answered(frame: Record<string, unknown>) {
    const stdout = new PassThrough();
    let spawned = 0;
    const core = createRemoteCore({
      label: "me@box",
      spawn: () => {
        spawned++;
        return { stdin: new PassThrough(), stdout, stderr: new PassThrough(), on: () => {}, kill: () => {} } as unknown as SshChild;
      },
      shellId: SHELL_A, setupCommand: "x", cli: "ssh me@box /usr/local/bin/bean-core", onPush: () => {}, onStatus: () => {}, retryMs: [1],
    });
    core.connect();
    stdout.write(encodeFrame(frame)!);
    await new Promise((r) => setTimeout(r, 20));
    const status = core.status() as Extract<CoreStatus, { kind: "remote" }>;
    core.detach();
    return { status, spawned };
  }
  const peer = { core: "9", platform: "linux", capabilities: [] };

  it("an older core is a blocking mismatch, not a retry loop, and offers its own update (#838)", async () => {
    const { status, spawned } = await answered({ type: "error", handshake: { contract: 9, ...peer }, message: "mismatch" });
    expect(status).toMatchObject({
      state: "mismatch", message: expect.stringMatching(/v9.*The core is older/), command: "ssh me@box /usr/local/bin/bean-core update --yes", cli: "ssh me@box /usr/local/bin/bean-core",
    });
    expect(spawned).toBe(1);
  });

  it("a newer core says to update this shell, never the core (#1883)", async () => {
    const v12 = { contract: 12, minContract: 12, maxContract: 12, ...peer };
    const check = checkHandshake(v12) as { message: string };
    const own = await answered({ type: "error", handshake: v12, message: check.message });
    expect(own.status).toMatchObject({ state: "mismatch", message: check.message });
    const custom = await answered({ type: "error", handshake: { contract: 12, ...peer }, message: "Too old for shared rooms." });
    expect(custom.status.message).toBe(`Too old for shared rooms. ${check.message}`);
    const attached = await answered({ type: "attached", generation: 1, handshake: v12 });
    for (const { status, spawned } of [own, custom, attached]) {
      expect(status.state).toBe("mismatch");
      expect(status.message).toMatch(/update the Bean app on this computer/);
      expect(status.command).toBeUndefined();
      expect(spawned).toBe(1);
    }
  });

  it("attaches to a core whose range overlaps, and to a legacy single-number one (#1883)", async () => {
    for (const range of [{ contract: 11, minContract: 11, maxContract: 12 }, { contract: 11 }]) {
      expect((await answered({ type: "attached", generation: 1, handshake: { ...range, ...peer } })).status.state).toBe("attached");
    }
    const inverted = await answered({ type: "attached", generation: 1, handshake: { contract: 11, minContract: 12, maxContract: 11, ...peer } });
    expect(inverted.status).toMatchObject({ state: "mismatch", message: expect.stringMatching(/malformed/) });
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
    label: "me@box", spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {}, retryMs: [1],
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

it("roomStop drops the roomSend it names while that still waits for a slot, and goes ahead of everything else (#1921)", async () => {
  const { kids, spawn, attached } = scripted();
  const core = createRemoteCore({ label: "me@box", spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {} });
  core.connect();
  kids[0]!.send(attached);
  await tick();
  const calls = () => kids[0]!.frames.filter((f) => f.type === "call").slice(MAX_IN_FLIGHT);
  for (let i = 0; i < MAX_IN_FLIGHT; i++) void core.call("getModel", []).catch(() => {});
  const send = (clientMsgId: string) => core.call("roomSend", [{ chatId: "A", mountId: MOUNT, clientMsgId, message: "hi", source: "typed" }]);
  const [first, second] = [send("m1"), send("m2")];
  second.catch(() => {});
  await expect(core.call("roomStop", [{ chatId: "A", turnId: "m1" }])).resolves.toEqual({ ok: true });
  await expect(first).rejects.toThrow(/Stopped before it was sent/);
  void core.call("roomStop", [{ chatId: "B", turnId: "m2" }]).catch(() => {}); // another chat's: m2 stays
  void core.call("roomStop", [{ chatId: "A", taskId: "m2" }]).catch(() => {}); // a run, not a message
  for (const id of [1, 2, 3]) kids[0]!.send({ type: "result", id, ok: true, value: "m" });
  await tick();
  expect(calls().map((f) => f.op)).toEqual(["roomStop", "roomStop", "roomSend"]);
  expect(calls()[2]!.args).toMatchObject([{ clientMsgId: "m2" }]);
  core.detach();
});

describe("registerRemoteIpc", () => {
  it("saveNoteImage goes as canonical base64 (#1541); a persona save re-labels the windows", async () => {
    const handles = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const call = vi.fn(async (op: string) => (op === "saveNoteImage" ? "img-1" : undefined));
    const onPersonaSaved = vi.fn();
    registerRemoteIpc(
      { handle: (c, f) => { handles.set(c, f); }, on: () => {} },
      { core: { call, handshake: () => undefined }, mounts: new Map(), onPersonaSaved, isChatClient: () => false },
    );
    const e = { sender: { id: 3 } };
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
    // A view into a larger buffer: only its own bytes go.
    const view = new Uint8Array([9, 9, ...png, 9]).subarray(2, 2 + png.length);
    expect(await handles.get(IPC.saveNoteImage)!(e, view)).toBe("img-1");
    expect(call).toHaveBeenLastCalledWith("saveNoteImage", [Buffer.from(png).toString("base64")]);
    await expect(Promise.resolve().then(() => handles.get(IPC.saveNoteImage)!(e, new Uint8Array(10 * 1024 * 1024 + 1))))
      .rejects.toThrow(/larger than 10 MB/);
    await expect(Promise.resolve().then(() => handles.get(IPC.saveNoteImage)!(e, "aGk="))).rejects.toThrow(/refused/);
    expect(call).toHaveBeenCalledTimes(1);
    await handles.get(IPC.savePersona)!(e, { name: "  Pip ", tags: [] });
    expect(call).toHaveBeenLastCalledWith("savePersona", [{ name: "  Pip ", tags: [] }]);
    expect(onPersonaSaved).toHaveBeenLastCalledWith("Pip");
    await handles.get(IPC.savePersona)!(e, { name: " ", tags: [] });
    expect(onPersonaSaved).toHaveBeenLastCalledWith("Bean");
    call.mockRejectedValueOnce(new Error("disk full"));
    await expect(Promise.resolve().then(() => handles.get(IPC.savePersona)!(e, { name: "X", tags: [] }))).rejects.toThrow(/disk full/);
    expect(onPersonaSaved).toHaveBeenCalledTimes(2);
  });

  it("sends remote-safe ops over the wire, tracks chat mounts, and refuses the rest", async () => {
    const handles = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const ons = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const call = vi.fn(async (op: string) => (op === "getModel" ? "gpt" : undefined));
    const mounts = new Map<string, number>();
    const onConfigSaved = vi.fn();
    const remote = registerRemoteIpc(
      { handle: (c, f) => { handles.set(c, f); }, on: (c, f) => { ons.set(c, f); } },
      { core: { call, handshake: () => undefined }, mounts, onConfigSaved, isChatClient: (id) => id === 7 },
    );
    const e = { sender: { id: 7 } };
    expect(await handles.get(IPC.getModel)!(e)).toBe("gpt");
    await handles.get(IPC.translate)!(e, "hi");
    expect(call).toHaveBeenCalledWith("translate", ["hi"]);
    // Bot Start/Stop are invokes (#1538): the click awaits the core's answer.
    await handles.get(IPC.chatopsStart)!(e, "discord");
    expect(call).toHaveBeenCalledWith("chatopsStart", ["discord"]);
    await handles.get(IPC.chatopsStop)!(e, "teams");
    expect(call).toHaveBeenCalledWith("chatopsStop", ["teams"]);
    // A Settings save is a patch over the wire; the windows refetch their CLI catalogs after it.
    await handles.get(IPC.saveConfig)!(e, { model: "m" });
    expect(call).toHaveBeenCalledWith("saveConfig", [{ model: "m" }]);
    expect(onConfigSaved).toHaveBeenCalledTimes(1);
    ons.get(IPC.chatAttach)!(e, MOUNT);
    expect(mounts.get(MOUNT)).toBe(7);
    await expect(Promise.resolve().then(() => handles.get(IPC.revealInFinder)!(e, "/tmp"))).rejects.toThrow(/pathOpen/); // host-bound: never over the wire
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

describe("registerRemoteIpc — chat window ops, Bean turns, local dismiss (#1440)", () => {
  const setup = (call: (op: string, args: unknown[]) => Promise<unknown>) => {
    const handles = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const ons = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const turns: unknown[][] = [];
    const dismissed: unknown[] = [];
    const released: string[] = [];
    const mounts = new Map<string, number>();
    const { onRoom } = registerRemoteIpc(
      { handle: (c, f) => { handles.set(c, f); }, on: (c, f) => { ons.set(c, f); } },
      {
        core: { call: vi.fn(call), handshake: () => undefined }, mounts, isChatClient: (id) => id === 7,
        onBeanTurn: (mountId, turn, failed) => turns.push([mountId, turn?.id, failed]),
        dismissTask: (id) => dismissed.push(id),
        onRelease: (mountId) => released.push(mountId),
      },
    );
    return { handles, ons, turns, onRoom, dismissed, mounts, released };
  };

  it("refuses a mount-scoped op from any window but the chat window, before anything is sent", async () => {
    const call = vi.fn(async () => undefined);
    const { handles, mounts } = setup(call);
    const other = { sender: { id: 9 } };
    for (const [ch, args] of [[IPC.chatAttach, [MOUNT]], [IPC.liveSend, ["s", "hi", MOUNT]], [IPC.delegateStart, [START, MOUNT]], [IPC.liveStop, ["s", MOUNT]], [IPC.planReassign, ["p", "fix", "codex", 2, MOUNT]],
      [IPC.roomSend, [{ chatId: MOUNT, mountId: MOUNT, clientMsgId: MOUNT, message: "hi", source: "typed" }]], [IPC.roomStop, [{ chatId: MOUNT, turnId: "t" }]],
      [IPC.roomQueue, [{ chatId: MOUNT, id: "t", do: "cancel" }]], [IPC.roomDocument, [{ chatId: MOUNT, mountId: MOUNT, pin: null }]], [IPC.roomCard, [{ chatId: MOUNT, mountId: MOUNT, clientMsgId: MOUNT, cardId: "c", do: "confirm" }]]] as const) {
      await expect(Promise.resolve().then(() => handles.get(ch)!(other, ...args))).rejects.toThrow(/only for the chat window/);
    }
    expect(call).not.toHaveBeenCalled();
    expect(mounts.size).toBe(0);
    // Other windows' ops still go through.
    await handles.get(IPC.getModel)!(other);
    expect(call).toHaveBeenCalledWith("getModel", []);
  });

  it("refuses the 11 chat-only ops of #1539 (history sidebar, mount-owned cards, staging) from any other window", async () => {
    const call = vi.fn(async () => undefined);
    const { handles } = setup(call);
    const other = { sender: { id: 9 } };
    const cases = [
      [IPC.chatThreadList, []], [IPC.chatThreadSearch, ["q"]], [IPC.chatThreadDelete, ["t"]], [IPC.chatThreadStar, ["t", true]],
      [IPC.chatThreadRename, ["t", "x"]], [IPC.chatThreadGroup, [["t"], null]], [IPC.chatThreadGroupRename, ["a", "b"]],
      [IPC.sendToDestination, ["p", "0", MOUNT]], [IPC.routineDraftSave, ["d", MOUNT]], [IPC.planGraduate, ["p", "n", MOUNT]],
      [IPC.chatStageImage, ["aGk=", "image/png", false, MOUNT]],
    ] as const;
    for (const [ch, args] of cases) {
      await expect(Promise.resolve().then(() => handles.get(ch)!(other, ...args)), ch).rejects.toThrow(/only for the chat window/);
    }
    expect(call).not.toHaveBeenCalled();
    for (const [ch, args] of cases) await handles.get(ch)!({ sender: { id: 7 } }, ...args);
    expect(call).toHaveBeenCalledTimes(cases.length);
    // Model preferences are any window's.
    await handles.get(IPC.getModelMemory)!(other, "skill");
    expect(call).toHaveBeenLastCalledWith("getModelMemory", ["skill"]);
  });

  it("Bean's turn has a bubble in each chat viewed here, whoever asked; a failure in the chat ends it with an error (#1923)", async () => {
    const CHAT = "9f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
    const key = { chatId: CHAT, incarnation: "11111111-1111-4111-8111-111111111111" };
    const meta = { title: "x", noteSlug: null, incognito: false, notSaved: false };
    const turn = { id: "t1", rowId: "r1" };
    const call = vi.fn(async (op: string) => (op === "roomSubscribe" ? { mode: "snapshot", ...key, rev: 1, meta: { ...meta, turn }, items: [], totalCount: 0, hasMoreBefore: false } : undefined));
    const { handles, turns, onRoom } = setup(call);
    const e = { sender: { id: 7 } };
    await handles.get(IPC.chatAttach)!(e, MOUNT);
    await handles.get(IPC.roomSubscribe)!(e, CHAT, { mountId: MOUNT }); // running already
    expect(turns).toEqual([[MOUNT, "t1", undefined]]);
    const push = (...ops: unknown[]): void => onRoom({ type: "room", ...key, rev: 2, ops } as never, { send: () => true });
    push({ op: "meta", meta });
    expect(turns.at(-1)).toEqual([MOUNT, undefined, undefined]);
    const failed = (id: string) => ({ op: "put", row: { kind: "status", id: `s-${id}`, tone: "error", text: "No API key", retry: { turn: id } } });
    push(failed("r0")); // an older turn's row, changed
    expect(turns).toHaveLength(2);
    push(failed("r1"));
    expect(turns.at(-1)).toEqual([MOUNT, undefined, true]);
  });

  it("a released chat — its own chatRelease or its window gone — is reported, so its bubbles go", async () => {
    const call = vi.fn(async () => undefined);
    const ons = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const handles = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const released: string[] = [];
    const mounts = new Map<string, number>();
    const remote = registerRemoteIpc(
      { handle: (c, f) => { handles.set(c, f); }, on: (c, f) => { ons.set(c, f); } },
      { core: { call, handshake: () => undefined }, mounts, isChatClient: () => true, onRelease: (m) => released.push(m) },
    );
    const e = { sender: { id: 7 } };
    await handles.get(IPC.chatAttach)!(e, "m1");
    await handles.get(IPC.chatAttach)!(e, "m2");
    await handles.get(IPC.chatRelease)!(e, "m1");
    remote.releaseClient(7);
    expect(released).toEqual(["m1", "m2"]);
  });

  it("a reload keeps a mount that views a room and only leaves the room; a room's messages reach the chat that views it (#1890)", async () => {
    const CHAT = "9f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
    const INC = "11111111-1111-4111-8111-111111111111";
    const [M1, M2] = [MOUNT, "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6b"];
    const meta = { title: "x", noteSlug: null, incognito: false, notSaved: false };
    const call = vi.fn(async (op: string) => (op === "roomSubscribe" ? { mode: "snapshot", chatId: CHAT, incarnation: INC, rev: 1, meta, items: [], totalCount: 0, hasMoreBefore: false } : undefined));
    const handles = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const mounts = new Map<string, number>();
    const remote = registerRemoteIpc(
      { handle: (c, f) => { handles.set(c, f); }, on: () => {} },
      { core: { call: call as never, handshake: () => undefined }, mounts, isChatClient: () => true },
    );
    const e = { sender: { id: 7 } };
    for (const m of [M1, M2]) await handles.get(IPC.chatAttach)!(e, m);
    await handles.get(IPC.roomSubscribe)!(e, CHAT, { mountId: M1 });
    const send = vi.fn(() => true);
    const key = { chatId: CHAT, incarnation: INC };
    remote.onRoom({ type: "room", ...key, rev: 2, ops: [] }, { send });
    remote.onRoom({ type: "room", ...key, chatId: M2, rev: 2, ops: [] }, { send });
    expect(send.mock.calls).toEqual([[M1, IPC.roomChanged, { type: "room", ...key, rev: 2, ops: [] }]]);
    call.mockClear();
    remote.reloadClient(7);
    expect(call.mock.calls).toEqual([["roomUnsubscribe", [key, M1]], ["chatRelease", [M2]]]);
    expect([...mounts.keys()]).toEqual([M1]);
    call.mockClear();
    remote.reloadClient(7); // again, before the chat was opened: its work still runs on
    expect(call.mock.calls).toEqual([]);
    expect([...mounts.keys()]).toEqual([M1]);
    await handles.get(IPC.roomSubscribe)!(e, CHAT, { mountId: M1 });
    remote.onRoom({ type: "roomDeleted", ...key, reason: "deleted", device: "Studio" }, { send });
    expect(send).toHaveBeenLastCalledWith(M1, IPC.roomDeleted, { ...key, reason: "deleted", device: "Studio" });
    // Gone off the record while open: the new page can't ask for its mount, so its work stops with the old one.
    await handles.get(IPC.roomSubscribe)!(e, CHAT, { mountId: M1 });
    remote.onRoom({ type: "room", ...key, rev: 3, ops: [{ op: "meta", meta: { ...meta, incognito: true, notSaved: true } }] } as never, { send });
    call.mockClear();
    remote.reloadClient(7);
    expect(call.mock.calls).toEqual([["chatRelease", [M1]]]);
    expect(mounts.size).toBe(0);
  });

  it("learns which thread a chat writes from the chats it views, never an off-the-record one, and keeps it after a release (#1887)", async () => {
    const call = vi.fn(async (op: string): Promise<unknown> => (op === "roomSubscribe" ? { incarnation: "i", meta: { notSaved: false } } : undefined));
    const handles = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const remote = registerRemoteIpc(
      { handle: (c, f) => { handles.set(c, f); }, on: () => {} },
      { core: { call, handshake: () => undefined }, mounts: new Map(), isChatClient: () => true },
    );
    const [T1, T2] = ["a0000000-0000-4000-8000-000000000001", "a0000000-0000-4000-8000-000000000002"] as const;
    const e = { sender: { id: 7 } };
    for (const m of ["m1", "m2"]) await handles.get(IPC.chatAttach)!(e, m);
    const view = async (chatId: string, mountId: string): Promise<void> => { await handles.get(IPC.roomSubscribe)!(e, chatId, { mountId }); };
    await view(T1, "m1");
    await view(T2, "m2");
    expect([remote.threadOf("m1"), remote.threadOf("m2")]).toEqual([T1, T2]);
    call.mockImplementation(async () => ({ incarnation: "i", meta: { notSaved: true } }));
    await view(T1, "m1"); // off the record since
    remote.releaseClient(7);
    expect([remote.threadOf("m1"), remote.threadOf("m2")]).toEqual([undefined, T2]);
  });

  it("dismissTask stays in the shell: no call to the core", () => {
    const call = vi.fn(async () => undefined);
    const { ons, dismissed } = setup(call);
    ons.get(IPC.dismissTask)!({ sender: { id: 3 } }, "chat:error:x");
    expect(dismissed).toEqual(["chat:error:x"]);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("translate against an older core (#1322)", () => {
  it("surfaces the core's unknown-op refusal", async () => {
    const { kids, spawn, attached } = scripted();
    const core = createRemoteCore({
      label: "me@box", spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {}, retryMs: [1],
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
    label: "me@box", spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {}, retryMs: [1],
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

describe("a live session start whose reply a drop lost (#1451)", () => {
  const make = (spawn: () => SshChild) => createRemoteCore({
    label: "me@box", spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {}, retryMs: [1],
  });
  const REQ = { agent: "codex", projectPath: "/p", ask: "go", requestId: "req-a" };
  const liveStarted = (seq: number, sessionId: string, requestId?: string) => ({
    type: "push", mountId: MOUNT, seq, kind: "live",
    payload: { sessionId, agent: "codex", mountId: MOUNT, seq, type: "started", projectPath: "/p", handedOver: 2, ...(requestId ? { requestId } : {}) },
  });

  it("resolves from the replayed `started` carrying its requestId, never re-sending the start", async () => {
    const { kids, spawn, attached } = scripted();
    const core = make(spawn);
    core.connect();
    kids[0]!.send(attached);
    await tick();
    const start = core.call("liveStart", [REQ, MOUNT]);
    await tick();
    kids[0]!.exit();
    await new Promise((r) => setTimeout(r, 20));
    kids[1]!.send(attached);
    kids[1]!.send(liveStarted(1, "s-other", "req-b")); // a newer same-agent start: not this one
    kids[1]!.send(liveStarted(2, "s-a", "req-a"));
    await expect(start).resolves.toEqual({ sessionId: "s-a", handedOver: 2 });
    expect(kids[1]!.frames.some((f) => f.type === "call")).toBe(false);
    core.detach();
  });

  it("a start with no requestId, or a `started` without one, isn't recovered: it fails at once or after the grace", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const { kids, spawn, attached } = scripted();
      const core = make(spawn);
      core.connect();
      kids[0]!.send(attached);
      await vi.advanceTimersByTimeAsync(5);
      const bare = core.call("liveStart", [{ ...REQ, requestId: undefined }, MOUNT]);
      const start = core.call("liveStart", [REQ, MOUNT]);
      bare.catch(() => {});
      start.catch(() => {});
      kids[0]!.exit();
      await expect(bare).rejects.toThrow(/Lost the connection/);
      await vi.advanceTimersByTimeAsync(5);
      kids[1]!.send(attached);
      kids[1]!.send(liveStarted(1, "s-a")); // same agent and project, no requestId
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

describe("safe attach: busy, Check again, Take over (#1379)", () => {
  const make = (spawn: () => SshChild, extra: { idleSeconds?: () => number | undefined; onStatus?: (s: CoreStatus) => void } = {}) => createRemoteCore({
    label: "me@box", spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {}, retryMs: [1], ...extra,
  });
  const attachOf = (k: { frames: Record<string, unknown>[] }) => k.frames.find((f) => f.type === "attach");

  it("every automatic attach is safe; heartbeats carry idleS, omitted when it can't be read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const { kids, spawn, attached } = scripted();
      let idle: () => number | undefined = () => 42;
      const core = make(spawn, { idleSeconds: () => idle() });
      core.connect();
      await vi.advanceTimersByTimeAsync(1);
      expect(attachOf(kids[0]!)).toMatchObject({ ifFree: true });
      expect(attachOf(kids[0]!)).not.toHaveProperty("takeoverGeneration");
      kids[0]!.send(attached);
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
      idle = () => { throw new Error("no power monitor"); };
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
      idle = () => Number.NaN;
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
      const beats = kids[0]!.frames.filter((f) => f.type === "heartbeat");
      expect(beats[0]).toMatchObject({ idleS: 42 });
      expect(beats[1]).not.toHaveProperty("idleS");
      expect(beats[2]).not.toHaveProperty("idleS");
      kids[0]!.exit(); // the reconnect is safe too
      await vi.advanceTimersByTimeAsync(5);
      expect(attachOf(kids[1]!)).toMatchObject({ ifFree: true });
      core.detach();
    } finally {
      vi.useRealTimers();
    }
  });

  it("busy stops retrying, says who has the core, and a quit sends no detach", async () => {
    const { kids, spawn, attached } = scripted();
    const core = createRemoteCore({
      label: "me@box", spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {},
      retryMs: [1],
    });
    core.connect();
    kids[0]!.send(attached);
    kids[0]!.send(started(1, "t1"));
    await tick();
    kids[0]!.exit(); // dropped: the reconnect finds another machine on the core
    await tick();
    const before = Date.now();
    kids[1]!.send({ type: "busy", generation: 7, working: true, idleS: 120 });
    await tick();
    kids[1]!.exit();
    await new Promise((r) => setTimeout(r, 20));
    const s = core.status() as Extract<CoreStatus, { kind: "remote" }>;
    expect(s).toMatchObject({ state: "busy", working: true });
    expect(s.activeAt).toBeGreaterThanOrEqual(before - 120_000 - 50);
    expect(s.activeAt).toBeLessThanOrEqual(Date.now() - 120_000);
    expect(s).not.toHaveProperty("staleTakeover");
    expect(s).not.toHaveProperty("generation");
    expect(kids).toHaveLength(2);
    await expect(core.call("getModel", [])).rejects.toThrow("Another machine is using me@box.");
    core.detach();
    expect(kids[1]!.frames.some((f) => f.type === "detach")).toBe(false);
  });

  it("a malformed busy is a bad frame: retried safely, never a takeover", async () => {
    const { kids, spawn } = scripted();
    const core = make(spawn);
    core.connect();
    kids[0]!.send({ type: "busy", generation: 0, working: true });
    await tick();
    expect(core.status()).toMatchObject({ state: "reconnecting", message: "The core sent a malformed busy reply." });
    core.takeOver(); // nothing to take over
    await new Promise((r) => setTimeout(r, 20));
    expect(kids.length).toBeGreaterThan(1);
    for (const k of kids) expect(attachOf(k)).toMatchObject({ ifFree: true });
    core.detach();
  });

  it("Check again is safe; Take over names the generation once and a stale one says so", async () => {
    const { kids, spawn, attached } = scripted();
    const core = make(spawn);
    core.connect();
    kids[0]!.send({ type: "busy", generation: 7, working: false });
    await tick();
    core.takeBack(); // Check again
    await tick();
    expect(core.status()).toMatchObject({ state: "connecting" });
    expect(core.status()).not.toHaveProperty("working");
    expect(attachOf(kids[1]!)).toMatchObject({ ifFree: true });
    kids[1]!.send({ type: "busy", generation: 7, working: false });
    await tick();
    core.takeOver();
    await tick();
    expect(attachOf(kids[2]!)).toEqual({ type: "attach", shellId: SHELL_A, contract: 11, minContract: 11, maxContract: 11, ifFree: false, takeoverGeneration: 7, features: ["routineDrafts", "noteLink", "coordinationCards", "sproutRunOnce"], ...SHELL_DEVICE });
    kids[2]!.send({ type: "busy", generation: 8, working: true }); // the other machine changed meanwhile
    await tick();
    expect(core.status()).toMatchObject({ state: "busy", working: true, staleTakeover: true });
    core.takeOver();
    await tick();
    expect(attachOf(kids[3]!)).toMatchObject({ ifFree: false, takeoverGeneration: 8 });
    kids[3]!.exit(); // ssh dropped before the reply: the retry is safe again
    await new Promise((r) => setTimeout(r, 20));
    expect(attachOf(kids[4]!)).toMatchObject({ ifFree: true });
    expect(attachOf(kids[4]!)).not.toHaveProperty("takeoverGeneration");
    kids[4]!.send(attached);
    await tick();
    expect(core.status()).toEqual({ kind: "remote", host: "me@box", state: "attached" });
    core.takeOver(); // only while busy
    core.takeBack(); // only while revoked or busy
    await tick();
    expect(kids).toHaveLength(5);
    core.detach();
  });

  it("a Take over whose ssh can't even start retries safely", async () => {
    const { kids, spawn } = scripted();
    let fail = false;
    const core = make(() => { if (fail) { fail = false; throw new Error("spawn ssh ENOENT"); } return spawn(); });
    core.connect();
    kids[0]!.send({ type: "busy", generation: 7, working: false });
    await tick();
    fail = true;
    core.takeOver();
    expect(core.status()).toMatchObject({ state: "reconnecting", message: "spawn ssh ENOENT" });
    await new Promise((r) => setTimeout(r, 20));
    expect(attachOf(kids[1]!)).toMatchObject({ ifFree: true });
    expect(attachOf(kids[1]!)).not.toHaveProperty("takeoverGeneration");
    core.detach();
  });

  it("offline calls say why: revoked, mismatch, reconnecting", async () => {
    const { kids, spawn, attached } = scripted();
    const core = make(spawn);
    core.connect();
    kids[0]!.send(attached);
    await tick();
    kids[0]!.send({ type: "revoked" });
    await tick();
    await expect(core.call("getModel", [])).rejects.toThrow("me@box was taken over by another machine.");
    core.detach();
    const m = scripted();
    const mm = make(m.spawn);
    mm.connect();
    m.kids[0]!.send({ type: "error", handshake: { contract: 999, core: "9", platform: "linux", capabilities: [] }, message: "mismatch" });
    await tick();
    await expect(mm.call("getModel", [])).rejects.toThrow(/v999/);
    const r = scripted();
    const rr = createRemoteCore({ label: "me@box", spawn: r.spawn, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {}, retryMs: [60_000] });
    rr.connect();
    r.kids[0]!.exit();
    await expect(rr.call("getModel", [])).rejects.toThrow("Not connected to me@box — reconnecting.");
    rr.detach();
  });
});
