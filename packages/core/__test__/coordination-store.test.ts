import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyGroupHold, applyOwnerSignalMutation, claimSchedulerLease, commitRunOutcome, listGroupHolds, listSignalRejections, listSignals,
  type OwnerSignalMutation, type RunSignals, type SignalEntry,
} from "../src/index.js";
import { closeDb, openDb } from "../src/db.js";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const at = (min: number): Date => new Date(T0 + min * 60_000);
const DAY = 24 * 60;

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-signals-"));
  file = join(dir, "bean.db");
  claimSchedulerLease(file, "me", "test", T0, 365 * DAY * 60_000);
});
afterEach(() => { closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const commit = (o: Partial<RunSignals>, now: Date, routine = "r", runId = "run") =>
  commitRunOutcome(file, "me", { routine, runId, signals: [], rejected: [], handoffs: [], ...o }, now);
const set = (value: string, now: Date, ttlMinutes: number | null = 60, routine = "r", runId = "run") =>
  commit({ signals: [{ op: "set", key: "k", value, ttlMinutes }] }, now, routine, runId);
const clear = (now: Date) => commit({ signals: [{ op: "clear", key: "k", ttlMinutes: null }] }, now);
const get = (now: Date): SignalEntry | undefined => listSignals(file, { now }).find((s) => s.key === "k");
const own = (m: OwnerSignalMutation, now: Date) => applyOwnerSignalMutation(file, m, now);

describe("commitRunOutcome", () => {
  it("writes nothing without a live lease held by this process", () => {
    const o = { routine: "r", signals: [{ op: "set" as const, key: "k", value: "a", ttlMinutes: null }], rejected: [{ op: "clear" as const, key: "x", sourceKind: "command" }], handoffs: [] };
    expect(commitRunOutcome(file, "other", o, at(0))).toBe(false);
    expect(commitRunOutcome(file, "me", o, at(366 * DAY))).toBe(false);
    expect(listSignals(file, { now: at(0) })).toEqual([]);
    expect(listSignalRejections(file)).toEqual([]);
    expect(commitRunOutcome(file, "me", o, at(0))).toBe(true);
    expect(get(at(0))).toEqual({ key: "k", value: "a", setBy: "r", updatedAt: at(0).toISOString(), version: 1 });
  });

  it("the same value refreshes who, when and expiry but keeps the version; a new, expired or cleared one moves it", () => {
    set("a", at(0));
    const v = get(at(0))!.version;
    set("a", at(10), 60, "other", "run2");
    expect(get(at(10))).toEqual({ key: "k", value: "a", setBy: "other", runId: "run2", updatedAt: at(10).toISOString(), expiresAt: at(70).toISOString(), version: v });
    set("b", at(11));
    const v2 = get(at(11))!.version;
    expect(v2).toBeGreaterThan(v);
    set("b", at(200)); // expired meanwhile
    const v3 = get(at(200))!.version;
    expect(v3).toBeGreaterThan(v2);
    clear(at(201));
    const cleared = get(at(201))!;
    expect(cleared).toMatchObject({ clearedAt: at(201).toISOString() });
    expect(cleared.version).toBeGreaterThan(v3);
    clear(at(202));
    expect(get(at(202))).toEqual(cleared);
  });

  it("clearing an absent key does nothing", () => {
    clear(at(0));
    expect(get(at(0))).toBeUndefined();
  });

  it("prunes a week after expiry or clearing, and never reuses a version", () => {
    set("a", at(0));
    const v = get(at(0))!.version;
    commit({}, at(60 + 7 * DAY - 1));
    expect(openDb(file).prepare("SELECT count(*) AS n FROM coordination_signals").get()).toEqual({ n: 1 });
    commit({}, at(60 + 7 * DAY + 1));
    expect(openDb(file).prepare("SELECT count(*) AS n FROM coordination_signals").get()).toEqual({ n: 0 });
    set("a", at(9 * DAY));
    expect(get(at(9 * DAY))!.version).toBeGreaterThan(v);
    expect(own({ action: "clear", key: "k", version: v }, at(9 * DAY)).ok).toBe(false);
  });

  it("never prunes a pin in force", () => {
    own({ action: "pin", key: "k", version: 0, value: "a" }, at(0));
    commit({}, at(90 * DAY));
    expect(get(at(90 * DAY))).toMatchObject({ value: "a", pinned: true });
  });

  it("counts a repeated refused write once, and a dismissed one stays dismissed", () => {
    const rejected = [{ op: "set" as const, key: "x", value: "v", sourceKind: "command", stepId: "s" }];
    commit({ rejected }, at(0));
    commit({ rejected }, at(1));
    const [r, ...rest] = listSignalRejections(file);
    expect(rest).toEqual([]);
    expect(r).toMatchObject({ routine: "r", stepId: "s", op: "set", key: "x", value: "v", sourceKind: "command", count: 2, lastAt: at(1).toISOString() });
    own({ action: "dismissRejection", id: r!.id }, at(2));
    commit({ rejected }, at(3));
    expect(listSignalRejections(file)).toEqual([]);
    commit({ rejected: [{ ...rejected[0]!, value: "w" }] }, at(4));
    expect(listSignalRejections(file)).toHaveLength(1);
  });

  it("keeps only the newest 50 open rejections of a sprout", () => {
    for (let i = 0; i < 55; i++) commit({ rejected: [{ op: "set", key: "x", value: `v${i}`, sourceKind: "watch" }] }, at(i));
    const values = listSignalRejections(file).map((r) => r.value);
    expect(values).toHaveLength(50);
    expect(values[0]).toBe("v54");
  });
});

describe("owner edits", () => {
  it("a pin holds against reports, which move the shadow but not the version; unpin adopts the shadow", () => {
    set("ok", at(0));
    const pin = own({ action: "pin", key: "k", version: get(at(0))!.version, value: "ok" }, at(1));
    expect(pin.ok).toBe(true);
    const v = pin.signal!.version;
    set("low", at(2), 60, "r", "run2");
    set("lower", at(3), 60, "r", "run3");
    const s = get(at(3))!;
    expect(s).toMatchObject({ value: "ok", setBy: "owner", pinned: true, version: v, shadow: { value: "lower", by: "r", runId: "run3", at: at(3).toISOString() } });
    expect(own({ action: "unpin", key: "k", version: v, shadowAt: at(2).toISOString() }, at(4))).toEqual({ ok: false, current: s });
    const un = own({ action: "unpin", key: "k", version: v, shadowAt: at(3).toISOString() }, at(4));
    expect(un).toMatchObject({ ok: true, signal: { value: "lower", setBy: "r", runId: "run3", expiresAt: at(63).toISOString(), updatedAt: at(4).toISOString() } }); // in force since the unpin, not the report
    expect(un.signal!.pinned).toBeUndefined();
    expect(un.signal!.version).toBeGreaterThan(v);
  });

  it("unpin leaves the signal cleared when the shadow is missing, expired or a clear", () => {
    const shadows: ((v: number) => void)[] = [() => {}, () => { set("low", at(1), 5); }, () => { set("low", at(1)); clear(at(2)); }];
    for (const report of shadows) {
      const { signal } = own({ action: "pin", key: "k", version: get(at(0))?.version ?? 0, value: "ok" }, at(0));
      report(signal!.version);
      expect(own({ action: "unpin", key: "k", version: signal!.version }, at(20)).signal).toMatchObject({ clearedAt: at(20).toISOString() });
    }
  });

  it("an expired pin reads as the report behind it, or cleared, with no write", () => {
    const { signal } = own({ action: "pin", key: "k", version: 0, value: "ok", pinExpiresAt: at(10).toISOString() }, at(0));
    expect(get(at(11))).toMatchObject({ clearedAt: at(10).toISOString(), version: signal!.version });
    set("low", at(5));
    expect(get(at(9))).toMatchObject({ value: "ok", pinned: true });
    const after = get(at(11))!;
    expect(after).toMatchObject({ value: "low", setBy: "r", version: signal!.version });
    expect(after.pinned ?? after.shadow).toBeUndefined();
    set("low", at(12)); // what already reads as "low" stays the same version
    expect(get(at(12))).toMatchObject({ value: "low", version: signal!.version });
    set("ok", at(13));
    expect(get(at(13))!.version).toBeGreaterThan(signal!.version);
  });

  it("only the first of two edits from the same version wins; 0 needs an absent or cleared key", () => {
    const a = own({ action: "set", key: "k", version: 0, value: "a", note: "why" }, at(0));
    expect(a).toMatchObject({ ok: true, signal: { value: "a", setBy: "owner", note: "why" } });
    expect(own({ action: "set", key: "k", version: 0, value: "b" }, at(1))).toEqual({ ok: false, current: a.signal });
    const v = a.signal!.version;
    expect(own({ action: "clear", key: "k", version: v }, at(2)).signal).toMatchObject({ clearedAt: at(2).toISOString() });
    expect(own({ action: "set", key: "k", version: v, value: "c" }, at(3)).ok).toBe(false);
    expect(own({ action: "set", key: "k", version: 0, value: "c" }, at(3)).ok).toBe(true);
  });

  it("clear and set drop the pin and its shadow; editing a pin keeps the shadow", () => {
    const pinned = own({ action: "pin", key: "k", version: 0, value: "a" }, at(0)).signal!;
    set("low", at(1));
    const edited = own({ action: "pin", key: "k", version: pinned.version, value: "b" }, at(2)).signal!;
    expect(edited.shadow).toMatchObject({ value: "low" });
    const cleared = own({ action: "clear", key: "k", version: edited.version }, at(3)).signal!;
    expect(cleared.pinned ?? cleared.shadow).toBeUndefined();
  });

  it("a signal too old to be listed doesn't block creating it again", () => {
    set("a", at(0));
    const late = at(60 + 8 * DAY);
    expect(get(late)).toBeUndefined();
    expect(own({ action: "set", key: "k", version: 0, value: "b" }, late)).toMatchObject({ ok: true, signal: { value: "b" } });
  });

  it("refuses malformed input", () => {
    for (const m of [
      { action: "set", key: "Bad Key", version: 0, value: "a" }, { action: "set", key: "k", version: 0, value: "two words" },
      { action: "set", key: "k", version: 0, value: "a", note: "x".repeat(201) }, { action: "pin", key: "k", version: 0, value: "a", pinExpiresAt: "soon" },
      { action: "set", key: "k", version: 0, value: "a", expiresAt: at(-1).toISOString() },
    ] as OwnerSignalMutation[]) expect(() => own(m, at(0))).toThrow();
    expect(get(at(0))).toBeUndefined();
  });
});

describe("applyGroupHold (#1671)", () => {
  const pause = (group: string, version: number, min: number, until: string | null = null) => applyGroupHold(file, { action: "pause", group, version, until }, at(min));
  const resume = (group: string, version: number, min: number) => applyGroupHold(file, { action: "resume", group, version }, at(min));

  it("keeps one row per group whatever its case or Unicode form, and a resume leaves a tombstone", () => {
    const p = pause(" Caf\u00e9 ", 0, 0);
    expect(p).toMatchObject({ ok: true, hold: { group: "Caf\u00e9", pausedAt: at(0).toISOString() } });
    expect(resume("CAFE\u0301", p.ok ? p.hold!.version : -1, 5)).toMatchObject({ ok: true });
    expect(listGroupHolds(file, at(6))).toEqual([{ group: "Caf\u00e9", resumedAt: at(5).toISOString(), version: expect.any(Number) }]);
  });

  it("a repeat is harmless; a different change against an old version is a conflict", () => {
    const until = at(60).toISOString();
    const first = pause("ops", 0, 0, until);
    expect(pause("ops", 0, 1, until)).toEqual(first);
    const v = first.ok ? first.hold!.version : -1;
    expect(pause("ops", 0, 1)).toEqual({ ok: false, current: first.ok ? first.hold : undefined });
    expect(resume("ops", 0, 1).ok).toBe(false);
    const resumed = resume("ops", v, 2);
    expect(resume("ops", v, 3)).toEqual(resumed); // still resumed at minute 2
    const again = pause("ops", 0, 4);
    expect(again.ok && again.hold!.version).toBeGreaterThan(v);
    expect(resume("ops", v, 5).ok).toBe(false); // an old window's Resume never ends the new pause
  });

  it("a timed pause that ran out reads as resumed at its end, and can be paused again", () => {
    pause("ops", 0, 0, at(10).toISOString());
    expect(listGroupHolds(file, at(9))[0]?.pausedAt).toBeDefined();
    expect(listGroupHolds(file, at(11))).toEqual([{ group: "ops", resumedAt: at(10).toISOString(), version: expect.any(Number) }]);
    expect(pause("ops", 0, 12).ok).toBe(true);
  });

  it("resuming a group that was never paused writes nothing; malformed input throws", () => {
    expect(resume("ops", 0, 0)).toEqual({ ok: true });
    expect(listGroupHolds(file, at(0))).toEqual([]);
    expect(() => pause("  ", 0, 0)).toThrow(/group must be/);
    expect(() => pause("ops", 0, 0, at(-1).toISOString())).toThrow(/future/);
    expect(() => pause("ops", 0, 0, "soon")).toThrow(/future/);
  });
});
