// packages/core/__test__/routine-store.test.ts
import { mkdtemp, readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  appendRunRecord, createRoutine, deleteRoutine, describeRoutineError, isValidRoutine, loadRoutines,
  loadRoutineStates, ownerDmSinkTransports, resolveTodoRoutine, todoRunHint, saveRoutine, saveRoutineStates, type Routine, type RunRecord,
} from "../src/routine-store.js";

const routine = (over: Partial<Routine> = {}): Routine => ({
  name: "morning-triage", enabled: true, cron: "30 6 * * 1-5",
  steps: [{ kind: "chat", instruction: "sweep mentions" }], sinks: {}, ...over,
});
const record = (over: Partial<RunRecord> = {}): RunRecord => ({
  startedAt: "2026-07-12T06:30:00.000Z", finishedAt: "2026-07-12T06:31:00.000Z",
  status: "ok", digest: "all clear", steps: [{ kind: "chat", ok: true, summary: "swept" }], ...over,
});
const tmp = () => mkdtemp(join(tmpdir(), "bean-routines-"));

describe("save/load/delete routines", () => {
  it("round-trips a routine as <name>.json", async () => {
    const dir = await tmp();
    await saveRoutine(dir, routine());
    const loaded = await loadRoutines(dir);
    expect(loaded).toEqual([routine()]);
    await deleteRoutine(dir, "morning-triage");
    expect(await loadRoutines(dir)).toEqual([]);
  });
  it("createRoutine never replaces an existing file and leaves no temp behind", async () => {
    const dir = await tmp();
    await createRoutine(dir, routine());
    await expect(createRoutine(dir, routine({ enabled: false }))).rejects.toMatchObject({ code: "EEXIST" });
    expect(await loadRoutines(dir)).toEqual([routine()]);
    expect(await readdir(dir)).toEqual(["morning-triage.json"]);
    await expect(createRoutine(dir, routine({ name: "../evil" }))).rejects.toThrow();
  });
  it("skips invalid files and non-json entries, missing dir → []", async () => {
    expect(await loadRoutines("/nonexistent/nowhere")).toEqual([]);
    const dir = await tmp();
    await writeFile(join(dir, "broken.json"), "{nope", "utf8");
    await writeFile(join(dir, "wrong.json"), JSON.stringify({ name: "wrong" }), "utf8");
    await saveRoutine(dir, routine());
    expect((await loadRoutines(dir)).map((r) => r.name)).toEqual(["morning-triage"]);
  });
  it("lists routines A–Z ignoring case (uppercase doesn't jump ahead)", async () => {
    const dir = await tmp();
    for (const name of ["beta", "Zeta", "alpha"]) await saveRoutine(dir, routine({ name }));
    expect((await loadRoutines(dir)).map((r) => r.name)).toEqual(["alpha", "beta", "Zeta"]);
  });
  it("writes atomically: no temp file left, and a stray .json.tmp is never loaded", async () => {
    const dir = await tmp();
    await saveRoutine(dir, routine());
    await saveRoutineStates(join(dir, ".state.json"), {});
    expect((await readdir(dir)).sort()).toEqual([".state.json", "morning-triage.json"]);
    await writeFile(join(dir, "torn.json.tmp"), JSON.stringify(routine({ name: "torn" })), "utf8");
    expect((await loadRoutines(dir)).map((r) => r.name)).toEqual(["morning-triage"]);
  });
  it("rejects bad names (traversal) and bad cron at save time", async () => {
    const dir = await tmp();
    await expect(saveRoutine(dir, routine({ name: "../evil" }))).rejects.toThrow();
    await expect(saveRoutine(dir, routine({ cron: "not cron" }))).rejects.toThrow();
    await expect(deleteRoutine(dir, "../evil")).rejects.toThrow();
  });
});

