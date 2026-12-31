import { describe, expect, it, vi } from "vitest";
import type { DeskResume, DeskTurn, RoutineTriggerAnswer, RoutineTriggerResult } from "@bean/core";
import { createChatopsServers, parseTunnelEndpoint, type ChatopsBot, type ChatopsEvent, type SpawnedProcess } from "../src/chatops-servers.js";

function fakeProcess() {
  const listeners: Record<string, ((arg: unknown) => void)[]> = {};
  const outbox: Array<DeskTurn | DeskResume | RoutineTriggerResult> = [];
  const proc: SpawnedProcess = {
    send: (msg) => { outbox.push(msg); return true; },
    stderr: { on: (event, cb) => { (listeners[event] ??= []).push(cb as (...args: unknown[]) => void); } },
    on: (event, cb) => { (listeners[event] ??= []).push(cb as (...args: unknown[]) => void); },
    // Real kill() sends SIGTERM; the servers' own handlers exit 0, so model the code-0 path.
    kill: () => { emit("exit", 0, null); },
  };
  const emit = (event: string, ...args: unknown[]) => { for (const cb of listeners[event] ?? []) cb(...args); };
  return { proc, emit, outbox };
}

function harness({ built = true }: { built?: boolean } = {}) {
  const sent: ChatopsEvent[] = [];
  const spawned: { command: string; args: string[]; cwd: string }[] = [];
  const procs: ReturnType<typeof fakeProcess>[] = [];
  const enabled: ChatopsBot[][] = [];
  const retries: (() => void)[] = [];
  let clock = 0;
  const servers = createChatopsServers({
    repoRoot: "/repo",
    resolvedPath: "/usr/bin",
    send: (e) => sent.push(e),
    onEnabledChange: (bots) => enabled.push(bots),
    existsFn: () => built,
    nowFn: () => clock,
    delayFn: (cb) => { retries.push(cb); },
    spawnFn: (command, args, cwd) => {
      spawned.push({ command, args, cwd });
      const p = fakeProcess();
      procs.push(p);
      return p.proc;
    },
  });
  /** Fires every retry the code has scheduled so far (the real delayFn is a setTimeout). */
  const flushRetries = (): void => { for (const cb of retries.splice(0)) cb(); };
  const advance = (ms: number): void => { clock += ms; };
  return { servers, sent, spawned, procs, enabled, retries, flushRetries, advance };
}

/** Crash the newest spawned process with a non-zero exit, then let its retry fire. */
function crashAndRetry(h: ReturnType<typeof harness>): void {
  h.procs.at(-1)!.emit("exit", 1, null);
  h.flushRetries();
}

