import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRoutineBuilder, sweepStaleBuildDirs, type RoutineBuilderDeps } from "../src/routine-builder.js";
import type { Routine, RoutineBrief, Skill } from "@bean/core";

const skill: Skill = { name: "build-routine", description: "", body: "# Build", hidden: true } as Skill;
const brief = (over: Partial<RoutineBrief> = {}): RoutineBrief => ({
  name: "review-queue", trigger: "watch", source: "PRs for me", sourceKind: "command", via: "gh", everyMinutes: 5,
  notifyOnly: false, steps: [{ kind: "delegate", skill: "code-review", instruction: "Review" }],
  sinks: { chatops: [{ transport: "discord" }] }, missing: [], ...over,
});
const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(agentOutput: string | Error, over: Partial<RoutineBuilderDeps> = {}) {
  const saved: Routine[] = [];
  const deps: RoutineBuilderDeps = {
    loadRoutines: async () => saved,
    saveRoutine: vi.fn(async (r: Routine) => { saved.push(r); }),
    loadSkills: async () => [skill],
    saveSkill: vi.fn(async () => {}),
    pollWatch: vi.fn(async () => [{ id: "1", text: "PR 1" }]),
    fetchText: async () => "",
    tools: () => ["gh"],
    startAgent: vi.fn((_prompt, _brief, onLine) => {
      onLine("BEAN-STEP: command");
      return { done: agentOutput instanceof Error ? Promise.reject(agentOutput) : Promise.resolve(agentOutput), cancel: vi.fn() };
    }),
    ...over,
  };
  return { deps, builder: createRoutineBuilder(deps), saved };
}

const ok = '```json\n{"routine":{"watch":{"kind":"command","command":"gh search prs"},"steps":[{"kind":"delegate","skill":"code-review","instruction":"Review the PR"}]}}\n```';

