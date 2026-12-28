import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { describeSchedule, routineListText } from "../src/chatops/routine-proposals.js";
import { asksOf, coordinationCatalogProblems, describeCoordinationErrors } from "../src/coordination-types.js";
import { createRoutineScheduler, type RoutineSchedulerDeps } from "../src/routine-scheduler.js";
import {
  chatRoutineProblem, coordinationSaveProblem, createRoutine, describeRoutineError, inheritRoutineFields, loadRoutines, saveRoutine, todoRunHint,
  unreadableRoutineFiles, type Routine, type RoutineState,
} from "../src/routine-store.js";
import { planSproutRun } from "../src/sprout-trigger.js";
import { setSproutEnabled } from "../src/sprout-switch.js";

const step = { kind: "chat" as const, id: "check", instruction: "x", route: { paths: [{ when: "low", goto: "end" }, { when: "ok", goto: "end" }] } };
const cron: Routine = { name: "a", enabled: true, cron: "0 9 * * *", steps: [step], sinks: {} };
const { cron: _cron, ...untimed } = cron;
const triggered: Routine = { ...untimed, triggered: true };
const watch: Routine = { ...untimed, watch: { kind: "command", command: "x" }, todoDriven: true };
const write = { key: "quota", values: ["low", "ok"], ttlMinutes: 60, on: "step", stepId: "check" };
const edge = { id: "e", target: "b", action: "start" };
/** `cron` with raw, maybe malformed fields. */
const raw = (over: object, base: Routine = cron): Routine => ({ ...base, ...over }) as Routine;