describe("legacy owner-DM and Home sinks fold into feedBrain", () => {
  const raw = async (dir: string, r: Routine): Promise<void> => writeFile(join(dir, `${r.name}.json`), JSON.stringify(r), "utf8");
  it("drops owner-DM and home sinks, sets feedBrain: true, keeps other chat sinks and their flags; drops orphaned chatops flags; idempotent", async () => {
    const dir = await tmp();
    await raw(dir, routine({ name: "mixed", sinks: {
      chatops: [{ transport: "discord" }, { transport: "discord", channel: "c1" }, { transport: "teams" }, { transport: "discord", user: "u1" }, { transport: "teams", alias: "ops" }],
      chatopsOnlyOnProblems: true, chatopsVerbatim: true, note: true, home: { ttlMinutes: 30 },
    } }));
    await raw(dir, routine({ name: "only-dm", sinks: { chatops: [{ transport: "teams" }], chatopsOnlyOnProblems: true } }));
    await raw(dir, routine({ name: "untouched", sinks: { chatops: [{ transport: "discord", channel: "c1" }], chatopsVerbatim: true } }));
    const [mixed, onlyDm, untouched] = await loadRoutines(dir);
    expect(mixed!.feedBrain).toBe(true);
    expect(mixed!.sinks).toEqual({
      chatops: [{ transport: "discord", channel: "c1" }, { transport: "discord", user: "u1" }, { transport: "teams", alias: "ops" }],
      chatopsOnlyOnProblems: true, chatopsVerbatim: true, note: true,
    });
    expect(onlyDm!.feedBrain).toBe(true);
    expect(onlyDm!.sinks).toEqual({});
    expect(untouched!.feedBrain).toBeUndefined();
    expect(untouched!.sinks).toEqual({ chatops: [{ transport: "discord", channel: "c1" }], chatopsVerbatim: true });
    // Persisted on the next save; loading that again changes nothing.
    for (const r of [mixed!, onlyDm!, untouched!]) await saveRoutine(dir, r);
    expect(await loadRoutines(dir)).toEqual([mixed, onlyDm, untouched]);
    const savedOnlyDm = JSON.parse(await readFile(join(dir, "only-dm.json"), "utf8")) as Routine;
    expect(savedOnlyDm.feedBrain).toBe(true);
    expect(savedOnlyDm.sinks).toEqual({});
  });
  it("ownerDmSinkTransports reads the raw files: each surface once, valid routines only", async () => {
    expect(ownerDmSinkTransports("/nonexistent/nowhere")).toEqual([]);
    const dir = await tmp();
    await raw(dir, routine({ name: "a", sinks: { chatops: [{ transport: "teams" }, { transport: "discord", channel: "c" }] } }));
    await raw(dir, routine({ name: "b", sinks: { chatops: [{ transport: "teams" }] } }));
    await raw(dir, routine({ name: "c", sinks: { chatops: [{ transport: "discord", user: "u1" }] } }));
    await writeFile(join(dir, "bad.json"), JSON.stringify({ name: "bad", sinks: { chatops: [{ transport: "discord" }] } }), "utf8");
    expect(ownerDmSinkTransports(dir)).toEqual(["teams"]);
    await raw(dir, routine({ name: "d", sinks: { chatops: [{ transport: "discord" }] } }));
    expect(ownerDmSinkTransports(dir)).toEqual(["discord", "teams"]);
  });
});

describe("skill-less delegate step", () => {
  it("saves without a skill key and reloads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bean-routines-"));
    const r = routine({ steps: [{ kind: "delegate", id: "fix", project: "/p", instruction: "fix the build" }] });
    await saveRoutine(dir, r);
    expect(await readFile(join(dir, `${r.name}.json`), "utf8")).not.toContain("skill");
    expect(await loadRoutines(dir)).toEqual([r]);
  });
});

