import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { undeliveredDispatches, openDispatch, closeDispatch, claimSchedulerLease, getDesktopChat, getDispatch, HOME_THREAD_ID, insertHomePost, listPendingHomePosts, mainCutover, loadPulseState, pendingTodoCount, releaseSchedulerLease, saveDesktopChat, createDesktopChat, updatePulseState } from "@bean/core";
import { DISCONNECT_GRACE_MS, HEARTBEAT_TIMEOUT_MS } from "../src/attachments.js";
import { buildHandshake, CONTRACT_VERSION } from "../src/contract.js";
import { createPhonePush } from "../src/phones.js";
import { writeKey } from "./apple.js";
import { createRemoteListener, encodeFrame, listenRemote } from "../src/remote.js";
import { DREAM_CHECK_EVERY_MS, DREAM_FIRST_CHECK_MS, createHost, interruptedHomeNotice, interruptedNotice, missedHomeNotice, startDreamChecks } from "../src/host.js";

/** What the saved Home shows of its posts. */
const homePosts = (dir: string): Record<string, unknown>[] =>
  (JSON.parse(getDesktopChat(join(dir, "bean.db"), HOME_THREAD_ID)?.itemsJson ?? "[]") as Record<string, unknown>[]).filter((it) => it.kind === "post");

// main.ts isn't unit-testable; this boots the real host on a fresh data dir (no Electron) and checks
// the seams the shell relies on: chats refuse non-chat clients, pushes route by mount, quit hooks stop it.
test("createHost boots on an empty data dir and its quit hooks tear it down", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const quit: (() => void)[] = [];
  const push = vi.fn();
  const host = await createHost({
    dir, builtinDir: dir, push, onJobs: vi.fn(),
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === 1, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    expect(host.handlers.getConfig().paths.config).toBe(join(dir, "config.json"));
    expect(host.chatRooms).toBeDefined(); // with or without a shell to push to (#1891)
    const chats = host.handlers.chat;
    const A = "a0000000-0000-4000-8000-000000000001";
    chats.attach(2, A); // not the chat window
    expect(() => chats.key(2, A)).toThrow(/chat window/);
    chats.attach(1, A);
    expect(chats.key(1, A)).toBe(A);
    expect(chats.clientOf(A)).toBe(1);
    expect(await chats.liveStart(2, A, {})).toEqual({ error: expect.stringMatching(/chat window/) });
    chats.releaseClient(1);
    expect(() => chats.key(1, A)).toThrow(/unknown chat session/);
    expect(chats.clientOf(A)).toBe(1); // a late push still reaches the window that held it
  } finally {
    for (const fn of quit) fn();
  }
  expect(quit.length).toBeGreaterThanOrEqual(5); // lease, registries, builder, scheduler, bots
  expect(host.schedulerLease.held()).toBe(false);
});

// #1913: a chat opened while another Bean held the data dir unlocks once this one takes over, without being reopened.
test("a standby host tells an open chat's window to read it again when it wins the lease", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  claimSchedulerLease(join(dir, "bean.db"), "other", "bean-core", Date.now(), 90_000);
  const quit: (() => void)[] = [];
  const push = vi.fn();
  const M = "a0000000-0000-4000-8000-000000000001";
  try {
    const host = await createHost({
      dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
      notification: { name: "notification", available: () => false, send: vi.fn() },
      isChatClient: () => true, onQuit: (fn) => quit.push(fn),
      bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
      chatRooms: { push, listChanged: vi.fn(), roomDeleted: vi.fn() },
    });
    host.handlers.chat.attach(1, M);
    const view = () => host.handlers.rooms.subscribe(1, HOME_THREAD_ID, { mountId: M });
    expect(view()).toMatchObject({ meta: { readOnly: true } });
    releaseSchedulerLease(join(dir, "bean.db"), "other");
    vi.advanceTimersByTime(30_000);
    expect(host.schedulerLease.held()).toBe(true);
    expect(push).toHaveBeenCalledWith(M, expect.objectContaining({ reset: true }));
    expect(view()).toMatchObject({ meta: { readOnly: false } });
  } finally {
    for (const fn of quit) fn();
    vi.useRealTimers();
  }
});

