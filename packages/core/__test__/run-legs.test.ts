import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbFile, routinesDir, routineStateFile } from "../src/config.js";
import { closeDb, openDb } from "../src/db.js";
import { createRoutineHost, type RoutineHostDeps } from "../src/routine-host.js";
import { loadRoutineStates, saveRoutine, type Routine } from "../src/routine-store.js";
import { createRoutineWiring } from "../src/routine-wiring.js";
import { addTodo, claimTodo, getTodo, recoverInterruptedTodos, retryTodo } from "../src/todo-store.js";
import { addVerdict, getWork, listWorks, openRunLegs, settleRunLegs, type WorkEntry, type WorkLeg } from "../src/work-store.js";

let dir: string;
let file: string;
let db: DatabaseSync;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-run-legs-"));
  file = dbFile(dir);
  db = openDb(file);
});
afterEach(() => { vi.restoreAllMocks(); closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const plain = (over: Partial<Routine> = {}): Routine =>
  ({ name: "p", enabled: true, cron: "0 6 * * *", steps: [{ kind: "command", command: "check" }], sinks: {}, ...over }) as Routine;
/** A route step whose output picks how the run ends: "ok" or "quiet". */
const routed = plain({ steps: [{ kind: "command", id: "look", command: "x", route: { paths: [{ when: "ok", goto: "end" }, { when: "none", goto: "quiet" }] } }] } as Partial<Routine>);
const queue = plain({ name: "q", todoDriven: true });

const host = (commandStep: RoutineHostDeps["commandStep"], over: Partial<RoutineHostDeps> = {}) => createRoutineHost({
  dir, converse: async () => ({ content: "digest", toolCalls: [] }), getModel: () => "m",
  delegateStep: async () => ({ output: "" }), commandStep, tools: [], loadSkills: async () => [], memories: async () => [], ...over,
});
const says = (output: string, exitCode = 0) => host(async () => ({ exitCode, output }));
let ok: ReturnType<typeof host>, quiet: typeof ok, failing: typeof ok;
beforeEach(() => { ok = says("ROUTE: ok"); quiet = says("ROUTE: none"); failing = says("boom", 1); });
const works = () => listWorks(db).map((w) => ({ ...w, legs: getWork(db, w.id)!.entries.filter((e: WorkEntry): e is WorkLeg => e.kind === "leg") }));
const summary = () => works().map((w) => [w.state, w.ask ?? w.closeReason, w.legs.map((l) => l.status)]);
/** A command step that waits, and the way to end it. */
const hanging = () => {
  let finish!: (r: { exitCode: number; output: string }) => void;
  const started = vi.fn();
  const step = () => { started(); return new Promise<{ exitCode: number; output: string }>((r) => { finish = r; }); };
  return { step, started, finish: (output: string, exitCode = 0) => finish({ exitCode, output }) };
};

describe("a plain run", () => {
  it("has a running leg from before its first step, settled with its run, steps and report", async () => {
    const seen: unknown[] = [];
    const h = host(async () => { seen.push(...summary()); return { exitCode: 0, output: "all good" }; });
    const { record } = await h.runOneRoutine(plain());
    expect(seen).toEqual([["moving", undefined, ["running"]]]);
    const [w] = works();
    expect(w).toMatchObject({ state: "closed", closeReason: "auto", routine: "p" });
    expect(w!.title).toMatch(/^p · \w{3} \d{1,2}, \d{4}$/);
    expect(w!.legs).toMatchObject([{ status: "ok", runId: record.id, payload: { summary: record.digest, outline: [{ who: "command", label: "check", ok: true, verdict: "PASS" }] } }]);
  });

  it("settles when it throws or is stopped", async () => {
    await expect(host(async () => ({ exitCode: 0, output: "" }), { loadSkills: async () => { throw new Error("no skills"); } }).runOneRoutine(plain())).rejects.toThrow("no skills");
    expect(works()[0]!.legs).toMatchObject([{ status: "failed", payload: { summary: "no skills" } }]);
    const ctl = new AbortController();
    await host(async () => { ctl.abort(); throw new Error("killed"); }).runOneRoutine(plain({ name: "s" }), undefined, ctl.signal);
    expect(works().find((w) => w.routine === "s")!.legs.map((l) => l.status)).toEqual(["stopped"]);
  });

  it("leaves nothing when it is quiet, and runs even when its work can't be written", async () => {
    await quiet.runOneRoutine(routed);
    expect(works()).toEqual([]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.exec("CREATE TRIGGER no_legs BEFORE INSERT ON work_entries BEGIN SELECT RAISE(ABORT, 'no legs'); END");
    expect((await ok.runOneRoutine(routed)).record.status).toBe("ok");
    expect(works()).toEqual([]);
  });

  it.each(["quiet", "ok"] as const)("five failures are one open work, and the next %s run closes it", async (last) => {
    for (let i = 0; i < 5; i++) await failing.runOneRoutine(routed);
    expect(summary()).toEqual([["waiting", "stuck", Array(5).fill("failed")]]);
    db.prepare("UPDATE works SET title = 'p · an older day'").run();
    await (last === "ok" ? ok : quiet).runOneRoutine(routed);
    expect(summary()).toEqual([["closed", "auto", [...Array(5).fill("failed"), last]]]);
    expect(works()[0]!.title).toMatch(/^p · /);
    await failing.runOneRoutine(routed);
    expect(works()).toHaveLength(2);
  });

  it("joins only its own failure: not a task's, a ref's, another sprout's or a reopened work", async () => {
    const task = await addTodo(file, "p", "left from when it took tasks");
    await claimTodo(file, "p");
    await recoverInterruptedTodos(file);
    expect(getTodo(file, task.id)?.status).toBe("failed");
    await failing.runOneRoutine(plain({ name: "other" }));
    await failing.runOneRoutine(plain());
    const mine = works().find((w) => w.routine === "p" && w.legs[0]!.todoId === undefined)!;
    db.prepare("INSERT INTO work_refs (ref, work_id) VALUES ('o/r#1', ?)").run(mine.id);
    await failing.runOneRoutine(plain());
    expect(works()).toHaveLength(4);
    db.exec("DELETE FROM work_entries; DELETE FROM works; DELETE FROM work_refs");
    await ok.runOneRoutine(plain());
    addVerdict(db, works()[0]!.id, { action: "reopened" });
    await ok.runOneRoutine(plain());
    expect(works().map((w) => w.legs.length)).toEqual([1, 1]);
  });

  it("a quiet run after a send-back asks to be accepted, not closed", () => {
    let clock = Date.parse("2026-12-27T12:00:00.000Z");
    const now = () => new Date((clock += 1000));
    const start = () => openRunLegs(db, { routine: "p", runId: "r" }, now)[0]!;
    settleRunLegs(db, [start()], "failed", {}, now);
    const running = start();
    addVerdict(db, works()[0]!.id, { action: "sent-back", to: "dev" }, now);
    settleRunLegs(db, [running], "failed", {}, now);
    settleRunLegs(db, [start()], "quiet", {}, now);
    expect(summary()).toEqual([["waiting", "accept", ["failed", "failed", "quiet"]]]);
  });
});

describe("a drain", () => {
  it("that finds nothing opens no work", async () => {
    await ok.runOneRoutine(queue);
    expect(works()).toEqual([]);
  });

  it("gives each task its run, whole report and rounds, at most 40 steps", async () => {
    await addTodo(file, "q", "a");
    let n = 0;
    const long = "x".repeat(500);
    const h = host(async () => ({ exitCode: ++n % 2 === 0 && n < 6 ? 1 : 0, output: long }));
    const gated = { ...queue, steps: [{ kind: "command", id: "fix", command: "f" }, { kind: "command", id: "test", command: "t", gate: { onFail: { goto: "fix", maxRounds: 5 } } }] } as Routine;
    const { record } = await h.runOneRoutine(gated);
    const leg = works()[0]!.legs[0]!;
    expect(leg).toMatchObject({ status: "ok", runId: record.id });
    expect(leg.payload.summary).toContain(long);
    expect(leg.payload.outline!.map((s) => [s.label, s.verdict, s.round])).toEqual([
      ["fix", "PASS", 1], ["test", "FAIL", 1], ["fix", "PASS", 2], ["test", "FAIL", 2], ["fix", "PASS", 3], ["test", "PASS", 3],
    ]);
    await ok.runOneRoutine(plain({ steps: Array.from({ length: 45 }, (_, i) => ({ kind: "command", command: `c${i}` })) as Routine["steps"] }));
    const outline = works().find((w) => w.routine === "p")!.legs[0]!.payload.outline!;
    expect([outline.length, outline.at(-1)!.label]).toEqual([40, "c44"]);
  });

  it("that takes a retried task again keeps the first try as it ended", async () => {
    const [a] = [await addTodo(file, "q", "a"), await addTodo(file, "q", "b")];
    const outputs = [["boom", 1], ["b done", 0], ["a done", 0]] as const;
    let n = 0;
    const h = host(async () => {
      if (n === 1) await retryTodo(file, a.id); // while the same drain is on the next task
      const [output, exitCode] = outputs[n++]!;
      return { output, exitCode };
    });
    const { record } = await h.runOneRoutine(queue);
    expect(n).toBe(3);
    const legs = works().flatMap((w) => w.legs).filter((l) => l.todoId === a.id);
    expect(legs.map((l) => [l.runId, l.status, l.payload.summary!.split("\n")[0]])).toEqual([[record.id, "failed", "boom"], [record.id, "ok", "a done"]]);
  });

  it("that throws fails the task it had claimed", async () => {
    const t = await addTodo(file, "q", "a");
    const h = host(async () => ({ exitCode: 0, output: "" }), { onStatus: (e) => { if (e.type === "step") throw new Error("ui gone"); } });
    await expect(h.runOneRoutine(queue)).rejects.toThrow("ui gone");
    expect(getTodo(file, t.id)).toMatchObject({ status: "failed", resultSummary: "ui gone" });
    expect(works()[0]!.legs.map((l) => l.status)).toEqual(["failed"]);
  });
});

describe("recovery", () => {
  const wiring = (canSchedule: boolean) => createRoutineWiring({
    dir, builtinDir: dir, converse: async () => ({ content: "", toolCalls: [] }), getModel: () => "m", clis: () => [], cliModels: [],
    getDelegateCli: () => "", path: "/usr/bin:/bin", tools: [], canSchedule: () => canSchedule, leaseHolder: () => "me", alarm: () => {},
  });

  it("interrupts what was cut off, one leg each, and a late result replaces only its own", async () => {
    const [done, cut] = [await addTodo(file, "q", "done"), await addTodo(file, "q", "cut")];
    const [task, run] = [hanging(), hanging()];
    await ok.runOneRoutine(queue, await claimTodo(file, "q"));
    const drain = host(task.step).runOneRoutine(queue, await claimTodo(file, "q"));
    const single = host(run.step).runOneRoutine(plain());
    await vi.waitFor(() => { expect(task.started).toHaveBeenCalled(); expect(run.started).toHaveBeenCalled(); });

    await wiring(false).start(); // another core: it knows of no live run
    const legsOf = (id?: string) => works().flatMap((w) => w.legs).filter((l) => l.todoId === id).map((l) => l.status);
    expect([legsOf(done.id), legsOf(cut.id), legsOf()]).toEqual([["ok"], ["interrupted"], ["interrupted"]]);

    await retryTodo(file, cut.id);
    const [newer] = openRunLegs(db, { routine: "p", runId: "newer" });
    task.finish("late");
    run.finish("late");
    await Promise.all([drain, single]);
    expect(legsOf(cut.id)).toEqual(["ok", "queued"]);
    expect(getTodo(file, cut.id)?.status).toBe("pending");
    expect(works().flatMap((w) => w.legs).filter((l) => l.routine === "p").map((l) => [l.id === newer, l.status])).toEqual([[false, "ok"], [true, "running"]]);
  });

  it("a late result replaces the interrupted leg of a task nobody retried", async () => {
    const t = await addTodo(file, "q", "a");
    const step = hanging();
    const drain = host(step.step).runOneRoutine(queue);
    await vi.waitFor(() => { expect(step.started).toHaveBeenCalled(); });
    await recoverInterruptedTodos(file);
    step.finish("late");
    await drain;
    expect(getTodo(file, t.id)?.status).toBe("done");
    expect(summary()).toEqual([["closed", "auto", ["ok"]]]);
  });

  it("leaves this process's own runs alone, and a run without the lease settles its legs", async () => {
    const block = `until [ -f '${join(dir, "go")}' ]; do /bin/sleep 0.02; done`;
    const go = plain({ steps: [{ kind: "command", command: block }] });
    await saveRoutine(routinesDir(dir), go);
    await saveRoutine(routinesDir(dir), { ...go, name: "q", todoDriven: true });
    await addTodo(file, "q", "a");
    const w = wiring(false);
    const runs = [w.scheduler.runNow("p"), w.scheduler.runNow("q")];
    await vi.waitFor(() => { expect(summary().flatMap((s) => s[2])).toEqual(["running", "running"]); });
    await vi.waitFor(() => { expect(w.host.liveRunIds()).toHaveLength(2); });
    await w.start();
    expect(summary().flatMap((s) => s[2])).toEqual(["running", "running"]);
    writeFileSync(join(dir, "go"), "");
    await Promise.all(runs);
    expect(summary()).toEqual([["closed", "auto", ["ok"]], ["closed", "auto", ["ok"]]]);
    expect(w.host.liveRunIds()).toEqual([]);
    expect(Object.keys(await loadRoutineStates(routineStateFile(dir))).sort()).toEqual(["p", "q"]);
  });
});

describe("what a sprout asks for (#1781)", () => {
  it("a leg keeps what its run was admitted with", async () => {
    const h = hanging();
    const routine = plain({ asks: { for: "accept", sendTo: "q" } });
    const run = host(h.step).runOneRoutine(routine);
    await vi.waitFor(() => expect(h.started).toHaveBeenCalled());
    routine.asks = { for: "close" }; // edited while it runs
    h.finish("done");
    await run;
    expect(works()).toMatchObject([{ state: "waiting", ask: "accept", legs: [{ payload: { asks: "accept" } }] }]);
    expect(works()[0]!.legs[0]!.payload).not.toHaveProperty("sendTo");
  });

  it("a queued task takes it when its run starts, not when it was queued", async () => {
    await addTodo(file, "q", "Fix it");
    expect(works()[0]!.legs[0]!.payload).not.toHaveProperty("asks");
    await ok.runOneRoutine({ ...queue, asks: { for: "read", series: true } });
    expect(works()).toMatchObject([{ state: "waiting", ask: "read", legs: [{ payload: { asks: "read", series: true } }] }]);
  });

  it("a malformed value counts as nothing declared", async () => {
    await ok.runOneRoutine(plain({ asks: { for: "maybe" } } as unknown as Partial<Routine>));
    expect(summary()).toEqual([["closed", "auto", ["ok"]]]);
  });
});
