import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { conversationDispatches, createRoutineScheduler, getDesktopChat, HOME_THREAD_ID, type Routine, type RoutineState, type RunOnceOrigin } from "@bean/core";
import { buildRoutineHandlers, REMOTE_OPS, type RoutineHandlerDeps } from "../src/index.js";
import { createHost } from "../src/host.js";

const HOUR = 3_600_000;
const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
const home: RunOnceOrigin = { surface: "desktop" };
const sprout = (extra: Partial<Routine> = {}): Routine =>
  ({ name: "brief", enabled: true, cron: "0 8 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {}, ...extra }) as Routine;

/** The handlers on the real scheduler, with in-memory definitions and state. */
function setup(list: Routine[], extra: Partial<RoutineHandlerDeps> = {}) {
  const w = { states: {} as Record<string, RoutineState> };
  const sched = createRoutineScheduler({
    loadRoutines: async () => list, loadStates: async () => w.states, saveStates: async (s) => { w.states = s; }, runRoutine: vi.fn(), deliverDigest: vi.fn(),
  });
  const saveRoutine = vi.fn(async () => {});
  const h = buildRoutineHandlers({
    loadRoutines: async () => list, saveRoutine, deleteRoutine: async (n) => { list.splice(list.findIndex((r) => r.name === n), 1); },
    loadStates: async () => w.states, isRunning: () => false, runningCount: () => 0, runNow: async () => ({ started: true }),
    withSprout: sched.withSprout, runOnce: { set: sched.setRunOnce, clear: sched.clearRunOnce }, held: () => true, ...extra,
  });
  return { h, w, saveRoutine };
}

test("a one-time run is set, replaced and cancelled only by who saw the pending time (#1760)", async () => {
  const s = setup([sprout()]);
  const [a, b] = [inMs(HOUR), inMs(2 * HOUR)];
  const changed = { status: "refused", reason: "changed" };
  expect(await s.h.runOnce("Brief", { at: a }, { surface: "teams", actor: "u" })).toEqual({ status: "scheduled", name: "brief", at: a });
  expect(s.w.states.brief?.runOnce).toEqual({ at: a, origin: { surface: "teams", actor: "u" } });
  expect((await s.h.state()).brief?.runOnce).toEqual({ at: a });
  expect(await s.h.runOnce("brief", { at: b }, home)).toEqual(changed); // `replaces` missing
  expect(await s.h.runOnce("brief", { at: b, replaces: b }, home)).toEqual(changed);
  expect(await s.h.runOnce("brief", { cancel: b }, home)).toEqual(changed);
  expect(s.w.states.brief?.runOnce?.at).toBe(a);
  expect(await s.h.runOnce("brief", { at: b, replaces: a }, home)).toEqual({ status: "scheduled", name: "brief", at: b });
  expect(await s.h.runOnce("brief", { cancel: b }, home)).toEqual({ status: "cancelled", name: "brief", at: b });
  expect((await s.h.state()).brief?.runOnce).toBeUndefined();
  expect(await s.h.runOnce("brief", { cancel: b }, home)).toEqual(changed);
  expect(s.saveRoutine).not.toHaveBeenCalled();
});

test("bad times, unsupported and archived sprouts, and a standby host are refused and write nothing (#1760)", async () => {
  const at = inMs(HOUR);
  const s = setup([
    sprout(), sprout({ name: "w", cron: undefined, watch: { kind: "command", command: "x" } }), sprout({ name: "q", todoDriven: true }),
    sprout({ name: "empty", steps: [] }), sprout({ name: "old", enabled: false, until: "2020-01-01" }),
  ]);
  for (const bad of [{ at: inMs(-1000) }, { at: "tonight" }, { at: inMs(367 * 24 * HOUR) }, {}, null]) {
    expect(await s.h.runOnce("brief", bad, home)).toMatchObject({ status: "refused", reason: "invalid" });
  }
  for (const n of ["w", "q", "empty"]) expect(await s.h.runOnce(n, { at }, home)).toEqual({ status: "refused", reason: "unsupported" });
  for (const n of ["old", "nope"]) expect(await s.h.runOnce(n, { at }, home)).toEqual({ status: "refused", reason: "missing" });
  expect(s.w.states).toEqual({});
  const standby = setup([sprout()], { held: () => false });
  expect(await standby.h.runOnce("brief", { at }, home)).toEqual({ status: "refused", reason: "standby" });
  expect(standby.w.states).toEqual({});
  for (const ok of [sprout({ enabled: false }), sprout({ cron: undefined, triggered: true })]) {
    expect(await setup([ok]).h.runOnce("brief", { at }, home)).toMatchObject({ status: "scheduled" });
  }
});

test.each([true, false])("a time by which it will be archived is refused and writes nothing; one in the 7 days before is taken (#1766, on: %s)", async (enabled) => {
  const DAY = 24 * HOUR;
  const until = inMs(3 * DAY);
  const s = setup([sprout({ enabled, until })]);
  for (const at of [inMs(60 * DAY), new Date(Date.parse(until) + 7 * DAY).toISOString()]) {
    expect(await s.h.runOnce("brief", { at }, home)).toEqual({ status: "refused", reason: "invalid", detail: expect.stringMatching(/^brief ends .+ archived by then.+later end date first$/) });
  }
  expect(s.w.states).toEqual({});
  const at = inMs(9 * DAY);
  expect(await s.h.runOnce("brief", { at }, home)).toEqual({ status: "scheduled", name: "brief", at });
});

test("a pending run is still cancelled once its sprout is archived (#1766)", async () => {
  const list = [sprout()];
  const s = setup(list);
  const at = inMs(HOUR);
  await s.h.runOnce("brief", { at }, home);
  list[0] = sprout({ enabled: false, until: "2020-01-01" });
  expect(await s.h.runOnce("brief", { cancel: at }, home)).toEqual({ status: "cancelled", name: "brief", at });
  expect(s.w.states.brief?.runOnce).toBeUndefined();
});

test("deleting a sprout clears its pending run (#1760)", async () => {
  const s = setup([sprout()]);
  await s.h.runOnce("brief", { at: inMs(HOUR) }, home);
  await s.h.remove("brief");
  expect(s.w.states.brief?.runOnce).toBeUndefined();
});

test("a standby host refuses to delete a sprout with a pending run, touching neither; others still delete (#1760)", async () => {
  let held = true;
  const list = [sprout(), sprout({ name: "other" })];
  const s = setup(list, { held: () => held });
  await s.h.runOnce("brief", { at: inMs(HOUR) }, home);
  held = false;
  const before = JSON.stringify(s.w.states);
  await expect(s.h.remove("brief")).rejects.toThrow(/one-time run pending/);
  await s.h.remove("other");
  expect(list.map((r) => r.name)).toEqual(["brief"]);
  expect(JSON.stringify(s.w.states)).toBe(before);
});

test("over the wire the origin is the host's own: Home (#1760)", async () => {
  const runOnce = vi.fn();
  await REMOTE_OPS.routinesRunOnce!.run({ handlers: { routines: { runOnce } } } as never, -1 as never, "brief", { at: "x" });
  expect(runOnce).toHaveBeenCalledWith("brief", { at: "x" }, { surface: "desktop" }, undefined, -1);
});

/** Boots the real host with "brief" pending since `ago` ms and ticks once. */
async function boot(origin: RunOnceOrigin, ago: number, check: (dir: string, db: string) => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "bean-once-"));
  mkdirSync(join(dir, "routines"));
  // A legacy sink that resolves to the owner's DM: the asking DM must not get the result twice.
  writeFileSync(join(dir, "routines", "brief.json"), JSON.stringify(sprout({ enabled: false, steps: [{ kind: "command", command: "echo hello" }], sinks: { chatops: [{ transport: "teams" }] } })));
  writeFileSync(join(dir, "routines", ".state.json"), JSON.stringify({ brief: { history: [], runOnce: { at: inMs(-ago), origin } } }));
  const quit: (() => void)[] = [];
  try {
    await createHost({
      dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), notification: { name: "notification", available: () => false, send: vi.fn() },
      isChatClient: () => false, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
    });
    await vi.waitFor(async () => { vi.advanceTimersByTime(30_000); await check(dir, join(dir, "bean.db")); }, { timeout: 8_000, interval: 100 });
  } finally {
    for (const fn of quit) fn();
    vi.useRealTimers();
  }
}
/** What the saved Home shows of its posts. */
const homePosts = (db: string): Record<string, unknown>[] =>
  (JSON.parse(getDesktopChat(db, HOME_THREAD_ID)?.itemsJson ?? "[]") as Record<string, unknown>[]).filter((it) => it.kind === "post");