// #1972: the remote-attach socket follows the lease, never a standby host.
test("a standby host serves no socket until promoted, and losing the lease cuts every device off without touching the successor's", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  chmodSync(dir, 0o700);
  const db = join(dir, "bean.db");
  const path = join(dir, "core.sock");
  claimSchedulerLease(db, "other", "desktop app", Date.now(), 90_000);
  const quit: (() => void)[] = [];
  const onLease = vi.fn((held: boolean) => { if (held) void remote?.open(); else remote?.close(); });
  let remote: ReturnType<typeof createRemoteListener> | undefined;
  let successor: Awaited<ReturnType<typeof listenRemote>> | undefined;
  try {
    const host = await createHost({
      dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
      notification: { name: "notification", available: () => false, send: vi.fn() },
      isChatClient: () => true, onQuit: (fn) => quit.push(fn),
      bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() }, onLease,
    });
    const listen = () => listenRemote(dir, { handshake: buildHandshake("1", "linux", []), attachments: host.attachments, handlers: host.handlers, held: host.schedulerLease.held });
    remote = createRemoteListener({ held: host.schedulerLease.held, onError: vi.fn(), listen });
    vi.advanceTimersByTime(30_000);
    expect(onLease).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(false);

    releaseSchedulerLease(db, "other");
    vi.advanceTimersByTime(30_000);
    expect(onLease.mock.calls).toEqual([[true]]);
    await vi.waitFor(() => expect(existsSync(path)).toBe(true));
    const socks = [connect(path), connect(path)];
    const closed = socks.map((s) => new Promise<void>((r) => { s.on("error", () => {}); s.once("close", () => r()); s.resume(); }));
    const hello = new Promise<void>((r) => { socks[0]!.once("data", () => r()); });
    socks[0]!.write(encodeFrame({ type: "bridge", mode: "legacy", expectedRole: "headless" })!);
    await hello;
    socks[0]!.write(encodeFrame({ type: "attach", shellId: "5a000000-0000-4000-8000-00000000000a", contract: CONTRACT_VERSION })!);

    releaseSchedulerLease(db, host.schedulerLease.holderId());
    claimSchedulerLease(db, "next", "bean-core", Date.now(), 90_000);
    vi.advanceTimersByTime(30_000);
    expect(onLease.mock.calls).toEqual([[true], [false]]);
    expect(existsSync(path)).toBe(false);
    await Promise.all(closed); // attached or not
    successor = await listenRemote(dir, { handshake: buildHandshake("2", "linux", []), attachments: host.attachments, handlers: host.handlers });
    remote.close();
    expect(existsSync(path)).toBe(true);
  } finally {
    successor?.close();
    remote?.close();
    for (const fn of quit) fn();
    vi.useRealTimers();
  }
});

// #1344: the reminder loop's untargeted delivery posts in Home (recounting the bubble) and its
// notification opens Home.
test("a fired owner reminder lands in Home and its notification opens Home", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  writeFileSync(join(dir, "reminders.json"), JSON.stringify([{ id: "r1", text: "stretch", at: "2020-01-01T00:00:00.000Z" }]));
  const quit: (() => void)[] = [];
  const send = vi.fn();
  const onJobs = vi.fn();
  try {
    const host = await createHost({
      dir, builtinDir: dir, push: vi.fn(), onJobs,
      notification: { name: "notification", available: () => true, send },
      isChatClient: () => false, onQuit: (fn) => quit.push(fn),
      bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
    });
    expect(host.schedulerLease.held()).toBe(true);
    vi.advanceTimersByTime(30_000);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ title: "⏰ Reminder", body: "stretch", meta: { open: "home" } }));
    expect(homePosts(dir)).toEqual([expect.objectContaining({ postKind: "reminder", text: expect.stringMatching(/^⏰ stretch · due \d\d:\d\d$/) })]);
    expect(onJobs).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ id: "home:posts", count: 1 })]));
  } finally {
    for (const fn of quit) fn();
    vi.useRealTimers();
  }
});

// bean-core (#806): no shell, so a sprout missed while it was down is announced and rebased to its
// next slot (no Run-now button would ever clear the flag), and the lease names bean-core.
test("a headless host rebases missed sprouts with a notice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  mkdirSync(join(dir, "routines"));
  writeFileSync(join(dir, "routines", "daily.json"), JSON.stringify({
    name: "daily", enabled: true, cron: "0 9 * * *", steps: [{ kind: "command", command: "true" }], sinks: {},
  }));
  const lastRun = "2020-01-01T00:00:00.000Z";
  writeFileSync(join(dir, "routines", ".state.json"), JSON.stringify({ daily: { lastRun, history: [] } }));
  const quit: (() => void)[] = [];
  const send = vi.fn(async () => { throw new Error("notifications down"); });
  const onJobs = vi.fn();
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs,
    notification: { name: "owner", available: () => true, send },
    isChatClient: () => false, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
    headless: { onLeaseLost: vi.fn() },
  });
  try {
    expect(host.schedulerLease.held()).toBe(true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ body: expect.stringContaining('"daily"') }));
    await vi.waitFor(() => {
      const state = JSON.parse(readFileSync(join(dir, "routines", ".state.json"), "utf8")) as Record<string, { lastRun?: string; missed?: boolean }>;
      expect(state.daily?.missed).toBeUndefined();
      expect(state.daily?.lastRun).not.toBe(lastRun);
    });
  } finally {
    for (const fn of quit) fn();
  }
});

