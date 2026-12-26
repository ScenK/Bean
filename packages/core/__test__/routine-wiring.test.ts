// packages/core/__test__/routine-wiring.test.ts
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbFile, routinesDir } from "../src/config.js";
import { commitRunOutcome, listHandoffs } from "../src/coordination-store.js";
import { handoffHash } from "../src/handoffs.js";
import { saveRoutine, type Routine } from "../src/routine-store.js";
import { claimSchedulerLease } from "../src/scheduler-lease.js";
import { createRoutineWiring, type RoutineWiringDeps } from "../src/routine-wiring.js";
import { addTodo, claimTodo, listTodos } from "../src/todo-store.js";
import { getDispatch, openDispatch, type Dispatch } from "../src/dispatch-store.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-wiring-")); });
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

const wiring = (canSchedule: () => boolean, deliverDispatch?: RoutineWiringDeps["deliverDispatch"]) => createRoutineWiring({
  dir, builtinDir: dir, converse: async () => ({ content: "", toolCalls: [] }), getModel: () => "m",
  clis: () => [], cliModels: [], getDelegateCli: () => "", path: "", tools: [],
  canSchedule, leaseHolder: () => "me", alarm: () => {},
  ...(deliverDispatch ? { deliverDispatch } : {}),
} satisfies RoutineWiringDeps);

describe("createRoutineWiring start", () => {
  it("fails the previous holder's running todos, then starts only while the lease is held", async () => {
    await addTodo(dbFile(dir), "r", "stuck");
    await claimTodo(dbFile(dir), "r");
    const interval = vi.spyOn(globalThis, "setInterval");

    await wiring(() => false).start();
    expect((await listTodos(dbFile(dir), "r"))[0]?.status).toBe("failed");
    expect(interval).not.toHaveBeenCalled();

    const w = wiring(() => true);
    await w.start();
    expect(interval).toHaveBeenCalledTimes(1);
    w.scheduler.stop();
  });

  it("closes the previous holder's open dispatches as interrupted and delivers each once", async () => {
    const id = openDispatch(dbFile(dir), { surface: "teams", conversation: "c1", routine: "r" });
    const sent: Dispatch[] = [];
    const deliver = async (d: Dispatch) => { sent.push(d); return true; };
    // A standby never sweeps: the holder's start owns half-done hand-offs.
    await wiring(() => false, deliver).deliverDispatches();
    const w = wiring(() => true, deliver);
    await w.start();
    await w.start();
    w.scheduler.stop();
    expect(sent.map((d) => [d.id, d.status])).toEqual([[id, "interrupted"]]);
    expect(getDispatch(dbFile(dir), id)?.deliveredAt).toBeDefined();
  });
});

it("a then: check in progress outlives other delivery passes, and settles in bean.db (#1739)", async () => {
  const db = dbFile(dir);
  const go = join(dir, "go");
  const target = {
    name: "w", enabled: true, todoDriven: true, sinks: {}, steps: [{ kind: "command", command: "true" }],
    watch: { kind: "command", command: `until [ -f '${go}' ]; do /bin/sleep 0.02; done; echo '{"id":"1","text":"one"}'`, everyMinutes: 60 },
  } as Routine;
  const source = { name: "a", enabled: true, triggered: true, sinks: {}, steps: target.steps, then: [{ id: "e", target: "w", action: "check" }] } as Routine;
  for (const r of [source, target]) await saveRoutine(routinesDir(dir), r);
  claimSchedulerLease(db, "me", "test", Date.now(), 60_000);
  const w = wiring(() => true);
  // Off its timer: only the handoff polls it.
  writeFileSync(join(routinesDir(dir), ".state.json"), JSON.stringify({ w: { history: [], lastPoll: new Date().toISOString() } }));
  commitRunOutcome(db, "me", { routine: "a", runId: "r", signals: [], rejected: [], handoffs: [
    { edgeId: "e", target: "w", action: "check", definitionHash: handoffHash(source.then![0]!, target), correlationId: "c", hopCount: 1 },
  ] }, new Date());
  const row = (): unknown[] => listHandoffs(db).map((h) => [h.status, h.reason]);
  await w.scheduler.tick();
  await w.scheduler.tick();
  expect(row()).toEqual([["starting", undefined]]);
  writeFileSync(go, "");
  await vi.waitFor(() => { expect(row()).toEqual([["delivered", "first check of this source · noted 1 as already there"]]); }, 4_000);
  await w.scheduler.settle();
});
