import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitRunOutcome, dueHandoffs, enqueueHandoffTodo } from "../src/coordination-store.js";
import { closeDb, openDb } from "../src/db.js";
import { claimSchedulerLease } from "../src/index.js";
import { runRoutine } from "../src/routine-runner.js";
import type { Routine } from "../src/routine-store.js";
import {
  addTodo, cancelPendingTodo, claimAnswers, claimTodo, claimTodoById, clearFinishedTodos, deleteTodo, deleteTodosForRoutine, dropPendingTodos,
  ENDED_BEFORE_RUN, getTodo, listTodos, queueTodoDispatch, recoverInterruptedTodos, releaseTodo, renameTodosRoutine, retryTodo, updateTodoStatus,
} from "../src/todo-store.js";
import { addVerdict, bindWork, getWork, listWorks, openLeg, sproutWorkProject, TASK_TITLE_MAX, type WorkLeg } from "../src/work-store.js";

let dir: string;
let file: string;
let db: DatabaseSync;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-todo-legs-"));
  file = join(dir, "bean.db");
  db = openDb(file);
});
afterEach(() => { closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const workOf = (todoId: string, nth = -1): string =>
  (db.prepare("SELECT work_id FROM work_entries WHERE todo_id = ? ORDER BY rowid").all(todoId) as { work_id: string }[]).at(nth)!.work_id;
/** The todo's leg statuses as stored, oldest first. No repair. */
const legs = (todoId: string): string[] =>
  (db.prepare("SELECT status FROM work_entries WHERE todo_id = ? ORDER BY rowid").all(todoId) as { status: string }[]).map((r) => r.status);
const lastLeg = (todoId: string): WorkLeg => getWork(db, workOf(todoId))!.entries.at(-1) as WorkLeg;
const count = (table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const dropLegs = (): void => { db.exec("DELETE FROM work_entries; DELETE FROM works"); };

describe("queueing", () => {
  it("makes each todo a new work titled with its first line, a member's too", async () => {
    const a = await addTodo(file, "q", `  ${"é".repeat(200)}\nmore`, undefined, undefined, undefined, "Bean");
    const b = await addTodo(file, "q", "same\r\ntext", undefined, undefined, "user-a");
    expect(legs(a.id)).toEqual(["queued"]);
    expect(getWork(db, workOf(a.id))!.work).toMatchObject({ title: "é".repeat(TASK_TITLE_MAX), project: "Bean", routine: "q", state: "moving" });
    expect(getWork(db, workOf(b.id))!.work.title).toBe("same");
    expect(getWork(db, workOf(b.id))!.work.project).toBeUndefined();
    expect(workOf(a.id)).not.toBe(workOf(b.id));
  });

  it("queueTodoDispatch adds a leg, but none for an answer", () => {
    const task = queueTodoDispatch(file, { routine: "q", text: "task", project: "Bean" }, { surface: "desktop" });
    const answer = queueTodoDispatch(file, { routine: "plain", text: "yes", answer: true }, { surface: "discord" });
    expect(getWork(db, workOf(task.todo.id))!.work.project).toBe("Bean");
    expect(legs(answer.todo.id)).toEqual([]);
    expect(count("works")).toBe(1);
  });

  it("a queued handoff brings its leg; a merged one adds none", () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    claimSchedulerLease(file, "me", "test", now.getTime(), 3_600_000);
    const put = (runId: string) => commitRunOutcome(file, "me", {
      routine: "src", runId, signals: [], rejected: [],
      handoffs: [{ edgeId: "e", target: "dev", action: "queue", task: "Fix it", dedupeKey: "k", createdBy: "user-a", definitionHash: "h", correlationId: "c", hopCount: 1 }],
    }, now);
    put("r1");
    expect(enqueueHandoffTodo(file, "me", dueHandoffs(file)[0]!, now, "Bean")).toBe("queued");
    put("r2");
    expect(enqueueHandoffTodo(file, "me", dueHandoffs(file)[0]!, now, "Bean")).toBe("deduped");
    const items = listWorks(db);
    expect(items).toMatchObject([{ title: "Fix it", project: "Bean", routine: "dev" }]);
    expect(getWork(db, items[0]!.id)!.entries).toMatchObject([{ status: "queued", routine: "dev" }]);
  });

  it("a leg that can't be saved leaves no todo, dispatch or settled handoff behind", async () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    claimSchedulerLease(file, "me", "test", now.getTime(), 3_600_000);
    commitRunOutcome(file, "me", {
      routine: "src", runId: "r", signals: [], rejected: [],
      handoffs: [{ edgeId: "e", target: "dev", action: "queue", task: "Fix it", definitionHash: "h", correlationId: "c", hopCount: 1 }],
    }, now);
    db.exec("CREATE TRIGGER no_legs BEFORE INSERT ON work_entries BEGIN SELECT RAISE(ABORT, 'no legs'); END");
    await expect(addTodo(file, "q", "a")).rejects.toThrow("no legs");
    expect(() => queueTodoDispatch(file, { routine: "q", text: "b" }, { surface: "desktop" })).toThrow("no legs");
    expect(() => enqueueHandoffTodo(file, "me", dueHandoffs(file)[0]!, now)).toThrow("no legs");
    expect([count("todos"), count("works"), count("sprout_dispatches")]).toEqual([0, 0, 0]);
    expect(dueHandoffs(file)).toHaveLength(1);
  });
});

describe("claiming and settling", () => {
  it.each([["claimTodo", () => claimTodo(file, "q", "Bean")], ["claimTodoById", (id: string) => claimTodoById(file, id, "Bean")]] as const)(
    "%s runs the leg, and gives a todo from an older build one", async (_n, claim) => {
      const a = await addTodo(file, "q", "a");
      await claim(a.id);
      expect(legs(a.id)).toEqual(["running"]);
      const old = await addTodo(file, "q", "old");
      dropLegs();
      await claim(old.id);
      expect(legs(old.id)).toEqual(["running"]);
      expect(getWork(db, workOf(old.id))!.work).toMatchObject({ title: "old", project: "Bean" });
    });

  it("releaseTodo queues the leg again; claimAnswers runs a leg but never makes one", async () => {
    const a = await addTodo(file, "q", "a");
    const { todo } = queueTodoDispatch(file, { routine: "q", text: "yes", answer: true }, { surface: "discord" });
    await claimAnswers(file, "q", 5);
    expect([legs(a.id), legs(todo.id)]).toEqual([["running"], []]);
    await releaseTodo(file, a.id, "back");
    await releaseTodo(file, todo.id, "back");
    expect([legs(a.id), legs(todo.id)]).toEqual([["queued"], []]);
    await updateTodoStatus(file, a.id, "done"); // no longer running: nothing to hand back
    await releaseTodo(file, a.id, "back");
    expect(legs(a.id)).toEqual(["ok"]);
  });

  it.each([
    ["done", "all good", "ok", "closed"], ["failed", "boom", "failed", "waiting"], ["failed", "needs attention: look", "needs-attention", "waiting"],
    ["failed", "Stopped by you", "stopped", "waiting"],
  ] as const)("%s with %j settles it as %s", async (status, summary, leg, state) => {
    const a = await addTodo(file, "q", "a", undefined, undefined, "user-a");
    await claimTodo(file, "q");
    await updateTodoStatus(file, a.id, status, summary);
    expect(legs(a.id)).toEqual([leg]);
    expect(getWork(db, workOf(a.id))!.work.state).toBe(state);
  });

  it("nine tasks, one failure: eight ok legs and one failed, each settled when its task ends", async () => {
    for (let i = 1; i <= 9; i++) await addTodo(file, "q", `task ${i}`);
    const ids = (await listTodos(file, "q")).map((t) => t.id);
    const seen: string[][] = [];
    const routine = { name: "q", enabled: true, todoDriven: true, steps: [{ kind: "command", command: "x" }], sinks: {} } as unknown as Routine;
    await runRoutine(routine, {
      chat: async () => ({ content: "digest" }), model: "m", tools: [], findSkill: () => undefined, delegate: async () => ({ ok: true, output: "" }),
      command: async () => {
        seen.push(ids.map((id) => legs(id)[0]!));
        return { exitCode: seen.length === 4 ? 1 : 0, output: `out ${seen.length}` };
      },
      todos: { claim: (r: string) => claimTodo(file, r), setStatus: (id: string, s: "done" | "failed" | "running" | "pending", sum?: string) => updateTodoStatus(file, id, s, sum) },
    } as unknown as Parameters<typeof runRoutine>[1]);
    const final = ids.map((_, i) => (i === 3 ? "failed" : "ok"));
    expect(seen).toEqual(ids.map((_, turn) => ids.map((__, i) => (i < turn ? final[i] : i === turn ? "running" : "queued"))));
    expect(ids.map((id) => legs(id))).toEqual(final.map((s) => [s]));
    expect(listWorks(db).filter((w) => w.state === "waiting").map((w) => w.title)).toEqual(["task 4"]);
  });

  it("a restart interrupts running legs, also of a todo deleted mid-run, and leaves the rest", async () => {
    const [done, gone, cut, waiting] = [await addTodo(file, "q", "1"), await addTodo(file, "q", "2"), await addTodo(file, "q", "3"), await addTodo(file, "q", "4")];
    for (let i = 0; i < 3; i++) await claimTodo(file, "q");
    await updateTodoStatus(file, done.id, "done");
    await deleteTodo(file, gone.id);
    expect(legs(gone.id)).toEqual(["running"]);
    expect(await recoverInterruptedTodos(file)).toBe(1);
    expect([done, gone, cut, waiting].map((t) => legs(t.id)[0])).toEqual(["ok", "interrupted", "interrupted", "queued"]);
  });
});

describe("queue edits", () => {
  it("retry adds a leg on the same work and keeps the author", async () => {
    const a = await addTodo(file, "q", "a", undefined, undefined, "user-a");
    await claimTodo(file, "q");
    await updateTodoStatus(file, a.id, "failed", "boom");
    await retryTodo(file, a.id);
    expect(legs(a.id)).toEqual(["failed", "queued"]);
    expect(workOf(a.id, 0)).toBe(workOf(a.id));
    expect(getTodo(file, a.id)?.createdBy).toBe("user-a");
    await claimTodo(file, "q");
    await updateTodoStatus(file, a.id, "done");
    expect(getWork(db, workOf(a.id))!.work.state).toBe("closed");
    await expect(retryTodo(file, a.id)).rejects.toThrow("only failed todos");
    expect(legs(a.id)).toEqual(["failed", "ok"]);
  });

  it.each([undefined, "o/r#1"])("retrying a task whose work was closed starts one that follows it (ref %s)", async (ref) => {
    const a = await addTodo(file, "q", "a", undefined, undefined, undefined, "Bean");
    if (ref) db.prepare("INSERT INTO work_refs (ref, work_id) VALUES (?, ?)").run(ref, workOf(a.id));
    await claimTodo(file, "q");
    await updateTodoStatus(file, a.id, "failed", "boom");
    addVerdict(db, workOf(a.id), { action: "dismissed" });
    await retryTodo(file, a.id);
    const next = getWork(db, workOf(a.id))!;
    expect(next.work).toMatchObject({ followsId: workOf(a.id, 0), title: "a", project: "Bean", state: "moving" });
    expect(next.refs).toEqual(ref ? [{ ref }] : []);
  });

  it("removing a queued task cancels its leg with a reason", async () => {
    const add = (r: string, by?: string) => addTodo(file, r, "x", undefined, undefined, by);
    const mine = await add("q", "user-a");
    expect(await cancelPendingTodo(file, mine.id, "user-b")).toBe(false);
    expect(legs(mine.id)).toEqual(["queued"]);
    await cancelPendingTodo(file, mine.id, "user-a");
    const deleted = await add("q");
    await deleteTodo(file, deleted.id);
    const ended = await add("ends");
    await dropPendingTodos(file, "ends");
    const running = await add("gone");
    await claimTodo(file, "gone");
    const orphan = await add("gone", "user-a");
    await deleteTodosForRoutine(file, "gone");
    expect([mine, deleted, ended, orphan].map((t) => [legs(t.id)[0], lastLeg(t.id).payload.problem])).toEqual([
      ["cancelled", "Removed from the queue"], ["cancelled", "Removed from the queue"], ["cancelled", ENDED_BEFORE_RUN], ["cancelled", "The sprout was deleted"],
    ]);
    expect(legs(running.id)).toEqual(["running"]);
    await updateTodoStatus(file, running.id, "done"); // its run still settles it
    expect(legs(running.id)).toEqual(["ok"]);
  });

  it("clearing finished tasks changes no leg; a rename takes the legs along", async () => {
    const a = await addTodo(file, "q", "a");
    await claimTodo(file, "q");
    await updateTodoStatus(file, a.id, "failed", "boom");
    await clearFinishedTodos(file, "q");
    const b = await addTodo(file, "q", "b");
    await renameTodosRoutine(file, "q", "new");
    expect([a, b].map((t) => [lastLeg(t.id).status, lastLeg(t.id).routine])).toEqual([["failed", "new"], ["queued", "new"]]);
  });
});

describe("repair before listing", () => {
  it("catches up with what an older build did to the todos", async () => {
    const [gone, done, failed, waiting] = [await addTodo(file, "q", "1"), await addTodo(file, "q", "2"), await addTodo(file, "q", "3"), await addTodo(file, "q", "4")];
    const at = "2026-12-20T10:00:00.000Z";
    db.prepare("DELETE FROM todos WHERE id = ?").run(gone.id);
    db.prepare("UPDATE todos SET status = 'done', finished_at = ? WHERE id = ?").run(at, done.id);
    db.prepare("UPDATE todos SET status = 'failed', finished_at = ?, result_summary = 'interrupted' WHERE id = ?").run(at, failed.id);
    expect(listWorks(db).filter((w) => w.state === "waiting").map((w) => w.title).sort()).toEqual(["1", "3"]);
    expect([gone, done, failed, waiting].map((t) => legs(t.id)[0])).toEqual(["cancelled", "ok", "interrupted", "queued"]);
    expect(lastLeg(done.id).finishedAt).toBe(at);
  });

  it("works inside the caller's transaction, and leaves a leg without a todo alone", () => {
    const w = bindWork(db, { title: "run" });
    openLeg(db, w.id, { routine: "a" });
    const lost = bindWork(db, { title: "lost" });
    openLeg(db, lost.id, { routine: "a", todoId: "nope" });
    db.exec("BEGIN IMMEDIATE");
    expect(getWork(db, lost.id)!.work).toMatchObject({ ask: "stuck", reason: "Its task is no longer in the queue" });
    expect(db.isTransaction).toBe(true);
    db.exec("COMMIT");
    expect(getWork(db, w.id)!.work.state).toBe("moving");
  });
});

it("a sprout's project is its first step folder in a registered project", async () => {
  const save = (steps: object[]) => writeFileSync(join(dir, "routines", "q.json"), JSON.stringify({ name: "q", enabled: true, cron: "0 9 * * *", steps, sinks: {} }));
  const step = (project?: string) => ({ kind: "delegate", instruction: "x", ...(project ? { project } : {}) });
  mkdirSync(join(dir, "routines"));
  writeFileSync(join(dir, "projects.json"), JSON.stringify([{ name: "A", path: "/w/a" }, { name: "B", path: "/w/b" }]));
  save([step(), step("/elsewhere"), step("/w/b/sub"), step("/w/a")]);
  expect(await sproutWorkProject(dir, "q")).toBe("B");
  save([step("/elsewhere")]);
  expect(await sproutWorkProject(dir, "q")).toBeUndefined();
  expect(await sproutWorkProject(dir, "missing")).toBeUndefined();
  save([step("/w/a")]);
  writeFileSync(join(dir, "projects.json"), JSON.stringify([{ name: "broken" }]));
  expect(await sproutWorkProject(dir, "q")).toBeUndefined();
});