// #1465: the desktop moves sprouts missed while Bean was closed to their next slot too, and says so
// once in Home (Bean's own words, not a Pulse post) — nothing when none was missed.
test("a desktop host moves missed sprouts on and posts one Home notice listing them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  mkdirSync(join(dir, "routines"));
  for (const name of ["daily", "inbox", "fresh"]) {
    writeFileSync(join(dir, "routines", `${name}.json`), JSON.stringify({
      name, enabled: true, cron: "0 9 * * *", steps: [{ kind: "command", command: "true" }], sinks: {},
    }));
  }
  const lastRun = "2020-01-01T00:00:00.000Z";
  // "inbox" was flagged by an earlier version; "fresh" has never run (base = start, not missed).
  writeFileSync(join(dir, "routines", ".state.json"), JSON.stringify({ daily: { lastRun, history: [] }, inbox: { lastRun, missed: true, history: [] } }));
  const quit: (() => void)[] = [];
  const send = vi.fn();
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
    notification: { name: "notification", available: () => true, send },
    isChatClient: () => false, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    expect(host.schedulerLease.held()).toBe(true);
    await vi.waitFor(() => expect(homePosts(dir)).toHaveLength(1));
    const [post] = homePosts(dir);
    expect(post).toMatchObject({ postKind: "reminder", text: expect.stringMatching(/^While I was closed, 2 sprouts missed their time: \*\*daily\*\* \(.+\) and \*\*inbox\*\* \(.+\)\. I didn't run them\./) });
    const state = JSON.parse(readFileSync(join(dir, "routines", ".state.json"), "utf8")) as Record<string, { lastRun?: string; missed?: boolean }>;
    for (const name of ["daily", "inbox"]) {
      expect(state[name]?.missed).toBeUndefined();
      expect(state[name]?.lastRun).not.toBe(lastRun);
    }
    expect(send).not.toHaveBeenCalled(); // Home only, no desktop notification
  } finally {
    for (const fn of quit) fn();
  }
});

test("missedHomeNotice: one sprout reads singular, an earlier day's slot carries its date", () => {
  const now = new Date(2026, 11, 16, 9, 0);
  expect(missedHomeNotice([{ name: "brief", at: new Date(2026, 11, 16, 7, 0).toISOString() }], now))
    .toBe("While I was closed, 1 sprout missed its time: **brief** (07:00). I didn't run it. It'll run at its next slot. Use **Run now** in the Sprouts window to catch it up.");
  expect(missedHomeNotice([
    { name: "a", at: new Date(2026, 11, 15, 7, 0).toISOString() },
    { name: "b", at: new Date(2026, 11, 16, 8, 5).toISOString() },
    { name: "c", at: new Date(2026, 11, 16, 8, 30).toISOString() },
  ], now)).toContain("3 sprouts missed their time: **a** (Dec 15, 07:00), **b** (08:05) and **c** (08:30).");
});

test("interrupted notices: one or several sprouts, with and without sprouts after them (#1699)", () => {
  const now = new Date(2026, 11, 16, 9, 0);
  const cut = (name: string, chained = false) => ({ name, runId: `run-${name}`, at: new Date(2026, 11, 16, 7, 0).toISOString(), chained });
  expect(interruptedHomeNotice([cut("brief")], now))
    .toBe("I stopped before 1 sprout run finished: **brief** (started 07:00). I marked it failed and didn't run it again. Use **Run now** in the Sprouts window to start it again.");
  expect(interruptedHomeNotice([cut("brief", true)], now)).toContain("The sprouts after it weren't started by that run.");
  expect(interruptedHomeNotice([cut("a", true), cut("b")], now))
    .toBe("I stopped before 2 sprout runs finished: **a** (started 07:00) and **b** (started 07:00). I marked them failed and didn't run them again. The sprouts after **a** weren't started by that run. Use **Run now** in the Sprouts window to start one again.");
  expect(interruptedNotice([cut("brief")])).toBe('Bean stopped before these sprout runs finished (marked failed, not re-run): "brief".');
  expect(interruptedNotice([cut("a", true), cut("b", true), cut("c")]))
    .toBe('Bean stopped before these sprout runs finished (marked failed, not re-run): "a", "b", "c". The sprouts after "a", "b" weren\'t started by those runs.');
});

// #1221: headless, `notification` is an owner DM — a sprout's notify sink never rides it (skipped and
// recorded), while the desktop host still delivers it as a desktop notification.
test("a headless host never sends a sprout's notify sink through the owner notices", async () => {
  for (const headless of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
    mkdirSync(join(dir, "routines"));
    writeFileSync(join(dir, "routines", "ping.json"), JSON.stringify({
      name: "ping", enabled: false, cron: "0 9 * * *", steps: [{ kind: "command", command: "true" }], sinks: { notify: true },
    }));
    const quit: (() => void)[] = [];
    const send = vi.fn(async () => {});
    const host = await createHost({
      dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
      notification: { name: "owner", available: () => true, send },
      isChatClient: () => false, onQuit: (fn) => quit.push(fn),
      bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
      ...(headless ? { headless: { onLeaseLost: vi.fn() } } : {}),
    });
    try {
      await vi.waitFor(() => expect(host.schedulerLease.held()).toBe(true));
      const state = await host.handlers.routines.state();
      // #1534: answers on admission; the core stays busy (an update waits) until the run ends.
      host.coreUpdate.close();
      expect(await host.handlers.routines.runNow("ping")).toEqual({ started: false, reason: expect.stringMatching(/updat/i) });
      host.coreUpdate.open();
      expect(await host.handlers.routines.runNow("ping")).toEqual({ started: true });
      expect(host.coreUpdate.busy().length).toBeGreaterThan(0);
      await vi.waitFor(() => expect(host.coreUpdate.busy()).toEqual([]));
      const run = (await host.handlers.routines.state()).ping?.history[0];
      const sprout = send.mock.calls.filter((c) => /Sprout: ping/.test(JSON.stringify(c)));
      if (headless) {
        expect(state.ping?.sinkProblems).toEqual([expect.stringMatching(/^notification skipped/)]);
        expect(run?.status).toBe("needs-attention");
        expect(sprout).toEqual([]);
        // A phone it can tell takes the sink (#1979). Not run: that would push for real.
        writeKey(join(dir, "apns.json"));
        createPhonePush({ dir, role: "headless", allowed: () => true }).register({ shellId: "key:a0000000-0000-4000-8000-00000000000a", device: "ios" }, { token: "ab".repeat(32), mac: "d0000000-0000-4000-8000-00000000000d" });
        await vi.waitFor(async () => expect((await host.handlers.routines.state()).ping).not.toHaveProperty("sinkProblems"));
      } else {
        expect(state.ping).not.toHaveProperty("sinkProblems");
        expect(sprout).toHaveLength(1);
      }
    } finally {
      for (const fn of quit) fn();
    }
  }
});

// #808: a lost remote shell's grace expiring stops only that shell's chats — the scheduler lease
// (routines, reminders) and the local window's chats are untouched.
test("a remote shell's grace expiry leaves the scheduler and local chats alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === 1, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const chats = host.handlers.chat;
    const L = "a0000000-0000-4000-8000-000000000001";
    const R = "a0000000-0000-4000-8000-000000000002";
    chats.attach(1, L);
    const attached = host.attachments.attach("5a000000-0000-4000-8000-00000000000a", vi.fn());
    if (!attached.ok) throw new Error(attached.message);
    const { generation, clientId } = attached;
    host.attachments.resume(generation, {});
    chats.attach(clientId, R); // an attached shell may hold chats
    expect(chats.key(clientId, R)).toBe(R);
    vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS + DISCONNECT_GRACE_MS);
    expect(() => chats.key(clientId, R)).toThrow(/unknown chat session/);
    expect(chats.key(1, L)).toBe(L);
    expect(host.schedulerLease.held()).toBe(true);
  } finally {
    vi.useRealTimers();
    for (const fn of quit) fn();
  }
});

