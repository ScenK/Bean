import { describe, expect, it, test, vi } from "vitest";
import {
  buildConfigHandlers, buildDeleteSkillHandler, buildListProjectsHandler, buildListSkillsHandler, buildPersonaHandlers,
  buildSaveProjectsHandler, buildSaveSkillHandler, buildTodoHandlers, type ConfigUpdate, type ConfigView,
} from "../src/index.js";
import type { Persona, Project, Skill } from "@bean/core";

test("listSkills handler loads skills from both the project and user skills dirs", async () => {
  const skills: Skill[] = [{ name: "review-code", description: "r", body: "BODY" }];
  const handler = buildListSkillsHandler({
    loadSkills: async (projectDir, userDir) => {
      expect(projectDir).toBe("/b/project-skills");
      expect(userDir).toBe("/b/skills");
      return skills;
    },
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
  });
  expect(await handler()).toEqual(skills);
});

test("listSkills handler filters out hidden skills", async () => {
  const visible: Skill = { name: "review-code", description: "r", body: "BODY" };
  const hidden: Skill = { name: "bean", description: "intro", body: "BODY", hidden: true };
  const handler = buildListSkillsHandler({
    loadSkills: async () => [visible, hidden],
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
  });
  expect(await handler()).toEqual([visible]);
});

test("listSkills handler adds each visible skill's usedBy; unreadable sprouts omit it (unknown, not unused)", async () => {
  const skills: Skill[] = [
    { name: "fix", description: "", body: "" }, { name: "lone", description: "", body: "" },
    { name: "intro", description: "", body: "", hidden: true },
  ];
  const step = [{ kind: "chat" as const, skill: "fix", instruction: "go" }];
  const routines = [
    { name: "nightly", enabled: true, cron: "0 1 * * *", steps: step, sinks: {} },
    { name: "paused", enabled: false, cron: "0 2 * * *", steps: step, sinks: {} },
  ];
  const deps = { loadSkills: async () => skills, projectSkillsDir: "/p", skillsDir: "/u" };
  expect(await buildListSkillsHandler({ ...deps, loadRoutines: async () => routines })()).toEqual([
    { ...skills[0], usedBy: ["nightly", "paused"], usedByOff: ["paused"] }, { ...skills[1], usedBy: [], usedByOff: [] },
  ]);
  const failed = await buildListSkillsHandler({ ...deps, loadRoutines: async () => { throw new Error("EACCES"); } })();
  expect(failed).toEqual(skills.slice(0, 2));
  expect(failed.some((s) => "usedBy" in s || "usedByOff" in s)).toBe(false);
});

test("listProjects handler loads projects from the configured projects file", async () => {
  const projects: Project[] = [{ name: "api", path: "/work/api" }];
  const handler = buildListProjectsHandler({
    loadProjects: async (file) => { expect(file).toBe("/b/projects.json"); return projects; },
    projectsFile: "/b/projects.json",
  });
  expect(await handler()).toBe(projects);
});