describe("strict coordination validator", () => {
  it("accepts every well-formed field", () => {
    for (const r of [
      cron, triggered, raw({ group: "  Nightly é " }), raw({ writes: [write, { ...write, ttlMinutes: null }] }),
      raw({ writes: [{ key: "k", values: ["v"], ttlMinutes: 525_600, on: "poll" }] }, watch),
      raw({ requires: [{ mode: "needs", key: "quota", is: "ok" }, { mode: "blockIf", key: "a.b_c-1", is: "LOW" }] }),
      raw({ then: [edge, { ...edge, id: "f", on: "ok", includeQuiet: true }, { ...edge, id: "g", on: { stepId: "check", route: "low" } }] }),
      raw({ then: [{ ...edge, action: "check" }, { ...edge, id: "f", action: "check", includeQuiet: true, on: { stepId: "check", route: "low" } }] }),
    ]) expect(describeCoordinationErrors(r)).toEqual([]);
  });

  it.each<[string, Routine, RegExp]>([
    ["triggered false", raw({ triggered: false }), /must be true/],
    ["triggered + cron", raw({ triggered: true }), /can't also have a schedule/],
    ["triggered + watch", raw({ triggered: true }, watch), /can't also have a schedule or a watch/],
    ["triggered, no steps", raw({ steps: [] }, triggered), /at least one step/],
    ["triggered + schedulePending", raw({ schedulePending: true }, triggered), /no schedule to pick/],
    ["empty group", raw({ group: "  " }), /group must be/],
    ["long group", raw({ group: "x".repeat(61) }), /group must be/],
    ["control char in group", raw({ group: "a\nb" }), /group must be/],
    ["not a list", raw({ writes: {} }), /writes must be a list/],
    ["too many", raw({ requires: Array(33).fill({ mode: "needs", key: "k", is: "v" }) }), /at most 32/],
    ["bad key", raw({ writes: [{ ...write, key: "Quota" }] }), /signal key/],
    ["no values", raw({ writes: [{ ...write, values: [] }] }), /1 to 20 different values/],
    ["repeated value", raw({ writes: [{ ...write, values: ["a", "a"] }] }), /different values/],
    ["bad token", raw({ writes: [{ ...write, values: ["a b"] }] }), /different values/],
    ["no ttl", raw({ writes: [{ ...write, ttlMinutes: undefined }] }), /ttlMinutes/],
    ["ttl 0", raw({ writes: [{ ...write, ttlMinutes: 0 }] }), /ttlMinutes/],
    ["ttl over a year", raw({ writes: [{ ...write, ttlMinutes: 525_601 }] }), /ttlMinutes/],
    ["poll without a watch", raw({ writes: [{ key: "k", values: ["v"], ttlMinutes: 1, on: "poll" }] }), /no command watch/],
    ["unknown step", raw({ writes: [{ ...write, stepId: "gone" }] }), /"gone", which doesn't exist/],
    ["extra write field", raw({ writes: [{ ...write, note: "x" }] }), /unknown field "note"/],
    ["extra guard field", raw({ requires: [{ mode: "needs", key: "k", is: "v", or: 1 }] }), /unknown field "or"/],
    ["bad mode", raw({ requires: [{ mode: "maybe", key: "k", is: "v" }] }), /mode/],
    ["repeated edge id", raw({ then: [edge, edge] }), /then 2 reuses/],
    ["self edge", raw({ then: [{ ...edge, target: "A" }] }), /its own sprout/],
    ["undeclared route", raw({ then: [{ ...edge, on: { stepId: "check", route: "nope" } }] }), /route label/],
    ["route without a step", raw({ then: [{ ...edge, on: { route: "low" } }] }), /stepId/],
    ["extra edge field", raw({ then: [{ ...edge, task: "x" }] }), /unknown field "task"/],
    ["queue without a task", raw({ then: [{ ...edge, action: "queue" }] }), /needs a task/],
    ["blank task", raw({ then: [{ ...edge, action: "queue", task: "  " }] }), /needs a task/],
    ["long task", raw({ then: [{ ...edge, action: "queue", task: "x".repeat(513) }] }), /needs a task/],
    ["control char in a task", raw({ then: [{ ...edge, action: "queue", task: "a\nb" }] }), /needs a task/],
    ["empty dedupe key", raw({ then: [{ ...edge, action: "queue", task: "x", dedupeKey: "" }] }), /dedupe key/],
    ["task on a check", raw({ then: [{ ...edge, action: "check", task: "x" }] }), /unknown field "task"/],
    ["dedupe key on a check", raw({ then: [{ ...edge, action: "check", dedupeKey: "x" }] }), /unknown field "dedupeKey"/],
    ["extra check field", raw({ then: [{ ...edge, action: "check", text: "y" }] }), /unknown field "text"/],
    ["unknown action", raw({ then: [{ ...edge, action: "poke" }] }), /needs action: "start", "queue" or "check"$/],
    ["extra queue field", raw({ then: [{ ...edge, action: "queue", task: "x", text: "y" }] }), /unknown field "text"/],
  ])("refuses %s", (_label, r, want) => {
    expect(describeCoordinationErrors(r)[0]).toMatch(want);
    expect(coordinationSaveProblem(r, undefined)).toMatch(want);
  });

  it("never puts a signal key or value in an error (they reach channels)", () => {
    const errors = describeCoordinationErrors(raw({ writes: [{ ...write, key: "SECRET" }, { ...write, values: ["SEC RET"] }], requires: [{ mode: "needs", key: "SECRET", is: "SECRET" }] }));
    expect(errors).toHaveLength(3);
    expect(errors.join()).not.toMatch(/SEC/);
  });
});

describe("load-safe files", () => {
  const dirWith = async (files: Record<string, unknown>): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "bean-coord-"));
    await Promise.all(Object.entries(files).map(([f, v]) => writeFile(join(dir, f), typeof v === "string" ? v : JSON.stringify(v))));
    return dir;
  };

  it("loads malformed coordination as written, and a lifecycle save keeps it", async () => {
    const bad = raw({ triggered: "yes", group: 5, writes: "x", requires: [null], then: [{}] });
    const dir = await dirWith({ "a.json": bad });
    const [r] = await loadRoutines(dir);
    expect(r).toEqual(bad);
    await saveRoutine(dir, { ...r!, enabled: false });
    expect(JSON.parse(await readFile(join(dir, "a.json"), "utf8"))).toEqual({ ...bad, enabled: false });
    for (const v of [raw({ steps: [] }, triggered), raw({ schedulePending: true }, triggered)]) expect(describeRoutineError(v)).toBeNull();
    expect(describeRoutineError(untimed)).toMatch(/cron schedule is required/); // no trigger at all: as before
  });

  it("names the files it skips and why", async () => {
    const dir = await dirWith({ "a.json": cron, "b.json": "{ nope", "c.json": { name: "c" }, ".state.json": "{", "d.tmp": "" });
    expect((await loadRoutines(dir)).map((r) => r.name)).toEqual(["a"]);
    expect(await unreadableRoutineFiles(dir)).toEqual([{ file: "b.json", error: expect.any(String) }, { file: "c.json", error: "enabled must be true or false" }]);
    expect(await unreadableRoutineFiles(join(dir, "missing"))).toEqual([]);
  });

  it("stores the group trimmed and NFC; create is strict", async () => {
    const dir = await dirWith({});
    await createRoutine(dir, raw({ group: " Cafe\u0301 " }));
    expect((await loadRoutines(dir))[0]?.group).toBe("Caf\u00e9");
    await expect(createRoutine(dir, raw({ name: "z", then: [{ ...edge, action: "queue", task: "t" }] }))).resolves.toBeUndefined();
  });

  it("a broken sprout can only be switched off", async () => {
    const bad = raw({ group: 5 });
    expect(coordinationSaveProblem({ ...bad, enabled: false, webSearch: undefined }, bad)).toBeUndefined();
    expect(coordinationSaveProblem({ ...bad, enabled: false, cron: "0 8 * * *" }, bad)).toMatch(/group/);
    expect(coordinationSaveProblem(bad, bad)).toMatch(/group/);
    const save = vi.fn(async () => {});
    expect(await setSproutEnabled([{ ...bad, enabled: false }], "a", true, save)).toMatchObject({ outcome: "broken" });
    expect(save).not.toHaveBeenCalled();
    expect(await setSproutEnabled([bad], "a", false, save)).toMatchObject({ outcome: "changed" });
  });
});

