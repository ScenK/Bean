// What a command step reports about its work through BEAN_WORK_OUT (#1782): real steps, host and store.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardOutDir, dbFile, routinesDir } from "../src/config.js";
import { closeDb, openDb } from "../src/db.js";
import { openOfDispatch } from "../src/dispatch-store.js";
import { createRoutineHost } from "../src/routine-host.js";
import { makeRoutineSteps } from "../src/routine-steps.js";
import { saveRoutine, type Routine, type RoutineStep } from "../src/routine-store.js";
import { createRoutineWiring } from "../src/routine-wiring.js";
import { claimSchedulerLease } from "../src/scheduler-lease.js";
import { queueWatchItems } from "../src/watch-store.js";
import { parseWorkOut } from "../src/work-out.js";
import { addVerdict, bindWork, decideRunHandoffs, getWork, listWorks, openLeg, openRunLegs, settleLeg, settleRunLegs, type WorkEntry, type WorkLeg } from "../src/work-store.js";
import { workList } from "../src/work-view.js";

let dir: string;
let file: string;
let db: DatabaseSync;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-work-out-"));
  file = dbFile(dir);
  db = openDb(file);
});
afterEach(() => { vi.restoreAllMocks(); closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const PATH = "/usr/bin:/bin";
const say = (...lines: object[]): string => `printf '%s\\n' ${lines.map((l) => `'${JSON.stringify(l)}'`).join(" ")} > "$BEAN_WORK_OUT"`;
const cmd = (command: string, over: object = {}): RoutineStep => ({ kind: "command", command, ...over }) as RoutineStep;
const sprout = (steps: RoutineStep[], over: Partial<Routine> = {}): Routine => ({ name: "s", enabled: true, cron: "0 6 1 1 *", steps, sinks: {}, ...over });
const host = () => createRoutineHost({
  dir, converse: async () => ({ content: "digest", toolCalls: [] }), getModel: () => "m", delegateStep: async () => ({ output: "" }),
  commandStep: makeRoutineSteps({ dir, path: PATH, selectCli: () => ({ cli: "claude" }) }).commandStep, tools: [], loadSkills: async () => [], memories: async () => [],
});
const run = (steps: RoutineStep[], over?: Partial<Routine>, signal?: AbortSignal) => host().runOneRoutine(sprout(steps, over), undefined, signal);
const works = () => listWorks(db);
const entries = (id: string): WorkEntry[] => getWork(db, id)!.entries;
const legs = (id: string) => entries(id).filter((e): e is WorkLeg => e.kind === "leg");
const only = () => { expect(works()).toHaveLength(1); return { ...works()[0]!, leg: legs(works()[0]!.id)[0]! }; };
const titled = (title: string) => works().find((w) => w.title === title)!;
const ask = (title: string, over: object = {}) => ({ op: "ask", title, questions: [{ text: "Which?", options: ["A", "B"], recommended: 1 }], ...over });

describe("parseWorkOut", () => {
  const parse = (...lines: unknown[]) => parseWorkOut(Buffer.from(lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")));

  it("reads every line, a null field as absent", () => {
    expect(parse(
      { op: "summary", ref: " o/r#1 ", text: " done " }, { op: "work", childRef: "o/r#2", title: "Next", url: null, ref: null },
      ask("Pick", { defaultAt: "2026-12-30T10:00:00-06:00" }), { op: "end", as: "accept" },
    )).toEqual([
      { op: "summary", ref: "o/r#1", text: "done" }, { op: "work", childRef: "o/r#2", title: "Next" },
      { op: "ask", title: "Pick", questions: [{ text: "Which?", options: ["A", "B"], recommended: 1 }], defaultAt: "2026-12-30T16:00:00.000Z" },
      { op: "end", as: "accept" },
    ]);
  });

  const q = (over: object) => ask("t", { questions: [{ text: "q", options: ["a", "b"], ...over }] });
  it.each([
    ["nope", "isn't JSON"], [[1], "isn't an object"], [{ op: "constructor" }, "needs op"], [{ op: "summary", text: "x", path: "/etc" }, "unknown field"],
    [{ op: "summary", text: " " }, "needs a text"], [{ op: "summary", text: "x", ref: 1 }, "ref that isn't text"], [{ op: "end", as: "done" }, "needs as"],
    [{ op: "work", childRef: "a", title: "t", url: "http://x.example" }, "https url"], [{ op: "work", title: "t" }, "needs a childRef"],
    [ask("t", { questions: [] }), "1 to 10 questions"], [q({ options: ["a"] }), "2 to 10 text options"], [q({ recommended: 2 }), "isn't there"],
    [q({ recommended: 0.5 }), "isn't there"], [q({ go: 1 }), "unknown field"], [ask("t", { defaultAt: "2026-12-30T10:00:00" }), "UTC offset"],
  ])("refuses %j", (line, why) => { expect(() => parse({ op: "end", as: "read" }, line)).toThrow(new RegExp(`^record 2 .*${why}`)); });

  it("holds its limits", () => {
    const line = { op: "summary", text: "x" };
    expect(parse(...Array(32).fill(line))).toHaveLength(32);
    expect(() => parse(...Array(33).fill(line))).toThrow("more than 32 records");
    expect(() => parse({ op: "summary", text: "x".repeat(64 * 1024) })).toThrow("more than 65536 bytes");
  });
});

describe("a run's report", () => {
  it("gives the leg its summary and what it asks for, and leaves no file behind", async () => {
    await run([cmd(`ls -l "$BEAN_WORK_OUT" | cut -c1-10; ${say({ op: "summary", text: "Merged" }, { op: "end", as: "accept" })}`)], { asks: { for: "close" } });
    expect(only()).toMatchObject({ state: "waiting", ask: "accept", leg: { status: "ok", payload: { summary: "Merged", asks: "accept" } } });
    expect(only().leg.payload).not.toHaveProperty("report");
    expect(existsSync(boardOutDir(dir)) ? readdirSync(boardOutDir(dir)) : []).toEqual([]);
  });

  const full = say({ op: "summary", text: "Got half way" }, { op: "end", as: "accept" }, { op: "work", childRef: "o/r#2", title: "Next" }, ask("Pick"));
  it.each([["times out", `${full}; sleep 30`, "failed", { timeoutMinutes: 0.01 }], ["fails", `${full}; exit 3`, "failed", {}]] as const)(
    "a step that %s keeps its summary only", async (_name, command, status, over) => {
      await run([cmd(command, over)], { asks: { for: "read" } });
      expect(only()).toMatchObject({ ask: "stuck", leg: { status, payload: { summary: "Got half way", asks: "read" } } });
      expect(entries(only().id)).toHaveLength(1);
    });

  it("a stopped step keeps its summary, and what an earlier ok step reported stands", async () => {
    const ctl = new AbortController();
    const mark = join(dir, "mark");
    const going = run([cmd(say({ op: "work", childRef: "o/r#2", title: "Next" })), cmd(`${full}; touch '${mark}'; sleep 30`)], {}, ctl.signal);
    await vi.waitFor(() => { expect(existsSync(mark)).toBe(true); });
    ctl.abort();
    await going;
    const own = works().find((w) => !w.parentId)!;
    expect(legs(own.id)).toMatchObject([{ status: "stopped", payload: { summary: "Got half way" } }]);
    expect(titled("Next").parentId).toBe(own.id);
  });

  it("a gate loop that reports twice shows the last round once", async () => {
    const n = join(dir, "n");
    await run([
      cmd("true", { id: "fix" }),
      cmd(`echo x >> '${n}'; i=$(grep -c x '${n}'); printf '{"op":"summary","text":"round %s"}\\n{"op":"work","childRef":"o/r#%s","title":"Child %s"}\\n' $i $i $i > "$BEAN_WORK_OUT"; [ $i = 2 ]`,
        { id: "test", gate: { onFail: { goto: "fix", maxRounds: 3 } } }),
    ]);
    const own = works().find((w) => !w.parentId)!;
    expect(legs(own.id)).toMatchObject([{ status: "ok", payload: { summary: "round 2" } }]);
    expect(works().filter((w) => w.parentId).map((w) => w.title)).toEqual(["Child 2"]);
  });

  it("a malformed file is refused whole, never fails the step, and the leg says why", async () => {
    const { record } = await run([cmd(`${say({ op: "summary", text: "secret" })}; echo nope >> "$BEAN_WORK_OUT"`, { id: "pub" })]);
    expect(record.status).toBe("ok");
    expect(only()).toMatchObject({ ask: "stuck", reason: "Couldn't use all of its report: pub: record 2 isn't JSON", leg: { status: "ok" } });
    expect(only().leg.payload.summary).not.toContain("secret");
    // A handoff that goes wrong too doesn't hide it.
    decideRunHandoffs(db, record.id!, [{ problem: "Not handed on" }]);
    expect(only().reason).toBe("Couldn't use all of its report: pub: record 2 isn't JSON · Not handed on");
  });

  it("a quiet run that leaves something for later keeps its work; one with only a summary leaves none", async () => {
    const quiet = (line: object) => [cmd(`${say(line)}; echo 'ROUTE: none'`, { id: "look", route: { paths: [{ when: "ok", goto: "end" }, { when: "none", goto: "quiet" }] } })];
    await run(quiet({ op: "summary", text: "nothing" }));
    expect(works()).toEqual([]);
    await run(quiet(ask("Pick")));
    expect(only()).toMatchObject({ ask: "decide", leg: { status: "ok" } });
  });
});

describe("whose work a line may name", () => {
  const refs = (id: string) => getWork(db, id)!.refs.map((r) => r.ref);
  /** A task about `o/r#1`, whose one step reports `lines`. */
  const onTicket = async (...lines: object[]) => {
    queueWatchItems(file, "s", [{ id: String(Math.random()), text: "task", work: { ref: "o/r#1", title: "Ticket" } }]);
    await run([cmd(say(...lines))], { todoDriven: true });
    return titled("Ticket");
  };

  it("its own and its children's: registers one once, asks on it and closes it", async () => {
    const child = { op: "work", childRef: "o/r#2", title: "Child", url: "https://x.example/2" };
    const own = await onTicket(child, child, ask("Pick", { ref: "o/r#2" }), { op: "end", as: "pass", ref: "o/r#1" });
    expect(own).toMatchObject({ state: "moving" });
    expect(titled("Child")).toMatchObject({ parentId: own.id, ask: "decide", routine: "s" });
    expect(refs(titled("Child").id)).toEqual(["o/r#2"]);
    // #1795: the run's links reach the child it asked on, though its only leg is on the ticket.
    const { runId, todoId } = legs(own.id)[0]!;
    const facts = { routines: [], signals: [], groups: [], running: () => undefined };
    expect(workList(dir, { section: "run", run: { runId: runId! } }, undefined, facts).items.map((w) => w.title).sort()).toEqual(["Child", "Ticket"]);
    for (const d of [{ runIds: [runId!] }, { todoId, runIds: [runId!] }]) expect(openOfDispatch(file, d)).toEqual({ open: { run: { runId } }, asks: true });
    db.exec("DELETE FROM work_entries WHERE kind = 'question'");
    await onTicket(child, { op: "end", as: "close", ref: "o/r#2" }, { op: "end", as: "pass" });
    expect(titled("Child")).toMatchObject({ state: "closed", closeReason: "auto" });
    await onTicket(child); // still that child
    expect(works().filter((w) => w.title === "Child")).toHaveLength(1);
  });

  it("closing a child leaves what another sprout asks there", async () => {
    await onTicket({ op: "work", childRef: "o/r#2", title: "Child" }, { op: "end", as: "pass" });
    settleLeg(db, openLeg(db, titled("Child").id, { routine: "dev", asks: "accept" }), "ok");
    await onTicket({ op: "end", as: "close", ref: "o/r#2" });
    expect(titled("Child")).toMatchObject({ state: "waiting", ask: "accept" });
  });

  it("refuses a line about anything else, and only that line", async () => {
    const other = bindWork(db, { ref: "x/y#9", title: "Other" });
    const [mine, theirs] = [bindWork(db, { ref: "x/y#8", title: "Mine", parent: { ref: "x/y#9", title: "Other" } }), other];
    const own = await onTicket(
      { op: "end", as: "close", ref: "x/y#9" }, { op: "end", as: "close", ref: "x/y#8" }, { op: "work", childRef: "x/y#8", title: "Steal" },
      { op: "work", childRef: "o/r#1", title: "Itself" }, { op: "summary", text: "Kept" },
    );
    expect(own).toMatchObject({ ask: "stuck", reason: expect.stringMatching(/"end" line names a ref that is neither.*"work" line names a ref that already belongs to other work$/) });
    expect(legs(own.id)[0]!.payload.summary).toBe("Kept");
    expect([getWork(db, mine.id)!.work, getWork(db, theirs.id)!.work]).toMatchObject([{ state: "moving", parentId: other.id }, { state: "moving" }]);
    expect(works()).toHaveLength(3);
  });

  it("a ticket a poll found before the run ended becomes the child", async () => {
    const found = bindWork(db, { ref: "o/r#2", title: "Found" });
    const own = await onTicket({ op: "work", childRef: "o/r#2", title: "Child" });
    expect(getWork(db, found.id)!.work).toMatchObject({ title: "Found", parentId: own.id });
  });

  it("needs a ref in a run several works share", () => {
    const ids = ["a#1", "b#1"].map((ref) => bindWork(db, { ref, title: ref }).id);
    const shared = ids.map((id) => openLeg(db, id, { routine: "s", runId: "r", status: "running" }));
    settleRunLegs(db, shared, "ok", { summary: "digest", report: { lines: [{ op: "end", as: "accept" }, { op: "summary", ref: "a#1", text: "About a" }, { op: "end", ref: "b#1", as: "read" }], refused: [] } });
    expect(ids.map((id) => legs(id)[0]!.payload)).toMatchObject([{ summary: "About a" }, { summary: "digest", asks: "read" }]);
    for (const id of ids) expect(legs(id)[0]!.payload.problem).toContain('its "end" line needs a ref');
    expect(legs(ids[0]!)[0]!.payload.asks).toBeUndefined();
  });

  it("touches only the work a line is about in a quiet shared run", () => {
    const ids = ["a#1", "b#1", "c#1"].map((ref) => bindWork(db, { ref, title: ref }).id);
    for (const id of ids) settleLeg(db, openLeg(db, id, { routine: "s", asks: "accept" }), "ok");
    const shared = ids.map((id) => openLeg(db, id, { routine: "s", runId: "r", status: "running" }));
    settleRunLegs(db, shared, "quiet", { report: { refused: [], lines: [
      { op: "end", ref: "a#1", as: "read" }, { op: "work", ref: "a#1", childRef: "a#2", title: "Child" }, ask("Pick", { ref: "a#2" }) as never,
      { op: "work", ref: "c#1", childRef: "a#2", title: "Mine too" }, { op: "work", ref: "c#1", childRef: "c#1", title: "Itself" },
    ] } });
    expect(ids.map((id) => legs(id)[1]!.status)).toEqual(["ok", "quiet", "quiet"]);
    expect(ids.map((id) => getWork(db, id)!.work.ask)).toEqual(["read", "accept", "stuck"]);
    expect(ids.map((id) => legs(id)[1]!.payload.problem !== undefined)).toEqual([false, false, true]);
  });

  it("a child's summary is kept on the child and changes no state", async () => {
    const child = { op: "work", childRef: "o/r#2", title: "Child" };
    const own = await onTicket(child, { op: "summary", ref: "o/r#2", text: "About the child" }, { op: "end", as: "read" });
    expect(own.ask).toBe("read");
    expect(titled("Child")).toMatchObject({ state: "moving", reason: "Not started" });
    expect(legs(titled("Child").id)).toMatchObject([{ status: "quiet", payload: { summary: "About the child" } }]);
    expect(legs(titled("Child").id)[0]!.runId).toBeUndefined();
  });

  it("gives everything new in one report the same time; a ticket with its own work keeps its earlier one", () => {
    let ms = Date.UTC(2026, 11, 27);
    const clock = () => new Date(ms++);
    const found = bindWork(db, { ref: "o/r#4", title: "Found" }, clock);
    const [leg] = openRunLegs(db, { routine: "s", runId: "r" }, clock);
    const own = works().find((w) => w.id !== found.id)!.id;
    const ticket = (n: number) => ({ op: "work" as const, childRef: `o/r#${n}`, title: `T${n}` });
    settleRunLegs(db, [leg!], "ok", { report: { lines: [ticket(2), ask("Pick") as never, ticket(3), ticket(4)], refused: [] } }, clock);
    const { startedAt } = entries(own).find((e) => e.kind === "question")!;
    expect([titled("T2"), titled("T3")].map((w) => [w.parentId, w.createdAt])).toEqual([[own, startedAt], [own, startedAt]]);
    expect(titled("Found")).toMatchObject({ parentId: own, createdAt: found.createdAt });
    expect(found.createdAt < startedAt).toBe(true);
  });

  it("a closed child is not carried along by the run's handoff", () => {
    const [leg] = openRunLegs(db, { routine: "s", runId: "r" });
    settleRunLegs(db, [leg!], "ok", { runId: "r", report: { lines: [{ op: "work", childRef: "c#1", title: "Child" }, { op: "end", ref: "c#1", as: "close" }], refused: [] } });
    decideRunHandoffs(db, "r", [{ problem: "lost" }]);
    expect(legs(titled("Child").id)[0]!.payload.problem).toBeUndefined();
  });
});

describe("an open question", () => {
  const questions = (id: string) => entries(id).filter((e) => e.kind === "question").map((e) => [e.payload.title, e.payload.settled?.by]);
  const item = (id: string) => ({ id, text: id, work: { ref: "o/r#1", title: "Ticket" } });

  it("outlives handoffs and other runs, gives way to a newer one, and a poll with the ref settles it", async () => {
    claimSchedulerLease(file, "me", "test", Date.now(), 3_600_000);
    const triage = (title: string) => sprout([cmd(say(ask(title)))], { name: "triage", todoDriven: true, then: [{ id: "e", target: "dev", action: "queue", task: "Go on" }] });
    for (const r of [triage("First"), sprout([cmd("true")], { name: "dev", todoDriven: true })]) await saveRoutine(routinesDir(dir), r);
    const w = createRoutineWiring({
      dir, builtinDir: dir, converse: async () => ({ content: "digest", toolCalls: [] }), getModel: () => "m", clis: () => [], cliModels: [],
      getDelegateCli: () => "", path: PATH, tools: [], canSchedule: () => true, leaseHolder: () => "me", alarm: () => {},
    });
    queueWatchItems(file, "triage", [item("1")]);
    await w.scheduler.runNow("triage");
    const { id } = titled("Ticket");
    await vi.waitFor(() => { expect(legs(id).map((l) => l.routine)).toEqual(["triage", "dev"]); });
    await w.scheduler.runNow("dev");
    expect(legs(id).map((l) => l.status)).toEqual(["ok", "ok"]);
    expect(titled("Ticket")).toMatchObject({ state: "waiting", ask: "decide" });

    // Another run on the same work asks again; it closes nothing in between.
    settleLeg(db, openLeg(db, id, { routine: "other" }), "ok");
    const leg = openLeg(db, id, { routine: "other", status: "running" });
    settleRunLegs(db, [leg], "ok", { report: { lines: [ask("Second") as never], refused: [] } });
    expect(questions(id)).toEqual([["First", "replaced"], ["Second", undefined]]);
    expect(titled("Ticket").ask).toBe("decide");

    queueWatchItems(file, "dev", [item("2")]);
    expect(questions(id)[1]).toEqual(["Second", "ticket"]);
    expect(titled("Ticket").state).toBe("moving");
    await w.scheduler.settle();
  });

  it("a verdict given while the run was going stays", () => {
    const [leg] = openRunLegs(db, { routine: "s", runId: "r" });
    const { id } = works()[0]!;
    addVerdict(db, id, { action: "dismissed" });
    settleRunLegs(db, [leg!], "ok", { report: { lines: [ask("Late") as never, { op: "end", as: "accept" }], refused: [] } });
    expect(works()[0]).toMatchObject({ state: "closed", closeReason: "dismissed" });
  });
});