// #837: while a core update's latch is closed, nothing new starts.
test("a closed update latch refuses new chat turns, delegates, live sessions and sprout runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === 1, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    const chats = host.handlers.chat;
    const L = "a0000000-0000-4000-8000-000000000001";
    chats.attach(1, L);
    expect(host.coreUpdate.busy()).toEqual([]);
    // Admitted just before the latch closed, still in their async checks: busy, not idle.
    const run = host.handlers.routines.runNow("demo");
    const delegate = chats.runDelegate(L, { projectPath: "/not/configured", prompt: "p", instruction: "i" });
    host.coreUpdate.close();
    expect(host.coreUpdate.busy()).toEqual([{ kind: "request", name: "2 start request(s) in progress", ids: [expect.any(String), expect.any(String)] }]);
    await Promise.all([run, delegate]);
    expect(host.coreUpdate.busy()).toEqual([]);
    const msg = /Bean is updating/;
    const T = "b0000000-0000-4000-8000-000000000001";
    const said = { chatId: T, mountId: L, clientMsgId: "d0000000-0000-4000-8000-000000000001" };
    expect(host.handlers.rooms.send(1, { ...said, message: "hi", source: "typed", create: {} })).toEqual({ refused: expect.stringMatching(msg) });
    host.chatRooms!.create(T, { title: "t" }).apply({ type: "delegate", step: "propose", id: "d", proposal: { projectPath: dir, instruction: "i", composedPrompt: "p" } });
    expect(await host.handlers.rooms.card(1, { ...said, cardId: "d", do: "confirm" })).toMatchObject({ accepted: false, reason: expect.stringMatching(msg) });
    expect(chats.liveStart(1, L, {})).toEqual({ error: expect.stringMatching(msg) });
    expect(chats.liveResume(1, L, "s")).toEqual({ error: expect.stringMatching(msg) });
    expect(await host.handlers.routines.runNow("any")).toMatchObject({ started: false, reason: expect.stringMatching(msg) });
    host.coreUpdate.open();
    expect(chats.liveStart(1, L, {})).not.toEqual({ error: expect.stringMatching(msg) }); // its own validation answers now
  } finally {
    for (const fn of quit) fn();
  }
});

