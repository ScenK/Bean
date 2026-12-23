import { expect, test } from "vitest";
import type { Memory, Persona } from "@bean/core";
import { buildActionTools, routineTools } from "../src/action-tools.js";
import { buildChatHandler, type BoundLog, type ChatHandlerDeps } from "../src/chat.js";

const base = (converse: ChatHandlerDeps["converse"], memories: Memory[] = []): ChatHandlerDeps => ({
  loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
  converse, getModel: () => "m", projectSkillsDir: "/b", skillsDir: "/b", projectsFile: "/b", personaFile: "/b", projectPersonaFile: "/b",
  loadMemories: async () => memories, appendMemories: async () => {}, deleteMemories: async () => [], dbFile: "/b",
});

test("a typed turn finds a fact recall left out (#1650)", async () => {
  const memories = [
    { id: "old", text: "The seed supplier was Acme", createdAt: "2020-01-01T00:00:00.000Z" },
    ...Array.from({ length: 50 }, (_, i) => ({ id: `n${i}`, text: `film ${i}`, createdAt: "2026-01-01T00:00:00.000Z" })),
  ];
  let recall = "";
  let result = "";
  const handler = buildChatHandler(base(async ({ messages }) => {
    const last = messages.at(-1);
    if (last?.role === "tool") { result = String(last.content); return { content: "done", toolCalls: [] }; }
    recall = messages.map((m) => String(m.content)).find((c) => c.includes("What you remember")) ?? "";
    return { content: "", toolCalls: [{ id: "1", name: "search_memories", args: { query: "supplier" } }] };
  }, memories));
  await handler({ history: [], message: "film", source: "typed" }, 1, "m1");
  expect(recall).toContain("30 of 51 saved facts shown above.");
  expect(recall).not.toContain("Acme");
  expect(result).toContain("[old]");
});

test("search_memories is offered only on typed turns of an unlinked chat that's on the record, never to sprout steps (#1650)", async () => {
  let names: string[] = [];
  const deps = base(async ({ tools }) => { names = tools.map((t) => t.name); return { content: "ok", toolCalls: [] }; });
  const handler = buildChatHandler(deps);
  const offered = async (req: object, h = handler): Promise<boolean> => {
    await h({ history: [], message: "what do you remember?", ...req }, 1, "m1");
    return names.includes("search_memories");
  };
  expect(await offered({ source: "typed" })).toBe(true);
  expect(await offered({ source: "typed", incognito: true })).toBe(false);
  expect(await offered({ source: "loopback" })).toBe(false);
  expect(await offered({ source: "skill" })).toBe(false);
  expect(await offered({})).toBe(false);
  expect(await offered({ source: "typed", bindingGeneration: 3 })).toBe(false);
  const bound = { binding: { generation: 1, conversationId: "c" }, ownerChanged: true } as unknown as BoundLog;
  expect(await offered({ source: "typed" }, buildChatHandler({ ...deps, boundLog: () => bound }))).toBe(false);

  const shared = buildActionTools({ remindersFile: "/x", dbFile: "/y", systemControls: () => false });
  expect([...shared, ...routineTools(shared)].map((t) => t.spec.name)).not.toContain("search_memories");
});
