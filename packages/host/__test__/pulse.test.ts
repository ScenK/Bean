import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyPulsePlan, claimDueScheduleNudge, dbFile, getMindItem, listPendingHomePosts, lookupBeanMessage, loadPulseSchedule, loadPulseState,
  reconcilePulseSchedule, updatePulseState, type DeliverMessage, type OutboxMessage, type Proactivity, type PulseResult,
} from "@bean/core";
import {
  deliverPulsePost, runDueScheduleNudges, runPulseIfDue, startPulse, type PulseLoopDeps, type PulseMemo, type WakeReason,
} from "../src/pulse.js";
import { applyGroupHold, applyOwnerSignalMutation } from "@bean/core";
import { buildSeedHandlers } from "../src/handlers.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bean-pulse-"));
  file = dbFile(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const NOON = new Date(2026, 10, 27, 12);

function setup(result: PulseResult = { level: "medium", post: "How did the dentist go?" }, over: Partial<PulseLoopDeps> = {}) {
  const sent: Omit<OutboxMessage, "id" | "createdAt">[] = [];
  const notes: DeliverMessage[] = [];
  const h = { dial: "medium" as Proactivity, lease: true, now: NOON, passes: 0, bumps: 0, during: (): void => {}, reach: { discord: 1, teams: 0 } };
  const deps: PulseLoopDeps = {
    dbFile: file, name: () => "Pip", onHomePost: () => { h.bumps++; },
    reach: async () => h.reach,
    enqueue: async (m) => { sent.push(m); return "id"; },
    notification: { name: "desktop", available: () => true, send: (m) => { notes.push(m); } },
    canRun: () => h.lease, proactivity: async () => h.dial, now: () => h.now,
    pulse: async () => {
      h.passes++;
      updatePulseState(file, (s) => ({ ...s, lastPulseAt: h.now.toISOString() }));
      h.during();
      return result;
    },
    ...over,
  };
  return { h, sent, notes, deps, check: (opts?: { force?: boolean; reason?: WakeReason }) => runPulseIfDue(deps, memo, new AbortController().signal, opts) };
}
let memo: PulseMemo = { lastTry: 0 };
beforeEach(() => { memo = { lastTry: 0 }; });

describe("deliverPulsePost (#1157)", () => {
  test("a pulse Home post plus a prefix-free DM copy to each reachable owner DM (none to an unreachable one), keyed like the drain", async () => {
    const { deps, sent, h } = setup();
    const { id, dms } = await deliverPulsePost(deps, "How did the dentist go?");
    expect(dms).toBe(1);
    expect(listPendingHomePosts(file)).toEqual([expect.objectContaining({ id, sprout: "Pip", body: "How did the dentist go?", kind: "pulse" })]);
    expect(h.bumps).toBe(1);
    expect(sent).toEqual([{ transport: "discord", body: "How did the dentist go?", context: true, mainTurnKey: `post:${id}`, kind: "pulse" }]);
  });
});

describe("runPulseIfDue (#1157)", () => {
  test("a single-Seed post carries its Seed on the DM copy so ✅ there crosses it off (#1284)", async () => {
    const { sent, check } = setup({ level: "medium", post: "Dentist?", seed: { seedId: "s1", seedVersion: 2 } });
    await check();
    expect(sent).toEqual([expect.objectContaining({ kind: "pulse", seed: { seedId: "s1", seedVersion: 2 } })]);
    // …and Home's copy is bound with it under the same post:<id> key (#1286).
    const [post] = listPendingHomePosts(file);
    expect(lookupBeanMessage(file, "desktop", `post:${post!.id}`)).toEqual({ kind: "pulse", ref: "s1", version: 2 });
  });

  test("a post about no single Seed is bound with none (#1286)", async () => {
    const { check } = setup();
    await check();
    const [post] = listPendingHomePosts(file);
    expect(lookupBeanMessage(file, "desktop", `post:${post!.id}`)).toEqual({ kind: "pulse" });
  });

  test("posts the check-in once per cadence and counts it as a nudge", async () => {
    const { h, sent, check } = setup();
    await check();
    expect(h.passes).toBe(1);
    expect(listPendingHomePosts(file)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(loadPulseState(file)).toMatchObject({ introduced: true, lastPostAt: NOON.toISOString() });
    h.now = new Date(NOON.getTime() + 15 * 60_000); // medium = every 30m
    expect(await check()).toBe("not-due");
    h.now = new Date(NOON.getTime() + 31 * 60_000);
    await check();
    expect(h.passes).toBe(2);
  });

  test("a forced event wake bypasses the cadence, enforces minWakeSpacingMs, and respects quiet hours", async () => {
    const { h, check } = setup();
    await check();
    expect(h.passes).toBe(1);
    h.now = new Date(NOON.getTime() + 60_000); // within 3m min wake spacing
    expect(await check({ force: true })).toBe("not-due");
    h.now = new Date(NOON.getTime() + 4 * 60_000); // past 3m spacing, still inside 30m cadence
    expect(await check()).toBe("not-due");
    await check({ force: true });
    expect(h.passes).toBe(2);
    h.now = new Date(2026, 10, 27, 23);
    const posts = listPendingHomePosts(file).length;
    expect(await check({ force: true, reason: "catchup" })).toBe("quiet-hours");
    expect(h.passes).toBe(2);
    // A feedBrain run is still read overnight (schedule changes), but nothing is posted.
    await check({ force: true, reason: "feed-brain" });
    expect(h.passes).toBe(3);
    expect(listPendingHomePosts(file)).toHaveLength(posts);
  });

  test("lowering the dial mid-pass enforces the new stricter cooldown before delivery", async () => {
    const { h, sent, check } = setup({ level: "high", post: "Quick update" });
    h.dial = "high";
    await check(); // posts at NOON
    expect(sent).toHaveLength(1);
    h.now = new Date(NOON.getTime() + 20 * 60_000); // past High 15m, inside Low 120m
    h.during = () => { h.dial = "low"; };
    await check();
    expect(sent).toHaveLength(1); // blocked by Low's 2h cooldown
  });

  test("startPulse().wake() debounces event wakes and runs a forced pass right away", async () => {
    const { h, deps } = setup();
    const handle = startPulse({ ...deps, wakeDebounceMs: 10, minWakeSpacingMs: 0 });
    try {
      await new Promise((r) => setTimeout(r, 30));
      expect(h.passes).toBe(1);
      h.now = new Date(NOON.getTime() + 60_000);
      handle.wake();
      handle.wake(); // debounced into one pass
      await new Promise((r) => setTimeout(r, 40));
      expect(h.passes).toBe(2);
    } finally {
      handle.stop();
    }
  });

  test("a failing pass waits out the cadence too, and blocks immediate forced retries", async () => {
    const { h, check } = setup(undefined, { pulse: async () => { h.passes++; throw new Error("no key"); } });
    await expect(check()).rejects.toThrow("no key");
    expect(await check()).toBe("not-due");
    expect(await check({ force: true })).toBe("not-due");
    expect(h.passes).toBe(1);
  });

  test("nothing runs without the lease, with the dial off, or in quiet hours", async () => {
    const { h, check } = setup();
    h.lease = false;
    expect(await check()).toBe("standby");
    h.lease = true;
    h.dial = "off";
    expect(await check()).toBe("off");
    h.dial = "medium";
    h.now = new Date(2026, 10, 27, 23);
    expect(await check()).toBe("quiet-hours");
    expect(h.passes).toBe(0);
  });

  test("re-checked after the model call: a lost lease, Off, or 22:00 posts nothing", async () => {
    for (const flip of [(h: { lease: boolean }) => { h.lease = false; }, (h: { dial: Proactivity }) => { h.dial = "off"; },
      (h: { now: Date }) => { h.now = new Date(2026, 10, 27, 22, 1); }] as ((h: object) => void)[]) {
      const { h, sent, check } = setup();
      h.during = () => flip(h);
      memo = { lastTry: 0 };
      await check();
      expect(sent).toEqual([]);
      expect(loadPulseState(file).lastPostAt).toBeUndefined();
      expect(listPendingHomePosts(file).filter((p) => p.kind === "pulse")).toHaveLength(0);
    }
  });
});

describe("schedule heads-ups (#1208)", () => {
  const block = (start: Date, participation: "accepted" | "tentative" = "accepted") => reconcilePulseSchedule(file, [{
    id: "cal:dr", sprout: "cal", startedAt: start.toISOString(), start: start.toISOString(),
    end: new Date(start.getTime() + 60 * 60_000).toISOString(), title: "Design review", participation,
  }], new Date(start.getTime() - 2 * 60 * 60_000));
  const noonPlus = (m: number): Date => new Date(NOON.getTime() + m * 60_000);

  test("due at T−10: a TTL'd Home post + DM + local notification, inside the cooldown, without touching lastPostAt", async () => {
    const { h, sent, notes, deps } = setup();
    updatePulseState(file, (s) => ({ ...s, lastPostAt: noonPlus(-5).toISOString() }));
    block(noonPlus(10));
    h.now = noonPlus(-1);
    expect(await runDueScheduleNudges(deps)).toBe(0);
    h.now = NOON;
    expect(await runDueScheduleNudges(deps)).toBe(1);
    const [post] = listPendingHomePosts(file);
    expect(post).toMatchObject({ kind: "pulse", body: expect.stringContaining("In 10 min: Design review") });
    expect(Date.parse(post!.expiresAt!) - Date.parse(post!.createdAt)).toBe(70 * 60_000); // until the block ends
    expect(sent).toHaveLength(1);
    expect(notes).toEqual([{ title: "In 10 min: Design review", body: expect.stringContaining("Design review"), meta: { open: "home" } }]);
    expect(loadPulseState(file).lastPostAt).toBe(noonPlus(-5).toISOString());
    expect(await runDueScheduleNudges(deps)).toBe(0); // once
  });

  test("fires overnight for accepted events; never with the dial off or without the lease", async () => {
    const night = new Date(2026, 10, 27, 23);
    for (const flip of ["off", "lease"] as const) {
      const { h, deps } = setup();
      block(new Date(night.getTime() + 10 * 60_000));
      h.now = night;
      if (flip === "off") h.dial = "off"; else h.lease = false;
      expect(await runDueScheduleNudges(deps)).toBe(0);
      await rm(dir, { recursive: true, force: true });
      dir = await mkdtemp(join(tmpdir(), "bean-pulse-"));
      file = dbFile(dir);
    }
    const { h, deps } = setup();
    block(new Date(night.getTime() + 10 * 60_000));
    h.now = night;
    h.dial = "low";
    expect(await runDueScheduleNudges(deps)).toBe(1);
  });

  test("headless: the notification is an owner DM — skipped when a DM copy went out, the fallback when none did", async () => {
    const { h, notes, deps } = setup(undefined, { notificationIsDm: true });
    block(noonPlus(10));
    await runDueScheduleNudges(deps);
    expect(notes).toEqual([]);
    reconcilePulseSchedule(file, [{ id: "cal:b", sprout: "cal", startedAt: NOON.toISOString(), start: noonPlus(200).toISOString(), end: noonPlus(230).toISOString(), title: "Later", participation: "accepted" }], NOON);
    h.reach = { discord: 0, teams: 0 };
    h.now = noonPlus(190);
    await runDueScheduleNudges(deps);
    expect(notes).toHaveLength(1);
  });

  test("a heads-up is not held up by an in-flight pass", async () => {
    let release = (): void => {};
    const { h, sent, deps } = setup(undefined, {
      pulse: () => new Promise((r) => { release = () => r({ level: "medium" }); }),
    });
    block(noonPlus(10));
    const handle = startPulse(deps);
    try {
      await new Promise((r) => setTimeout(r, 20));
      expect(sent).toHaveLength(1); // the pass is still running
      expect(h.passes).toBe(0);
    } finally {
      release();
      handle.stop();
    }
  });

  test("today's schedule overview bypasses the cooldown once a day and doesn't start a new one", async () => {
    const { h, sent, check } = setup({ level: "medium", post: "Today: design review at 2.", includesMorningSchedule: true, outcome: { added: [], updated: [], resolved: [], conflicts: [] } });
    updatePulseState(file, (s) => ({ ...s, lastPostAt: noonPlus(-5).toISOString() }));
    await check({ force: true, reason: "feed-brain" });
    expect(sent).toHaveLength(1);
    expect(loadPulseSchedule(file).briefedDay).toBe("2026-11-27");
    expect(loadPulseState(file)).toMatchObject({ lastPostAt: noonPlus(-5).toISOString(), introduced: true });
    h.now = noonPlus(4);
    memo = { lastTry: 0 };
    await check({ force: true, reason: "feed-brain" });
    expect(sent).toHaveLength(1); // already briefed today
  });

  test("a check-in during T−15..T−0 covers the block's chat nudge but still raises one notification", async () => {
    const { sent, notes, check } = setup();
    block(noonPlus(12));
    await check();
    expect(sent).toHaveLength(1); // the check-in itself
    expect(notes).toEqual([expect.objectContaining({ title: "In 12 min: Design review", meta: { open: "home" } })]);
    expect(claimDueScheduleNudge(file, noonPlus(2))).toBeUndefined();
  });
});

describe("seed handlers (#1157)", () => {
  const seed = (): string => {
    const out = applyPulsePlan(file, { upserts: [{ topicKey: "dentist", text: "Dentist follow-up" }], resolve: [] }, NOON);
    return out.added[0]!;
  };

  test("resolve is version-checked and Undo brings it back", () => {
    const h = buildSeedHandlers({ dbFile: file, now: () => NOON });
    const id = seed();
    expect(() => h.resolve(id, "done", 99)).toThrow("changed");
    const done = h.resolve(id, "done", 1);
    expect(done).toMatchObject({ status: "done", version: 2 });
    expect(h.resolve(id, "done", 2)).toBeUndefined(); // already closed
    expect(() => h.undo(id, 1)).toThrow("changed");
    expect(h.undo(id, 2)).toMatchObject({ status: "active", version: 3 });
    expect(h.list().map((s) => s.id)).toEqual([id]);
  });

  test("edit (#1372) rewords at the seen version; a changed or closed seed is refused; malformed throws", () => {
    const h = buildSeedHandlers({ dbFile: file, now: () => NOON });
    const id = seed();
    expect(() => h.edit(id, "Dentist on Tue", 99)).toThrow("changed");
    for (const bad of [[id, "", 1], [id, "  ", 1], [id, 5, 1], [id, "x", "1"], ["", "x", 1], [7, "x", 1]] as const) {
      expect(() => h.edit(bad[0], bad[1], bad[2])).toThrow("malformed");
    }
    expect(h.edit(id, "Dentist on Tue", 1)).toMatchObject({ text: "Dentist on Tue", topicKey: "dentist", version: 2 });
    expect(h.edit("nope", "x", 1)).toBeUndefined();
    h.resolve(id, "done", 2);
    expect(h.edit(id, "again", 3)).toBeUndefined();
    expect(getMindItem(file, id)).toMatchObject({ status: "done", text: "Dentist on Tue" });
  });

  test("snooze (#1655): the start of tomorrow or of the next Monday, wake clears it; stale, closed or malformed is refused", () => {
    let at = NOON; // a Friday
    const h = buildSeedHandlers({ dbFile: file, now: () => at });
    const id = seed();
    let v = 1;
    const until = (action: string): string | undefined => { const it = h.snooze(id, action, v)!; v = it.version; return it.suppressedUntil; };
    expect(until("tomorrow")).toBe(new Date(2026, 10, 28).toISOString());
    expect(until("next-week")).toBe(new Date(2026, 10, 30).toISOString());
    at = new Date(2026, 10, 29, 23, 59); // Sunday
    expect(until("tomorrow")).toBe(new Date(2026, 10, 30).toISOString());
    expect(until("next-week")).toBe(new Date(2026, 10, 30).toISOString());
    at = new Date(2026, 10, 30, 0, 0); // Monday
    expect(until("next-week")).toBe(new Date(2026, 11, 7).toISOString());
    expect(until("wake")).toBeUndefined();
    expect(getMindItem(file, id)).toMatchObject({ status: "active", version: v });

    expect(() => h.snooze(id, "tomorrow", v - 1)).toThrow("changed");
    for (const bad of [[id, "2026-12-28", v], [id, undefined, v], [id, "wake", String(v)], ["", "wake", v]]) {
      expect(() => h.snooze(bad[0], bad[1], bad[2])).toThrow("malformed");
    }
    h.resolve(id, "done", v);
    expect(h.snooze(id, "tomorrow", v + 1)).toBeUndefined();
    expect(getMindItem(file, id)?.suppressedUntil).toBeUndefined();
  });

  test("a dismiss keeps its reason; malformed requests throw", () => {
    const h = buildSeedHandlers({ dbFile: file, now: () => NOON });
    const id = seed();
    expect(() => h.resolve(id, "done", 1, "wrong")).toThrow("malformed");
    expect(() => h.resolve(id, "deleted", 1)).toThrow("malformed");
    expect(() => h.resolve(id, "dismissed", "1")).toThrow("malformed");
    expect(() => h.resolve(id, "dismissed", 1, "meh")).toThrow("malformed");
    expect(h.resolve(id, "dismissed", 1, "wrong")).toMatchObject({ status: "dismissed", dismissReason: "wrong" });
    expect(getMindItem(file, id)?.status).toBe("dismissed");
  });
});

test("a signal or group change never wakes a pass (#1673)", async () => {
  const { h, deps } = setup();
  const handle = startPulse({ ...deps, wakeDebounceMs: 5, minWakeSpacingMs: 0 });
  try {
    await vi.waitFor(() => expect(h.passes).toBe(1));
    h.now = new Date(NOON.getTime() + 60_000);
    applyOwnerSignalMutation(file, { action: "set", key: "deploy", version: 0, value: "busy" }, h.now);
    applyGroupHold(file, { action: "pause", group: "Work", version: 0, until: null }, h.now);
    await new Promise((r) => setTimeout(r, 40));
    expect(h.passes).toBe(1);
  } finally {
    handle.stop();
  }
});
