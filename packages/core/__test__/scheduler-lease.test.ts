import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, openDb } from "../src/db.js";
import { claimSchedulerLease, DESKTOP_LEASE_LABEL, holdSchedulerLease, INSTALLED_CORE_LEASE_LABEL, schedulerLeaseHolder } from "../src/scheduler-lease.js";
import { createRoutineScheduler } from "../src/routine-scheduler.js";
import type { Routine, RoutineRunResult, RoutineState } from "../src/index.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bean-lease-"));
  file = join(dir, "bean.db");
});
afterEach(async () => {
  vi.useRealTimers();
  closeDb(file);
  await rm(dir, { recursive: true, force: true });
});

const TTL = 90_000;

describe("scheduler lease", () => {
  it("one holder at a time; renewals by the holder succeed; expired leases are taken over", () => {
    expect(claimSchedulerLease(file, "a", "A", 0, TTL)).toBeUndefined();
    expect(claimSchedulerLease(file, "b", "B", 1_000, TTL)).toMatchObject({ holder: "a", label: "A" });
    expect(claimSchedulerLease(file, "a", "A", 30_000, TTL)).toBeUndefined(); // renew → expires 120s
    expect(claimSchedulerLease(file, "b", "B", 100_000, TTL)).toMatchObject({ holder: "a" });
    expect(claimSchedulerLease(file, "b", "B", 120_001, TTL)).toBeUndefined(); // a crashed
    expect(claimSchedulerLease(file, "a", "A", 120_002, TTL)).toMatchObject({ holder: "b" });
  });

  it("holderId is the id in the lease row", () => {
    const lease = holdSchedulerLease({ file, label: "A", onAcquired: () => {}, onBlocked: () => {}, onLost: () => {} });
    expect(claimSchedulerLease(file, "b", "B", Date.now(), TTL)).toMatchObject({ holder: lease.holderId() });
    lease.stop();
  });

  it("schedulerLeaseHolder: who runs this data directory now, without creating or claiming anything (#1972)", () => {
    const none = join(dir, "none.db");
    expect(schedulerLeaseHolder(none, 0)).toBeUndefined();
    expect(existsSync(none)).toBe(false);
    claimSchedulerLease(file, "a", "A", 0, TTL);
    expect(schedulerLeaseHolder(file, 1_000)).toMatchObject({ holder: "a", label: "A" });
    expect(schedulerLeaseHolder(file, TTL + 1)).toBeUndefined(); // expired
    const dead = `(pid ${spawnSync(process.execPath, ["-e", ""]).pid} on ${hostname()})`;
    for (const [label, holder] of [[DESKTOP_LEASE_LABEL, undefined], [INSTALLED_CORE_LEASE_LABEL, undefined], ["bean-core", `bean-core ${dead}`]] as const) {
      const at = join(dir, `${label}.db`);
      claimSchedulerLease(at, "x", `${label} ${dead}`, 0, TTL);
      expect(schedulerLeaseHolder(at, 1_000)?.label).toBe(holder);
      closeDb(at);
    }
  });

  it("two schedulers on one data directory: exactly one fires a due routine", async () => {
    const routine: Routine = { name: "morning", enabled: true, cron: "30 6 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {} };
    let states: Record<string, RoutineState> = { morning: { lastRun: new Date(2026, 6, 11, 6, 30).toISOString(), history: [] } };
    const runRoutine = vi.fn(async (): Promise<RoutineRunResult> => ({
      record: { startedAt: "", finishedAt: "", status: "ok", digest: "d", steps: [] }, digest: "d", results: [],
    }));
    const startOne = (label: string): { stop: () => void; ticked: Promise<void>[] } => {
      const sched = createRoutineScheduler({
        loadRoutines: async () => [routine], loadStates: async () => states, saveStates: async (s) => { states = s; },
        runRoutine, deliverDigest: async () => {}, now: () => new Date(2026, 6, 12, 6, 31),
      });
      const ticked: Promise<void>[] = [];
      const lease = holdSchedulerLease({
        file, label, heartbeatMs: 60_000_000,
        onAcquired: () => { ticked.push(sched.tick()); }, onBlocked: () => {}, onLost: () => {},
      });
      return { stop: lease.stop, ticked };
    };
    const a = startOne("A");
    const b = startOne("B");
    await Promise.all([...a.ticked, ...b.ticked]);
    expect(a.ticked.length + b.ticked.length).toBe(1);
    expect(runRoutine).toHaveBeenCalledOnce();
    a.stop();
    b.stop();
  });

  it("canSchedule false: tick() fires nothing (a standby host's manual-run follow-up tick)", async () => {
    let held = false;
    const runRoutine = vi.fn(async (): Promise<RoutineRunResult> => ({
      record: { startedAt: "", finishedAt: "", status: "ok", digest: "d", steps: [] }, digest: "d", results: [],
    }));
    const sched = createRoutineScheduler({
      loadRoutines: async () => [{ name: "morning", enabled: true, cron: "30 6 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {} }],
      loadStates: async () => ({ morning: { lastRun: new Date(2026, 6, 11, 6, 30).toISOString(), history: [] } }),
      saveStates: async () => {}, runRoutine, deliverDigest: async () => {}, now: () => new Date(2026, 6, 12, 6, 31),
      canSchedule: () => held,
    });
    await sched.tick();
    expect(runRoutine).not.toHaveBeenCalled();
    held = true;
    await sched.tick();
    expect(runRoutine).toHaveBeenCalledOnce();
  });

  it("a lease lost while a tick awaits admits nothing", async () => {
    let held = true;
    const runRoutine = vi.fn(async (): Promise<RoutineRunResult> => ({
      record: { startedAt: "", finishedAt: "", status: "ok", digest: "d", steps: [] }, digest: "d", results: [],
    }));
    const make = (onLoadStates: () => void) => createRoutineScheduler({
      loadRoutines: async () => [{ name: "morning", enabled: true, cron: "30 6 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {} }],
      loadStates: async () => { onLoadStates(); return { morning: { lastRun: new Date(2026, 6, 11, 6, 30).toISOString(), history: [] } }; },
      saveStates: async () => {}, runRoutine, deliverDigest: async () => {}, now: () => new Date(2026, 6, 12, 6, 31),
      canSchedule: () => held,
    });
    await make(() => { held = false; }).tick();
    expect(runRoutine).not.toHaveBeenCalled();
  });

  it("a db error on the first claim fires neither callback (callers must not treat it as acquired)", () => {
    const cb = { acquired: vi.fn(), blocked: vi.fn(), lost: vi.fn() };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    // A path under a regular file: openDb's mkdir fails.
    const plain = join(dir, "plain");
    writeFileSync(plain, "");
    const lease = holdSchedulerLease({ file: join(plain, "nope", "bean.db"), label: "X", onAcquired: cb.acquired, onBlocked: cb.blocked, onLost: cb.lost });
    lease.stop();
    spy.mockRestore();
    expect(cb.acquired).not.toHaveBeenCalled();
    expect(cb.blocked).not.toHaveBeenCalled();
  });

  it("renewals that keep failing fail closed at the last good expiry: held() goes false, onLost(undefined)", () => {
    vi.useFakeTimers({ now: 0 });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cb = { acquired: vi.fn(), blocked: vi.fn(), lost: vi.fn() };
    const lease = holdSchedulerLease({ file, label: "A", ttlMs: TTL, heartbeatMs: 40_000, onAcquired: cb.acquired, onBlocked: cb.blocked, onLost: cb.lost });
    expect(lease.held()).toBe(true);
    openDb(file).exec("DROP TABLE leases"); // every claim now throws
    vi.advanceTimersByTime(80_000); // failed beats at 40s/80s: still inside the 90s expiry
    expect(lease.held()).toBe(true);
    expect(cb.lost).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000); // 90s, between beats: held() is already false
    expect(lease.held()).toBe(false);
    vi.advanceTimersByTime(30_000); // 120s beat fails too → lost
    expect(cb.lost).toHaveBeenCalledWith(undefined);
    lease.stop();
    spy.mockRestore();
  });

  describe("a claim a crash left behind (#1839)", () => {
    const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid;
    const left = (label: string): void => { expect(claimSchedulerLease(file, "crashed", label, Date.now(), TTL)).toBeUndefined(); };
    const hold = (label = DESKTOP_LEASE_LABEL) => {
      const cb = { acquired: vi.fn(), blocked: vi.fn() };
      const lease = holdSchedulerLease({ file, label, ttlMs: TTL, heartbeatMs: 30_000, onAcquired: cb.acquired, onBlocked: cb.blocked, onLost: () => {} });
      return { ...cb, lease };
    };

    it.each([DESKTOP_LEASE_LABEL, INSTALLED_CORE_LEASE_LABEL])("a dead %s's on this machine is taken over at once, by one process only", (label) => {
      left(`${label} (pid ${deadPid()} on ${hostname()})`);
      const [a, b] = [hold(label), hold(label)];
      expect(a.acquired).toHaveBeenCalledOnce();
      expect(a.blocked).not.toHaveBeenCalled();
      expect(b.acquired).not.toHaveBeenCalled();
      expect(b.blocked).toHaveBeenCalledOnce();
      a.lease.stop();
      b.lease.stop();
    });

    it.each([
      ["a live pid", () => `desktop app (pid ${process.pid} on ${hostname()})`, undefined],
      ["a pid we may not signal", () => `desktop app (pid 4242 on ${hostname()})`, undefined],
      ["another host", () => `desktop app (pid ${deadPid()} on elsewhere.${hostname()})`, undefined],
      ["a bean-core claim", () => `bean-core (pid ${deadPid()} on ${hostname()})`, undefined],
      ["a bean-core claimant", () => `desktop app (pid ${deadPid()} on ${hostname()})`, "bean-core"],
      ["a label that doesn't parse", () => "desktop app", undefined],
      ["an installed core's live pid", () => `installed bean-core (pid ${process.pid} on ${hostname()})`, INSTALLED_CORE_LEASE_LABEL],
      ["a pid we may not signal, for an installed core", () => `installed bean-core (pid 4242 on ${hostname()})`, INSTALLED_CORE_LEASE_LABEL],
      ["an installed core on another host", () => `installed bean-core (pid ${deadPid()} on elsewhere.${hostname()})`, INSTALLED_CORE_LEASE_LABEL],
      ["a plain bean-core claim, for an installed one", () => `bean-core (pid ${deadPid()} on ${hostname()})`, INSTALLED_CORE_LEASE_LABEL],
      ["an installed core's claim, for a plain one", () => `installed bean-core (pid ${deadPid()} on ${hostname()})`, "bean-core"],
      ["a plain bean-core claim, for a plain one", () => `bean-core (pid ${deadPid()} on ${hostname()})`, "bean-core"],
      ["an installed core's claim, for a desktop app", () => `installed bean-core (pid ${deadPid()} on ${hostname()})`, undefined],
      ["a desktop app's claim, for an installed core", () => `desktop app (pid ${deadPid()} on ${hostname()})`, INSTALLED_CORE_LEASE_LABEL],
      ["an installed core's label that doesn't parse", () => "installed bean-core", INSTALLED_CORE_LEASE_LABEL],
    ])("%s waits for expiry", (name, label, claimant) => {
      const text = label();
      vi.useFakeTimers({ now: 0 });
      const kill = name.startsWith("a pid we may not signal")
        ? vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); }) : undefined;
      try {
        left(text);
        const { acquired, blocked, lease } = hold(claimant);
        expect(blocked).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(90_000);
        expect(acquired).not.toHaveBeenCalled();
        vi.advanceTimersByTime(30_000);
        expect(acquired).toHaveBeenCalledOnce();
        lease.stop();
      } finally { kill?.mockRestore(); }
    });
  });

  it("a refused process stands by and takes over after a crashed holder's lease expires; the stalled holder learns it lost", () => {
    vi.useFakeTimers({ now: 0 });
    const a = { acquired: vi.fn(), blocked: vi.fn(), lost: vi.fn() };
    const b = { acquired: vi.fn(), blocked: vi.fn(), lost: vi.fn() };
    // A stalls (sleep / hung event loop): its first heartbeat comes at 200s, past its 90s TTL.
    const leaseA = holdSchedulerLease({ file, label: "A", ttlMs: TTL, heartbeatMs: 200_000, onAcquired: a.acquired, onBlocked: a.blocked, onLost: a.lost });
    expect(a.acquired).toHaveBeenCalledOnce();
    const leaseB = holdSchedulerLease({ file, label: "B", ttlMs: TTL, heartbeatMs: 30_000, onAcquired: b.acquired, onBlocked: b.blocked, onLost: b.lost });
    expect(b.blocked).toHaveBeenCalledOnce();
    expect(b.blocked.mock.calls[0]?.[0].label).toMatch(/^A \(pid \d+ on /);
    vi.advanceTimersByTime(90_000); // beats at 30/60/90s: not expired yet (expires == now)
    expect(b.acquired).not.toHaveBeenCalled();
    expect(b.blocked).toHaveBeenCalledOnce(); // notice once, not per beat
    vi.advanceTimersByTime(30_000); // 120s: expired → B takes over
    expect(b.acquired).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(80_000); // 200s: A heartbeats and finds B holding it
    expect(a.lost).toHaveBeenCalledOnce();
    expect(a.lost.mock.calls[0]?.[0].label).toMatch(/^B /);
    expect(b.lost).not.toHaveBeenCalled();
    const t = Date.now();
    leaseA.stop();
    expect(claimSchedulerLease(file, "x", "X", t, TTL)?.label).toMatch(/^B /); // A's stop didn't drop B's lease
    leaseB.stop();
    expect(claimSchedulerLease(file, "x", "X", t, TTL)).toBeUndefined(); // clean stop releases
  });
});
