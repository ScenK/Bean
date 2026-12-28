// A sprout's handoff carries its work along (#1780): real scheduler, host and store.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbFile, routinesDir } from "../src/config.js";
import { claimHandoff, commitRunOutcome, dueHandoffs, listHandoffs, recoverHandoffs, settleHandoffs } from "../src/coordination-store.js";
import { closeDb, openDb } from "../src/db.js";
import { firedEdges, newHandoffs } from "../src/handoffs.js";
import { saveRoutine, type Routine } from "../src/routine-store.js";
import { createRoutineWiring } from "../src/routine-wiring.js";
import { claimSchedulerLease } from "../src/scheduler-lease.js";
import { addTodo, cancelPendingTodo, claimTodo, insertTodo, listTodos, recoverInterruptedTodos, retryTodo, updateTodoStatus } from "../src/todo-store.js";
import { addVerdict, decideRunHandoffs, getWork, listWorks, markTodoRun, openLeg, openRunLegs, settleLeg, settleRunLegs, type WorkLeg } from "../src/work-store.js";

let dir: string;
let file: string;
let db: DatabaseSync;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-handoff-legs-"));
  file = dbFile(dir);
  db = openDb(file);
  claimSchedulerLease(file, "me", "test", Date.now(), 3_600_000);
});
afterEach(() => { vi.restoreAllMocks(); closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const sprout = (name: string, over: object = {}): Routine =>
  ({ name, enabled: true, cron: "0 6 1 1 *", steps: [{ kind: "command", command: "true" }], sinks: {}, ...over }) as unknown as Routine;
const queueTo = (target: string, over: object = {}) => ({ id: `q-${target}`, target, action: "queue", task: "Go on", ...over });
const startOf = (target: string, over: object = {}) => ({ id: `s-${target}`, target, action: "start", ...over });
const save = async (...all: Routine[]): Promise<void> => { for (const r of all) await saveRoutine(routinesDir(dir), r); };
const wiring = (canSchedule = true) => createRoutineWiring({
  dir, builtinDir: dir, converse: async () => ({ content: "digest", toolCalls: [] }), getModel: () => "m", clis: () => [], cliModels: [],
  getDelegateCli: () => "", path: "/usr/bin:/bin", tools: [], canSchedule: () => canSchedule, leaseHolder: () => "me", alarm: () => {},
});
const works = () => listWorks(db).items.map((w) => ({ ...w, legs: getWork(db, w.id)!.entries.filter((e): e is WorkLeg => e.kind === "leg") }));
const work = (title: string) => works().find((w) => w.title === title)!;
const path = (title: string) => work(title).legs.map((l) => `${l.routine}:${l.status}`);
/** A plain run of `source` that ended, with its handoffs in the outbox, before anything delivers them. */
const ran = (source: Routine, all: Routine[], runId: string): string => {
  const [leg] = openRunLegs(db, { routine: source.name, runId });
  settleRunLegs(db, [leg!], "ok", { runId, handoff: "pending" });
  const result = { record: { id: runId, startedAt: "", finishedAt: "", status: "ok" as const, digest: "", steps: [{ kind: "command" as const, ok: true, summary: "" }] }, digest: "", results: [] };
  commitRunOutcome(file, "me", { routine: source.name, runId, signals: [], rejected: [], handoffs: newHandoffs(source.name, firedEdges(source, result), result, undefined, all) }, new Date());
  return works().find((w) => w.legs.some((l) => l.id === leg))!.id;
};
const legsOn = (id: string) => getWork(db, id)!.entries.filter((e) => e.kind === "leg").map((e) => `${e.routine}:${e.status}`);
const now = () => new Date();

describe("then: queue", () => {
  const dev = sprout("dev", { todoDriven: true });

  it("keeps each task's work open until the run ends, then carries them all on", async () => {
    const go = join(dir, "go");
    const src = sprout("src", { todoDriven: true, then: [queueTo("dev")], steps: [{ kind: "command", command: `[ -f '${dir}/first' ] && until [ -f '${go}' ]; do /bin/sleep 0.02; done; touch '${dir}/first'` }] });
    await save(src, dev);
    for (const t of ["one", "two"]) await addTodo(file, "src", t);
    const w = wiring();
    const run = w.scheduler.runNow("src");
    await vi.waitFor(() => { expect(path("one")).toEqual(["src:ok"]); });
    expect(work("one")).toMatchObject({ state: "moving", legs: [{ payload: { handoff: "pending" } }] });
    writeFileSync(go, "");
    await run;
    await vi.waitFor(() => { expect(listHandoffs(file)).toMatchObject([{ status: "delivered" }]); });
    expect((await listTodos(file, "dev"))).toHaveLength(1);
    expect([path("one"), path("two")]).toEqual([["src:ok", "dev:queued"], ["src:ok", "dev:queued"]]);
    expect(works()).toHaveLength(2);
    await w.scheduler.runNow("dev");
    expect(works().map((x) => [x.state, x.closeReason])).toEqual([["closed", "auto"], ["closed", "auto"]]);
    await w.scheduler.settle();
  });

  it("each route hands on only the works that took it", async () => {
    const src = sprout("src", {
      todoDriven: true,
      steps: [{ kind: "command", id: "look", command: `n=$(cat '${dir}/n' 2>/dev/null || echo 0); echo $((n+1)) > '${dir}/n'; if [ $n = 0 ]; then echo 'ROUTE: ship'; elif [ $n = 1 ]; then echo 'ROUTE: fix'; else echo 'ROUTE: none'; fi`,
        route: { paths: [{ when: "ship", goto: "end" }, { when: "fix", goto: "end" }, { when: "none", goto: "quiet" }] } }],
      then: [queueTo("dev", { on: { route: "ship", stepId: "look" } }), queueTo("fixer", { on: { route: "fix", stepId: "look" } })],
    });
    await save(src, dev, sprout("fixer", { todoDriven: true }));
    for (const t of ["a", "b", "c"]) await addTodo(file, "src", t);
    const w = wiring();
    await w.scheduler.runNow("src");
    await vi.waitFor(() => { expect(listHandoffs(file).map((h) => h.status)).toEqual(["delivered", "delivered"]); });
    expect([path("a"), path("b"), path("c")]).toEqual([["src:ok", "dev:queued"], ["src:ok", "fixer:queued"], ["src:ok"]]);
    expect(work("c").state).toBe("closed");
    await w.scheduler.settle();
  });

  it("a second source merged into the waiting task adds its work; they go on, fail and retry together", async () => {
    const [a, b] = [sprout("a", { then: [queueTo("dev", { dedupeKey: "k" })] }), sprout("b", { then: [queueTo("dev", { dedupeKey: "k" })] })];
    await save(a, b, dev);
    const [wa, wb] = [ran(a, [a, b, dev], "ra"), ran(b, [a, b, dev], "rb")];
    const w = wiring();
    const pass = async () => { w.scheduler.start(); await vi.waitFor(() => { expect(dueHandoffs(file)).toEqual([]); }); };
    await pass();
    expect([legsOn(wa), legsOn(wb)]).toEqual([["a:ok", "dev:queued"], ["b:ok", "dev:queued"]]);
    const todo = (await claimTodo(file, "dev"))!;
    // Interrupted, and the result comes late: both works get it.
    db.prepare("UPDATE work_entries SET run_id = 'rd' WHERE todo_id = ?").run(todo.id);
    await recoverInterruptedTodos(file);
    expect([legsOn(wa), legsOn(wb)]).toEqual([["a:ok", "dev:interrupted"], ["b:ok", "dev:interrupted"]]);
    await updateTodoStatus(file, todo.id, "failed", "late", undefined, { runId: "rd" });
    await new Promise((r) => setTimeout(r, 2)); // a retry never starts in the same millisecond
    await retryTodo(file, todo.id);
    expect([legsOn(wa), legsOn(wb)]).toEqual([["a:ok", "dev:failed", "dev:queued"], ["b:ok", "dev:failed", "dev:queued"]]);
    await cancelPendingTodo(file, todo.id);
    expect([wa, wb].map((id) => getWork(db, id)!.work)).toMatchObject([{ ask: "stuck" }, { ask: "stuck" }]);
    w.scheduler.stop();
    await w.scheduler.settle();
  });

  it("goes on with new work when its own was closed meanwhile", async () => {
    const a = sprout("a", { then: [queueTo("dev")] });
    await save(a, dev);
    const id = ran(a, [a, dev], "ra");
    addVerdict(db, id, { action: "dismissed" });
    const w = wiring();
    await w.scheduler.tick();
    await vi.waitFor(() => { expect(dueHandoffs(file)).toEqual([]); });
    expect(legsOn(id)).toEqual(["a:ok"]);
    expect(works().find((x) => x.followsId === id)?.legs.map((l) => l.routine)).toEqual(["dev"]);
    await w.scheduler.settle();
  });
});

describe("then: start", () => {
  it("two source runs merged into one start put its leg on both works", async () => {
    const c = sprout("c", { cron: undefined, triggered: true });
    const [a, b] = [sprout("a", { then: [startOf("c")] }), sprout("b", { then: [startOf("c")] })];
    await save(a, b, c);
    const [wa, wb] = [ran(a, [a, b, c], "ra"), ran(b, [a, b, c], "rb")];
    expect([wa, wb].map((id) => getWork(db, id)!.work.state)).toEqual(["moving", "moving"]);
    const w = wiring();
    await w.scheduler.tick();
    await vi.waitFor(() => { expect([legsOn(wa), legsOn(wb)]).toEqual([["a:ok", "c:ok"], ["b:ok", "c:ok"]]); });
    expect(listHandoffs(file).map((h) => h.status).sort()).toEqual(["deduped", "delivered"]);
    expect([wa, wb].map((id) => getWork(db, id)!.work.state)).toEqual(["closed", "closed"]);
    await w.scheduler.settle();
  });

  it("only wakes a sprout that takes tasks, and a check adds no leg either", async () => {
    const [dev, look] = [sprout("dev", { todoDriven: true }), sprout("look", { cron: undefined, todoDriven: true, watch: { kind: "command", command: "echo '[]'", everyMinutes: 60 } })];
    const [a, b, idle] = [sprout("a", { then: [startOf("dev")] }), sprout("b", { then: [{ id: "k", target: "look", action: "check" }] }), sprout("idle", { then: [startOf("empty")] })];
    const all = [dev, look, a, b, idle, sprout("empty", { todoDriven: true })];
    await save(...all);
    await addTodo(file, "dev", "its own");
    const ids = [ran(a, all, "ra"), ran(b, all, "rb"), ran(idle, all, "ri")];
    const w = wiring();
    await w.scheduler.tick();
    await vi.waitFor(() => { expect(listHandoffs(file).map((h) => h.status).sort()).toEqual(["delivered", "delivered", "refused"]); });
    await vi.waitFor(() => { expect(path("its own")).toEqual(["dev:ok"]); });
    expect(ids.map(legsOn)).toEqual([["a:ok"], ["b:ok"], ["idle:ok"]]);
    expect(ids.map((id) => getWork(db, id)!.work.state)).toEqual(["closed", "closed", "closed"]);
    await w.scheduler.settle();
  });

  it("a quiet run it started changes nothing on the work, and clears only its own failure", () => {
    const [a, c] = [sprout("a", { then: [startOf("c")] }), sprout("c", { cron: undefined, triggered: true })];
    const id = ran(a, [a, c], "ra");
    const start = (runId: string) => openRunLegs(db, { routine: "c", runId, handoffs: dueHandoffs(file).map((h) => h.id) })[0]!;
    settleRunLegs(db, [start("rc")], "quiet", {});
    const leg = getWork(db, id)!.entries.at(-1) as WorkLeg;
    expect(leg).toMatchObject({ status: "quiet", payload: {} });
    expect(leg.payload.clears).toBeUndefined();
    expect(getWork(db, id)!.work.state).toBe("closed");
  });
});

describe("a handoff that doesn't arrive", () => {
  const [a, c] = [sprout("a", { then: [startOf("c")] }), sprout("c", { cron: undefined, triggered: true })];

  it("is on hold, then Stuck", () => {
    const id = ran(a, [a, c], "ra");
    const event = dueHandoffs(file)[0]!.id;
    settleHandoffs(file, "me", [event], "held", "c is paused", now());
    expect(getWork(db, id)!.work).toMatchObject({ state: "moving", onHold: { target: "c", reason: "c is paused" } });
    settleHandoffs(file, "me", [event], "refused", "held too long", now());
    expect(getWork(db, id)!.work).toMatchObject({ state: "waiting", ask: "stuck", reason: "Couldn't hand this to c: held too long" });
    expect(getWork(db, id)!.work.onHold).toBeUndefined();
  });

  it("ends as Stuck after a crash in `starting`", () => {
    const id = ran(a, [a, c], "ra");
    claimHandoff(file, "me", dueHandoffs(file)[0]!.id, now());
    recoverHandoffs(file, "me", now());
    expect(getWork(db, id)!.work).toMatchObject({ ask: "stuck", reason: "Couldn't hand this to c: interrupted while starting — not re-run automatically" });
  });

  it("one of two that waits keeps the work open while the other goes on", () => {
    const both = sprout("a", { then: [startOf("c"), startOf("d")] });
    const id = ran(both, [both, c, sprout("d")], "ra");
    const first = dueHandoffs(file).find((h) => h.target === "c")!.id;
    settleRunLegs(db, [openRunLegs(db, { routine: "c", runId: "rc", handoffs: [first] })[0]!], "ok", {});
    expect(getWork(db, id)!.work.state).toBe("moving");
    const second = dueHandoffs(file).find((h) => h.target === "d")!.id;
    settleRunLegs(db, [openRunLegs(db, { routine: "d", runId: "rd", handoffs: [second] })[0]!], "ok", {});
    expect(getWork(db, id)!.work.state).toBe("closed");
  });

  it("a crash before the run decided is Stuck for what went well", async () => {
    await addTodo(file, "a", "done");
    const todo = (await claimTodo(file, "a"))!;
    await updateTodoStatus(file, todo.id, "done", "ok", undefined, { handoff: "pending" });
    await recoverInterruptedTodos(file);
    expect(work("done")).toMatchObject({ ask: "stuck", reason: "Couldn't hand this on: its run was cut off" });
  });

  it("a failed task keeps the others from being handed on, and they say so", async () => {
    const src = sprout("src", { todoDriven: true, then: [queueTo("dev")], steps: [{ kind: "command", command: `[ -f '${dir}/x' ] && exit 1; touch '${dir}/x'` }] });
    await save(src, sprout("dev", { todoDriven: true }));
    for (const t of ["good", "bad"]) await addTodo(file, "src", t);
    const w = wiring();
    await w.scheduler.runNow("src");
    expect(existsSync(join(dir, "x"))).toBe(true);
    expect(listHandoffs(file)).toEqual([]);
    expect(work("good")).toMatchObject({ ask: "stuck", reason: "Not handed to dev: another task in the same run failed", legs: [{ status: "ok", payload: { handoff: "none" } }] });
    expect(work("bad").reason).toBeUndefined();
    expect(work("bad").legs).toMatchObject([{ status: "failed", payload: { handoff: "none" } }]);
    await w.scheduler.settle();
  });

  it("a save lost for want of the lease is Stuck", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await save(a, c);
    db.prepare("UPDATE leases SET holder = 'other'").run();
    await wiring(false).scheduler.runNow("a");
    expect(works()).toMatchObject([{ ask: "stuck", reason: "Couldn't hand this to c: this Bean wasn't running sprouts by itself at the time", legs: [{ payload: { handoff: "none" } }] }]);
  });

  /** Two tasks of one drain on one work: the first takes the route to c, the second hands nothing on. */
  const shared = async (): Promise<{ id: string; event: string }> => {
    const src = { ...a, todoDriven: true, steps: [{ id: "x", kind: "command", command: "x", route: { paths: [{ when: "ship", goto: "end" }, { when: "none", goto: "end" }] } }], then: [startOf("c", { on: { route: "ship", stepId: "x" } })] } as unknown as Routine;
    db.exec("BEGIN");
    const todos = ["one", "two"].map((text) => insertTodo(db, { routine: "a", text, work: { ref: "o/r#1", title: "Ticket" } }));
    db.exec("COMMIT");
    for (const t of todos) {
      await claimTodo(file, "a");
      markTodoRun(db, t.id, "ra");
      await updateTodoStatus(file, t.id, "done", "ok", undefined, { runId: "ra", handoff: "pending" });
    }
    const result = {
      record: { id: "ra", startedAt: "", finishedAt: "", status: "ok" as const, digest: "", steps: [{ kind: "command" as const, ok: true, summary: "" }] }, digest: "", results: [],
      tasks: todos.map((t) => ({ id: t.id, ok: true })), routes: [{ stepId: "x", route: "ship", todoId: todos[0]!.id }, { stepId: "x", route: "none", todoId: todos[1]!.id }],
    };
    const handoffs = newHandoffs("a", firedEdges(src, result), result, undefined, [src, c]);
    expect(handoffs).toMatchObject([{ todoIds: [todos[0]!.id] }]);
    commitRunOutcome(file, "me", { routine: "a", runId: "ra", signals: [], rejected: [], handoffs }, now());
    decideRunHandoffs(db, "ra", []);
    return { id: work("Ticket").id, event: dueHandoffs(file)[0]!.id };
  };

  it("counts for an earlier task whose sprout has a later leg on the same work: on its way, then arrived", async () => {
    const { id, event } = await shared();
    expect(getWork(db, id)!.work.state).toBe("moving");
    settleRunLegs(db, [openRunLegs(db, { routine: "c", runId: "rc", handoffs: [event] })[0]!], "ok", {});
    expect(legsOn(id)).toEqual(["a:ok", "a:ok", "c:ok"]);
    expect(getWork(db, id)!.work.state).toBe("closed");
  });

  it("stays Stuck for that earlier task until its sprout tries again", async () => {
    const { id, event } = await shared();
    const later = new Date(Date.now() + 1000);
    settleHandoffs(file, "me", [event], "refused", "c is off", later);
    expect(getWork(db, id)!.work).toMatchObject({ ask: "stuck", reason: "Couldn't hand this to c: c is off" });
    const again = (at: number) => () => new Date(later.getTime() + at);
    const leg = openLeg(db, id, { routine: "a", status: "running" }, again(1));
    expect(getWork(db, id)!.work.ask).toBe("stuck");
    settleLeg(db, leg, "ok", {}, again(2));
    expect(getWork(db, id)!.work.state).toBe("closed");
  });

  it("shows for a quiet run that hands on too, which otherwise leaves no work", async () => {
    const quiet = { id: "look", kind: "command", command: "echo 'ROUTE: none'", route: { paths: [{ when: "ok", goto: "end" }, { when: "none", goto: "quiet" }] } };
    await save(
      sprout("held", { steps: [quiet], then: [startOf("busy", { includeQuiet: true })] }), sprout("busy", { cron: undefined, triggered: true, requires: [{ mode: "needs", key: "go", is: "yes" }] }),
      sprout("gone", { steps: [quiet], then: [startOf("off", { includeQuiet: true })] }), sprout("off", { cron: undefined, triggered: true, enabled: false }),
      sprout("plain", { steps: [quiet], then: [startOf("off")] }),
      sprout("wake", { steps: [quiet], then: [startOf("empty", { includeQuiet: true })] }), sprout("empty", { todoDriven: true }),
    );
    const w = wiring();
    for (const r of ["held", "gone", "plain", "wake"]) await w.scheduler.runNow(r);
    await vi.waitFor(() => { expect(listHandoffs(file).map((h) => `${h.source}:${h.status}`).sort()).toEqual(["gone:refused", "held:held", "wake:refused"]); });
    expect(works().map((x) => [x.routine, x.state, x.onHold?.target ?? x.reason]).sort()).toEqual([["gone", "waiting", "Couldn't hand this to off: off is off"], ["held", "moving", "busy"]]);
    await w.scheduler.settle();
  });

  it("a quiet run whose handoff couldn't be saved is Stuck", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await save({ ...a, then: [startOf("c", { includeQuiet: true })], steps: [{ id: "look", kind: "command", command: "echo 'ROUTE: none'", route: { paths: [{ when: "ok", goto: "end" }, { when: "none", goto: "quiet" }] } }] } as unknown as Routine, c);
    db.prepare("UPDATE leases SET holder = 'other'").run();
    await wiring(false).scheduler.runNow("a");
    expect(works()).toMatchObject([{ ask: "stuck", legs: [{ status: "quiet", payload: { handoff: "none" } }] }]);
  });

  it("a run that hands nothing on closes its work", () => {
    const [leg] = openRunLegs(db, { routine: "a", runId: "r" });
    settleRunLegs(db, [leg!], "ok", { runId: "r", handoff: "pending" });
    expect(works()[0]!.state).toBe("moving");
    decideRunHandoffs(db, "r", []);
    expect(works()[0]).toMatchObject({ state: "closed", closeReason: "auto" });
  });
});
