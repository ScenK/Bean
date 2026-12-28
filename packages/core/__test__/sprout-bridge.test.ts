import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  answerRoutineTrigger, answerTodoRun, parentSproutExtend, parentSproutOnce, parentSproutPause, parentSproutReplace, parentSproutTrigger, parseRoutineTrigger, parseRoutineTriggerResult, sproutRunFacts,
  type ParentPort, type RoutineTrigger,
} from "../src/chatops/sprout-bridge.js";
import { closeDb, openDb } from "../src/db.js";
import { planSproutRun } from "../src/sprout-trigger.js";
import { queueTodoDispatch } from "../src/todo-store.js";
import type { Routine } from "../src/routine-store.js";
import type { TriggerResult } from "../src/routine-scheduler.js";

const steps = [{ kind: "chat" as const, instruction: "x" }];
const schedule: Routine = { name: "digest", enabled: true, cron: "30 6 * * *", steps, sinks: {} };
const watch: Routine = { name: "feed", enabled: true, watch: { kind: "command", command: "x", everyMinutes: 5 }, todoDriven: true, steps, sinks: {} };

describe("wire parsers", () => {
  it("rebuild a trigger from known fields and drop malformed ones", () => {
    expect(parseRoutineTrigger({ type: "routine-trigger", requestId: "q", name: "digest", action: "run", origin: { channel: "c", x: 1 }, text: "hi" }))
      .toEqual({ type: "routine-trigger", requestId: "q", name: "digest", action: "run", origin: { channel: "c" } });
    expect(parseRoutineTrigger({ type: "routine-trigger", requestId: "q", name: "digest", action: "run", origin: { actor: "u1" } }))
      .toEqual({ type: "routine-trigger", requestId: "q", name: "digest", action: "run", origin: { actor: "u1" } });
    expect(parseRoutineTrigger({ type: "routine-trigger", requestId: "q", name: "digest", action: "check", origin: {} }))
      .toEqual({ type: "routine-trigger", requestId: "q", name: "digest", action: "check", origin: {} });
    for (const bad of [
      null, "junk", { type: "routine-trigger", requestId: "q", name: "digest", action: "stop", origin: {} },
      { type: "routine-trigger", requestId: "", name: "digest", action: "run", origin: {} },
      { type: "routine-trigger", requestId: "q", name: "x".repeat(201), action: "run", origin: {} },
      { type: "routine-trigger", requestId: "q", name: "digest", action: "run", origin: { channel: 5 } },
      { type: "routine-trigger", requestId: "q", name: "digest", action: "run", origin: { actor: "" } },
      { type: "routine-trigger", requestId: "q", name: "digest", action: "run" },
    ]) expect(parseRoutineTrigger(bad)).toBeUndefined();
  });

  it("accept only known result shapes and refusal codes", () => {
    expect(parseRoutineTriggerResult({ type: "routine-trigger-result", requestId: "q", status: "started", done: 1 }))
      .toEqual({ type: "routine-trigger-result", requestId: "q", status: "started" });
    expect(parseRoutineTriggerResult({ type: "routine-trigger-result", requestId: "q", status: "refused", reason: "busy" }))
      .toEqual({ type: "routine-trigger-result", requestId: "q", status: "refused", reason: "busy" });
    expect(parseRoutineTriggerResult({ type: "routine-trigger-result", requestId: "q", status: "checked", newItems: 2, error: "timeout" }))
      .toEqual({ type: "routine-trigger-result", requestId: "q", status: "checked", newItems: 2, error: "timeout" });
    for (const bad of [
      { type: "routine-trigger-result", requestId: "q", status: "refused", reason: "free text" },
      { type: "routine-trigger-result", requestId: "q", status: "checked", newItems: -1 },
      { type: "routine-trigger-result", requestId: "q", status: "checked", newItems: 1.5 },
      { type: "routine-trigger-result", requestId: "q", status: "checked", newItems: 1, error: "e".repeat(501) },
      { type: "routine-trigger-result", requestId: "q", status: "done" },
      { type: "routine-trigger-result", status: "started" },
    ]) expect(parseRoutineTriggerResult(bad)).toBeUndefined();
  });
});