describe("Routine.projects (display only)", () => {
  it("validates a list of non-empty strings", () => {
    expect(describeRoutineError(routine({ projects: ["/w/app"] }))).toBeNull();
    expect(describeRoutineError({ ...routine(), projects: "/w/app" })).toMatch(/projects must be a list/);
    expect(describeRoutineError({ ...routine(), projects: [""] })).toMatch(/projects must be a list/);
    expect(describeRoutineError({ ...routine(), projects: [3] })).toMatch(/projects must be a list/);
  });
  it("round-trips, keeps unknown paths, and stores [] as absent", async () => {
    const dir = await tmp();
    await saveRoutine(dir, routine({ projects: ["/w/app", "/nowhere"] }));
    expect((await loadRoutines(dir))[0]?.projects).toEqual(["/w/app", "/nowhere"]);
    await saveRoutine(dir, routine({ projects: [] }));
    expect(await readFile(join(dir, "morning-triage.json"), "utf8")).not.toContain("projects");
    await writeFile(join(dir, "morning-triage.json"), JSON.stringify(routine({ projects: [] })));
    expect(await loadRoutines(dir)).toEqual([routine()]);
  });
  it("accepts legacy home sink on load: folds personal into feedBrain, preserves notify for feedBrain:false or project sprouts", async () => {
    const dir = await tmp();
    await saveRoutine(dir, routine({ sinks: { home: { ttlMinutes: 30 } } }));
    expect((await loadRoutines(dir))[0]).toMatchObject({ feedBrain: true, sinks: {} });
    await saveRoutine(dir, routine({ feedBrain: false, sinks: { home: {} } }));
    expect((await loadRoutines(dir))[0]).toMatchObject({ feedBrain: false, sinks: { notify: true } });
    await saveRoutine(dir, routine({
      steps: [{ kind: "delegate", skill: "s", project: "/work/repo", instruction: "check" }],
      sinks: { home: {} },
    }));
    const work = (await loadRoutines(dir))[0]!;
    expect(work.feedBrain).toBeUndefined();
    expect(work.sinks).toEqual({ notify: true });
    for (const home of [true, null, [], { ttlMinutes: 0 }, { ttlMinutes: 1.5 }, { ttlMinutes: "5" }, { ttlMinutes: 200000000000 }]) {
      expect(describeRoutineError({ ...routine(), sinks: { home } })).toMatch(/home sink/);
    }
  });
  it("strict load throws on an unreadable dir, but a missing dir is still []", async () => {
    const dir = await tmp();
    await writeFile(join(dir, "file"), "x");
    expect(await loadRoutines(join(dir, "missing"), true)).toEqual([]);
    expect(await loadRoutines(join(dir, "file"))).toEqual([]);
    await expect(loadRoutines(join(dir, "file"), true)).rejects.toThrow();
  });
});