describe("createChatopsServers", () => {
  it("start spawns the built server entry under Electron's own node and emits running", () => {
    const h = harness();
    h.servers.start("discord");
    expect(h.spawned).toEqual([{ command: process.execPath, args: ["/repo/packages/discord/dist/server.js"], cwd: "/repo" }]);
    expect(h.sent).toEqual([{ bot: "discord", running: true, enabled: true }]);
  });

  it("can start a packaged server bundle from resources", () => {
    const sent: ChatopsEvent[] = [];
    const spawned: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
    const servers = createChatopsServers({
      repoRoot: "/Resources",
      resolvedPath: "/usr/bin",
      send: (e) => sent.push(e),
      existsFn: (p) => p === "/Resources/chatops/discord/server.js",
      spawnFn: (command, args, cwd, env) => {
        spawned.push({ command, args, cwd, env });
        return fakeProcess().proc;
      },
      serverEntries: { discord: "chatops/discord/server.js", teams: "chatops/teams/server.js" },
      extraEnv: { BEAN_BUILTIN_DIR: "/Resources/builtin" },
    });

    servers.start("discord");

    expect(spawned).toEqual([{ command: process.execPath, args: ["/Resources/chatops/discord/server.js"], cwd: "/Resources", env: expect.objectContaining({ PATH: "/usr/bin", BEAN_BUILTIN_DIR: "/Resources/builtin", ELECTRON_RUN_AS_NODE: "1" }) }]);
    expect(sent).toEqual([{ bot: "discord", running: true, enabled: true }]);
  });

  it("start is a no-op while already running", () => {
    const h = harness();
    h.servers.start("discord");
    h.servers.start("discord");
    expect(h.spawned).toHaveLength(1);
  });

  it("reports a helpful error when the package isn't built", () => {
    const sent: ChatopsEvent[] = [];
    const servers = createChatopsServers({
      repoRoot: "/repo", resolvedPath: "/usr/bin", send: (e) => sent.push(e), existsFn: () => false,
    });
    servers.start("teams");
    expect(sent).toEqual([{ bot: "teams", running: false, enabled: true, error: 'Not built — run "pnpm --filter @bean/teams build" first.' }]);
  });

  it("exit with a non-zero code surfaces the last stderr line as the error", () => {
    const h = harness();
    h.servers.start("discord");
    h.procs[0]!.emit("data", Buffer.from("boom: missing config\n"));
    h.procs[0]!.emit("exit", 1, null);
    expect(h.sent.at(-1)).toEqual({ bot: "discord", running: false, enabled: true, error: "boom: missing config" });
  });

  it("forwards each stderr chunk to console.error with the bot's prefix", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = harness();
      h.servers.start("teams");
      h.procs[0]!.emit("data", Buffer.from("warn: token refresh failed\n  at x.js:1\n"));
      h.procs[0]!.emit("data", Buffer.from("  \n"));
      expect(spy.mock.calls).toEqual([["[teams] warn: token refresh failed\n  at x.js:1"]]);
      h.procs[0]!.emit("exit", 1, null);
      expect(h.sent.at(-1)).toEqual({ bot: "teams", running: false, enabled: true, error: "warn: token refresh failed\n  at x.js:1" });
    } finally {
      spy.mockRestore();
    }
  });

  // Both servers catch SIGTERM and exit(0), so an external `kill` is indistinguishable from a
  // clean shutdown by code alone — only our own flags can tell them apart.
  it("a code-0 exit we did not ask for is still a crash", () => {
    const h = harness();
    h.servers.start("teams");
    h.procs[0]!.emit("exit", 0, null);
    expect(h.sent.at(-1)).toEqual({ bot: "teams", running: false, enabled: true, error: "exited unexpectedly (code 0)" });
  });

  it("stop kills the tracked process; stopping an untracked bot is a no-op", () => {
    const h = harness();
    h.servers.start("discord");
    h.servers.stop("discord");
    expect(h.sent.at(-1)).toEqual({ bot: "discord", running: false, enabled: false });
    expect(() => h.servers.stop("teams")).not.toThrow();
  });

  it("status reflects the current state of both bots", () => {
    const h = harness();
    h.servers.start("discord");
    expect(h.servers.status()).toEqual({ discord: { running: true, enabled: true }, teams: { running: false, enabled: false } });
  });

  it("stopAll kills every running process", () => {
    const h = harness();
    h.servers.start("discord");
    h.servers.start("teams");
    h.servers.stopAll();
    // Still enabled — quitting is not the user switching them off.
    expect(h.servers.status()).toEqual({ discord: { running: false, enabled: true }, teams: { running: false, enabled: true } });
  });

  // The enabled set is user intent, not liveness — it's what main.ts replays on the next boot.
  describe("onEnabledChange (autostart intent)", () => {
    it("start adds the bot and stop removes it", () => {
      const h = harness();
      h.servers.start("discord");
      h.servers.start("teams");
      h.servers.stop("discord");
      expect(h.enabled).toEqual([["discord"], ["discord", "teams"], ["teams"]]);
    });

    it("a crash keeps the bot enabled so the next boot restarts it", () => {
      const h = harness();
      h.servers.start("teams");
      h.procs[0]!.emit("exit", 1, null);
      expect(h.enabled.at(-1)).toEqual(["teams"]);
    });

    it("stopAll at quit leaves the enabled set intact", () => {
      const h = harness();
      h.servers.start("discord");
      h.servers.start("teams");
      h.servers.stopAll();
      expect(h.enabled.at(-1)).toEqual(["discord", "teams"]);
    });

    // Intent is recorded before the build check, so an autostart replayed from the file can't end
    // up enabled-on-disk but disabled-in-memory — which would show Start and strand the entry.
    it("a start whose package isn't built still records the intent, so Stop stays reachable", () => {
      const h = harness({ built: false });
      h.servers.start("discord");
      expect(h.enabled).toEqual([["discord"]]);
      expect(h.servers.status().discord.enabled).toBe(true);

      h.servers.stop("discord");
      expect(h.enabled.at(-1)).toEqual([]);
    });

    // Without this the intent is a one-way door: the UI drives Stop off `enabled`, so if stopping
    // a dead-but-enabled bot didn't clear and emit, it would autostart every boot forever.
    it("stop clears the intent and emits even when nothing is running", () => {
      const h = harness();
      h.servers.start("discord");
      crashAndRetry(h);
      crashAndRetry(h);
      crashAndRetry(h); // gave up: enabled, but no process
      expect(h.servers.status().discord).toEqual({ running: false, enabled: true, error: "exited unexpectedly (code 1)" });

      h.servers.stop("discord");
      expect(h.enabled.at(-1)).toEqual([]);
      expect(h.sent.at(-1)).toEqual({ bot: "discord", running: false, enabled: false, error: "exited unexpectedly (code 1)" });
    });

    it("persists once per bot, not on every retry respawn", () => {
      const h = harness();
      h.servers.start("teams");
      crashAndRetry(h);
      expect(h.enabled).toEqual([["teams"]]);
    });
  });

  describe("retry on early crash", () => {
    it("respawns up to 3 attempts total, then gives up with the error visible", () => {
      const h = harness();
      h.servers.start("discord");
      crashAndRetry(h);
      crashAndRetry(h);
      crashAndRetry(h);
      expect(h.spawned).toHaveLength(3);
      expect(h.retries).toEqual([]);
      expect(h.sent.at(-1)).toEqual({ bot: "discord", running: false, enabled: true, error: "exited unexpectedly (code 1)" });
    });

    it("a signal death is a crash, not a clean exit — SIGKILL must not read as 'we stopped it'", () => {
      const h = harness();
      h.servers.start("teams");
      h.procs[0]!.emit("exit", null, "SIGKILL");
      expect(h.sent.at(-1)).toEqual({ bot: "teams", running: false, enabled: true, error: "killed by SIGKILL" });
      h.flushRetries();
      expect(h.spawned).toHaveLength(2);
    });

    it("our own stop() is never reported as a crash, however the child dies", () => {
      const h = harness();
      h.servers.start("discord");
      h.servers.stop("discord");
      expect(h.sent.at(-1)).toEqual({ bot: "discord", running: false, enabled: false });
      expect(h.retries).toEqual([]);
    });

    it("stopAll() at quit is not reported as a crash either", () => {
      const h = harness();
      h.servers.start("teams");
      h.servers.stopAll();
      expect(h.sent.at(-1)).toEqual({ bot: "teams", running: false, enabled: true });
      expect(h.retries).toEqual([]);
    });

    it("an external kill is retried even though the server exits 0 on SIGTERM", () => {
      const h = harness();
      h.servers.start("teams");
      h.procs[0]!.emit("exit", 0, null);
      h.flushRetries();
      expect(h.spawned).toHaveLength(2);
    });

    it("stop during the retry delay cancels the respawn", () => {
      const h = harness();
      h.servers.start("discord");
      h.procs[0]!.emit("exit", 1, null);
      h.servers.stop("discord");
      h.flushRetries();
      expect(h.spawned).toHaveLength(1);
    });

    it("stopAll at quit cancels pending retries — a respawn then would be the orphan we kill for", () => {
      const h = harness();
      h.servers.start("teams");
      h.procs[0]!.emit("exit", 1, null);
      h.servers.stopAll();
      h.flushRetries();
      expect(h.spawned).toHaveLength(1);
    });

    it("a crash after the run was stable gets a fresh budget, not the leftover one", () => {
      const h = harness();
      h.servers.start("discord");
      crashAndRetry(h);
      crashAndRetry(h); // budget now spent: 3rd process is the last of this start
      h.advance(30_000);
      crashAndRetry(h); // ...but it served for 30s, so this crash starts over
      expect(h.spawned).toHaveLength(4);
      crashAndRetry(h);
      crashAndRetry(h);
      expect(h.spawned).toHaveLength(6);
      expect(h.retries).toEqual([]);
    });

    it("an explicit restart after giving up gets the full budget again", () => {
      const h = harness();
      h.servers.start("discord");
      crashAndRetry(h);
      crashAndRetry(h);
      crashAndRetry(h); // budget spent, nothing running
      expect(h.spawned).toHaveLength(3);
      h.servers.start("discord");
      crashAndRetry(h);
      crashAndRetry(h);
      expect(h.spawned).toHaveLength(6);
    });

    it("does not retry an unbuilt package — the retry can't fix a missing file", () => {
      const h = harness({ built: false });
      h.servers.start("teams");
      expect(h.retries).toEqual([]);
      expect(h.spawned).toEqual([]);
    });
  });
});

