import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  boardOutDir, claimSchedulerLease, createRoutineScheduler, createRoutineWiring, dbFile, execWatchCommand, judgeSignalLines, listSignalRejections, listSignals, loadRoutineStates,
  makeRoutineSteps, parseBoardOut, releaseSchedulerLease, retryLastEligible, routineStateFile, runRoutine, saveRoutine, splitSignalLines, stepsHash, sweepBoardOut,
  type DelegateStepRequest, type Routine, type RoutineRunnerDeps, type RoutineState, type RoutineStep, type SignalWriteDecl, type StepAttempt, type TodoItem,
} from "../src/index.js";
import { closeDb } from "../src/db.js";
import { LOST_NO_LEASE } from "../src/routine-scheduler.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-board-")); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); closeDb(dbFile(dir)); rmSync(dir, { recursive: true, force: true }); });

const path = process.env.PATH ?? "";
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const line = (o: object): string => JSON.stringify(o);
const SET = line({ op: "set", key: "quota", value: "low" });

describe("parseBoardOut", () => {
  it("reads set and clear records, blank lines allowed", () => {
    expect(parseBoardOut(bytes(`${line({ op: "set", key: "a", value: "b", note: "why" })}\n\n${line({ op: "clear", key: "c" })}\n`)))
      .toEqual([{ op: "set", key: "a", value: "b", note: "why" }, { op: "clear", key: "c" }]);
    expect(parseBoardOut(bytes(""))).toEqual([]);
  });

  it("refuses the whole batch over one bad record or a limit", () => {
    const bad = [
      `${SET}\nnope`, `${SET}\n[]`, line({ op: "drop", key: "a" }), line({ op: "set", key: "A B", value: "b" }), line({ op: "set", key: "a", value: 1 }),
      line({ op: "clear", key: "a", value: "b" }), line({ op: "set", key: "a", value: "b", extra: 1 }), line({ op: "set", key: "a", value: "b", note: "x".repeat(201) }),
      Array(33).fill(SET).join("\n"), line({ op: "set", key: "a", value: "é".repeat(520) }), " ".repeat(16 * 1024 + 1),
    ];
    for (const b of bad) expect(() => parseBoardOut(bytes(b)), b.slice(0, 60)).toThrow();
    expect(() => parseBoardOut(Uint8Array.from([0xff, 0xfe]))).toThrow();
    expect(parseBoardOut(bytes(Array(32).fill(SET).join("\n")))).toHaveLength(32);
  });
});

describe("BEAN_BOARD_OUT", () => {
  const commandStep = (command: string, over = {}) => makeRoutineSteps({ dir, path, selectCli: () => undefined }).commandStep({ command, env: {}, ...over });
  const left = (): string[] => (existsSync(boardOutDir(dir)) ? readdirSync(boardOutDir(dir)) : []);

  it("a command step gets a private file, its writes come back, and the file goes", async () => {
    const res = await commandStep(`ls -l "$BEAN_BOARD_OUT" | cut -c1-10; echo '${SET}' >> "$BEAN_BOARD_OUT"`);
    expect(res).toEqual({ exitCode: 0, output: "-rw-------\n", writes: [{ op: "set", key: "quota", value: "low" }] });
    expect(left()).toEqual([]);
    expect(await commandStep("true")).toEqual({ exitCode: 0, output: "" });
  });

  it("malformed, linked, piped or folder reports come back as a reason without failing the command; a removed one is nothing", async () => {
    writeFileSync(join(dir, "elsewhere"), SET);
    for (const [cmd, unreadable] of [
      [`echo nope > "$BEAN_BOARD_OUT"`, "record 1 isn't JSON"], [`printf '\\377' > "$BEAN_BOARD_OUT"`, "not UTF-8 text"],
      [`ln -sf "${join(dir, "elsewhere")}" "$BEAN_BOARD_OUT"`, "not a regular file"],
      [`rm "$BEAN_BOARD_OUT"; mkfifo "$BEAN_BOARD_OUT"`, "not a regular file"], [`rm "$BEAN_BOARD_OUT"; mkdir -p "$BEAN_BOARD_OUT/x"`, "not a regular file"],
    ] as const) expect(await commandStep(cmd), cmd).toEqual({ exitCode: 0, output: "", writes: { unreadable } });
    expect(await commandStep(`rm "$BEAN_BOARD_OUT"`)).toEqual({ exitCode: 0, output: "" });
    expect(left()).toEqual([]);
  });

  it("cleans up after a timeout, and a failed watch command reports nothing", async () => {
    await expect(commandStep("sleep 30", { timeoutMinutes: 0.005 })).rejects.toThrow(/timed out/);
    const onWrites = vi.fn();
    const exec = execWatchCommand(path, dir);
    await expect(exec(`echo '${SET}' > "$BEAN_BOARD_OUT"; exit 3`, onWrites)).rejects.toThrow(/exit 3/);
    expect(onWrites).not.toHaveBeenCalled();
    expect(await exec(`echo '${SET}' > "$BEAN_BOARD_OUT"; echo out`, onWrites)).toBe("out\n");
    expect(onWrites).toHaveBeenCalledWith([{ op: "set", key: "quota", value: "low" }]);
    expect(left()).toEqual([]);
  });

  it("the sweep removes orphans but not a live process's file", () => {
    mkdirSync(boardOutDir(dir), { recursive: true });
    for (const n of ["999999999-a.jsonl", `${process.pid}-old.jsonl`, `${process.ppid}-live.jsonl`]) writeFileSync(join(boardOutDir(dir), n), "");
    sweepBoardOut(dir);
    expect(left()).toEqual([`${process.ppid}-live.jsonl`]);
  });
});