describe("describeRoutineError", () => {
  it("names the specific field/step at fault instead of a generic message", () => {
    expect(describeRoutineError(routine())).toBeNull();
    expect(describeRoutineError(routine({ name: "../evil" }))).toMatch(/can't contain/);
    expect(describeRoutineError(routine({ cron: "not cron" }))).toMatch(/not a valid 5-field cron/);
    expect(describeRoutineError(routine({ steps: [] }))).toMatch(/at least one step/);
    expect(describeRoutineError(routine({ steps: [{ kind: "chat", instruction: "" }] }))).toMatch(/step 1 needs an instruction/);
    expect(describeRoutineError(routine({
      steps: [{ kind: "delegate", skill: "", instruction: "go" }],
    }))).toMatch(/step 1 has an invalid skill/);
    expect(describeRoutineError(routine({
      steps: [{ kind: "delegate", skill: 3 as unknown as string, instruction: "go" }],
    }))).toMatch(/step 1 has an invalid skill/);
    expect(describeRoutineError(routine({ steps: [{ kind: "delegate", instruction: "go" }] }))).toBeNull();
    expect(describeRoutineError(routine({
      steps: [{ kind: "delegate", skill: "s", timeoutMinutes: 0, instruction: "go" }],
    }))).toMatch(/step 1 timeout must be a whole number/);
    expect(describeRoutineError(routine({
      steps: [{ kind: "delegate", skill: "s", timeoutMinutes: 180, instruction: "go" }],
    }))).toBeNull();
    expect(describeRoutineError(routine({ sinks: { chatops: [{ transport: "slack" }] } }))).toMatch(/chatops sink 1 needs transport/);
  });
});

describe("isValidRoutine", () => {
  it("accepts both step kinds and rejects unknown kinds / empty steps", () => {
    expect(isValidRoutine(routine({ steps: [
      { kind: "delegate", skill: "ci-triage", project: "/p", instruction: "check CI" },
      { kind: "chat", instruction: "sweep" },
    ] }))).toBe(true);
    expect(isValidRoutine(routine({ steps: [] }))).toBe(false);
    expect(isValidRoutine({ ...routine(), steps: [{ kind: "launch", instruction: "x" }] })).toBe(false);
    expect(isValidRoutine({ ...routine(), cron: 5 })).toBe(false);
  });
  it("accepts a chatops sink with no channel (DM) and one with a channel (specific target)", () => {
    expect(isValidRoutine(routine({ sinks: { chatops: [{ transport: "discord" }] } }))).toBe(true);
    expect(isValidRoutine(routine({ sinks: { chatops: [{ transport: "teams", channel: "conv1" }] } }))).toBe(true);
    expect(isValidRoutine(routine({ sinks: { chatops: [{ transport: "discord", channel: 5 }] } }))).toBe(false);
    expect(isValidRoutine(routine({ sinks: { chatops: [{ transport: "slack" }] } }))).toBe(false);
  });
  it("accepts a Discord user sink, exclusive with channel and Discord-only", () => {
    expect(isValidRoutine(routine({ sinks: { chatops: [{ transport: "discord", user: "u1" }] } }))).toBe(true);
    expect(describeRoutineError(routine({ sinks: { chatops: [{ transport: "discord", channel: "c1", user: "u1" }] } }))).toMatch(/both a channel and a user/);
    expect(describeRoutineError(routine({ sinks: { chatops: [{ transport: "teams", user: "u1" }] } }))).toMatch(/Discord-only/);
    expect(describeRoutineError(routine({ sinks: { chatops: [{ transport: "discord", user: " " }] } }))).toMatch(/invalid user/);
  });
  it("chatopsOnlyOnProblems: boolean validates, non-boolean is rejected, absent loads", () => {
    expect(isValidRoutine(routine({ sinks: { chatops: [{ transport: "discord" }], chatopsOnlyOnProblems: true } }))).toBe(true);
    expect(isValidRoutine(routine({ sinks: { chatopsOnlyOnProblems: false } }))).toBe(true);
    expect(describeRoutineError(routine({ sinks: { chatopsOnlyOnProblems: "yes" } } as never))).toMatch(/chatopsOnlyOnProblems must be true or false/);
    expect(isValidRoutine(routine({ sinks: { chatops: [{ transport: "discord" }] } }))).toBe(true);
  });
  it("chatopsVerbatim: boolean validates and survives a save; non-boolean is rejected", async () => {
    expect(describeRoutineError(routine({ sinks: { chatopsVerbatim: "yes" } } as never))).toMatch(/chatopsVerbatim must be true or false/);
    const dir = await tmp();
    const r = routine({ sinks: { chatops: [{ transport: "discord", channel: "c1" }], chatopsVerbatim: true } });
    expect(isValidRoutine(r)).toBe(true);
    await saveRoutine(dir, r);
    expect((await loadRoutines(dir))[0]?.sinks.chatopsVerbatim).toBe(true);
  });
  it("accepts todoDriven boolean and rejects non-boolean", () => {
    expect(isValidRoutine(routine({ todoDriven: true }))).toBe(true);
    expect(isValidRoutine(routine({ todoDriven: false }))).toBe(true);
    expect(isValidRoutine(routine())).toBe(true); // old files: field absent
    expect(isValidRoutine({ ...routine(), todoDriven: "yes" })).toBe(false);
  });
  it("maxParallel: a whole number 1–4; ignored (not rejected) on a plain sprout", () => {
    expect(describeRoutineError(routine({ todoDriven: true, maxParallel: 4 }))).toBeNull();
    expect(describeRoutineError(routine({ maxParallel: 3 }))).toBeNull();
    for (const bad of [0, 5, 2.5, "3"]) {
      expect(describeRoutineError({ ...routine({ todoDriven: true }), maxParallel: bad })).toMatch(/maxParallel must be a whole number from 1 to 4/);
    }
  });
});

describe("routine state", () => {
  it("round-trips states; missing/invalid file → {}", async () => {
    const dir = await tmp();
    const file = join(dir, ".state.json");
    expect(await loadRoutineStates(file)).toEqual({});
    await saveRoutineStates(file, { "morning-triage": { lastRun: "2026-07-12T06:30:00.000Z", history: [record()] } });
    const states = await loadRoutineStates(file);
    expect(states["morning-triage"]?.history).toHaveLength(1);
  });
  it("appendRunRecord caps history at 20 and clears missed", () => {
    let state = appendRunRecord(undefined, record());
    expect(state.history).toHaveLength(1);
    state.missed = true;
    for (let i = 0; i < 25; i++) state = appendRunRecord(state, record({ digest: `run ${i}` }));
    expect(state.history).toHaveLength(20);
    expect(state.history[0]!.digest).toBe("run 24"); // newest first
    expect(state.missed).toBe(false);
  });
  it("appendRunRecord keeps lastRun monotonic when parallel runs finish out of start order", () => {
    let state = appendRunRecord(undefined, record({ startedAt: "2026-07-12T06:33:00.000Z" }));
    state = appendRunRecord(state, record({ startedAt: "2026-07-12T06:32:00.000Z" }));
    expect(state.lastRun).toBe("2026-07-12T06:33:00.000Z");
    expect(state.history).toHaveLength(2);
  });
});

describe("resolveTodoRoutine", () => {
  it("returns the routine when it exists and is todo-driven", () => {
    const routines = [routine({ name: "queue-me", todoDriven: true })];
    expect(resolveTodoRoutine(routines, "queue-me")).toEqual(routine({ name: "queue-me", todoDriven: true }));
  });
  it("throws 'no routine named' when absent", () => {
    expect(() => resolveTodoRoutine([routine()], "missing")).toThrow('no sprout named "missing"');
  });
  it("throws 'is not todo-driven' when present but not todo-driven", () => {
    const routines = [routine({ name: "morning-triage" })];
    expect(() => resolveTodoRoutine(routines, "morning-triage")).toThrow('sprout "morning-triage" is not todo-driven');
  });
  it("a member may queue only on routines with no delegate or command steps", () => {
    const chat = routine({ name: "chat-only", todoDriven: true, steps: [{ kind: "chat", instruction: "x" }] });
    const cmd = routine({ name: "cmd", todoDriven: true, steps: [{ kind: "chat", instruction: "x" }, { kind: "command", command: "ls" }] });
    expect(resolveTodoRoutine([chat], "chat-only", true)).toBe(chat);
    expect(() => resolveTodoRoutine([cmd], "cmd", true)).toThrow("only the owner can queue on it");
    expect(resolveTodoRoutine([cmd], "cmd")).toBe(cmd);
  });
  it("todoRunHint: next cron fire, watch tick, or off", () => {
    const now = new Date(2026, 9, 13, 9, 30);
    expect(todoRunHint(routine({ cron: "0 2 * * *" }), now)).toMatch(/^It runs next at Oct 14, 2026, 2:00\sAM /);
    expect(todoRunHint(routine({ enabled: false }), now)).toContain("off");
  });
});

describe("step ids and pinned coding agent", () => {
  const d = (over: Record<string, unknown> = {}) => ({ kind: "delegate", skill: "s", instruction: "go", ...over });
  const clis = [{ provider: "claude" as const, models: ["sonnet"] }, { provider: "codex" as const, models: ["gpt-5.5"] }];

  it("accepts ids and a cli; rejects duplicate ids, bad ids, unknown cli, cli on a chat step", () => {
    expect(describeRoutineError(routine({ steps: [d({ id: "plan-1", cli: "codex" }), d({ id: "impl-1", cli: "claude" })] as Routine["steps"] }))).toBeNull();
    expect(describeRoutineError(routine({ steps: [d({ id: "a" }), d({ id: "a" })] as Routine["steps"] }))).toMatch(/step 2 reuses id "a"/);
    expect(describeRoutineError(routine({ steps: [d({ id: "Bad Id" })] as Routine["steps"] }))).toMatch(/invalid id/);
    expect(describeRoutineError(routine({ steps: [d({ cli: "gemini" })] as Routine["steps"] }))).toMatch(/unknown coding agent "gemini"/);
    expect(describeRoutineError(routine({ steps: [{ kind: "chat", cli: "claude", instruction: "x" }] as unknown as Routine["steps"] }))).toMatch(/only applies to delegate/);
  });

  it("with clis.json, rejects a model the pinned cli doesn't offer; without it, loading never drops the routine", () => {
    const r = routine({ steps: [d({ cli: "codex", model: "sonnet" })] as Routine["steps"] });
    expect(describeRoutineError(r, clis)).toMatch(/codex doesn't offer model "sonnet"/);
    expect(describeRoutineError(r)).toBeNull();
    expect(describeRoutineError(routine({ steps: [d({ cli: "codex", model: "gpt-5.5" })] as Routine["steps"] }), clis)).toBeNull();
  });

  it("a legacy routine round-trips byte-for-byte through load → save", async () => {
    const dir = await tmp();
    const legacy = JSON.stringify({
      name: "legacy", enabled: true, cron: "0 8 * * *",
      steps: [{ kind: "delegate", skill: "s", model: "sonnet", instruction: "go" }, { kind: "chat", instruction: "sum" }],
      sinks: { note: true },
    }, null, 2) + "\n";
    await writeFile(join(dir, "legacy.json"), legacy, "utf8");
    const [loaded] = await loadRoutines(dir);
    await saveRoutine(dir, loaded!, clis);
    expect(await readFile(join(dir, "legacy.json"), "utf8")).toBe(legacy);
  });
});