// #1158: Settings shows an auto-backoff only while it applies, and the owner's dial pick ends it —
// even a pick of the level they already had; an unrelated save leaves it alone.
test("the proactivity dial is live and persists across config saves", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: () => false, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    expect(host.handlers.getConfig()).toMatchObject({ proactivity: "medium" });
    await host.handlers.applyConfig({ model: "gpt-5" });
    expect(host.handlers.getConfig().proactivity).toBe("medium");

    await host.handlers.applyConfig({ proactivity: "high" });
    expect(host.handlers.getConfig().proactivity).toBe("high");

    await host.handlers.applyConfig({ proactivity: "off" });
    expect(host.handlers.getConfig().proactivity).toBe("off");
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8"))).toMatchObject({ proactivity: "off" });
  } finally {
    for (const fn of quit) fn();
  }
});

// #1230: quiet stores and policy upgrades are reviewed by a scheduled check: under the lease only,
// first 10 minutes after boot, then every 6 hours (the backoff after a failed run), stopped on quit.
test("the scheduled dream check waits for boot, runs under the lease, and backs off 6h", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  try {
    let held = true;
    const check = vi.fn(async () => { throw new Error("model down"); });
    const stop = startDreamChecks(() => held, check);
    vi.advanceTimersByTime(DREAM_FIRST_CHECK_MS - 1);
    expect(check).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(check).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(DREAM_CHECK_EVERY_MS - 1);
    expect(check).toHaveBeenCalledTimes(1); // a failure isn't retried before the next slot
    vi.advanceTimersByTime(1);
    expect(check).toHaveBeenCalledTimes(2);
    held = false;
    vi.advanceTimersByTime(DREAM_CHECK_EVERY_MS);
    expect(check).toHaveBeenCalledTimes(2);
    stop();
    held = true;
    vi.advanceTimersByTime(DREAM_CHECK_EVERY_MS * 2);
    expect(check).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

// #1534: Retry last step answers on admission, like Run now: refused while updating, and the core stays
// busy (an update waits) until the retried step ends.
test("retryLast answers on admission; the core stays busy until the retried run ends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  mkdirSync(join(dir, "routines"));
  const second = join(dir, "second");
  const release = join(dir, "release");
  // The last step fails until `second` exists, then waits for `release`.
  writeFileSync(join(dir, "routines", "pair.json"), JSON.stringify({
    name: "pair", enabled: false, cron: "0 9 * * *", sinks: {}, steps: [
      { kind: "command", command: "echo one" },
      { kind: "command", command: `test -f '${second}' || exit 1; while [ ! -f '${release}' ]; do sleep 0.05; done; echo two` },
    ],
  }));
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
    notification: { name: "notification", available: () => true, send: vi.fn() },
    isChatClient: () => false, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    await vi.waitFor(() => expect(host.schedulerLease.held()).toBe(true));
    expect(await host.handlers.routines.runNow("pair")).toEqual({ started: true });
    await vi.waitFor(async () => expect((await host.handlers.routines.state()).pair?.retryLast).toBeDefined());
    const runId = (await host.handlers.routines.state()).pair!.retryLast!;
    writeFileSync(second, "");

    host.coreUpdate.close();
    expect(await host.handlers.routines.retryLast("pair", runId)).toEqual({ started: false, reason: expect.stringMatching(/updat/i) });
    host.coreUpdate.open();
    expect(await host.handlers.routines.retryLast("pair", runId)).toEqual({ started: true }); // the step is still blocked
    expect(host.coreUpdate.busy().length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 200));
    expect(host.coreUpdate.busy().map((b) => b.kind)).toEqual(["routine"]); // still running: an update waits for it — listed once, not beside its own request
    writeFileSync(release, "");
    await vi.waitFor(() => expect(host.coreUpdate.busy()).toEqual([]), { timeout: 5000 });
    const run = (await host.handlers.routines.state()).pair?.history[0];
    expect(run).toMatchObject({ status: "ok" });
    expect(run?.steps[0]?.reusedFrom).toBeDefined();
  } finally {
    for (const fn of quit) fn();
  }
});