describe("routine builder", () => {
  it("builds a command watch, re-runs the command itself, and saves it disabled", async () => {
    const t = setup(ok);
    await t.builder.start(brief());
    expect(t.builder.list()[0]).toMatchObject({ status: "building" });
    await flush();
    expect(t.deps.pollWatch).toHaveBeenCalledWith({ kind: "command", command: "gh search prs", everyMinutes: 5 });
    expect(t.saved[0]).toMatchObject({ name: "review-queue", enabled: false, todoDriven: true });
    expect(t.builder.list()).toEqual([]); // the routine itself is now the "needs review" row
  });

  it("a failed test saves nothing and keeps the failure (with exit code) in the list", async () => {
    const t = setup('```json\n{"routine":{},"testError":{"message":"gh auth login","exitCode":4}}\n```');
    await t.builder.start(brief());
    await flush();
    expect(t.saved).toEqual([]);
    expect(t.builder.list()[0]).toMatchObject({ status: "failed", error: "gh auth login", exitCode: 4 });
    t.builder.dismiss("review-queue");
    expect(t.builder.list()).toEqual([]);
  });

  it("keeps a read-only / fresh-context step the agent dropped, or fails without saving", async () => {
    const locked = brief({ steps: [{ kind: "delegate", id: "review", cli: "claude", mode: "plan", freshContext: true, instruction: "Review" }], finalStepDigest: true });
    const t = setup(ok.replace('"kind":"delegate"', '"kind":"delegate","id":"review"'));
    await t.builder.start(locked);
    await flush();
    expect(t.saved[0]).toMatchObject({ finalStepDigest: true, steps: [{ cli: "claude", mode: "plan", freshContext: true, instruction: "Review the PR" }] });
    const dropped = setup('```json\n{"routine":{"watch":{"kind":"command","command":"gh search prs"},"steps":[{"kind":"chat","id":"review","instruction":"Review"}]}}\n```');
    await dropped.builder.start(locked);
    await flush();
    expect(dropped.saved).toEqual([]);
    expect(dropped.builder.list()[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/dropped or duplicated step 1's read-only and fresh-context setting/) });
  });

  it("fails when Bean's own re-run of the command fails", async () => {
    const t = setup(ok, { pollWatch: vi.fn(async () => { throw new Error("exit 1"); }) });
    await t.builder.start(brief());
    await flush();
    expect(t.saved).toEqual([]);
    expect(t.builder.list()[0]?.error).toMatch(/Bean re-ran the command.*exit 1/);
  });

  it("feed briefs skip the agent: find the feed on the page, check it, save", async () => {
    const t = setup(ok, {
      fetchText: async () => '<link rel="canonical" href="https://www.youtube.com/channel/UCabc">',
    });
    await t.builder.start(brief({ name: "yt", sourceKind: "feed", source: "https://www.youtube.com/@x", notifyOnly: true, steps: [] }));
    await flush();
    expect(t.deps.startAgent).not.toHaveBeenCalled();
    expect(t.saved[0]).toMatchObject({
      name: "yt", enabled: false, steps: [],
      watch: { kind: "feed", url: "https://www.youtube.com/feeds/videos.xml?channel_id=UCabc" },
    });
  });

  it("refuses a name that already exists, and never overwrites an existing skill", async () => {
    const t = setup(ok.replace('"steps"', '"skills":[{"name":"build-routine","markdown":"x"},{"name":"fresh","markdown":"# y"}],"steps"'));
    await t.builder.start(brief());
    await flush();
    await expect(t.builder.start(brief())).rejects.toThrow(/already exists/);
    expect(t.deps.saveSkill).not.toHaveBeenCalledWith("build-routine", expect.anything());
  });

  it("cancel drops the build and stops the agent", async () => {
    const cancel = vi.fn();
    const t = setup(ok, { startAgent: vi.fn(() => ({ done: new Promise<string>(() => {}), cancel })) });
    await t.builder.start(brief());
    await flush();
    t.builder.cancel("review-queue");
    expect(cancel).toHaveBeenCalled();
    expect(t.builder.list()).toEqual([]);
  });

  it("refuses a name that could escape the scratch dir", async () => {
    const t = setup(ok);
    await expect(t.builder.start(brief({ name: "x/../.." }))).rejects.toThrow(/lowercase/);
    expect(t.deps.startAgent).not.toHaveBeenCalled();
  });

  it("refuses a brief whose sourceKind isn't feed or command — never builds a command watch by default (#1535)", async () => {
    const t = setup(ok);
    await expect(t.builder.start(brief({ sourceKind: undefined }))).rejects.toThrow(/feed or a command/);
    await expect(t.builder.start(brief({ sourceKind: "shell" as "command" }))).rejects.toThrow(/feed or a command/);
    expect(t.deps.startAgent).not.toHaveBeenCalled();
    expect(t.builder.list()).toEqual([]);
  });
});

describe("sweepStaleBuildDirs (#1535)", () => {
  it("removes only build dirs past the agent's timeout — a live builder's (any host's) and plain files stay", () => {
    const builds = mkdtempSync(join(tmpdir(), "bean-builds-"));
    const now = Date.now();
    const age = (name: string, ageMs: number): void => utimesSync(join(builds, name), (now - ageMs) / 1000, (now - ageMs) / 1000);
    const make = (name: string, ageMs: number): void => {
      mkdirSync(join(builds, name));
      writeFileSync(join(builds, name, "f"), "x");
      age(name, ageMs);
    };
    make("crashed", 60 * 60_000);
    make("live", 60_000);
    writeFileSync(join(builds, "stray-file"), "x");
    age("stray-file", 60 * 60_000);
    expect(sweepStaleBuildDirs(builds, 25 * 60_000, now)).toEqual(["crashed"]);
    expect(readdirSync(builds).sort()).toEqual(["live", "stray-file"]);
    expect(sweepStaleBuildDirs(join(builds, "missing"), 0, now)).toEqual([]);
  });
});