describe("scheduler", () => {
  const at = (h: number, day = 12): Date => new Date(2026, 6, day, h);
  function setup(r: Routine) {
    let states: Record<string, RoutineState> = { a: { lastRun: at(9, 11).toISOString(), history: [] } };
    const env = { r, now: at(10) };
    const run = vi.fn(async () => ({ digest: "d", results: [], record: { startedAt: "s", finishedAt: "f", status: "ok" as const, digest: "d", steps: [] } }));
    const pollWatch = vi.fn(async () => []);
    const deps = {
      loadRoutines: async () => [env.r], loadStates: async () => states, saveStates: async (s: typeof states) => { states = s; },
      runRoutine: run, deliverDigest: vi.fn(async () => {}), saveRoutine: vi.fn(async (x: Routine) => { env.r = x; }), now: () => env.now, pollWatch,
      watchSeen: { isSeeded: () => true, seed: () => {}, unseen: () => [], markNew: () => [] }, hasPendingTodos: async () => true,
    } satisfies RoutineSchedulerDeps;
    return { env, run, pollWatch, deps, sched: createRoutineScheduler(deps) };
  }

  it("a broken sprout doesn't run by itself, isn't caught up once fixed, and still runs by hand", async () => {
    const s = setup(raw({ group: 5 }));
    await s.sched.tick();
    expect(s.run).not.toHaveBeenCalled();
    s.env.r = cron;
    await s.sched.tick();
    expect(s.run).not.toHaveBeenCalled(); // the slot passed while it was broken
    s.env.now = at(10, 13);
    await s.sched.tick();
    expect(s.run).toHaveBeenCalledOnce();
    s.env.r = raw({ group: 5 });
    expect((await s.sched.runNow("a")).started).toBe(true);
  });

  it("a broken watch neither polls nor drains, and can't be turned on", async () => {
    const s = setup(raw({ group: 5 }, watch));
    await s.sched.tick();
    expect(s.pollWatch).not.toHaveBeenCalled();
    expect(s.run).not.toHaveBeenCalled();
    await expect(s.sched.enableWatch("a", false)).rejects.toThrow(/until it's fixed/);
  });

  it("a broken sprout still expires, once", async () => {
    const s = setup(raw({ group: 5, until: "2026-07-10" }));
    await s.sched.tick();
    await s.sched.tick();
    expect(s.deps.deliverDigest).toHaveBeenCalledOnce();
    expect(s.env.r).toMatchObject({ enabled: false, group: 5 });
  });

  it("a warning blocks nothing", async () => {
    const r = raw({ requires: [{ mode: "blockIf", key: "nobody", is: "x" }] });
    expect(coordinationCatalogProblems([r])).toEqual([{ routine: "a", severity: "warning", text: "no sprout sets nobody" }]);
    const s = setup(r);
    await s.sched.tick();
    expect(s.run).toHaveBeenCalledOnce();
  });
});

describe("coordinationCatalogProblems", () => {
  const texts = (rs: Routine[], severity: string): string[] =>
    coordinationCatalogProblems(rs).filter((p) => p.severity === severity).map((p) => `${p.routine}: ${p.text}`);
  it("warns on shared writers, loops and orphans, and reports each sprout's own errors", () => {
    const named = (name: string, over: object, base = cron): Routine => raw({ name, ...over }, base);
    expect(texts([
      named("a", { writes: [write], then: [{ ...edge, target: "b" }] }), named("b", { writes: [write], then: [{ ...edge, target: "c" }] }),
      named("c", { then: [{ ...edge, target: "a" }] }), named("orphan", {}, triggered), named("bad", { group: 5 }),
    ], "warning")).toEqual([
      "a: quota is also set by b — the last one wins", "a: hands off in a loop: a → b → c → a",
      "b: quota is also set by a — the last one wins", "b: hands off in a loop: b → c → a → b",
      "c: hands off in a loop: c → a → b → c", "orphan: nothing starts this yet",
    ]);
    expect(texts([named("a", { then: [{ ...edge, target: "gone" }] })], "warning")).toEqual(["a: hands off to gone, which doesn't exist"]);
    expect(texts([named("bad", { group: 5 })], "error")).toHaveLength(1);
    const queue = named("a", { then: [{ ...edge, action: "queue", task: "t" }] });
    expect(texts([queue, named("b", { todoDriven: true })], "error")).toEqual([]);
    expect(texts([queue, named("b", {})], "error")).toEqual(["a: queues tasks on b, which doesn't take tasks"]);
    expect(texts([named("a", { then: [edge] }), named("b", {}, triggered)], "warning")).toEqual([]);
  });
  it("a check needs a watch, counts for loops, and starts nothing", () => {
    const named = (name: string, over: object, base = cron): Routine => raw({ name, ...over }, base);
    const check = (target: string) => ({ then: [{ ...edge, target, action: "check" }] });
    expect(texts([named("a", check("b")), named("b", {})], "error")).toEqual(["a: checks b, which has no watch"]);
    const loop = [named("a", check("b"), watch), named("b", check("a"), watch)];
    expect(texts(loop, "error")).toEqual([]);
    expect(texts(loop, "warning")).toEqual(["a: hands off in a loop: a → b → a", "b: hands off in a loop: b → a → b"]);
    expect(texts([named("a", check("gone"))], "error")).toEqual([]);
    expect(texts([named("a", check("gone"))], "warning")).toEqual(["a: hands off to gone, which doesn't exist"]);
    expect(texts([named("a", check("b")), named("b", {}, triggered)], "warning")).toEqual(["b: nothing starts this yet"]);
  });
});

describe("inheritRoutineFields", () => {
  const fields = { projects: ["/p"], feedBrain: true, group: "g", writes: [write], requires: [{ mode: "needs", key: "k", is: "v" }], then: [edge] };
  it("keeps what the draft leaves out, and only that", () => {
    expect(inheritRoutineFields(raw(fields), cron)).toEqual({ routine: { ...cron, ...fields } });
    expect(inheritRoutineFields(raw(fields), raw({ then: [], feedBrain: false })).routine).toMatchObject({ then: [], feedBrain: false, group: "g" });
    expect(inheritRoutineFields(undefined, cron)).toEqual({ routine: cron });
  });
  it("carries malformed fields over too, so the save refuses instead of dropping them", () => {
    const { routine } = inheritRoutineFields(raw({ group: 5 }), cron);
    expect(chatRoutineProblem(routine, "desktop", [])).toMatch(/group must be/);
  });
  it("keeps an after-another-sprout trigger unless the draft converts it", () => {
    expect(inheritRoutineFields(triggered, untimed as Routine)).toEqual({ routine: triggered });
    expect(inheritRoutineFields(triggered, cron).problem).toMatch(/"triggered": false/);
    const converted = inheritRoutineFields(triggered, raw({ triggered: false }));
    expect(converted).toEqual({ routine: cron, convertsTrigger: true });
    expect(chatRoutineProblem(inheritRoutineFields(triggered, raw({ triggered: true })).routine, "desktop", [])).toMatch(/can't also have a schedule/);
  });
});

describe("an after-another-sprout sprout in words", () => {
  it("schedule, list, receipt and run card", () => {
    expect(describeSchedule(triggered)).toBe("After another sprout");
    expect(todoRunHint(triggered, new Date())).toBe("It runs when another sprout starts it.");
    expect(todoRunHint({ ...triggered, todoDriven: true }, new Date())).toBe("It runs within a minute or so.");
    expect(planSproutRun(triggered, 0, true)).toMatchObject({ plan: { action: "run", paused: false } });
    const list = routineListText([triggered, { ...triggered, name: "b", enabled: false }, raw({ name: "c", group: 5 })], [], new Set(), "UTC");
    expect(list).toContain("**a** — on — After another sprout");
    expect(list).toContain("**b** — off — After another sprout");
    expect(list).toMatch(/^\*\*Needs fixing\*\*\n• \*\*c\*\* .*⚠ group must be/);
  });
});

describe("asks (#1781)", () => {
  const bad = ["accept", {}, { for: "maybe" }, { for: "toString" }, { for: "accept", sendTo: " " }, { for: "accept", series: true }, { for: "read", series: false }, { for: "read", x: 1 }];

  it("is strict on save and tolerant on load, and a broken one stops no run", async () => {
    for (const asks of [{ for: "accept", sendTo: "dev" }, { for: "read", series: true }, { for: "pass" }, { for: "close" }]) {
      expect(asksOf(raw({ asks }))).toEqual({ asks });
      expect(coordinationSaveProblem(raw({ asks }), undefined)).toBeUndefined();
    }
    for (const asks of bad) {
      const r = raw({ asks });
      expect(asksOf(r)).toEqual({ error: expect.stringMatching(/^asks /) });
      expect(coordinationSaveProblem(r, undefined)).toMatch(/^asks /);
      expect(coordinationSaveProblem({ ...r, enabled: false }, r)).toBeUndefined(); // can still be switched off
      expect(chatRoutineProblem(r, "desktop", [])).toMatch(/^asks /);
      expect(describeCoordinationErrors(r)).toEqual([]);
      expect(coordinationCatalogProblems([r])).toEqual([{ routine: "a", severity: "error", text: expect.stringMatching(/^asks /) }]);
    }
    const dir = await mkdtemp(join(tmpdir(), "bean-asks-"));
    await writeFile(join(dir, "a.json"), JSON.stringify(raw({ asks: { for: "maybe" } })));
    expect(await loadRoutines(dir)).toEqual([raw({ asks: { for: "maybe" } })]);
  });

  it("flags a sendTo that is gone or takes no tasks", () => {
    const r = raw({ asks: { for: "accept", sendTo: "b" } });
    expect(coordinationCatalogProblems([r])).toEqual([{ routine: "a", severity: "warning", text: "sends changes to b, which doesn't exist" }]);
    expect(coordinationCatalogProblems([r, { ...cron, name: "b" }])).toEqual([{ routine: "a", severity: "error", text: "sends changes to b, which doesn't take tasks" }]);
    expect(coordinationCatalogProblems([r, { ...cron, name: "b", todoDriven: true }])).toEqual([]);
  });

  it("a draft keeps it, may change what it asks, and never sendTo", () => {
    const prior = raw({ asks: { for: "accept", sendTo: "dev" } });
    const asks = (from: Routine | undefined, over: object) => inheritRoutineFields(from, raw(over)).routine.asks;
    expect(asks(prior, { cron: "0 8 * * *" })).toEqual({ for: "accept", sendTo: "dev" });
    expect(asks(prior, { asks: { for: "accept", sendTo: "evil" } })).toEqual({ for: "accept", sendTo: "dev" });
    expect(asks(prior, { asks: { for: "read", series: true } })).toEqual({ for: "read", series: true, sendTo: "dev" });
    expect(asks(undefined, { asks: { for: "accept", sendTo: "evil" } })).toEqual({ for: "accept" });
    expect(asks(undefined, {})).toBeUndefined();
    expect(asks(prior, { asks: null })).toEqual({ for: "accept", sendTo: "dev" }); // a draft can't clear it either
    expect(inheritRoutineFields(undefined, raw({ asks: null })).routine).not.toHaveProperty("asks");
    expect(prior.asks).toEqual({ for: "accept", sendTo: "dev" });
  });
});