describe("SIGNAL lines", () => {
  it("come only from the control lines at the end", () => {
    expect(splitSignalLines("report\nSIGNAL: a=b\n\nVERDICT: PASS\n")).toEqual({ text: "report\n\nVERDICT: PASS", lines: ["SIGNAL: a=b"] });
    expect(splitSignalLines("report\r\nROUTE: go\r\nSIGNAL: a=b\r\n")).toEqual({ text: "report\r\nROUTE: go", lines: ["SIGNAL: a=b"] });
    const quoted = "SIGNAL: a=b\nmore report\n\n";
    expect(splitSignalLines(quoted)).toEqual({ text: quoted, lines: [] });
  });

  it("a key written twice, an undeclared key and an undeclared value are refused on their own", () => {
    const decls: SignalWriteDecl[] = [
      { key: "a", values: ["x", "y"], ttlMinutes: 5, on: "step", stepId: "s" }, { key: "b", values: ["x"], ttlMinutes: null, on: "step", stepId: "s" },
    ];
    const got = judgeSignalLines(decls, ["SIGNAL: a=x", "SIGNAL: a=y", "SIGNAL: b = x", "SIGNAL: c=x", "SIGNAL: junk"], { sourceKind: "chat", stepId: "s" });
    expect(got.signals).toEqual([{ op: "set", key: "b", value: "x", ttlMinutes: null }]);
    expect(got.rejected.map((r) => [r.key, r.value])).toEqual([["a", "x"], ["a", "y"], ["c", "x"]]);
  });
});

const decl = (stepId: string, key = "quota", values = ["ok", "low"]): SignalWriteDecl => ({ key, values, ttlMinutes: 60, on: "step", stepId });
const step = (id: string, extra: Partial<RoutineStep> = {}): RoutineStep => ({ kind: "delegate", id, instruction: `do ${id}`, ...extra }) as RoutineStep;
const routine = (steps: RoutineStep[], over: Partial<Routine> = {}): Routine => ({ name: "r", enabled: true, cron: "0 6 * * *", steps, sinks: {}, ...over });

/** Runs `r`; each step answers from `script[id]` in order (the last repeats). */
async function run(r: Routine, script: Record<string, string[]>, over: Partial<RoutineRunnerDeps> = {}, todo?: TodoItem, retry?: Parameters<typeof runRoutine>[3]) {
  const calls: DelegateStepRequest[] = [];
  const attempts: StepAttempt[] = [];
  const result = await runRoutine(r, {
    chat: async () => ({ content: "digest", toolCalls: [] }), model: "m", tools: [], findSkill: () => undefined,
    delegate: async (req) => {
      calls.push(req);
      const q = script[/^do (\S+)/.exec(req.instruction)![1]!]!;
      return q.length > 1 ? q.shift()! : q[0]!;
    },
    recordAttempt: (a) => { attempts.push(a); },
    ...over,
  }, todo, retry);
  return { result, calls, attempts };
}
const values = (r: { signals?: { signals: { key: string; value?: string }[] } }) => (r.signals?.signals ?? []).map((s) => `${s.key}=${s.value}`);

