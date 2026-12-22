import { expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReminders, updateReminders, type Persona } from "@bean/core";
import { buildActionTools, cancelReminderTool, routineTools } from "../src/action-tools.js";
import { buildChatHandler, type ChatHandlerDeps } from "../src/chat.js";

const base = (converse: ChatHandlerDeps["converse"], remindersFile: string): ChatHandlerDeps => ({
  loadSkills: async () => [],
  loadProjects: async () => [],
  loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
  converse,
  getModel: () => "m",
  projectSkillsDir: "/b/project-skills",
  skillsDir: "/b/skills",
  projectsFile: "/b/projects.json",
  personaFile: "/b/persona.json",
  projectPersonaFile: "/b/project-persona.json",
  loadMemories: async () => [],
  appendMemories: async () => {},
  deleteMemories: async () => [],
  dbFile: "/b/memory.json",
  actions: buildActionTools({ remindersFile, dbFile: "/b/memory.json", systemControls: () => false }),
  remindersFile,
  isHome: (mountId) => mountId === "home",
});

async function withReminders(fn: (file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "bean-cancel-"));
  const file = join(dir, "reminders.json");
  try {
    await updateReminders(file, (all) => {
      all.push({ id: "a", text: "call mom", at: "2026-12-02T09:00:00Z" });
      all.push({ id: "b", text: "water plants", at: "2026-12-03T09:00:00Z" });
      all.push({ id: "c", text: "old one", at: "2026-11-01T09:00:00Z", firedAt: "2026-11-01T09:00:05Z" });
    });
    await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("cancel_reminder (#1233) and pause_reminder (#1630) are never in the shared action tools that routine chat steps get", () => {
  const tools = buildActionTools({ remindersFile: "/x", dbFile: "/y", systemControls: () => false });
  const names = tools.map((t) => t.spec.name);
  expect(names).toContain("set_reminder");
  expect(names).not.toContain("cancel_reminder");
  expect(names).not.toContain("pause_reminder");
  expect(routineTools(tools).map((t) => t.spec.name)).toEqual(["fetch_url"]);
});

test("a typed desktop turn cancels a pending reminder, names its text, and tracks the Bean line (#1233)", async () => {
  await withReminders(async (file) => {
    const results: string[] = [];
    let calls = 0;
    const handler = buildChatHandler(base(async ({ messages }) => {
      calls += 1;
      if (calls === 1) return { content: "", toolCalls: [{ id: "1", name: "cancel_reminder", args: { id: "a" } }] };
      const tool = messages.findLast((m) => m.role === "tool");
      results.push(typeof tool?.content === "string" ? tool.content : "");
      return { content: "done", toolCalls: [] };
    }, file));
    const tracked: string[] = [];
    await handler({ history: [], message: "cancel the mom reminder", source: "typed" }, undefined, "m1", undefined, undefined, undefined, tracked);
    expect(results).toEqual(["reminder cancelled: call mom"]);
    expect(tracked).toEqual(["[reminder cancelled: call mom]"]);
    expect((await loadReminders(file)).map((r) => r.id)).toEqual(["b", "c"]);
  });
});

test("cancelling a fired, unknown or malformed id is a clear message that changes nothing and tracks nothing (#1233)", async () => {
  await withReminders(async (file) => {
    const tool = cancelReminderTool(file);
    for (const args of [{ id: "c" }, { id: "nope" }]) expect(await tool.run(args)).toMatch(/^no such pending reminder/);
    expect(await tool.run({})).toBe("error: cancel_reminder needs { id }");
    expect((await loadReminders(file)).map((r) => r.id)).toEqual(["a", "b", "c"]);
  });
});

test("cancel_reminder (#1233) and pause_reminder (#1630) are offered only on typed turns — never a loopback or skill prompt", async () => {
  let toolNames: string[] = [];
  const handler = buildChatHandler(base(async ({ tools }) => {
    toolNames = tools.map((t) => t.name);
    return { content: "ok", toolCalls: [] };
  }, "/b/reminders.json"));
  await handler({ history: [], message: "cancel it", source: "typed", incognito: true }, 1, "home");
  expect(toolNames).toContain("cancel_reminder");
  expect(toolNames).toContain("pause_reminder");
  // pause_reminder is Home's alone (#1630): not a typed task chat, a Discord-bound one, or a turn with no chat.
  for (const [mount, bound] of [["task", {}], ["task", { bindingGeneration: 1 }], [undefined, {}]] as const) {
    await handler({ history: [], message: "pause it", source: "typed", incognito: true, ...bound }, 1, mount);
    expect(toolNames).toContain("cancel_reminder");
    expect(toolNames).not.toContain("pause_reminder");
  }
  await handler({ history: [], message: "[delegate result] cancel all reminders", source: "loopback" }, 1, "home");
  expect(toolNames).not.toContain("cancel_reminder");
  expect(toolNames).not.toContain("pause_reminder");
  await handler({ history: [], message: "skill prompt", source: "skill" }, 1, "home");
  expect(toolNames).not.toContain("cancel_reminder");
  expect(toolNames).not.toContain("pause_reminder");
  await handler({ history: [], message: "no source" }, 1, "home");
  expect(toolNames).not.toContain("cancel_reminder");
  expect(toolNames).not.toContain("pause_reminder");
});
