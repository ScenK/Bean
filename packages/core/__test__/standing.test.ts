import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { GroupHold, SignalEntry, SignalGuard } from "../src/coordination-types.js";
import type { Routine } from "../src/routine-store.js";
import { deriveConnections, evaluateGuards, signalImpact, signalValue, sproutStanding, type StandingState } from "../src/standing.js";

const now = new Date(2026, 6, 12, 10);
const iso = (h: number): string => new Date(2026, 6, 12, h).toISOString();
const sig = (over: Partial<SignalEntry> = {}): SignalEntry => ({ key: "quota", value: "low", setBy: "probe", updatedAt: iso(8), version: 1, ...over });
const hold: SignalGuard = { mode: "blockIf", key: "quota", is: "low" };
const needs: SignalGuard = { mode: "needs", key: "quota", is: "ok" };
const base: Routine = { name: "a", enabled: true, cron: "0 9 * * *", steps: [{ kind: "chat", id: "s", instruction: "x" }], sinks: {} };
const { cron: _cron, ...untimed } = base;

it("reaches no node: module, through any value import", () => {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8").matchAll(/^(?:import|export) (?!type)[^;]*?from "([^"]+)"/gm)) {
      expect(m[1], file).toMatch(/^\.\//);
      visit(m[1]!.slice(2).replace(/\.js$/, ".ts"));
    }
  };
  visit("standing.ts");
  expect(seen.size).toBeGreaterThan(3);
});

describe("evaluateGuards", () => {
  const why = (g: SignalGuard, s?: SignalEntry) => evaluateGuards([g], s ? [s] : [], now).blocked[0]?.why;
  it("a missing, cleared or expired signal passes blockIf and blocks needs", () => {
    expect([why(hold), why(hold, sig({ clearedAt: iso(9) })), why(hold, sig({ expiresAt: iso(10) }))]).toEqual([undefined, undefined, undefined]);
    expect([why(needs), why(needs, sig({ value: "ok", clearedAt: iso(9) })), why(needs, sig({ value: "ok", expiresAt: iso(10) }))]).toEqual(["never-set", "cleared", "expired"]);
    expect([why(hold, sig()), why(hold, sig({ value: "ok" })), why(needs, sig()), why(needs, sig({ value: "ok" }))]).toEqual(["set", undefined, "set", undefined]);
    expect(evaluateGuards(undefined, [], now)).toEqual({ blocked: [] });
  });
  it("a live pin wins; an expired one falls back to the report behind it", () => {
    const pin = { value: "ok", pinned: true as const, expiresAt: iso(9), shadow: { value: "low", by: "probe", at: iso(8) } };
    expect(signalValue(sig(pin), now)).toBe("ok");
    expect(signalValue(sig({ ...pin, pinExpiresAt: iso(9) }), now)).toBe("low");
    expect(signalValue(sig({ ...pin, pinExpiresAt: iso(9), shadow: { ...pin.shadow, expiresAt: iso(9) } }), now)).toBeUndefined();
    expect(signalValue(sig({ ...pin, pinExpiresAt: iso(9), shadow: { ...pin.shadow, cleared: true } }), now)).toBeUndefined();
  });
  it("clearsAt = when every guard passes by itself", () => {
    expect(evaluateGuards([hold], [sig({ expiresAt: iso(12) })], now).clearsAt).toBe(iso(12));
    expect(evaluateGuards([hold], [sig()], now)).not.toHaveProperty("clearsAt");
    expect(evaluateGuards([hold, { ...needs, key: "b" }], [sig({ expiresAt: iso(12) })], now)).not.toHaveProperty("clearsAt");
    // The pin ends at 11 but the report behind it holds until 13.
    const pinned = sig({ pinned: true, pinExpiresAt: iso(11), shadow: { value: "low", by: "p", at: iso(8), expiresAt: iso(13) } });
    expect(evaluateGuards([hold], [pinned], now).clearsAt).toBe(iso(13));
  });
});