describe("signals in a run", () => {
  it("are read before the verdict, stripped everywhere downstream, and kept raw in the attempt", async () => {
    const out = "all good\nSIGNAL: quota=low\nVERDICT: PASS";
    const { result, calls, attempts } = await run(
      routine([step("a", { gate: { onFail: "stop" } }), step("b")], { writes: [decl("a")], finalStepDigest: true }), { a: [out], b: ["done"] });
    expect(result.record.status).toBe("ok");
    expect(values(result)).toEqual(["quota=low"]);
    expect(calls[0]!.instruction).toMatch(/`SIGNAL: <key>=<value>`[\s\S]*- quota: ok, low[\s\S]*VERDICT: PASS/);
    expect(calls[1]!.instruction).toBe("do b");
    expect(calls[1]!.priorOutputs).toContain("all good\nVERDICT: PASS");
    expect(JSON.stringify([result.record, result.results, calls[1]])).not.toContain("SIGNAL:");
    expect(attempts[0]!.output).toBe(out);
  });

  it("work above a ROUTE line, and stay out of a quiet run's reason", async () => {
    const r = routine([step("a", { route: { paths: [{ when: "none", goto: "quiet" }, { when: "go", goto: "end" }] } })], { writes: [decl("a")] });
    const { result } = await run(r, { a: ["SIGNAL: quota=ok\nROUTE: none"] });
    expect(result.record.quiet).toBe("no report");
    expect(values(result)).toEqual(["quota=ok"]);
  });

  it("a FAILED answer fails the step even behind a SIGNAL line, and sets nothing", async () => {
    for (const kind of ["delegate", "chat"] as const) {
      for (const text of ["SIGNAL: quota=low\nFAILED: no login", "SIGNAL: quota=low\nFAILED: no login\nI did half.", "FAILED: no login\nSIGNAL: quota=low"]) {
        const { result, attempts } = await run(routine([step("a", { kind } as Partial<RoutineStep>)], { writes: [decl("a")] }), { a: [text] },
          { chat: async () => ({ content: text, toolCalls: [] }) });
        expect(result.record.status, text).toBe("failed");
        expect(result.record.steps[0]!.summary).toBe("no login");
        expect(attempts[0]!.output).toBe(text);
        expect(result.signals).toBeUndefined();
      }
    }
  });

  it("a delegate CLI's own FAILED answer keeps its whole reply in the attempt", async () => {
    const reply = "FAILED: no login\nI did half.\nSIGNAL: quota=low";
    const event = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: reply, session_id: "s" });
    const { delegateStep } = makeRoutineSteps({
      dir, path, selectCli: () => ({ cli: "claude" }),
      spawnFn: (_c, _a, cwd) => spawn(process.execPath, ["-e", `console.log(${JSON.stringify(event)})`], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] }),
    });
    const { result, attempts } = await run(routine([step("a")], { writes: [decl("a")] }), {}, { delegate: (req) => delegateStep(req) });
    expect(result.record.steps[0]).toMatchObject({ ok: false, summary: "no login" });
    expect(attempts[0]!.output).toBe(reply);
    expect(result.signals).toBeUndefined();
    const plain = await run(routine([step("a")]), {}, { delegate: (req) => delegateStep(req) });
    expect(plain.attempts[0]!.output).toBe("no login"); // no writes: as before
  });

  it("a gate FAIL still reports, from its latest round only, and its feedback has no SIGNAL line", async () => {
    const r = routine([step("a"), step("b", { gate: { onFail: { goto: "a", maxRounds: 2 } } })], { writes: [decl("b")] });
    const { result, calls } = await run(r, { a: ["x"], b: ["bad\nSIGNAL: quota=ok\nVERDICT: FAIL", "bad\nSIGNAL: quota=low\nVERDICT: FAIL"] });
    expect(result.record.status).toBe("needs-attention");
    expect(values(result)).toEqual(["quota=low"]);
    expect(calls[2]!.instruction).toContain("bad\nVERDICT: FAIL");
    expect(calls[2]!.instruction).not.toContain("SIGNAL:");
  });

  it("an undeclared value is reported as refused and changes no verdict", async () => {
    const { result } = await run(routine([step("a", { gate: { onFail: "stop" } })], { writes: [decl("a")] }), { a: ["SIGNAL: quota=weird\nVERDICT: PASS"] });
    expect(result.record.status).toBe("ok");
    expect(result.signals).toEqual({ signals: [], rejected: [{ sourceKind: "delegate", stepId: "a", op: "set", key: "quota", value: "weird" }] });
  });

  it("with no writes the prompt and output are untouched", async () => {
    const out = "report\nSIGNAL: quota=low\n";
    const { result, calls } = await run(routine([step("a"), step("b")]), { a: [out], b: ["done"] });
    expect(calls[0]!.instruction).toBe("do a");
    expect(result.results[0]!.output).toBe(out);
    expect(result.signals).toBeUndefined();
  });

  it("a command's batch is all or nothing; a failed command reports nothing", async () => {
    const cmd: RoutineStep = { kind: "command", id: "c", command: "x" };
    const write = (value: string) => ({ op: "set" as const, key: "quota", value });
    const go = async (exitCode: number, ...w: string[]) => (await run(routine([cmd], { writes: [decl("c")] }), {}, { command: async () => ({ exitCode, output: "", writes: w.map(write) }) })).result;
    expect(values(await go(0, "low"))).toEqual(["quota=low"]);
    const mixed = await go(0, "low", "odd");
    expect(mixed.signals!.signals).toEqual([]);
    expect(mixed.signals!.rejected).toEqual([{ sourceKind: "command", stepId: "c", op: "set", key: "quota", value: "odd" }]);
    expect((await go(1, "low")).signals).toBeUndefined();
  });

  it("a stopped run and a member's todo set nothing; the owner's todo does", async () => {
    const ctl = new AbortController();
    const r = routine([step("a"), step("b")], { writes: [decl("a")] });
    const stopped = await runRoutine(r, {
      chat: async () => ({ content: "", toolCalls: [] }), model: "m", tools: [], findSkill: () => undefined, signal: ctl.signal,
      delegate: async (req) => { if (req.instruction === "do b") ctl.abort(); return "SIGNAL: quota=low"; },
    });
    expect(stopped.stopped).toBe(true);
    expect(stopped.signals).toBeUndefined();

    const chatty = routine([step("a", { kind: "chat" } as Partial<RoutineStep>)], { writes: [decl("a")], todoDriven: true });
    const todo = (createdBy?: string): TodoItem => ({ id: "t", routine: "r", text: "x", status: "running", createdAt: "", order: 0, ...(createdBy ? { createdBy } : {}) });
    const deps = { chat: async () => ({ content: "hi\nSIGNAL: quota=low", toolCalls: [] }), todos: { claim: async () => undefined, setStatus: async () => {} } };
    expect(values((await run(chatty, {}, deps, todo())).result)).toEqual(["quota=low"]);
    const member = (await run(chatty, {}, deps, todo("discord:1"))).result;
    expect(member.record.status).toBe("ok");
    expect(member.signals).toBeUndefined();
    expect((await run(chatty, {}, deps)).result.signals).toBeUndefined(); // an empty drain
  });

  it("a retry hands over the reused step without its SIGNAL lines and doesn't report them again", async () => {
    const steps = [step("a"), step("b")];
    const r = routine(steps, { writes: [decl("a")] });
    const first = await run(r, { a: ["found\nSIGNAL: quota=low"], b: ["FAILED: x"] }, {
      delegate: async (req) => { if (req.instruction === "do b") throw new Error("x"); return "found\nSIGNAL: quota=low"; },
    });
    expect(values(first.result)).toEqual(["quota=low"]); // step a completed, though the run failed
    expect(first.result.record.stepsHash).toBe(stepsHash(r));
    const check = retryLastEligible(r, first.result.record, first.attempts);
    if (!check.ok) throw new Error(check.reason);
    const again = await run(r, { b: ["done"] }, {}, undefined, check.seed);
    expect(again.calls[0]!.priorOutputs).toContain("found");
    expect(again.calls[0]!.priorOutputs).not.toContain("SIGNAL:");
    expect(again.result.signals).toBeUndefined();
    // Undeclared since: its saved output can't be cleaned any more, so it isn't reused.
    expect(retryLastEligible({ ...r, writes: undefined }, first.result.record, first.attempts)).toMatchObject({ ok: false });
  });
});