// #1538: Settings' bot Start/Stop settle after the enabled set is saved; Start is refused while the
// core updates, Stop never is (a busy bot can still be switched off).
test("chatopsStart/Stop persist before settling; the update latch refuses Start only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(),
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: () => false, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn(), existsFn: () => false },
  });
  const enabled = (): unknown => JSON.parse(readFileSync(join(dir, "chatops-enabled.json"), "utf8")).enabled;
  try {
    await host.handlers.chatopsStart("discord");
    expect(enabled()).toEqual(["discord"]);
    host.coreUpdate.close();
    await expect(host.handlers.chatopsStart("teams")).rejects.toThrow(/Bean is updating/);
    await host.handlers.chatopsStop("discord");
    expect(enabled()).toEqual([]);
    host.coreUpdate.open();
  } finally {
    for (const fn of quit) fn();
  }
});

test("Run 1 task anyway runs the job its card queued, not a twin with the same text; one that's gone is refused (#1673)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  mkdirSync(join(dir, "routines"));
  writeFileSync(join(dir, "routines", "drain.json"), JSON.stringify({
    name: "drain", enabled: true, triggered: true, todoDriven: true, steps: [{ kind: "command", command: "true" }], sinks: {},
    requires: [{ mode: "needs", key: "ready", is: "yes" }],
  }));
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), notification: { name: "n", available: () => false, send: vi.fn() },
    isChatClient: () => true, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    const [A, T] = ["a0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000001"];
    const chats = host.handlers.chat;
    chats.attach(1, A);
    const run = (force?: true | string, thread = T) => chats.handTodo(A, thread, { routine: "drain", text: "fix it" }, "run", force);
    const [one, two] = [await run() as { jobId: string }, await run() as { jobId: string }];
    expect(one).toMatchObject({ outcome: "queued", blocked: { on: "ready" } });
    const db = join(dir, "bean.db");
    expect(await run(one.jobId, "b0000000-0000-4000-8000-000000000002")).toHaveProperty("reason"); // another chat's
    expect(await run(one.jobId)).toEqual({ jobId: one.jobId, outcome: "running" });
    await vi.waitFor(() => expect(getDispatch(db, one.jobId)?.status).toBe("ok"), { timeout: 5000 });
    expect(getDispatch(db, two.jobId)?.status).toBeUndefined();
    expect(pendingTodoCount(db, "drain")).toBe(1);
    expect(await run(one.jobId)).toEqual({ reason: "That task isn't in the queue any more" });
    expect(pendingTodoCount(db, "drain")).toBe(1);
  } finally {
    for (const fn of quit) fn();
  }
});

test("a sprout that ended for a chat nobody shows is told there at boot, once, also when its card had settled already (#1927)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const db = join(dir, "bean.db");
  const T = "b0000000-0000-4000-8000-000000000001";
  const plan = { routine: "digest", action: "run", actionLine: "Runs", resultsTo: "this chat", paused: false, queuesNew: false };
  saveDesktopChat(db, { id: T, title: "t", itemsJson: JSON.stringify([
    { kind: "user", id: "u", text: "run it" }, { kind: "sprout", id: "s1", plan, state: "done", result: "Failed", jobId: "j1" }, { kind: "sprout", id: "s2", plan, state: "running", jobId: "j2" },
  ]) });
  for (const id of ["j1", "j2"]) openDispatch(db, { surface: "desktop", routine: "digest", conversation: T }, () => id);
  closeDispatch(db, "j1", { status: "failed" }); // the core stopped before it could tell; j2 is cut off by the restart
  const quit: (() => void)[] = [];
  await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), notification: { name: "n", available: () => false, send: vi.fn() },
    isChatClient: () => true, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    await vi.waitFor(() => expect(undeliveredDispatches(db)).toEqual([]), { timeout: 5000 });
    const items = JSON.parse(getDesktopChat(db, T)!.itemsJson) as { id: string; result?: string }[];
    expect(items.filter((it) => /^outcome:j\d$/.test(it.id)).map((it) => it.id).sort()).toEqual(["outcome:j1", "outcome:j2"]);
    expect(items.find((it) => it.id === "s2")!.result).toContain("Interrupted");
  } finally {
    for (const fn of quit) fn();
  }
});

