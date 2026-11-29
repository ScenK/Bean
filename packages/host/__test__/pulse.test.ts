import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyPulsePlan, dbFile, getMindItem, listPendingHomePosts, loadPulseState, updatePulseState,
  type OutboxMessage, type Proactivity, type PulseResult,
} from "@bean/core";
import { deliverPulsePost, runPulseIfDue, startPulse, type PulseLoopDeps, type PulseMemo } from "../src/pulse.js";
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
  const h = { dial: "medium" as Proactivity, lease: true, now: NOON, passes: 0, bumps: 0, during: (): void => {} };
  const deps: PulseLoopDeps = {
    dbFile: file, name: () => "Pip", onHomePost: () => { h.bumps++; },
    homeDms: () => ({ discord: true, teams: true }), reach: async () => ({ discord: 1, teams: 0 }),
    enqueue: async (m) => { sent.push(m); return "id"; },
    canRun: () => h.lease, proactivity: async () => h.dial, now: () => h.now,
    pulse: async () => {
      h.passes++;
      updatePulseState(file, (s) => ({ ...s, lastPulseAt: h.now.toISOString() }));
      h.during();
      return result;
    },
    ...over,
  };
  return { h, sent, deps, check: (opts?: { force?: boolean }) => runPulseIfDue(deps, memo, new AbortController().signal, opts) };
}
let memo: PulseMemo = { lastTry: 0 };
beforeEach(() => { memo = { lastTry: 0 }; });

describe("deliverPulsePost (#1157)", () => {
  test("a pulse Home post plus a prefix-free DM copy to each reachable owner DM, keyed like the drain", async () => {
    const { deps, sent, h } = setup();
    const id = await deliverPulsePost(deps, "How did the dentist go?");
    expect(listPendingHomePosts(file)).toEqual([expect.objectContaining({ id, sprout: "Pip", body: "How did the dentist go?", kind: "pulse" })]);
    expect(h.bumps).toBe(1);
    expect(sent).toEqual([{ transport: "discord", body: "How did the dentist go?", context: true, mainTurnKey: `post:${id}`, kind: "pulse" }]);
  });
});

describe("runPulseIfDue (#1157)", () => {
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
    expect(await check({ force: true })).toBe("quiet-hours");
    expect(h.passes).toBe(2);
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