describe("signals through the scheduler", () => {
  const holder = "me";
  const wire = () => createRoutineWiring({
    dir, builtinDir: dir, converse: async () => ({ content: "", toolCalls: [] }), getModel: () => "m",
    clis: () => [], cliModels: [], getDelegateCli: () => "", path, tools: [], canSchedule: () => true, leaseHolder: () => holder, alarm: () => {},
  });
  const lease = (who: string) => claimSchedulerLease(dbFile(dir), who, "test", Date.now(), 60_000);
  const signal = () => listSignals(dbFile(dir))[0];

  it("a command step's writes land with the run's id, and only under our lease", async () => {
    await saveRoutine(join(dir, "routines"), routine([{ kind: "command", id: "c", command: `echo '${SET}' > "$BEAN_BOARD_OUT"` }], { writes: [decl("c")] }));
    const { scheduler } = wire();
    lease("someone else");
    expect(await scheduler.runNow("r")).toMatchObject({ status: "needs-attention" });
    expect(signal()).toBeUndefined();
    const [lost] = (await loadRoutineStates(routineStateFile(dir))).r!.history;
    expect(lost!.digest.endsWith(`\n\n⚠ ${LOST_NO_LEASE}`)).toBe(true);
    expect(lost!.digest).not.toContain("quota");
    releaseSchedulerLease(dbFile(dir), "someone else");
    lease(holder);
    const ran = await scheduler.runNow("r");
    expect(signal()).toMatchObject({ value: "low", setBy: "r", runId: ran.runs![0]!.id });
    expect(ran.status).toBe("ok");
  });

  it("lost signals leave a failed run failed, and a run whose writes were all refused as it was", async () => {
    const { scheduler } = wire();
    lease("someone else");
    const newest = async () => (await loadRoutineStates(routineStateFile(dir))).r!.history[0]!;
    const report = (text: string): RoutineStep => ({ kind: "command", id: "c", command: `echo '${text}' > "$BEAN_BOARD_OUT"` });
    await saveRoutine(join(dir, "routines"), routine([report(SET), { kind: "command", id: "d", command: "exit 1" }], { writes: [decl("c")] }));
    await scheduler.runNow("r");
    expect(await newest()).toMatchObject({ status: "failed", digest: expect.stringContaining(LOST_NO_LEASE) });
    await saveRoutine(join(dir, "routines"), routine([report("nope")], { writes: [decl("c")] }));
    await scheduler.runNow("r");
    expect(await newest()).toMatchObject({ status: "ok", digest: expect.not.stringContaining("⚠") });
  });

  it("a command watch reports on every live poll, even with nothing new — never on its seed or a preview", async () => {
    lease(holder);
    const items = join(dir, "items");
    writeFileSync(items, '{"id":"1","text":"one"}');
    const watch = { kind: "command" as const, command: `cat '${items}'; echo '${SET}' > "$BEAN_BOARD_OUT"` };
    const w: Routine = { name: "w", enabled: true, watch, steps: [], sinks: {}, writes: [{ key: "quota", values: ["low"], ttlMinutes: null, on: "poll" }] };
    await saveRoutine(join(dir, "routines"), w);
    const { scheduler, pollWatch } = wire();
    await pollWatch(watch);
    await scheduler.checkNow("w"); // seeds
    expect(signal()).toBeUndefined();
    expect(await scheduler.checkNow("w")).toEqual({ newItems: 0 });
    expect(signal()).toMatchObject({ value: "low", setBy: "w" });
    expect(signal()!.runId).toBeUndefined();
    writeFileSync(items, '{"id":"2","text":"two"}');
    expect(await scheduler.checkNow("w")).toEqual({ newItems: 1 });
    expect(signal()!.runId).toMatch(/^[0-9a-f-]{36}$/);

    await saveRoutine(join(dir, "routines"), { ...w, writes: undefined });
    await scheduler.checkNow("w");
    expect(listSignalRejections(dbFile(dir))).toMatchObject([{ routine: "w", key: "quota", value: "low", sourceKind: "watch" }]);
  });

  it("an unreadable report from a command step is one refused write that counts up; the run stays ok, a failed one leaves none", async () => {
    const save = (command: string) => saveRoutine(join(dir, "routines"), routine([{ kind: "command", id: "c", command }], { writes: [decl("c")] }));
    const { scheduler } = wire();
    lease(holder);
    const refused = () => listSignalRejections(dbFile(dir));
    await save(`printf '%s\\nsecret' '${SET}' > "$BEAN_BOARD_OUT"; exit 1`);
    await scheduler.runNow("r");
    expect(refused()).toEqual([]);
    await save(`printf '%s\\nsecret' '${SET}' > "$BEAN_BOARD_OUT"`);
    for (let i = 0; i < 2; i++) expect((await scheduler.runNow("r")).runs![0]!.status).toBe("ok");
    expect(refused()).toMatchObject([{ routine: "r", stepId: "c", key: "", value: "record 2 isn't JSON", sourceKind: "command", count: 2 }]);
    expect(signal()).toBeUndefined();
  });

  it("a later step's failure keeps what a completed step reported: its valid write, or its unreadable report", async () => {
    const { scheduler } = wire();
    lease(holder);
    for (const report of [SET, "nope"]) {
      await saveRoutine(join(dir, "routines"), routine(
        [{ kind: "command", id: "c", command: `echo '${report}' > "$BEAN_BOARD_OUT"` }, { kind: "command", id: "d", command: "exit 1" }], { writes: [decl("c")] }));
      expect((await scheduler.runNow("r")).runs![0]!.status).toBe("failed");
    }
    expect(signal()).toMatchObject({ value: "low" });
    expect(listSignalRejections(dbFile(dir))).toMatchObject([{ stepId: "c", key: "", value: "record 1 isn't JSON", count: 1 }]);
  });

  it("an unreadable report from a live watch poll is a refused write; a seeding poll's isn't", async () => {
    lease(holder);
    await saveRoutine(join(dir, "routines"), {
      name: "w", enabled: true, watch: { kind: "command", command: `echo '{"id":"1","text":"one"}'; echo nope > "$BEAN_BOARD_OUT"` }, steps: [], sinks: {},
      writes: [{ key: "quota", values: ["low"], ttlMinutes: null, on: "poll" }],
    });
    const { scheduler } = wire();
    await scheduler.checkNow("w"); // seeds
    expect(listSignalRejections(dbFile(dir))).toEqual([]);
    expect(await scheduler.checkNow("w")).toEqual({ newItems: 0 });
    expect(listSignalRejections(dbFile(dir))).toMatchObject([{ routine: "w", key: "", value: "record 1 isn't JSON", sourceKind: "watch" }]);
    expect(signal()).toBeUndefined();
  });

  it.each(["saving its state", "marking items seen"])("a poll with nothing new that fails %s commits no signals; the next good one does", async (what) => {
    const commitSignals = vi.fn();
    let fail = true;
    let states: Record<string, RoutineState> = {};
    const boom = (at: string): void => { if (fail && at === what) throw new Error("disk full"); };
    const w: Routine = { name: "w", enabled: true, watch: { kind: "command", command: "x" }, steps: [], sinks: {}, writes: [{ key: "quota", values: ["low"], ttlMinutes: null, on: "poll" }] };
    const sched = createRoutineScheduler({
      loadRoutines: async () => [w], loadStates: async () => states, saveStates: async (s) => { boom("saving its state"); states = s; },
      runRoutine: async () => { throw new Error("unused"); }, deliverDigest: async () => {},
      pollWatch: async (_w, onWrites) => { onWrites?.([{ op: "set", key: "quota", value: "low" }]); return []; },
      watchSeen: { isSeeded: () => true, seed: () => {}, unseen: () => [], markNew: () => { boom("marking items seen"); return []; } },
      commitSignals,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sched.checkNow("w")).toEqual({ newItems: 0, error: "disk full" });
    expect(commitSignals).not.toHaveBeenCalled();
    fail = false;
    expect(await sched.checkNow("w")).toEqual({ newItems: 0 });
    expect(commitSignals).toHaveBeenCalledOnce();
  });

  it("a notify-only watch whose delivery fails commits no signals; the next good poll does", async () => {
    const commitSignals = vi.fn();
    let fail = true;
    let states: Record<string, RoutineState> = {};
    const w: Routine = { name: "w", enabled: true, watch: { kind: "command", command: "x" }, steps: [], sinks: {}, writes: [{ key: "quota", values: ["low"], ttlMinutes: null, on: "poll" }] };
    const sched = createRoutineScheduler({
      loadRoutines: async () => [w], loadStates: async () => states, saveStates: async (s) => { states = s; },
      runRoutine: async () => { throw new Error("unused"); },
      deliverDigest: async () => { if (fail) throw new Error("offline"); },
      pollWatch: async (_w, onWrites) => { onWrites?.([{ op: "set", key: "quota", value: "low" }]); return [{ id: "1", text: "one" }]; },
      watchSeen: { isSeeded: () => true, seed: () => {}, unseen: (_r, ids) => ids, markNew: () => [] },
      commitSignals,
    });
    expect(await sched.checkNow("w")).toEqual({ newItems: 0, error: "offline" });
    expect(commitSignals).not.toHaveBeenCalled();
    fail = false;
    await sched.checkNow("w");
    expect(commitSignals).toHaveBeenCalledExactlyOnceWith("w", states.w!.history[0]!.id, { signals: [{ op: "set", key: "quota", value: "low", ttlMinutes: null }], rejected: [] });
  });
});