test("with rooms on, an open one survives the list's prune and is saved before the lease goes (#1884)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const db = join(dir, "bean.db");
  const [open, old] = ["b0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000002"];
  for (const id of [open, old]) saveDesktopChat(db, { id, title: id, itemsJson: "[]" }, new Date("2020-01-01"));
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), chatRooms: { push: vi.fn(), listChanged: vi.fn(), roomDeleted: vi.fn() },
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: () => true, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    const room = host.chatRooms!.open(open)!;
    expect(host.handlers.chat.history(1).list().map((t) => t.id)).toEqual([open]);
    room.apply({ type: "live", step: "streamEvent", id: "r1", at: "2026-12-01T10:00:00.000Z", event: { sessionId: "s", agent: "claude", type: "text", text: "half" } });
    expect(room.dirty).toBe(true);
  } finally {
    host.schedulerLease.stop(); // the update relaunch's way out, without the quit hooks
    for (const fn of quit) fn();
  }
  expect(getDesktopChat(db, open)?.itemsJson).toContain("half");
});

test("rooms on: what a crash left unreviewed is read at boot, chats from before the upgrade aren't, and a quit is held for the rest (#1888)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const db = join(dir, "bean.db");
  const [old, open] = ["b0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000002"];
  const itemsJson = JSON.stringify([{ kind: "user", id: "u1", text: "hi", source: "typed" }]);
  saveDesktopChat(db, { id: old, title: "old", itemsJson });
  createDesktopChat(db, { id: open, title: "open", itemsJson });
  const failed = vi.spyOn(console, "error").mockImplementation(() => {});
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), chatRooms: { push: vi.fn(), listChanged: vi.fn(), roomDeleted: vi.fn() },
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: () => true, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    // No API key here: the review fails, and says which chat it was for.
    const reviewed = (): unknown[] => failed.mock.calls.filter(([m]) => m === "memory episode failed:").map(([, id]) => id);
    await vi.waitFor(() => expect(reviewed()).toEqual([open]));
  } finally {
    for (const fn of quit) fn();
  }
  await host.rememberOnQuit!();
  failed.mockRestore();
});

test("rooms on: a chat window reads its chat's room, and sidebar changes are told (#1885)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const db = join(dir, "bean.db");
  const [A, B, mount] = ["b0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000002", "a0000000-0000-4000-8000-000000000001"];
  for (const id of [A, B]) saveDesktopChat(db, { id, title: id, itemsJson: "[]" });
  const quit: (() => void)[] = [];
  const push = vi.fn();
  const listChanged = vi.fn();
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), chatRooms: { push, listChanged, roomDeleted: vi.fn() },
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: () => true, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    const rooms = host.handlers.rooms!;
    expect(() => rooms.subscribe(1, A, { mountId: mount })).toThrow(/unknown chat session/);
    host.handlers.chat.attach(1, mount);
    const takeBack = vi.spyOn(host.handlers.chat, "liveBoundAttach");
    expect(rooms.subscribe(1, A, { mountId: mount })).toMatchObject({ mode: "snapshot", items: [] });
    expect(takeBack).toHaveBeenCalledWith(1, mount); // a linked chat's sessions left running (#1945)
    expect(listChanged).not.toHaveBeenCalled();
    const room = host.chatRooms!.peek(A)!;
    room.setLive(true);
    expect(push).toHaveBeenCalledWith(mount, expect.objectContaining({ type: "room", chatId: A, rev: 1 }));
    room.setLive(false);
    listChanged.mockClear();
    const history = host.handlers.chat.history(1);
    history.rename(A, "Renamed");
    history.star(B, true);
    history.group([B], "g");
    history.delete(B);
    expect(room.meta.title).toBe("Renamed");
    expect(listChanged.mock.calls.map(([e]) => e)).toMatchObject([
      { kind: "upsert", row: { id: A, title: "Renamed" } }, { kind: "upsert", row: { id: B, starred: true } }, { kind: "refresh" }, { kind: "delete", id: B },
    ]);
    host.handlers.chat.release(1, mount);
    expect(host.chatRooms!.peek(A)).toBeUndefined();
  } finally {
    for (const fn of quit) fn();
  }
});