describe("answerRoutineTrigger (app side)", () => {
  const req = (name: string, action: "run" | "check" = "run"): RoutineTrigger =>
    ({ type: "routine-trigger", requestId: "q", name, action, origin: { channel: "c1" } });
  const deps = (routines: Routine[], facts = { pending: 0, seeded: true }, result: TriggerResult = { status: "started", done: new Promise(() => {}) }) => {
    const trigger = vi.fn(async () => result);
    return { trigger, d: { load: async () => routines, facts: async () => facts, trigger, held: () => true } };
  };

  it("re-resolves the name: a renamed or deleted sprout is refused without triggering", async () => {
    const { trigger, d } = deps([{ ...schedule, name: "digest-v2" }]);
    expect(await answerRoutineTrigger(req("digest"), d)).toEqual({ status: "refused", reason: "missing" });
    expect(trigger).not.toHaveBeenCalled();
  });

  it("starts the frozen action with the request's origin", async () => {
    const { trigger, d } = deps([schedule]);
    expect(await answerRoutineTrigger(req("digest"), d)).toEqual({ status: "started" });
    expect(trigger).toHaveBeenCalledWith("digest", "run", { channel: "c1" });
  });

  it("a standby host (no scheduler lease) refuses a run, still answers a check", async () => {
    const run = deps([schedule]);
    expect(await answerRoutineTrigger(req("digest"), { ...run.d, held: () => false })).toEqual({ status: "refused", reason: "standby" });
    expect(run.trigger).not.toHaveBeenCalled();
    const check = deps([watch], undefined, { status: "checked", result: { newItems: 0 } });
    expect(await answerRoutineTrigger(req("feed", "check"), { ...check.d, held: () => false })).toEqual({ status: "checked", newItems: 0 });
  });

  it("refuses a sprout whose plan changed since the card", async () => {
    // Card said run (queue had items); the queue drained, so it would now be a check.
    const changed = deps([watch], { pending: 0, seeded: true });
    expect(await answerRoutineTrigger(req("feed", "run"), changed.d)).toEqual({ status: "refused", reason: "changed" });
    const off = deps([{ ...watch, enabled: false }]);
    expect(await answerRoutineTrigger(req("feed", "check"), off.d)).toEqual({ status: "refused", reason: "off" });
    const empty = deps([{ ...schedule, todoDriven: true }]);
    expect(await answerRoutineTrigger(req("digest"), empty.d)).toEqual({ status: "refused", reason: "empty" });
    for (const x of [changed, off, empty]) expect(x.trigger).not.toHaveBeenCalled();
  });

  it("maps a check result and a scheduler refusal", async () => {
    const checked = deps([watch], undefined, { status: "checked", result: { newItems: 3 } });
    expect(await answerRoutineTrigger(req("feed", "check"), checked.d)).toEqual({ status: "checked", newItems: 3 });
    const busy = deps([schedule], undefined, { status: "refused", reason: "already running" });
    expect(await answerRoutineTrigger(req("digest"), busy.d)).toEqual({ status: "refused", reason: "busy" });
  });
});

