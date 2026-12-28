import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dbFile, workFilesDir } from "../src/config.js";
import { closeDb, openDb } from "../src/db.js";
import type { Routine } from "../src/routine-store.js";
import { insertTodo, listTodos } from "../src/todo-store.js";
import { workRunAct, type WorkRunDeps } from "../src/work-actions.js";
import { storeFile } from "../src/work-files.js";
import {
  addQuestion, addVerdict, bindWork, entriesOf, handTodoOn, markTodoRun, openLeg, openRunLegs, openWorkFor, queueTodoLeg, sendLegs, settleLeg, settleQuestion, settleRunLegs, settleTodoLeg,
  startTodoLeg, type LegAsk, type SettledLegStatus,
} from "../src/work-store.js";
import { WORK_CHANGED, workAct, workGet, type WorkFacts, type WorkRecordAction } from "../src/work-view.js";

let dir: string;
let db: DatabaseSync;
let clock: number;
const sprout = (name: string, sendTo?: string): Routine => ({
  name, enabled: true, cron: "0 9 * * *", todoDriven: true, steps: [{ kind: "chat", instruction: "a" }], sinks: {}, ...(sendTo ? { asks: { for: "accept", sendTo } } : {}),
}) as Routine;
const facts: WorkFacts = { routines: [sprout("check", "dev"), sprout("dev"), sprout("docs")], signals: [], groups: [], running: () => undefined };
/** Every write is one second after the last. */
const now = () => new Date((clock += 1000));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-work-combine-"));
  db = openDb(dbFile(dir));
  clock = Date.parse("2026-12-27T12:00:00.000Z");
});
afterEach(() => { closeDb(dbFile(dir)); rmSync(dir, { recursive: true, force: true }); });

const make = (title: string, more: Partial<Parameters<typeof bindWork>[1]> = {}) => bindWork(db, { title, ...more }, now).id;
const run = (work: string, routine: string, asks?: LegAsk, status: SettledLegStatus = "ok") => {
  const leg = openLeg(db, work, { routine, status: "running", ...(asks ? { asks } : {}) }, now);
  settleLeg(db, leg, status, {}, now);
  return leg;
};
const act = (id: string, action: WorkRecordAction) => workAct(dir, id, action, facts, now);
const combine = (id: string, into: string) => act(id, { kind: "combine", into });
const get = (id: string) => { const d = workGet(dir, id, facts, new Date(clock)); if ("gone" in d) throw new Error("gone"); return d; };
const state = (id: string) => { const { work: w } = get(id); return [w.state, w.ask ?? w.closeReason].filter(Boolean).join(":"); };
const ask = (work: string) => addQuestion(db, work, { title: "Q", questions: [{ text: "?", options: ["a", "b"] }] }, { routine: "check" }, now);
const tables = () => ["works", "work_refs", "work_entries", "work_files"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all());