test("listProjects handler on the strict loader: a broken projects.json rejects, a missing one is []", async () => {
  const { loadProjectsStrict } = await import("@bean/core");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "bean-list-projects-"));
  try {
    const handler = buildListProjectsHandler({ loadProjects: loadProjectsStrict, projectsFile: join(dir, "projects.json") });
    expect(await handler()).toEqual([]);
    await writeFile(join(dir, "projects.json"), "{oops", "utf8");
    await expect(handler()).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("saveProjects handler", () => {
  const skill = (name: string, extra: Partial<Skill> = {}): Skill => ({ name, description: "", body: "", ...extra });
  const build = (catalog: Skill[]) => {
    const saveProjects = vi.fn(async (_file: string, _projects: Project[]) => {});
    const loadSkills = vi.fn(async (projectDir: string, userDir: string) => {
      expect([projectDir, userDir]).toEqual(["/b/project-skills", "/b/skills"]);
      return catalog;
    });
    const handler = buildSaveProjectsHandler({ saveProjects, loadSkills, projectsFile: "/b/projects.json", projectSkillsDir: "/b/project-skills", skillsDir: "/b/skills" });
    return { handler, saveProjects };
  };

  test("writes to the configured projects file, dropping skill names without a file", async () => {
    const { handler, saveProjects } = build([skill("deploy"), skill("bean", { hidden: true }), skill("off", { enabled: false })]);
    await handler([{ name: "api", path: "/work/api", skills: ["deploy", "gone", "bean", "off"] }, { name: "web", path: "/w" }]);
    expect(saveProjects).toHaveBeenCalledWith("/b/projects.json", [
      { name: "api", path: "/work/api", skills: ["deploy", "bean", "off"] }, { name: "web", path: "/w" },
    ]);
  });

  test("strips a legacy defaultSkill an older shell sends, folding it like a load", async () => {
    const { handler, saveProjects } = build([skill("deploy")]);
    await handler([{ name: "api", path: "/a", defaultSkill: "deploy" } as Project]);
    expect(saveProjects).toHaveBeenCalledWith("/b/projects.json", [{ name: "api", path: "/a", skills: ["deploy"] }]);
  });

  test("an empty (or failed) catalog read prunes nothing", async () => {
    const { handler, saveProjects } = build([]);
    await handler([{ name: "api", path: "/a", skills: ["gone"] }]);
    expect(saveProjects).toHaveBeenCalledWith("/b/projects.json", [{ name: "api", path: "/a", skills: ["gone"] }]);
  });
});

test("saveSkill handler writes through the injected deps with the configured skills dirs", async () => {
  const saveSkill = vi.fn(async () => {});
  const handler = buildSaveSkillHandler({ saveSkill, skillsDir: "/b/skills", projectSkillsDir: "/repo/.bean/skills" });
  await handler("review-code", "new body");
  expect(saveSkill).toHaveBeenCalledWith("/b/skills", "review-code", "new body", "/repo/.bean/skills");
});

test("deleteSkill handler deletes through the injected deps with the configured skills dir", async () => {
  const deleteSkill = vi.fn(async () => {});
  const handler = buildDeleteSkillHandler({ deleteSkill, skillsDir: "/b/skills" });
  await handler("review-code");
  expect(deleteSkill).toHaveBeenCalledWith("/b/skills", "review-code");
});

test("getPersona handler loads persona from the user file, falling back to the project file", async () => {
  const persona: Persona = { name: "Bean", tags: ["Warm"] };
  const handlers = buildPersonaHandlers({
    loadPersona: async (userFile, projectFile) => {
      expect(userFile).toBe("/b/persona.json");
      expect(projectFile).toBe("/b/project-persona.json");
      return persona;
    },
    savePersona: async () => {},
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
  });
  expect(await handlers.get()).toBe(persona);
});

test("savePersona handler writes through the injected deps with the configured persona file", async () => {
  const persona: Persona = { name: "Bean", tags: ["Warm"] };
  const savePersona = vi.fn(async () => {});
  const handlers = buildPersonaHandlers({
    loadPersona: async () => persona,
    savePersona,
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
  });
  await handlers.save(persona);
  expect(savePersona).toHaveBeenCalledWith("/b/persona.json", persona);
});

test("config get handler returns the injected view", () => {
  const view: ConfigView = {
    openaiApiKey: "sk-x", model: "m", terminalApp: "", editorApp: "", delegateCli: "",
    systemControls: false, disabledClis: [],
    paths: { config: "/b/config.json", skills: "/b/skills", projects: "/b/projects.json", persona: "/b/persona.json" },
  };
  const handlers = buildConfigHandlers({ getConfig: () => view, applyConfig: async () => {} });
  expect(handlers.get()).toBe(view);
});

test("config save handler forwards the update to applyConfig", async () => {
  const applied: ConfigUpdate[] = [];
  const notifications: string[] = [];
  const handlers = buildConfigHandlers({
    getConfig: () => ({ openaiApiKey: "", model: "", terminalApp: "", editorApp: "", delegateCli: "", systemControls: false, disabledClis: [], paths: { config: "", skills: "", projects: "", persona: "" } }),
    applyConfig: async (u) => { applied.push(u); },
    onApplied: () => { notifications.push("cli-availability-changed"); },
  });
  await handlers.save({ openaiApiKey: "sk-new", model: "gpt-5", terminalApp: "/Applications/iTerm.app", editorApp: "/Applications/Zed.app", delegateCli: "claude", systemControls: false, disabledClis: ["codex"] });
  expect(applied).toEqual([{ openaiApiKey: "sk-new", model: "gpt-5", terminalApp: "/Applications/iTerm.app", editorApp: "/Applications/Zed.app", delegateCli: "claude", systemControls: false, disabledClis: ["codex"] }]);
  expect(notifications).toEqual(["cli-availability-changed"]);
});

describe("buildTodoHandlers", () => {
  const routines = [
    { name: "nightly", enabled: true, cron: "0 2 * * *", todoDriven: true, steps: [{ kind: "chat" as const, instruction: "x" }], sinks: {} },
    { name: "plain", enabled: true, cron: "0 8 * * *", steps: [{ kind: "chat" as const, instruction: "x" }], sinks: {} },
  ];
  const makeDeps = () => {
    const added: { routine: string; text: string }[] = [];
    return {
      added,
      deps: {
        dbFile: "/tmp/unused.db",
        loadRoutines: async () => routines,
        addTodo: async (_f: string, routine: string, text: string) => {
          added.push({ routine, text });
          return { id: "1", routine, text, status: "pending" as const, createdAt: "", order: 1 };
        },
        listTodos: async () => [], listAllTodos: async () => [],
        editTodoText: async () => {}, deleteTodo: async () => {}, reorderTodo: async () => {},
        clearFinishedTodos: async () => {}, retryTodo: async () => {},
      },
    };
  };

  it("add inserts into a todo-driven routine's queue", async () => {
    const { deps, added } = makeDeps();
    const h = buildTodoHandlers(deps);
    await h.add("nightly", "do the thing");
    expect(added).toEqual([{ routine: "nightly", text: "do the thing" }]);
  });

  it("retry refuses a todo of an archived sprout; an in-grace one retries (#980)", async () => {
    const retried: string[] = [];
    const todo = (id: string, routine: string) => ({ id, routine, text: "x", status: "failed" as const, createdAt: "", order: 1 });
    const h = buildTodoHandlers({
      ...makeDeps().deps,
      loadRoutines: async () => [
        { ...routines[0]!, name: "old", enabled: false, until: "2020-01-01" },
        { ...routines[0]!, name: "recent", enabled: false, until: new Date(Date.now() - 60_000).toISOString() },
      ],
      listAllTodos: async () => [todo("a", "old"), todo("b", "recent")],
      retryTodo: async (_f: string, id: string) => { retried.push(id); },
    });
    await expect(h.retry("a")).rejects.toThrow(/archived/);
    await h.retry("b");
    expect(retried).toEqual(["b"]);
  });

  it("add rejects unknown and non-todo-driven routines", async () => {
    const { deps } = makeDeps();
    const h = buildTodoHandlers(deps);
    await expect(h.add("ghost", "x")).rejects.toThrow();
    await expect(h.add("plain", "x")).rejects.toThrow();
  });
});