const outbox = (dir: string): Record<string, unknown>[] => {
  try { return readdirSync(join(dir, "outbox")).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, "outbox", f), "utf8")) as Record<string, unknown>); } catch { return []; }
};

test("scheduled from the desktop: the result is one Home post, and no dispatch (#1760)", async () => {
  await boot(home, 0, async (dir, db) => {
    expect(homePosts(db)).toEqual([expect.objectContaining({ sprout: "brief", text: expect.stringMatching(/^brief .*\n\n[^]*hello/) })]);
    expect(conversationDispatches(db, "desktop")).toEqual([]);
    expect(outbox(dir)).toEqual([]);
  });
});

test("scheduled from Teams: one dispatch to the owner's DM, posted once, nothing in Home (#1760)", async () => {
  await boot({ surface: "teams", actor: "u" }, 0, async (dir, db) => {
    expect(conversationDispatches(db, "teams")).toEqual([expect.objectContaining({ routine: "brief", actor: "u", status: expect.any(String), deliveredAt: expect.any(String) })]);
    expect(outbox(dir)).toEqual([expect.objectContaining({ transport: "teams", sprout: "brief", body: expect.stringContaining("hello") })]);
    expect(outbox(dir)[0]).not.toHaveProperty("channel");
    expect(homePosts(db)).toEqual([]);
  });
});

test("too late: nothing runs and Home says why once (#1760)", async () => {
  await boot(home, 11 * 60_000, async (dir, db) => {
    expect(homePosts(db)).toEqual([expect.objectContaining({ postKind: "reminder", text: expect.stringMatching(/^I didn't run \*\*brief\*\* .*because I was closed or asleep at that time\./) })]);
    expect((JSON.parse(readFileSync(join(dir, "routines", ".state.json"), "utf8")) as Record<string, RoutineState>).brief).toEqual({ history: [] });
  });
});