describe("parentSproutTrigger (bot side)", () => {
  function fakePort(connected = true) {
    const sent: RoutineTrigger[] = [];
    let onMessage: (raw: unknown) => void = () => {};
    let onDisconnect: () => void = () => {};
    const port: ParentPort = {
      connected: () => connected,
      send: (m) => { sent.push(m); },
      onMessage: (cb) => { onMessage = cb; },
      onDisconnect: (cb) => { onDisconnect = cb; },
    };
    let n = 0;
    const trigger = parentSproutTrigger(port, 1_000, () => `r${++n}`);
    return { sent, trigger, reply: (m: unknown) => onMessage(m), disconnect: () => onDisconnect() };
  }

  it("settles only its own pending request; strangers and malformed replies are ignored", async () => {
    const p = fakePort();
    const done = p.trigger("digest", "run", { channel: "c1" });
    expect(p.sent).toEqual([{ type: "routine-trigger", requestId: "r1", name: "digest", action: "run", origin: { channel: "c1" } }]);
    p.reply({ type: "routine-trigger-result", requestId: "nobody", status: "started" });
    p.reply({ type: "routine-trigger-result", requestId: "r1", status: "refused", reason: "made-up" });
    p.reply({ type: "routine-trigger-result", requestId: "r1", status: "refused", reason: "missing" });
    p.reply({ type: "routine-trigger-result", requestId: "r1", status: "started" }); // late duplicate: no-op
    await expect(done).resolves.toEqual({ status: "refused", reason: `there's no sprout named "digest" anymore — it was renamed or deleted` });
  });

  it("maps started and checked answers", async () => {
    const p = fakePort();
    const run = p.trigger("digest", "run", {});
    const check = p.trigger("feed", "check", {});
    p.reply({ type: "routine-trigger-result", requestId: "r2", status: "checked", newItems: 2 });
    p.reply({ type: "routine-trigger-result", requestId: "r1", status: "started" });
    await expect(run).resolves.toEqual({ status: "started" });
    await expect(check).resolves.toEqual({ status: "checked", result: { newItems: 2 } });
  });

  it("app gone, never connected, or a failed send → unreachable; no resend", async () => {
    const p = fakePort();
    const done = p.trigger("digest", "run", {});
    p.disconnect();
    await expect(done).resolves.toEqual({ status: "refused", reason: "Bean's desktop app isn't reachable" });
    expect(p.sent).toHaveLength(1);
    await expect(fakePort(false).trigger("digest", "run", {})).resolves.toEqual({ status: "refused", reason: "Bean's desktop app isn't reachable" });
    const failing = parentSproutTrigger({
      connected: () => true, send: (_m, cb) => cb(new Error("closed")), onMessage: () => {}, onDisconnect: () => {},
    });
    await expect(failing("digest", "run", {})).resolves.toMatchObject({ status: "refused", reason: "Bean's desktop app isn't reachable" });
  });

  it("times out when the app never answers", async () => {
    vi.useFakeTimers();
    try {
      const p = fakePort();
      const done = p.trigger("digest", "run", {});
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(done).resolves.toEqual({ status: "refused", reason: "Bean's desktop app didn't answer" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("extend (#1236)", () => {
  const base = { type: "routine-trigger", requestId: "q", name: "parcel", origin: { actor: "u1" } };

  it("the wire carries only a validated day; the answer only fixed codes and dates", () => {
    expect(parseRoutineTrigger({ ...base, action: "extend", until: "2026-12-12", text: "x" })).toEqual({ ...base, action: "extend", until: "2026-12-12" });
    for (const bad of [
      { ...base, action: "extend" }, { ...base, action: "extend", until: "next friday" }, { ...base, action: "extend", until: "2026-02-30" },
      { ...base, action: "extend", until: "2026-12-12T00:00:00Z" }, { ...base, action: "run", until: "2026-12-12" },
    ]) expect(parseRoutineTrigger(bad)).toBeUndefined();
    const r = { type: "routine-trigger-result", requestId: "q" };
    expect(parseRoutineTriggerResult({ ...r, status: "extended", name: "parcel", until: "2026-12-12", prior: "2026-12-10T17:05:00.000Z" }))
      .toEqual({ ...r, status: "extended", name: "parcel", until: "2026-12-12", prior: "2026-12-10T17:05:00.000Z" });
    expect(parseRoutineTriggerResult({ ...r, status: "extended", name: "parcel", until: "soon" })).toBeUndefined();
    expect(parseRoutineTriggerResult({ ...r, status: "extended", name: "parcel", until: "2026-12-12", prior: "whenever" })).toBeUndefined();
  });

  it("the host answers through its extend seam; standby or no seam refuses; the host's detail never crosses", async () => {
    const req = parseRoutineTrigger({ ...base, action: "extend", until: "2026-12-12" })!;
    const trigger = vi.fn();
    const d = { load: async () => [], facts: async () => ({ pending: 0, seeded: true }), trigger, held: () => true, file: "x", runTodo: vi.fn() };
    const extend = vi.fn(async () => ({ status: "extended" as const, name: "parcel", until: "2026-12-12", prior: "2026-12-01" }));
    expect(await answerRoutineTrigger(req, { ...d, extend })).toEqual({ status: "extended", name: "parcel", until: "2026-12-12", prior: "2026-12-01" });
    expect(extend).toHaveBeenCalledWith("parcel", "2026-12-12");
    const failed = vi.fn(async () => ({ status: "refused" as const, reason: "failed" as const, detail: "feed at http://private down" }));
    expect(await answerRoutineTrigger(req, { ...d, extend: failed })).toEqual({ status: "refused", reason: "failed" });
    expect(await answerRoutineTrigger(req, { ...d, held: () => false, extend })).toEqual({ status: "refused", reason: "standby" });
    expect(await answerRoutineTrigger(req, d)).toEqual({ status: "refused", reason: "unavailable" });
    expect(extend).toHaveBeenCalledTimes(1);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("the bot side asks the host and fails closed when disconnected, gone or standing by", async () => {
    const sent: unknown[] = [];
    let onMessage: (raw: unknown) => void = () => {};
    let onDisconnect: () => void = () => {};
    let connected = true;
    const port: ParentPort = {
      connected: () => connected, send: (m) => { sent.push(m); },
      onMessage: (cb) => { onMessage = cb; }, onDisconnect: (cb) => { onDisconnect = cb; },
    };
    let n = 0;
    const extend = parentSproutExtend(port, 1_000, () => `r${++n}`);
    const ok = extend("parcel", "2026-12-12", { actor: "u1" });
    expect(sent).toEqual([{ type: "routine-trigger", requestId: "r1", name: "parcel", action: "extend", origin: { actor: "u1" }, until: "2026-12-12" }]);
    onMessage({ type: "routine-trigger-result", requestId: "r1", status: "extended", name: "parcel", until: "2026-12-12" });
    await expect(ok).resolves.toEqual({ status: "extended", name: "parcel", until: "2026-12-12" });
    const standby = extend("parcel", "2026-12-12", {});
    onMessage({ type: "routine-trigger-result", requestId: "r2", status: "refused", reason: "standby" });
    await expect(standby).resolves.toEqual({ status: "refused", reason: "standby" });
    const gone = extend("parcel", "2026-12-12", {});
    onDisconnect();
    await expect(gone).resolves.toEqual({ status: "refused", reason: "unavailable" });
    connected = false;
    await expect(extend("parcel", "2026-12-12", {})).resolves.toEqual({ status: "refused", reason: "unavailable" });
    expect(sent).toHaveLength(3);
  });
});

describe("pause (#1565)", () => {
  const base = { type: "routine-trigger", requestId: "q", name: "brief", origin: { actor: "u1" } };

  it("the wire carries only a validated day, skip or resume; the answer only fixed codes and times", () => {
    for (const pause of ["2026-12-22", "skip", "resume"]) expect(parseRoutineTrigger({ ...base, action: "pause", pause })).toEqual({ ...base, action: "pause", pause });
    for (const bad of [
      { ...base, action: "pause" }, { ...base, action: "pause", pause: "monday" }, { ...base, action: "pause", pause: "2026-02-30" },
      { ...base, action: "run", pause: "skip" }, { ...base, action: "extend", until: "2026-12-12", pause: "skip" },
    ]) expect(parseRoutineTrigger(bad)).toBeUndefined();
    const r = { type: "routine-trigger-result", requestId: "q" };
    const until = new Date(2026, 11, 22).toISOString();
    expect(parseRoutineTriggerResult({ ...r, status: "paused", name: "brief", until, skipped: until })).toEqual({ ...r, status: "paused", name: "brief", until, skipped: until });
    expect(parseRoutineTriggerResult({ ...r, status: "resumed", name: "brief" })).toEqual({ ...r, status: "resumed", name: "brief" });
    expect(parseRoutineTriggerResult({ ...r, status: "paused", name: "brief", until: "soon" })).toBeUndefined();
    expect(parseRoutineTriggerResult({ ...r, status: "refused", reason: "watch" })).toEqual({ ...r, status: "refused", reason: "watch" });
  });

  it("the host answers through its pause seam; standby or no seam refuses; the host's detail never crosses", async () => {
    const d = { load: async () => [], facts: async () => ({ pending: 0, seeded: true }), trigger: vi.fn(), held: () => true, file: "x", runTodo: vi.fn() };
    const until = new Date(2026, 11, 22).toISOString();
    const pause = vi.fn(async () => ({ status: "paused" as const, name: "brief", until }));
    expect(await answerRoutineTrigger(parseRoutineTrigger({ ...base, action: "pause", pause: "2026-12-22" })!, { ...d, pause })).toEqual({ status: "paused", name: "brief", until });
    expect(pause).toHaveBeenLastCalledWith("brief", { resumeOn: "2026-12-22" });
    const skip = parseRoutineTrigger({ ...base, action: "pause", pause: "skip" })!;
    await answerRoutineTrigger(skip, { ...d, pause });
    expect(pause).toHaveBeenLastCalledWith("brief", { skipNext: true });
    await answerRoutineTrigger(parseRoutineTrigger({ ...base, action: "pause", pause: "resume" })!, { ...d, pause });
    expect(pause).toHaveBeenLastCalledWith("brief", { resume: true });
    const failed = vi.fn(async () => ({ status: "refused" as const, reason: "failed" as const, detail: "disk at /private full" }));
    expect(await answerRoutineTrigger(skip, { ...d, pause: failed })).toEqual({ status: "refused", reason: "failed" });
    expect(await answerRoutineTrigger(skip, { ...d, held: () => false, pause })).toEqual({ status: "refused", reason: "standby" });
    expect(await answerRoutineTrigger(skip, d)).toEqual({ status: "refused", reason: "unavailable" });
    expect(pause).toHaveBeenCalledTimes(3);
  });

  it("the bot side asks the host and fails closed when disconnected or gone", async () => {
    const sent: unknown[] = [];
    let onMessage: (raw: unknown) => void = () => {};
    let onDisconnect: () => void = () => {};
    let connected = true;
    const port: ParentPort = {
      connected: () => connected, send: (m) => { sent.push(m); },
      onMessage: (cb) => { onMessage = cb; }, onDisconnect: (cb) => { onDisconnect = cb; },
    };
    let n = 0;
    const pause = parentSproutPause(port, 1_000, () => `r${++n}`);
    const until = new Date(2026, 11, 22).toISOString();
    const ok = pause("brief", { resumeOn: "2026-12-22" }, { actor: "u1" });
    expect(sent).toEqual([{ type: "routine-trigger", requestId: "r1", name: "brief", action: "pause", origin: { actor: "u1" }, pause: "2026-12-22" }]);
    onMessage({ type: "routine-trigger-result", requestId: "r1", status: "paused", name: "brief", until });
    await expect(ok).resolves.toEqual({ status: "paused", name: "brief", until });
    const watch = pause("brief", { skipNext: true }, {});
    expect(sent[1]).toMatchObject({ action: "pause", pause: "skip" });
    onMessage({ type: "routine-trigger-result", requestId: "r2", status: "refused", reason: "watch" });
    await expect(watch).resolves.toEqual({ status: "refused", reason: "watch" });
    const odd = pause("brief", { resume: true }, {});
    onMessage({ type: "routine-trigger-result", requestId: "r3", status: "refused", reason: "busy" });
    await expect(odd).resolves.toEqual({ status: "refused", reason: "failed" });
    const gone = pause("brief", { resume: true }, {});
    onDisconnect();
    await expect(gone).resolves.toEqual({ status: "refused", reason: "unavailable" });
    connected = false;
    await expect(pause("brief", { resume: true }, {})).resolves.toEqual({ status: "refused", reason: "unavailable" });
  });
});

describe("once (#1762)", () => {
  const base = { type: "routine-trigger", requestId: "q", name: "brief", origin: { actor: "u1" } };
  const at = "2026-12-26T03:00:00.000Z";
  const replaces = "2026-12-27T03:00:00.000Z";

  it("the wire carries only full instants; the answer only fixed codes and the time", () => {
    for (const over of [{ at }, { at, replaces }]) expect(parseRoutineTrigger({ ...base, action: "once", ...over })).toEqual({ ...base, action: "once", ...over });
    for (const bad of [
      { action: "once" }, { action: "once", at: "2026-12-26" }, { action: "once", at: "2026-12-26T03:00" }, { action: "once", at, replaces: "soon" },
      { action: "once", at, force: true }, { action: "run", at }, { action: "pause", pause: "skip", replaces },
    ]) expect(parseRoutineTrigger({ ...base, ...bad }), JSON.stringify(bad)).toBeUndefined();
    const r = { type: "routine-trigger-result", requestId: "q" };
    expect(parseRoutineTriggerResult({ ...r, status: "scheduled", name: "brief", at, extra: 1 })).toEqual({ ...r, status: "scheduled", name: "brief", at });
    expect(parseRoutineTriggerResult({ ...r, status: "scheduled", name: "brief", at: "soon" })).toBeUndefined();
    expect(parseRoutineTriggerResult({ ...r, status: "refused", reason: "unsupported" })).toEqual({ ...r, status: "refused", reason: "unsupported" });
  });

  it("the host answers through its runOnce seam and never triggers; standby or no seam refuses; its detail never crosses", async () => {
    const d = { load: async () => [schedule], facts: async () => ({ pending: 0, seeded: true }), trigger: vi.fn(), held: () => true, file: "x", runTodo: vi.fn() };
    const req = parseRoutineTrigger({ ...base, action: "once", at, replaces })!;
    const runOnce = vi.fn(async () => ({ status: "scheduled" as const, name: "brief", at }));
    expect(await answerRoutineTrigger(req, { ...d, runOnce })).toEqual({ status: "scheduled", name: "brief", at });
    expect(runOnce).toHaveBeenLastCalledWith("brief", { at, replaces }, "u1");
    const changed = async () => ({ status: "refused" as const, reason: "changed" as const, detail: "at /private" });
    expect(await answerRoutineTrigger(req, { ...d, runOnce: changed })).toEqual({ status: "refused", reason: "changed" });
    expect(await answerRoutineTrigger(req, { ...d, held: () => false, runOnce })).toEqual({ status: "refused", reason: "standby" });
    expect(await answerRoutineTrigger(req, d)).toEqual({ status: "refused", reason: "unavailable" });
    expect(runOnce).toHaveBeenCalledTimes(1);
    expect(d.trigger).not.toHaveBeenCalled();
  });

  it("the bot side refuses with no host, and says unknown when the answer is lost after sending", async () => {
    const sent: unknown[] = [];
    let onMessage: (raw: unknown) => void = () => {};
    let onDisconnect: () => void = () => {};
    let connected = true;
    const port: ParentPort = {
      connected: () => connected, send: (m) => { sent.push(m); },
      onMessage: (cb) => { onMessage = cb; }, onDisconnect: (cb) => { onDisconnect = cb; },
    };
    let n = 0;
    const once = parentSproutOnce(port, 1_000, () => `r${++n}`);
    const ok = once("brief", { at, replaces }, { actor: "u1" });
    expect(sent).toEqual([{ type: "routine-trigger", requestId: "r1", name: "brief", action: "once", origin: { actor: "u1" }, at, replaces }]);
    onMessage({ type: "routine-trigger-result", requestId: "r1", status: "scheduled", name: "brief", at });
    await expect(ok).resolves.toEqual({ status: "scheduled", name: "brief", at });
    const changed = once("brief", { at }, {});
    onMessage({ type: "routine-trigger-result", requestId: "r2", status: "refused", reason: "changed" });
    await expect(changed).resolves.toEqual({ status: "refused", reason: "changed" });
    const lost = once("brief", { at }, {});
    onDisconnect();
    await expect(lost).resolves.toEqual({ status: "unknown" });
    connected = false;
    await expect(once("brief", { at }, {})).resolves.toEqual({ status: "refused", reason: "unavailable" });
  });
});

describe("replace (#1664)", () => {
  /** Bot and app ends joined, every message through its wire parser. */
  const wire = (replace?: (draft: unknown, prior: string | undefined) => Promise<"saved" | "changed">, held = true) => {
    let answer = (_raw: unknown): void => {};
    const port: ParentPort = {
      connected: () => true, onMessage: (cb) => { answer = cb; }, onDisconnect: () => {},
      send: (m) => {
        const req = parseRoutineTrigger(JSON.parse(JSON.stringify(m)));
        if (!req) throw new Error("malformed");
        void answerRoutineTrigger(req, {
          load: async () => [], facts: async () => ({ pending: 0, seeded: true }), trigger: vi.fn(), held: () => held, file: "", runTodo: vi.fn(),
          ...(replace ? { replace } : {}),
        }).then((a) => answer({ type: "routine-trigger-result", requestId: req.requestId, ...a }));
      },
    };
    return parentSproutReplace(port, 1_000, () => "r");
  };

  it("carries the definition and its snapshot to the host; only a fixed reason comes back", async () => {
    const replace = vi.fn(async () => "saved" as const);
    expect(await wire(replace)(schedule, "{}")).toBeUndefined();
    expect(replace).toHaveBeenCalledWith(schedule, "{}");
    expect(await wire(async () => "changed")(schedule, undefined)).toMatch(/changed since this card/);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await wire(async () => { throw new Error("secret"); })(schedule, undefined)).toBe("digest couldn't be changed just now — try again");
    log.mockRestore();
    expect(await wire(replace, false)(schedule, undefined)).toMatch(/another Bean process/);
    expect(await wire()(schedule, undefined)).toMatch(/isn't reachable/);
  });

  it("drops a malformed one", () => {
    const base = { type: "routine-trigger", requestId: "q", name: "digest", action: "replace", origin: {} };
    for (const bad of [base, { ...base, draft: 5 }, { ...base, draft: "{}", prior: "" }, { ...base, action: "run", draft: "{}" }]) expect(parseRoutineTrigger(bad)).toBeUndefined();
  });
});

describe("blocked sprouts (#1666)", () => {
  const blocked = { text: "deploy = busy", canForce: true };
  const ask = (r: Routine, action: "run" | "check", result: TriggerResult) =>
    answerRoutineTrigger({ type: "routine-trigger", requestId: "q", name: r.name, action, origin: {} }, {
      load: async () => [r], facts: async () => ({ pending: 0, seeded: true }), trigger: async () => result, held: () => true, file: "", runTodo: vi.fn(),
    });

  it("answer their own code, never busy and never the signal", async () => {
    const refused: TriggerResult = { status: "refused", reason: "it's on hold", blocked };
    expect(await ask(schedule, "run", refused)).toEqual({ status: "refused", reason: "blocked" });
    expect(await ask(watch, "check", { status: "checked", result: { newItems: 0, blocked } })).toEqual({ status: "refused", reason: "blocked" });
    // Its new items did queue.
    expect(await ask(watch, "check", { status: "checked", result: { newItems: 2, blocked } })).toEqual({ status: "checked", newItems: 2 });

    let answer: (raw: unknown) => void = () => {};
    const port: ParentPort = {
      connected: () => true, onMessage: (cb) => { answer = cb; }, onDisconnect: () => {},
      send: () => answer({ type: "routine-trigger-result", requestId: "r", status: "refused", reason: "blocked" }),
    };
    expect(await parentSproutTrigger(port, 1_000, () => "r")("digest", "run", {})).toEqual({ status: "refused", reason: "digest is on hold right now" });
  });

  it("force crosses only as true on a run, check or todo, and reaches the scheduler (#1673)", async () => {
    const wire = (over: object) => parseRoutineTrigger({ type: "routine-trigger", requestId: "q", name: "digest", action: "run", origin: {}, ...over });
    expect(wire({ force: true })).toMatchObject({ force: true });
    for (const bad of [{ force: false }, { force: "yes" }, { action: "pause", pause: "skip", force: true }]) expect(wire(bad)).toBeUndefined();
    const trigger = vi.fn(async (): Promise<TriggerResult> => ({ status: "started", done: new Promise(() => {}) }));
    const deps = { load: async () => [schedule], facts: async () => ({ pending: 0, seeded: true }), trigger, held: () => true, file: "", runTodo: vi.fn() };
    await answerRoutineTrigger(wire({ force: true })!, deps);
    expect(trigger).toHaveBeenLastCalledWith("digest", "run", {}, true);
    await answerRoutineTrigger(wire({})!, deps);
    expect(trigger).toHaveBeenLastCalledWith("digest", "run", {});
    const sent: unknown[] = [];
    const port: ParentPort = { connected: () => true, onMessage: () => {}, onDisconnect: () => {}, send: (m) => { sent.push(m); } };
    let n = 0;
    const client = parentSproutTrigger(port, 5, () => `r${++n}`);
    await Promise.all([client("digest", "todo", {}, "job-1", true), client("digest", "run", {})]);
    expect(sent).toEqual([
      { type: "routine-trigger", requestId: "r1", name: "digest", action: "todo", origin: {}, job: "job-1", force: true },
      { type: "routine-trigger", requestId: "r2", name: "digest", action: "run", origin: {} },
    ]);
  });

  it("the card's facts say what holds the sprout; a plan keeps the hold only where it stops the tap (#1673)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bean-bridge-"));
    const file = join(dir, "bean.db");
    const requires = [{ mode: "needs" as const, key: "deploy", is: "idle" }];
    const held = { text: "needs deploy = idle (never set)", on: "deploy", canForce: true };
    const then = [{ id: "a", target: "ship", action: "start" as const }];
    const drain: Routine = { ...schedule, todoDriven: true, requires, then };
    const facts = await sproutRunFacts(file, drain);
    expect(facts.held).toEqual({ ...held, signal: "deploy" });
    expect(planSproutRun(drain, 2, true, undefined, facts.held)).toMatchObject({ plan: { held: { text: held.text, canForce: true }, todoDriven: true, thenTargets: ["ship"] } });
    expect((await sproutRunFacts(file, { ...drain, needsOwnerApproval: true })).held).toMatchObject({ canForce: false });
    // A guard doesn't stop a watch with steps from being checked; its paused group does.
    const poll = planSproutRun({ ...watch, requires }, 0, true, undefined, held) as { plan: { held?: object } };
    expect(poll.plan.held).toBeUndefined();
    expect(planSproutRun(watch, 0, true, undefined, { ...held, group: true })).toMatchObject({ plan: { action: "check", held: {} } });
    closeDb(file);
    rmSync(dir, { recursive: true, force: true });
  });

  it("a queued todo's Run now says blocked, not changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bean-bridge-"));
    const file = join(dir, "bean.db");
    const q = queueTodoDispatch(file, { routine: "digest", text: "t" }, { surface: "teams", conversation: "c" });
    const runTodo = async (): Promise<TriggerResult> => ({ status: "refused", reason: "it's on hold", blocked });
    expect(await answerTodoRun(q.jobId, { file, held: () => true, runTodo })).toEqual({ status: "refused", reason: "blocked" });
    closeDb(file);
    rmSync(dir, { recursive: true, force: true });
  });
});