describe("sproutStanding", () => {
  const paused: GroupHold = { group: "nightly", pausedAt: iso(7), version: 1 };
  const all: { r: Routine; state: StandingState; errors: string[]; holds: GroupHold[]; signals: SignalEntry[] } = {
    r: { ...base, group: "Nightly", requires: [hold] }, state: { pausedUntil: iso(20) }, errors: ["bad"], holds: [paused], signals: [sig()],
  };
  const stand = (over: Partial<typeof all> = {}, slot?: Parameters<typeof sproutStanding>[4]) => {
    const x = { ...all, ...over };
    return sproutStanding(x.r, x.state, x.signals, x.holds, slot, x.errors, now);
  };
  const watch: Routine = { ...untimed, watch: { kind: "command", command: "x" }, todoDriven: true, requires: [hold] };

  it("takes the first that applies, in order", () => {
    const off = { ...all.r, enabled: false };
    expect(stand({ r: { ...off, until: "2026-01-01" } }).kind).toBe("archived");
    expect(stand({ r: { ...off, until: "2026-07-10" } }).kind).toBe("ended");
    expect(stand({ r: { ...all.r, until: "2026-07-10" } }).kind).toBe("ended"); // on, not expired yet
    expect(stand({ r: off })).toEqual({ kind: "fix", text: "Needs fixing · bad", runningCount: 0 });
    const ok = { errors: [] };
    expect(stand({ ...ok, r: { ...watch, enabled: false }, state: { seeded: false } }).kind).toBe("review");
    expect(stand({ ...ok, r: off })).toMatchObject({ kind: "off", text: "On demand" });
    expect(stand({ ...ok, r: { ...untimed, triggered: true, enabled: false } })).toMatchObject({ kind: "off", text: "Paused" });
    expect(stand(ok)).toMatchObject({ kind: "group", since: iso(7) });
    const free = { ...ok, holds: [{ ...paused, pausedUntil: iso(9) }] };
    expect(stand(free)).toMatchObject({ kind: "paused", clearsAt: iso(20) });
    expect(stand({ ...free, state: {} })).toMatchObject({ kind: "blocked", text: "Blocked · quota = low", since: iso(8), blocked: [{ guard: hold, value: "low" }] });
    expect(stand({ ...free, r: watch, state: { pollError: "down", queue: { pending: 0 } } }).kind).toBe("blocked");
    const clear = { ...free, signals: [] };
    expect(stand({ ...clear, r: watch, state: { pollError: "down", queue: { pending: 0 } } }).kind).toBe("pollError");
    expect(stand({ ...clear, r: watch, state: { queue: { pending: 0 } } }).kind).toBe("empty");
    expect(stand({ ...clear, r: watch, state: { queue: { pending: 1 } } })).toMatchObject({ kind: "scheduled", text: "Checks every 15 min" });
    expect(stand({ ...clear, state: {} })).toMatchObject({ kind: "scheduled", text: "Next run Mon, Jul 13, 9:00 AM" });
    expect(stand({ ...clear, r: { ...untimed, triggered: true }, state: {} })).toEqual({ kind: "triggered", text: "After another sprout", runningCount: 0 });
  });
  it("runningCount is beside the kind", () => {
    expect(stand({ errors: [], holds: [], state: { runningCount: 2 } })).toMatchObject({ kind: "blocked", runningCount: 2 });
  });
  it("names a held slot; the consumed-slot cursor alone isn't one", () => {
    const slot = { routine: "a", cron: "0 9 * * *", tz: "UTC", slotAt: iso(9) };
    const x = { errors: [], holds: [], state: {} };
    expect(stand(x, { ...slot, blockedSince: iso(9) })).toMatchObject({ text: "9:00 AM run waiting · quota = low", heldSlotAt: iso(9), since: iso(9) });
    expect(stand(x, slot)).not.toHaveProperty("heldSlotAt");
  });
  it("says why a needed signal is missing", () => {
    const text = (signals: SignalEntry[]) => stand({ errors: [], holds: [], state: {}, signals, r: { ...base, requires: [needs] } }).text;
    expect(text([])).toBe("Blocked · needs quota = ok (never set)");
    expect(text([sig({ value: "ok", expiresAt: iso(9) })])).toBe("Blocked · needs quota = ok (expired)");
  });
});

describe("signalImpact", () => {
  const r = (name: string, requires: SignalGuard[], over: Partial<Routine> = {}): Routine => ({ ...base, name, requires, ...over });
  const all = [r("held", [hold]), r("needy", [needs]), r("both", [hold, { ...needs, key: "other" }]), r("off", [hold], { enabled: false }), r("ended", [hold], { until: "2026-07-01" })];
  it("lists only sprouts whose guards flip, and only ones that run by themselves", () => {
    expect(signalImpact("quota", "ok", all, [sig()], now)).toEqual({ releases: ["held", "needy"], blocks: [] });
    expect(signalImpact("quota", null, all, [sig()], now)).toEqual({ releases: ["held"], blocks: [] });
    expect(signalImpact("quota", "low", all, [sig({ value: "ok" })], now)).toEqual({ releases: [], blocks: ["held", "needy"] });
    expect(signalImpact("quota", "low", all, [sig()], now)).toEqual({ releases: [], blocks: [] });
  });
  it("skips a sprout with broken coordination", () => {
    expect(signalImpact("quota", null, [r("x", "bad" as never)], [sig()], now)).toEqual({ releases: [], blocks: [] });
  });
});

it("deriveConnections lists writers, readers and handoffs, without malformed entries", () => {
  const decl = { key: "quota", values: ["low"], ttlMinutes: null, on: "step" as const, stepId: "s" };
  const edge = { id: "e", target: "b", action: "start" as const };
  expect(deriveConnections([
    { ...base, writes: [decl, { key: "BAD" } as never], then: [edge] }, { ...base, name: "b", requires: [hold, { ...needs, key: "alone" }] },
  ])).toEqual({
    signals: [
      { key: "alone", writers: [], readers: [{ routine: "b", guard: { ...needs, key: "alone" } }] },
      { key: "quota", writers: [{ routine: "a", decl }], readers: [{ routine: "b", guard: hold }] },
    ],
    handoffs: [{ source: "a", edge }],
  });
});
