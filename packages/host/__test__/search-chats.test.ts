import { afterAll, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveDesktopChat, type Persona } from "@bean/core";
import { buildActionTools, routineTools } from "../src/action-tools.js";
import { buildChatHandler, type BoundLog, type ChatHandlerDeps } from "../src/chat.js";

const dir = mkdtempSync(join(tmpdir(), "bean-search-chats-"));
const dbFile = join(dir, "bean.db");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CURRENT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const base = (converse: ChatHandlerDeps["converse"]): ChatHandlerDeps => ({
  loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
  converse, getModel: () => "m", projectSkillsDir: "/b", skillsDir: "/b", projectsFile: "/b", personaFile: "/b", projectPersonaFile: "/b",
  loadMemories: async () => [], appendMemories: async () => {}, deleteMemories: async () => [], dbFile,
  currentThread: (mountId) => (mountId === "m1" ? CURRENT : undefined),
});

test("a typed turn searches the other saved chats, never the one it's in (#1629)", async () => {
  const itemsJson = JSON.stringify([{ kind: "user", id: "1", text: "which router?" }]);
  saveDesktopChat(dbFile, { id: CURRENT, title: "This chat", itemsJson });
  saveDesktopChat(dbFile, { id: OTHER, title: "Home network options", itemsJson });
  let result = "";
  const handler = buildChatHandler(base(async ({ messages }) => {
    const last = messages.at(-1);
    if (last?.role !== "tool") return { content: "", toolCalls: [{ id: "1", name: "search_chats", args: { query: "router" } }] };
    result = String(last.content);
    return { content: "done", toolCalls: [] };
  }));
  await handler({ history: [], message: "which router did we pick?", source: "typed" }, 1, "m1");
  expect(result).toContain("Home network options");
  expect(result).not.toContain("This chat");
});

test.each(["search_chats", "list_notes"])("%s is offered only on typed turns of an unlinked chat, and never to sprout steps (#1629, #1659)", async (tool) => {
  let names: string[] = [];
  const deps = base(async ({ tools }) => { names = tools.map((t) => t.name); return { content: "ok", toolCalls: [] }; });
  const handler = buildChatHandler(deps);
  const offered = async (req: object, h = handler): Promise<boolean> => {
    await h({ history: [], message: "which router?", ...req }, 1, "m1");
    return names.includes(tool);
  };
  expect(await offered({ source: "typed" })).toBe(true);
  expect(await offered({ source: "loopback" })).toBe(false);
  expect(await offered({ source: "skill" })).toBe(false);
  expect(await offered({})).toBe(false);
  // Linked to a Discord thread — bound now, or a stale generation: the reply may be public there.
  expect(await offered({ source: "typed", bindingGeneration: 3 })).toBe(false);
  const bound = { binding: { generation: 1, conversationId: "c" }, ownerChanged: true } as unknown as BoundLog;
  expect(await offered({ source: "typed" }, buildChatHandler({ ...deps, boundLog: () => bound }))).toBe(false);

  const shared = buildActionTools({ remindersFile: "/x", dbFile: "/y", systemControls: () => false });
  expect([...shared, ...routineTools(shared)].map((t) => t.spec.name)).not.toContain(tool);
});