it("forwards a bot's IPC activity to onActivity, dropping malformed messages", () => {
  const got: unknown[] = [];
  const p = fakeProcess();
  const servers = createChatopsServers({
    repoRoot: "/repo", resolvedPath: "/usr/bin", send: () => {}, existsFn: () => true,
    spawnFn: () => p.proc,
    onActivity: (bot, e) => got.push([bot, e]),
  });
  servers.start("teams");
  p.emit("message", { type: "run", phase: "start", id: "r1", name: "api" });
  p.emit("message", { type: "rm -rf", phase: "start", id: "x" });
  p.emit("message", "junk");
  expect(got).toEqual([["teams", { type: "run", phase: "start", id: "r1", name: "api" }]]);
});

describe("tunnel endpoint", () => {
  it("parseTunnelEndpoint accepts only an https devtunnels.ms URL and appends /api/messages", () => {
    expect(parseTunnelEndpoint({ type: "tunnel", url: "https://abc-3978.usw3.devtunnels.ms/" })).toBe("https://abc-3978.usw3.devtunnels.ms/api/messages");
    expect(parseTunnelEndpoint({ type: "tunnel", url: "http://abc-3978.usw3.devtunnels.ms" })).toBeUndefined();
    expect(parseTunnelEndpoint({ type: "tunnel", url: "https://evil.example.com/x.devtunnels.ms" })).toBeUndefined();
    expect(parseTunnelEndpoint({ type: "tunnel", url: "not a url" })).toBeUndefined();
    expect(parseTunnelEndpoint({ type: "turn", phase: "start", id: "1" })).toBeUndefined();
  });

  it("a tunnel message from the bot surfaces as the endpoint, and is cleared when the bot exits", () => {
    const h = harness();
    h.servers.start("teams");
    h.procs[0]!.emit("message", { type: "tunnel", url: "https://abc-3978.usw3.devtunnels.ms" });
    expect(h.servers.status().teams.endpoint).toBe("https://abc-3978.usw3.devtunnels.ms/api/messages");
    expect(h.sent.at(-1)).toEqual({ bot: "teams", running: true, enabled: true, endpoint: "https://abc-3978.usw3.devtunnels.ms/api/messages" });
    h.servers.stop("teams");
    expect(h.servers.status().teams.endpoint).toBeUndefined();
  });
});