test("rooms on: a chat's turns and cards work through createHost (#1886)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const db = join(dir, "bean.db");
  const [chatId, mount] = ["b0000000-0000-4000-8000-000000000001", "a0000000-0000-4000-8000-000000000001"];
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), chatRooms: { push: vi.fn(), listChanged: vi.fn(), roomDeleted: vi.fn() },
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: () => true, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    const { chat } = host.handlers;
    chat.attach(1, mount);
    expect(host.handlers.rooms.send(1, { chatId, mountId: mount, clientMsgId: crypto.randomUUID(), message: "hi", source: "typed", create: {} })).toMatchObject({ state: "running" });
    const kinds = () => host.chatRooms!.open(chatId)!.state.items.map((it) => it.kind);
    await vi.waitFor(() => expect(kinds()).toEqual(["user", "status"])); // no API key here: the turn ends in its error row
    host.chatRooms!.open(chatId)!.apply({ type: "card", step: "propose", cards: [{ kind: "note", id: "n1", note: { title: "Plan", body: "- a" }, state: "pending" }] });
    await host.handlers.notes.save({ title: "Plan", body: "- a" }, undefined, { chatId, cardId: "n1" });
    expect(getDesktopChat(db, chatId)?.itemsJson).toContain('"state":"saved"');
  } finally {
    for (const fn of quit) fn();
  }
});

test("rooms on: posts go into Home at once, and the badge clears up to what a device showed (#1887)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
  const db = join(dir, "bean.db");
  const [a, b] = ["one", "two"].map((body) => insertHomePost(db, { sprout: "nightly", body }));
  const quit: (() => void)[] = [];
  const onJobs = vi.fn();
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs, chatRooms: { push: vi.fn(), listChanged: vi.fn(), roomDeleted: vi.fn() },
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: () => true, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    const bubble = () => host.taskStatus.list().find((j) => j.id === "home:posts")?.count;
    expect(listPendingHomePosts(db)).toEqual([]);
    expect(getDesktopChat(db, HOME_THREAD_ID)?.itemsJson).toContain('"two"');
    expect([host.handlers.homePending(), bubble()]).toEqual([2, 2]);
    expect(host.handlers.homeMarkSeen(a)).toEqual({ pending: 1 });
    expect(bubble()).toBe(1);
    expect(host.handlers.homeMarkSeen(a)).toEqual({ pending: 1 }); // stale
    expect(host.handlers.homeMarkSeen(b)).toEqual({ pending: 0 });
    expect(bubble()).toBeUndefined();
    expect(() => host.handlers.homeMarkSeen(3)).toThrow(/string/);
  } finally {
    for (const fn of quit) fn();
  }
});

test.each([[false, "goes through while Home is open but idle"], [true, "waits for the next boot when Home is mid-turn"]])(
  "rooms on: the main cutover, mid-turn %s, %s (#1887)", async (midTurn) => {
    const dir = mkdtempSync(join(tmpdir(), "bean-host-"));
    const db = join(dir, "bean.db");
    const mount = "a0000000-0000-4000-8000-000000000001";
    writeFileSync(join(dir, "config.json"), JSON.stringify({ openaiApiKey: "k", model: "m", proactivity: "off" }));
    saveDesktopChat(db, { id: HOME_THREAD_ID, title: "Bean", itemsJson: JSON.stringify([{ kind: "user", id: "u1", text: "hello" }]) });
    let answer: (() => void) | undefined; // the summary call, held until Home is as the case wants it
    const server = createServer((_req, res) => {
      answer = () => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "so far" }] }] })); };
    });
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
    vi.stubEnv("OPENAI_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const quit: (() => void)[] = [];
    try {
      const host = await createHost({
        dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), chatRooms: { push: vi.fn(), listChanged: vi.fn(), roomDeleted: vi.fn() },
        notification: { name: "notification", available: () => false, send: vi.fn() },
        isChatClient: () => true, onQuit: (fn) => quit.push(fn),
        bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
      });
      await vi.waitFor(() => expect(answer).toBeDefined());
      host.handlers.chat.attach(1, mount);
      host.handlers.rooms!.subscribe(1, HOME_THREAD_ID, { mountId: mount });
      const room = host.chatRooms!.peek(HOME_THREAD_ID)!;
      if (midTurn) room.state = { ...room.state, items: [...room.state.items, { kind: "working", id: "w", text: "Thinking" }] };
      answer!();
      if (midTurn) await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("deferred")));
      else await vi.waitFor(() => expect(mainCutover(db)).toBe(true));
      expect(mainCutover(db)).toBe(!midTurn);
    } finally {
      for (const fn of quit) fn();
      server.close();
      server.closeAllConnections();
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });
