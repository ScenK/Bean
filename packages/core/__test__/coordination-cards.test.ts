import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoordinationCards, parseProposedGroupPause, parseProposedSignal, type CoordinationCard, type CoordinationProposal } from "../src/coordination-cards.js";
import { applyGroupHold, applyOwnerSignalMutation, listGroupHolds, listSignals, upsertHeldSlot } from "../src/coordination-store.js";
import { closeDb } from "../src/db.js";
import type { Routine } from "../src/routine-store.js";
import { addTodo } from "../src/todo-store.js";

let dir: string;
let file: string;
let now: Date;
let routines: Routine[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-cards-"));
  file = join(dir, "bean.db");
  writeFileSync(join(dir, ".state.json"), "{}");
  now = new Date(2026, 11, 1, 12);
  const base = { enabled: true, steps: [{ kind: "chat" as const, instruction: "x" }], sinks: {} };
  routines = [
    { ...base, name: "ship", cron: "0 9 * * *", group: "Work", requires: [{ mode: "blockIf", key: "deploy", is: "busy" }] },
    { ...base, name: "drain", cron: "0 9 * * *", group: "work", todoDriven: true, requires: [{ mode: "blockIf", key: "deploy", is: "busy" }] },
    { ...base, name: "watchdog", cron: "0 9 * * *", requires: [{ mode: "needs", key: "deploy", is: "busy" }] },
  ];
});
afterEach(() => { closeDb(file); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
const store = (over: { expiryMs?: number } = {}) => createCoordinationCards({
  dbFile: file, stateFile: join(dir, ".state.json"), routines: async () => routines, now: () => now, newId: () => `card-${++n}`, ...over,
});
const set = (value: string, ttlMinutes: number | null = null): CoordinationProposal => ({ kind: "signal", action: "set", key: "deploy", value, ttlMinutes });
const deploy = () => listSignals(file, { now }).find((s) => s.key === "deploy");
const hold = (slotAt = new Date(now.getTime() - 3_600_000).toISOString()) =>
  upsertHeldSlot(file, { routine: "ship", cron: "0 9 * * *", tz: "UTC", slotAt, blockedSince: slotAt });
const cardOf = async (s: ReturnType<typeof store>, p: CoordinationProposal, owner = "chat-a") => {
  const out = await s.propose(p, owner);
  if (!("card" in out)) throw new Error(out.problem);
  return out.card;
};

describe("a signal card (#1673)", () => {
  it("lists exactly what the change does, applies it once, and dates the expiry from the confirm", async () => {
    applyOwnerSignalMutation(file, { action: "set", key: "deploy", version: 0, value: "busy" }, now);
    hold();
    await addTodo(file, "drain", "one");
    await addTodo(file, "drain", "two");
    const s = store();
    const card = await cardOf(s, set("idle", 120));
    expect(card).toMatchObject({ title: "Set deploy", change: "busy → idle, for 2 hours" });
    expect(card.lines).toEqual(["Lets 2 sprouts run: ship, drain", "Starts 1 waiting run: ship", "2 queued tasks can run", "Holds 1 sprout: watchdog"]);
    expect(deploy()?.value).toBe("busy"); // nothing until the tap
    now = new Date(now.getTime() + 60_000);
    expect(await s.confirm(card.id, "signal", "chat-a")).toEqual({ done: true });
    expect(deploy()).toMatchObject({ value: "idle", expiresAt: new Date(now.getTime() + 120 * 60_000).toISOString() });
    expect(await s.confirm(card.id, "signal", "chat-a")).toHaveProperty("problem"); // used up
  });

  it("only its own chat and kind may answer it, and a refused answer leaves it open", async () => {
    const s = store();
    const card = await cardOf(s, set("busy"));
    expect(await s.confirm(card.id, "signal", "chat-b")).toHaveProperty("problem");
    expect(await s.confirm(card.id, "group", "chat-a")).toHaveProperty("problem");
    expect(s.cancel(card.id, "signal", "chat-b")).toBe(false);
    expect(deploy()).toBeUndefined();
    expect(await s.confirm(card.id, "signal", "chat-a")).toEqual({ done: true });
  });

  it("a cancel, a closed chat and an old card use it up", async () => {
    const s = store({ expiryMs: 60_000 });
    const [a, b, c] = [await cardOf(s, set("busy")), await cardOf(s, set("busy")), await cardOf(s, set("busy"), "chat-c")];
    expect(s.cancel(a.id, "signal", "chat-a")).toBe(true);
    s.release("chat-c");
    now = new Date(now.getTime() + 61_000);
    for (const [card, owner] of [[a, "chat-a"], [b, "chat-a"], [c, "chat-c"]] as const) expect(await s.confirm(card.id, "signal", owner)).toHaveProperty("problem");
    expect(deploy()).toBeUndefined();
  });

  it("anything that moved since — the signal, a sprout, a queue — applies nothing and hands back the new card", async () => {
    const s = store();
    const moves: (() => unknown)[] = [
      () => applyOwnerSignalMutation(file, { action: "set", key: "deploy", version: deploy()?.version ?? 0, value: "other" }, now),
      () => { routines = routines.filter((r) => r.name !== "ship"); },
      () => addTodo(file, "drain", "late"),
    ];
    for (const move of moves) {
      const card = await cardOf(s, set("busy"));
      const before = deploy()?.value;
      await move();
      const kept = deploy()?.value ?? before;
      const out = await s.confirm(card.id, "signal", "chat-a");
      if (!("changed" in out)) throw new Error(JSON.stringify(out));
      expect(out.changed.id).not.toBe(card.id);
      expect(deploy()?.value).toBe(kept);
      expect(await s.confirm(card.id, "signal", "chat-a")).toHaveProperty("problem");
      s.cancel(out.changed.id, "signal", "chat-a");
    }
    const last = await cardOf(s, set("busy"));
    expect(await s.confirm(last.id, "signal", "chat-a")).toEqual({ done: true });
  });

  it("a sprout its paused group holds anyway isn't released; clearing nothing is refused", async () => {
    applyOwnerSignalMutation(file, { action: "set", key: "deploy", version: 0, value: "busy" }, now);
    applyGroupHold(file, { action: "pause", group: "Work", version: 0, until: null }, now);
    expect((await cardOf(store(), { kind: "signal", action: "clear", key: "deploy" })).lines).toEqual(["Holds 1 sprout: watchdog"]);
    expect(await store().propose({ kind: "signal", action: "clear", key: "nope" }, "a")).toEqual({ problem: "nope isn't set, so there's nothing to clear." });
  });
});

describe("a group card (#1673)", () => {
  it("pauses with its members, waiting tasks and dropped runs; resumes saying what a signal still holds", async () => {
    applyOwnerSignalMutation(file, { action: "set", key: "deploy", version: 0, value: "busy" }, now);
    hold();
    await addTodo(file, "drain", "one");
    const s = store();
    const pause = await cardOf(s, { kind: "group", action: "pause", group: "WORK", reason: "trip" });
    expect(pause).toMatchObject({ change: "running → paused until resumed", lines: ["Pauses 2 sprouts: ship, drain", "Drops 1 waiting run: ship", "1 queued task will wait", "Reason: trip"] });
    expect(await s.confirm(pause.id, "group", "chat-a")).toEqual({ done: true });
    expect(listGroupHolds(file, now)[0]).toMatchObject({ pausedAt: now.toISOString(), reason: "trip" });
    const resume = await cardOf(s, { kind: "group", action: "resume", group: "work" });
    expect(resume.lines).toEqual(["Resumes 2 sprouts: ship, drain", "1 queued task will still wait", "Still held by a signal: ship, drain"]);
    // The signal clears before the tap: what can run changed, so the card is shown again.
    applyOwnerSignalMutation(file, { action: "clear", key: "deploy", version: listSignals(file, now)[0]!.version }, now);
    const now2 = await s.confirm(resume.id, "group", "chat-a") as { changed: CoordinationCard };
    expect(now2.changed.lines).toEqual(["Resumes 2 sprouts: ship, drain", "1 queued task can run"]);
    expect(await s.confirm(now2.changed.id, "group", "chat-a")).toEqual({ done: true });
    expect(listGroupHolds(file, now)[0]?.pausedAt).toBeUndefined();
    expect(await s.propose({ kind: "group", action: "resume", group: "work" }, "a")).toEqual({ problem: "work isn't paused." });
    expect(await s.propose({ kind: "group", action: "pause", group: "home" }, "a")).toEqual({ problem: "There's no sprout group called home. You have: work." });
  });

  it("a resume leaves the tasks of a cron sprout paused on its own waiting (#1688)", async () => {
    applyGroupHold(file, { action: "pause", group: "Work", version: 0, until: null }, now);
    await addTodo(file, "drain", "one");
    const linesWith = async (offsetMs: number) => {
      writeFileSync(join(dir, ".state.json"), JSON.stringify({ drain: { history: [], pausedUntil: new Date(now.getTime() + offsetMs).toISOString() } }));
      return (await cardOf(store(), { kind: "group", action: "resume", group: "work" })).lines;
    };
    expect(await linesWith(3_600_000)).toEqual(["Resumes 2 sprouts: ship, drain", "1 queued task will still wait"]);
    expect(await linesWith(-3_600_000)).toEqual(["Resumes 2 sprouts: ship, drain", "1 queued task can run"]);
    // Left over from when it was on a cron: it pauses nothing now.
    routines = routines.map((r) => (r.name === "drain" ? { ...r, cron: undefined, triggered: true } : r));
    expect(await linesWith(3_600_000)).toEqual(["Resumes 2 sprouts: ship, drain", "1 queued task can run"]);
  });
});

describe("the tools' arguments", () => {
  it("a set always says how long; keys, values, groups and dates are checked", () => {
    expect(parseProposedSignal({ action: "set", key: "deploy", value: "busy" })).toMatch(/ttlMinutes must be given/);
    expect(parseProposedSignal({ action: "set", key: "deploy", value: "busy", ttlMinutes: null })).toEqual({ action: "set", key: "deploy", value: "busy", ttlMinutes: null });
    for (const bad of [{ action: "set", key: "Deploy!", value: "x", ttlMinutes: 1 }, { action: "set", key: "d", value: "two words", ttlMinutes: 1 }, { action: "set", key: "d", value: "x", ttlMinutes: 0 }, { action: "pin", key: "d" }, null]) {
      expect(typeof parseProposedSignal(bad)).toBe("string");
    }
    expect(parseProposedGroupPause({ action: "pause", group: "Work", until: "2026-12-03" }, now)).toEqual({ action: "pause", group: "Work", until: new Date(2026, 11, 3).toISOString() });
    for (const bad of [{ action: "pause", group: "" }, { action: "pause", group: "W", until: "2026-12-01" }, { action: "pause", group: "W", until: "2026-02-30" }, { action: "pause", group: "W", until: "soon" }, { action: "stop", group: "W" }]) {
      expect(typeof parseProposedGroupPause(bad, now)).toBe("string");
    }
  });
});