describe("combine (#1794)", () => {
  it("shows an unlinked run and its ticket as one path with its files, refs and children; the old id opens it", () => {
    const loose = make("check · Dec 27", { ref: "o/r#9", url: "https://x/9", project: "P" });
    const first = run(loose, "check", "pass");
    mkdirSync(workFilesDir(dir), { recursive: true });
    writeFileSync(join(workFilesDir(dir), "t"), "x");
    storeFile(db, first, { path: join(workFilesDir(dir), "t"), name: "a.md", kind: "md", bytes: 1 });
    const child = make("Child", { ref: "o/r#3", parent: { ref: "o/r#9", title: "" } });
    const ticket = make("Fix login", { ref: "o/r#1" });
    const second = run(ticket, "dev", "accept");
    const times = [...entriesOf(db, loose), ...entriesOf(db, ticket)].map((e) => [e.id, e.startedAt, e.finishedAt]);

    expect(get(loose).work.combinable).toBe(true);
    expect(combine(loose, ticket)).toMatchObject({ ok: true, work: { id: ticket, title: "Fix login", ref: "o/r#1", project: "P", ask: "accept", entryId: second } });
    const d = get(loose);
    expect(d).toMatchObject({ work: { id: ticket }, files: [{ name: "a.md", entryId: first }], children: [{ id: child }] });
    expect(d.entries.map((e) => [e.id, e.startedAt, e.finishedAt])).toEqual(times);
    expect(openWorkFor(db, "o/r#9")).toBe(ticket);
    expect(db.prepare("SELECT state, ask, close_reason, combined_into FROM works WHERE id = ?").get(loose)).toEqual({ state: "closed", ask: null, close_reason: "combined", combined_into: ticket });

    // Again changes nothing; the old id can't be opened again or act for the other work.
    const after = tables();
    expect(combine(loose, ticket)).toMatchObject({ ok: true, work: { id: ticket } });
    expect(act(loose, { kind: "reopen" })).toMatchObject({ refused: "This was combined with other work", work: { id: ticket } });
    expect(act(loose, { kind: "dismiss" })).toHaveProperty("refused");
    expect(tables()).toEqual(after);
  });

  it("refuses an ancestor either way, a queued or running leg, two questions, a chat and closed work, and writes nothing", () => {
    const epic = make("Epic", { ref: "e" });
    make("Mid", { ref: "m", parent: { ref: "e", title: "" } });
    const deep = make("Deep", { ref: "d", parent: { ref: "m", title: "" } });
    const [queued, running, one, two, chat, closed, ready] = ["q", "r", "1", "2", "c", "x", "y"].map((t) => make(t)) as [string, string, string, string, string, string, string];
    openLeg(db, queued, { routine: "dev" }, now);
    openLeg(db, running, { routine: "dev", status: "running" }, now);
    ask(one);
    const q = ask(two);
    db.prepare("UPDATE works SET origin = 'chat' WHERE id = ?").run(chat);
    run(closed, "dev", "close");
    run(ready, "dev", "accept");
    const before = tables();
    for (const [a, b, why] of [
      [epic, deep, /is part of the other/], [ready, ready, /is part of the other/], [ready, queued, /queued or going on/], [ready, running, /queued or going on/],
      [one, two, /open questions/], [ready, chat, /Only work from sprouts/], [ready, closed, /already closed/],
    ] as const) for (const [id, into] of [[a, b], [b, a]] as const) expect(combine(id, into)).toEqual({ refused: expect.stringMatching(why), work: expect.objectContaining({ id }) });
    expect(combine(ready, "nope")).toMatchObject({ refused: "The other work is gone" });
    expect(tables()).toEqual(before);
    for (const id of [queued, running, chat, closed]) expect(get(id).work).not.toHaveProperty("combinable");
    settleQuestion(db, q, { by: "ticket" }, now);
    expect(combine(one, two)).toMatchObject({ ok: true, work: { ask: "decide" } });
  });

  it("a crash in the middle leaves both as they were", () => {
    const [a, b] = [make("a", { ref: "a" }), make("b")];
    run(a, "dev", "accept");
    run(b, "dev", "read");
    const before = tables();
    db.exec("CREATE TRIGGER crash BEFORE UPDATE OF combined_into ON works BEGIN SELECT RAISE(ABORT, 'boom'); END");
    expect(() => combine(a, b)).toThrow("boom");
    expect(tables()).toEqual(before);
  });

  it("follows two combines in a row, and each side keeps only its own verdicts", () => {
    const [a, b, c] = [make("a"), make("b"), make("c")];
    run(a, "docs", "read");
    const failed = run(c, "docs", undefined, "failed"); // before any of the verdicts
    const old = run(b, "check", "accept");
    addVerdict(db, b, { action: "sent-back", answers: old, to: "dev" }, now);
    run(b, "dev");
    expect([combine(a, b), state(b)]).toEqual([expect.objectContaining({ ok: true }), "waiting:accept"]);
    // Given after the first combine: it is for both of those, and not for c.
    addVerdict(db, b, { action: "sent-back", answers: get(b).work.entryId!, to: "dev" }, now);
    run(b, "dev", "read");
    expect(combine(b, c)).toMatchObject({ ok: true, work: { id: c, ask: "stuck", entryId: failed } });
    expect(get(a).work.id).toBe(c);
    expect(get(b).work.id).toBe(c);
    run(c, "docs", "close"); // goes on from the failure
    expect(state(c)).toBe("waiting:accept");
    act(c, { kind: "accept", entryId: get(c).work.entryId! });
    expect(state(a)).toBe("closed:accepted");
    act(c, { kind: "reopen" });
    expect(state(c)).toBe("waiting:accept"); // what was accepted asks again, not a bare "Reopened"
  });

  it("a send-back on one side stays there: it answers nothing of the other, and still ends in Ready to accept", () => {
    for (const into of ["sent", "other"] as const) {
      const [sent, other] = [make("sent"), make("other")];
      const result = run(sent, "check", "accept");
      const report = run(other, "docs", "read"); // older than the verdict
      const theirs = run(other, "check", "accept");
      addVerdict(db, sent, { action: "sent-back", answers: result, to: "docs" }, now);
      const failed = run(sent, "docs", undefined, "failed");
      const [from, to] = into === "sent" ? [other, sent] : [sent, other];
      expect(combine(from, to)).toMatchObject({ ok: true, work: { ask: "stuck", entryId: failed, sendTo: { name: "docs" } } });
      const retried = run(to, "docs"); // declares nothing: alone it would close
      expect(get(to).work).toMatchObject({ ask: "accept", entryId: retried });
      expect(act(to, { kind: "accept", entryId: theirs })).toMatchObject({ refused: WORK_CHANGED });
      expect(entriesOf(db, to).some((e) => e.id === report)).toBe(true);
    }
  });

  it("changes go where the side that asks sent them before", () => {
    const [sent, other] = [make("sent"), make("other")];
    addVerdict(db, sent, { action: "sent-back", answers: run(sent, "check", "accept"), to: "docs" }, now);
    run(sent, "docs", "pass");
    const asks = run(other, "check", "accept");
    expect(combine(sent, other)).toMatchObject({ work: { entryId: asks, sendTo: { name: "dev" } } });
  });

  it("loses nothing that either side asks, also of the same sprout, until a new run of it", () => {
    const [a, b] = [make("a"), make("b")];
    const failed = run(a, "dev", undefined, "failed");
    run(b, "dev", "accept");
    expect(combine(a, b)).toMatchObject({ work: { ask: "stuck", entryId: failed } });
    // A retry that began before the combine was recorded goes on in the other work, and a quiet one clears it.
    const legs = openRunLegs(db, { routine: "dev", runId: "r", works: [a] }, now);
    settleRunLegs(db, legs, "quiet", {}, now);
    expect(state(b)).toBe("closed:auto");
    expect(entriesOf(db, b)).toHaveLength(3);
  });

  describe("with a question of one ticket on another's work", () => {
    const work = (n: string) => ({ ref: `o/r#${n}`, title: `T${n}`, url: `https://x/${n}` });
    const poll = (n: string) => insertTodo(db, { routine: "dev", text: `poll ${n}`, work: work(n) }, undefined, now);
    const legRef = (todoId: string) => entriesOf(db, b).flatMap((e) => (e.kind === "leg" && e.todoId === todoId ? [e.payload.ref] : []));
    const deps: WorkRunDeps = {
      facts: async () => ({ ...facts, routines: [sprout("dev"), sprout("check", "dev")] }), withSprout: (_n, fn) => fn(), standby: () => undefined, runTodo: async () => ({ status: "next" }),
      startRun: async () => ({ started: true }), stopRun: () => true, now,
    };
    let a: string;
    let b: string;
    let q: string;
    beforeEach(() => {
      [a, b] = [make("Ticket A", work("1")), make("Ticket B", work("2"))];
      q = ask(a);
      run(b, "dev", "pass");
      combine(a, b);
    });

    it("answers on the ticket it was asked on, and links to that one", async () => {
      expect(get(b).work).toMatchObject({ title: "T2", ask: "decide", entryId: q, ref: "o/r#1", url: "https://x/1" });
      await workRunAct(dir, b, { kind: "answer", entryId: q, choices: [0] }, deps);
      const [todo] = await listTodos(dbFile(dir), "check");
      expect(todo!.text).toMatch(/^Answers for o\/r#1\n/);
      expect(todo!.text).toContain("> https://x/1");
      expect(todo!.text).not.toMatch(/#2|T2|x\/2/);
      expect(legRef(todo!.id)).toEqual(["o/r#1"]); // a follow-up question is about that ticket too
      expect(get(b).work.ref).toBe("o/r#2");
    });

    it("only a poll of that ticket settles it", () => {
      poll("2");
      expect(get(b).work).toMatchObject({ ask: "decide", entryId: q });
      poll("1");
      expect(entriesOf(db, b).find((e) => e.id === q)).toMatchObject({ payload: { settled: { by: "ticket" } } });
    });

    it("a new question about the other ticket doesn't replace it, one about its own does", () => {
      const asks = (n: string) => {
        const todo = poll(n);
        startTodoLeg(db, todo.id, now);
        settleTodoLeg(db, todo.id, "done", undefined, now, { report: { lines: [{ op: "ask", title: n, questions: [{ text: "?", options: ["a", "b"] }] }], refused: [] } });
      };
      const open = () => entriesOf(db, b).flatMap((e) => (e.kind === "question" && !e.payload.settled ? [e.payload.ref] : []));
      asks("2");
      expect(open()).toEqual(["o/r#1", "o/r#2"]);
      asks("1");
      expect(open()).toEqual(["o/r#2", "o/r#1"]);
      asks("1");
      expect(open()).toEqual(["o/r#2", "o/r#1"]);
    });

    it("a retry stays with the failed run's ticket, not that of a newer run of its sprout", async () => {
      settleQuestion(db, q, { by: "ticket" }, now);
      const report = { lines: [{ op: "ask" as const, title: "Q", questions: [{ text: "?", options: ["a", "b"] }] }], refused: [] };
      const asked = () => entriesOf(db, b).flatMap((e) => (e.kind === "question" && !e.payload.settled ? [e] : []));
      // A plain sprout's run, through Retry.
      const plain = make("Ticket C", work("3"));
      const failed = run(plain, "docs", undefined, "failed");
      run(b, "docs", "accept");
      expect(combine(plain, b)).toMatchObject({ ok: true, work: { entryId: failed } });
      let legs: string[] = [];
      const startRun = async (routine: string, works: readonly string[]) => { legs = openRunLegs(db, { routine, runId: "r1", works }, now); return { started: true as const }; };
      const plainFacts = async (): Promise<WorkFacts> => ({ ...facts, routines: [{ ...sprout("docs"), todoDriven: false }] });
      expect(await workRunAct(dir, b, { kind: "retry", entryId: failed }, { ...deps, facts: plainFacts, startRun })).toMatchObject({ ok: true });
      settleRunLegs(db, legs, "ok", { report }, now);
      expect(asked().map((e) => e.payload.ref)).toEqual(["o/r#3"]);
      run(b, "dev", "accept"); // keeps b open
      settleQuestion(db, asked()[0]!.id, { by: "ticket" }, now);

      // A task's.
      const tasked = make("Ticket D", work("4"));
      const todo = insertTodo(db, { routine: "dev", on: tasked, text: "do it" }, undefined, now);
      startTodoLeg(db, todo.id, now);
      settleTodoLeg(db, todo.id, "failed", "boom", now);
      run(b, "dev", "accept");
      expect(combine(tasked, b)).toMatchObject({ ok: true });
      queueTodoLeg(db, todo, undefined, now);
      startTodoLeg(db, todo.id, now);
      settleTodoLeg(db, todo.id, "done", undefined, now, { report });
      expect(asked().map((e) => e.payload.ref)).toEqual(["o/r#4"]);
    });

    it("a poll doesn't settle what an unlinked run asked; its answer goes to the ticket it joined", async () => {
      settleQuestion(db, q, { by: "ticket" }, now);
      const loose = make("loose");
      const asked = ask(loose);
      combine(loose, b);
      poll("2");
      expect(get(b).work).toMatchObject({ entryId: asked, ref: "o/r#2" });
      await workRunAct(dir, b, { kind: "answer", entryId: asked, choices: [0] }, deps);
      expect((await listTodos(dbFile(dir), "check"))[0]!.text).toMatch(/^Answers for o\/r#2\n/);
    });

    it("a result is sent back about its own ticket, and what follows from it stays with that", async () => {
      settleQuestion(db, q, { by: "ticket" }, now);
      const other = make("Ticket C", work("3"));
      const result = run(other, "check", "accept");
      combine(other, b);
      await workRunAct(dir, b, { kind: "sendBack", entryId: result, text: "Bigger" }, deps);
      const todo = (await listTodos(dbFile(dir), "dev"))[0]!;
      expect(todo.text).toMatch(/^Change to finished work o\/r#3\n/);
      startTodoLeg(db, todo.id, now);
      markTodoRun(db, todo.id, "r1");
      settleTodoLeg(db, todo.id, "done", undefined, now, { runId: "r1", handoff: "pending" });
      sendLegs(db, "h1", "r1", [todo.id], now);
      const next = insertTodo(db, { routine: "docs", text: "next" }, undefined, now);
      handTodoOn(db, "h1", { id: next.id, routine: "docs", text: "next" }, false, undefined, now);
      expect(legRef(next.id)).toEqual(["o/r#3"]);
    });
  });

  it("a parent keeps its follow-up, once", () => {
    const epic = make("Epic", { ref: "e" });
    const child = make("Child", { ref: "c", parent: { ref: "e", title: "" } });
    const ticket = make("Ticket");
    combine(child, ticket);
    expect(get(epic).children.map((c) => c.id)).toEqual([ticket]);
    expect(get(ticket).parent).toMatchObject({ id: epic });
  });
});