describe("desk turns", () => {
  function deskHarness() {
    const p = fakeProcess();
    const saved: unknown[] = [];
    const servers = createChatopsServers({
      repoRoot: "/repo", resolvedPath: "/usr/bin", send: () => {}, existsFn: () => true,
      spawnFn: () => p.proc, onSaved: (bot, id) => saved.push([bot, id]),
    });
    servers.start("discord");
    return { p, servers, saved };
  }

  it("round-trips a turn to the bot's ack, ignoring acks for other requests", async () => {
    const { p, servers } = deskHarness();
    const done = servers.deskTurn("discord", "d1", "hi");
    const sent = p.outbox[0] as DeskTurn;
    expect(sent).toEqual({ type: "desk-turn", requestId: expect.any(String), conversationId: "d1", text: "hi" });
    p.emit("message", { type: "desk-ack", requestId: "someone-else", ok: true });
    p.emit("message", { type: "desk-ack", requestId: sent.requestId, refused: "queue-full" });
    await expect(done).resolves.toEqual({ refused: "queue-full" });
    void servers.deskTurn("discord", "d1", "hi", "g1", "ios").catch(() => {});
    expect(p.outbox[1]).toMatchObject({ generation: "g1", device: "ios" });
  });

  it("a desk resume sends only the conversation id and settles on its ack", async () => {
    const { p, servers } = deskHarness();
    const done = servers.deskResume("discord", "t1");
    const sent = p.outbox[0] as DeskResume;
    expect(sent).toEqual({ type: "desk-resume", requestId: expect.any(String), conversationId: "t1" });
    p.emit("message", { type: "desk-ack", requestId: sent.requestId, refused: "channel-busy" });
    await expect(done).resolves.toEqual({ refused: "channel-busy" });
  });

  it("a desk continue sends its body and keeps the thread id of a partial ack", async () => {
    const { p, servers } = deskHarness();
    const done = servers.deskContinueLink("discord", { desktopId: "d1", channelId: "c1", title: "Plans", seed: { turns: [] } });
    const sent = p.outbox[0] as { requestId: string };
    expect(sent).toEqual({ type: "desk-continue-link", requestId: expect.any(String), desktopId: "d1", channelId: "c1", title: "Plans", seed: { turns: [] } });
    p.emit("message", { type: "desk-ack", requestId: sent.requestId, partial: true, threadId: "t9", text: "secret" });
    await expect(done).resolves.toEqual({ partial: true, threadId: "t9" });
  });

  it("times out without resending", async () => {
    vi.useFakeTimers();
    try {
      const { p, servers } = deskHarness();
      const done = servers.deskTurn("discord", "d1", "hi");
      const caught = expect(done).rejects.toThrow(/didn't answer/);
      await vi.advanceTimersByTimeAsync(15_000);
      await caught;
      expect(p.outbox).toHaveLength(1);
      // A late ack after the timeout is dropped, not delivered twice.
      p.emit("message", { type: "desk-ack", requestId: (p.outbox[0] as DeskTurn).requestId, ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a bot exit fails pending requests; a stopped bot refuses up front", async () => {
    const { p, servers } = deskHarness();
    const done = servers.deskTurn("discord", "d1", "hi");
    p.emit("exit", 1, null);
    await expect(done).rejects.toThrow(/exited/);
    await expect(servers.deskTurn("teams", "t1", "hi")).rejects.toThrow(/not running/);
  });

  it("a failed IPC send rejects", async () => {
    const { p, servers } = deskHarness();
    p.proc.send = (_msg, cb) => { cb(new Error("channel closed")); return false; };
    await expect(servers.deskTurn("discord", "d1", "hi")).rejects.toThrow(/channel closed/);
  });

  it("forwards a saved ping to onSaved and nothing else", () => {
    const { p, saved } = deskHarness();
    p.emit("message", { type: "saved", conversationId: "d1" });
    p.emit("message", { type: "saved" });
    expect(saved).toEqual([["discord", "d1"]]);
  });
});

describe("sprout triggers from a bot (#637)", () => {
  function triggerHarness(onRoutineTrigger?: (bot: ChatopsBot, req: unknown) => Promise<RoutineTriggerAnswer>) {
    const p = fakeProcess();
    const seen: unknown[] = [];
    const servers = createChatopsServers({
      repoRoot: "/repo", resolvedPath: "/usr/bin", send: () => {}, existsFn: () => true, spawnFn: () => p.proc,
      ...(onRoutineTrigger ? { onRoutineTrigger: (bot, req) => { seen.push([bot, req]); return onRoutineTrigger(bot, req); } } : {}),
    });
    servers.start("teams");
    return { p, seen };
  }
  const settled = () => new Promise((r) => setTimeout(r, 0));

  it("routes a valid request to the handler and answers the bot with the same request id", async () => {
    const { p, seen } = triggerHarness(async () => ({ status: "started" }));
    p.emit("message", { type: "routine-trigger", requestId: "q1", name: "digest", action: "run", origin: { channel: "c1" }, extra: "x" });
    await settled();
    expect(seen).toEqual([["teams", { type: "routine-trigger", requestId: "q1", name: "digest", action: "run", origin: { channel: "c1" } }]]);
    expect(p.outbox).toEqual([{ type: "routine-trigger-result", requestId: "q1", status: "started" }]);
  });

  it("ignores malformed requests", async () => {
    const { p, seen } = triggerHarness(async () => ({ status: "started" }));
    p.emit("message", { type: "routine-trigger", requestId: "q1", name: "digest", action: "delete", origin: {} });
    p.emit("message", { type: "routine-trigger", requestId: "q1", name: "", action: "run", origin: {} });
    p.emit("message", { type: "routine-trigger", requestId: "q1", name: "digest", action: "run" });
    await settled();
    expect(seen).toEqual([]);
    expect(p.outbox).toEqual([]);
  });

  it("answers unavailable when no handler is wired or it throws", async () => {
    const bare = triggerHarness();
    bare.p.emit("message", { type: "routine-trigger", requestId: "q1", name: "digest", action: "check", origin: {} });
    const failing = triggerHarness(async () => { throw new Error("boom"); });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    failing.p.emit("message", { type: "routine-trigger", requestId: "q2", name: "digest", action: "run", origin: {} });
    await settled();
    err.mockRestore();
    expect(bare.p.outbox).toEqual([{ type: "routine-trigger-result", requestId: "q1", status: "refused", reason: "unavailable" }]);
    expect(failing.p.outbox).toEqual([{ type: "routine-trigger-result", requestId: "q2", status: "refused", reason: "unavailable" }]);
  });
});

describe("running sprouts for a bot's background_work (#924)", () => {
  it("answers the scheduler's counts, or none (standby, no handler, throwing), under the request id", () => {
    const answers: (() => { name: string; runs: number }[] | undefined)[] = [
      () => [{ name: "triage", runs: 2 }], () => undefined, () => { throw new Error("boom"); },
    ];
    const outs: unknown[] = [];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const onRoutineRunning of [...answers, undefined]) {
      const p = fakeProcess();
      createChatopsServers({
        repoRoot: "/repo", resolvedPath: "/usr/bin", send: () => {}, existsFn: () => true, spawnFn: () => p.proc,
        ...(onRoutineRunning ? { onRoutineRunning } : {}),
      }).start("discord");
      p.emit("message", { type: "routine-running", requestId: "q1" });
      p.emit("message", { type: "routine-running" });
      outs.push(p.outbox);
    }
    err.mockRestore();
    const none = [{ type: "routine-running-result", requestId: "q1" }];
    expect(outs).toEqual([[{ type: "routine-running-result", requestId: "q1", running: [{ name: "triage", runs: 2 }] }], none, none, none]);
  });
});

describe("bound steering from the Discord bot (#1585)", () => {
  function boundHarness(bot: ChatopsBot = "discord") {
    const p = fakeProcess();
    const seen: unknown[] = [];
    let ready = 0;
    const servers = createChatopsServers({
      repoRoot: "/repo", resolvedPath: "/usr/bin", send: () => {}, existsFn: () => true, spawnFn: () => p.proc,
      onBoundReady: () => { ready++; },
      onBoundRequest: (req) => { seen.push(req); return { ok: true }; },
    });
    servers.start(bot);
    return { p, seen, servers, ready: () => ready };
  }
  const steer = { type: "bound-steer", requestId: "b1", conversationId: "th1", generation: "g1", sessionId: "s1", seq: 4 };

  it("answers a request once by its id; a duplicate id never reaches the session again", () => {
    const { p, seen } = boundHarness();
    p.emit("message", { ...steer, text: "secret" });
    p.emit("message", steer);
    p.emit("message", { type: "bound-stop", requestId: "b2", conversationId: "th1", generation: "g1", sessionId: "s1" });
    expect(seen).toEqual([{ ...steer }, { type: "bound-stop", requestId: "b2", conversationId: "th1", generation: "g1", sessionId: "s1" }]);
    expect(p.outbox).toEqual([{ type: "bound-ack", requestId: "b1", ok: true }, { type: "bound-ack", requestId: "b2", ok: true }]);
  });

  it("routes a ready ping, sends bound-live to the bot, and ignores all of it from Teams", () => {
    const d = boundHarness();
    d.p.emit("message", { type: "bound-ready" });
    expect(d.ready()).toBe(1);
    const live = { type: "bound-live" as const, conversationId: "th1", generation: "g1", sessionId: "s1", state: "idle" as const, cli: "claude" as const };
    d.servers.boundLive("discord", live);
    expect(d.p.outbox).toEqual([live]);
    const t = boundHarness("teams");
    t.p.emit("message", { type: "bound-ready" });
    t.p.emit("message", steer);
    expect(t.ready()).toBe(0);
    expect(t.seen).toEqual([]);
    expect(t.p.outbox).toEqual([]);
  });

  it("a bound-start (#1586) is answered once the host's async check settles", async () => {
    const p = fakeProcess();
    let settle: (r: { refused: "invalid-selection" }) => void = () => {};
    createChatopsServers({
      repoRoot: "/repo", resolvedPath: "/usr/bin", send: () => {}, existsFn: () => true, spawnFn: () => p.proc,
      onBoundRequest: () => new Promise((resolve) => { settle = resolve; }),
    }).start("discord");
    p.emit("message", { type: "bound-start", requestId: "b9", conversationId: "th1", generation: "g1", action: "start", selection: { cli: "claude" } });
    expect(p.outbox).toEqual([]);
    settle({ refused: "invalid-selection" });
    await new Promise((r) => setImmediate(r));
    expect(p.outbox).toEqual([{ type: "bound-ack", requestId: "b9", refused: "invalid-selection" }]);
  });
});
