import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, test, vi } from "vitest";
import { buildChatHandler, buildModelsHandler, buildModelMemoryHandlers, canRunSproutOnce, type ChatHandlerDeps } from "../src/chat.js";
import { buildMemoryHandlers } from "../src/memory.js";
import { formatSummaryBlock, HOME_THREAD_ID, type ChatTurn, type Project, type Skill, type Persona, type Memory } from "@bean/core";

test("chat handler wires skills/projects/persona into converse", async () => {
  const skills: Skill[] = [{ name: "review-code", description: "r", body: "BODY", target: "chat" }];
  const projects: Project[] = [{ name: "api", path: "/work/api" }];
  const handler = buildChatHandler({
    loadSkills: async () => skills,
    loadProjects: async () => projects,
    loadPersona: async () => ({ name: "Ponyta", tags: ["Playful"] }),
    converse: async ({ messages }) => {
      expect(messages[0]!.content).toContain("You are Ponyta");
      return {
        content: "on it",
        toolCalls: [{ name: "propose_run", args: { skill: "review-code", project: "/work/api", instruction: "go" } }],
      };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
  });
  const out = await handler({ history: [], message: "review api", droppedUrl: undefined });
  expect(out.reply).toBe("on it");
  expect(out.model).toBe("m");
  expect(out.proposedRun?.projectPath).toBe("/work/api");
  expect(out.proposedRun?.composedPrompt).toContain("BODY");
});

test("signal and group cards are offered only where they show, never in a chat linked to a channel (#1673)", async () => {
  let offered: string[] = [];
  const card = { id: "c1", kind: "signal" as const, action: "clear" as const, title: "Clear ci", change: "red → not set", lines: [] };
  const propose = vi.fn(async () => ({ card }));
  const handler = buildChatHandler({
    loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }),
    converse: async ({ tools }) => {
      offered = tools.map((t) => t.name).filter((n) => n === "propose_signal" || n === "propose_group_pause");
      return { content: "ok", toolCalls: [{ name: "propose_signal", args: { action: "clear", key: "ci" } }] };
    },
    getModel: () => "m", projectSkillsDir: "/b/ps", skillsDir: "/b/s", projectsFile: "/b/p.json", personaFile: "/b/persona.json", projectPersonaFile: "/b/pp.json",
    loadMemories: async () => [], dbFile: "/b/memory.json",
    coordination: (clientId) => (clientId === 7 ? { propose } : undefined),
  });
  expect((await handler({ history: [], message: "clear ci" }, 7, "m1")).coordinationCard).toEqual(card);
  expect(offered).toHaveLength(2);
  expect(propose).toHaveBeenCalledWith({ kind: "signal", action: "clear", key: "ci" }, "m1");
  await handler({ history: [], message: "clear ci" }, 8, "m1"); // an older remote shell
  expect(offered).toEqual([]);
  await handler({ history: [], message: "clear ci", bindingGeneration: "g1" }, 7, "m1");
  expect(offered).toEqual([]);
  expect(propose).toHaveBeenCalledTimes(1);
});

test("the desktop chat's read_sprout reads the live scheduler state (#1730)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-chat-running-"));
  const outs: string[] = [];
  let live: { name: string; runs: number }[] | undefined = [{ name: "daily", runs: 1 }];
  const handler = buildChatHandler({
    loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }),
    converse: async ({ messages }) => {
      const last = messages.at(-1)!;
      if (last.role !== "tool") return { content: "", toolCalls: [{ id: "1", name: "read_sprout", args: { name: "daily" } }] };
      outs.push(String(last.content));
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m", projectSkillsDir: "/b/ps", skillsDir: "/b/s", projectsFile: "/b/p.json", personaFile: "/b/persona.json", projectPersonaFile: "/b/pp.json",
    loadMemories: async () => [], dbFile: join(dir, "bean.db"),
    loadRoutines: async () => [{ name: "daily", enabled: true, cron: "0 9 * * *", steps: [], sinks: {} }],
    backgroundWork: { stateFile: join(dir, ".state.json"), running: () => live, threadsOf: () => [] },
  });
  await handler({ history: [], message: "did daily run?" });
  live = undefined;
  await handler({ history: [], message: "did daily run?" });
  expect(outs[0]).toContain('"running":{"runs":1}');
  expect(outs[1]).toContain('"running":"unknown"');
});

test("chat handler offers the desktop hand-off only to a chat that can open a live session", async () => {
  let toolNames: string[] = [];
  let description = "";
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [{ name: "api", path: "/work/api" }],
    loadPersona: async () => ({ name: "Ponyta", tags: [] }),
    converse: async ({ tools }) => {
      toolNames = tools.map((t) => t.name);
      description = tools.find((t) => t.name === "propose_live_session")?.description ?? "";
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
    liveSessionAvailable: (clientId, mountId) => clientId === 7 && mountId === "m1",
  });
  await handler({ history: [], message: "build it" }, 7, "m1");
  expect(toolNames).toContain("propose_live_session");
  expect(description).toContain("hand this chat over");
  await handler({ history: [], message: "build it" }, 7, "m2");
  expect(toolNames).not.toContain("propose_live_session");
  await handler({ history: [], message: "build it" }, 8, "m1");
  expect(toolNames).not.toContain("propose_live_session");
  await handler({ history: [], message: "build it" }, 7);
  expect(toolNames).not.toContain("propose_live_session");
  await handler({ history: [], message: "build it" });
  expect(toolNames).not.toContain("propose_live_session");
});

test("propose_run offers only chat-target skills, for every client (#1177)", async () => {
  let toolNames: string[] = [];
  let skills: Skill[] = [{ name: "review-code", description: "r", body: "BODY" }];
  const handler = buildChatHandler({
    loadSkills: async () => skills,
    loadProjects: async () => [{ name: "api", path: "/work/api" }],
    loadPersona: async () => ({ name: "Ponyta", tags: [] }),
    converse: async ({ tools }) => {
      toolNames = tools.map((t) => t.name);
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
  });
  await handler({ history: [], message: "review it" }, 7, "m1");
  expect(toolNames).not.toContain("propose_run");
  skills = [{ name: "summarize", description: "s", body: "BODY", target: "chat" }];
  await handler({ history: [], message: "summarize it" }, 7, "m1");
  expect(toolNames).toContain("propose_run");
  // A confirmed skill run's own turn never re-offers it, or the model loops on cards.
  await handler({ history: [], message: "BODY", source: "skill" }, 7, "m1");
  expect(toolNames).not.toContain("propose_run");
});

test("chat handler rejects bad images in main before converse runs (#733)", async () => {
  let called = false;
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse: async () => { called = true; return { content: "x", toolCalls: [] }; },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
  });
  const png = { data: "AAAA", mimeType: "image/png" };
  await expect(handler({ history: [], message: "hi", images: [{ ...png, mimeType: "image/svg+xml" }] })).rejects.toThrow(/PNG, JPEG and WebP/);
  await expect(handler({ history: [], message: "hi", images: [png, png, png, png, png] })).rejects.toThrow(/at most 4/);
  await expect(handler({ history: [], message: "hi", images: [{ ...png, data: "A".repeat(14 * 1024 * 1024) }] })).rejects.toThrow(/10 MB/);
  expect(called).toBe(false);
});

test("chat handler forwards req.images to converse and runs generate_image into generatedImages", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const imagesTmp = await mkdtemp(join(tmpdir(), "bean-imgs-"));
  let calls = 0;
  let sawImageParts = false;
  const progress: (string | undefined)[] = [];
  const b64 = Buffer.from("png!").toString("base64");
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse: async ({ messages, tools }) => {
      calls += 1;
      const last = messages[messages.length - 1]!;
      if (Array.isArray(last.content)) sawImageParts = last.content.some((p) => p.type === "image");
      if (calls === 1) {
        expect(tools.some((t) => t.name === "generate_image")).toBe(true);
        return { content: "", toolCalls: [{ id: "1", name: "generate_image", args: { prompt: "a cat" } }] };
      }
      return { content: "done", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
    imageGen: {
      generate: async () => ({ b64 }),
      getModel: () => "gpt-image-2",
      imagesDir: imagesTmp,
      onStart: (mountId) => { progress.push(mountId); },
    },
  });
  const out = await handler({ history: [], message: "draw a cat", images: [{ data: "AAAA", mimeType: "image/png" }] }, undefined, "mount-1");
  expect(progress).toEqual(["mount-1"]); // image progress is tagged with the asking chat
  expect(sawImageParts).toBe(true);
  expect(out.reply).toBe("done");
  expect(out.generatedImages).toHaveLength(1);
  expect(out.generatedImages![0]!.dataUrl).toBe(`data:image/png;base64,${b64}`);
  expect(out.generatedImages![0]!.path).toMatch(/a-cat\.png$/);
});

test("chat handler offers both memory tools on every typed turn only, and reports the rows forget actually deleted", async () => {
  const seen: Record<string, string[]> = {};
  const intentPrompts: string[] = [];
  let key = "";
  const deleted: string[][] = [];
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse: async ({ messages, tools }) => {
      if (tools.length === 0) { // the memory tools' intent check: fixed prompt + typed text only
        intentPrompts.push(String(messages[1]?.content));
        return { content: '{"remember": false, "forget": true}', toolCalls: [] };
      }
      seen[key] ??= tools.map((t) => t.name).filter((n) => n === "remember" || n === "forget_memory");
      if (key === "forget" && !messages.some((m) => m.role === "tool")) {
        return { content: "", toolCalls: [{ id: "1", name: "forget_memory", args: { ids: ["d", "k"] } }] };
      }
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [
      { id: "d", text: "dentist on Friday", createdAt: "2026-07-03T00:00:00.000Z" },
      { id: "k", text: "uses zed", createdAt: "2026-07-03T00:00:00.000Z" },
    ],
    appendMemories: async () => {},
    deleteMemories: async (_f, ids) => { deleted.push(ids); return ["d"]; }, // "k" already gone
    dbFile: "/b/bean.db",
  });
  for (const [k, req] of Object.entries({
    typed: { message: "hi", source: "typed" as const },
    loopback: { message: "delegate result", source: "loopback" as const },
    skill: { message: "## Skill", source: "skill" as const },
    incognito: { message: "hi", source: "typed" as const, incognito: true },
  })) {
    key = k;
    await handler({ history: [], ...req });
  }
  expect(seen).toEqual({ typed: ["remember", "forget_memory"], loopback: [], skill: [], incognito: [] });
  key = "forget";
  const out = await handler({ history: [], message: "forget the dentist thing", source: "typed" });
  expect(intentPrompts).toEqual(["forget the dentist thing"]);
  expect(deleted).toEqual([["d", "k"]]);
  expect(out.forgotten).toEqual([{ id: "d", text: "dentist on Friday", createdAt: "2026-07-03T00:00:00.000Z" }]);
});

test("chat handler drops disabled skills and injects recalled memories", async () => {
  const skills: Skill[] = [
    { name: "review-code", description: "r", body: "BODY", enabled: true },
    { name: "hidden", description: "h", body: "H", enabled: false },
  ];
  const projects: Project[] = [{ name: "api", path: "/work/api" }];
  let systemContent = "";
  let userContent = "";
  const handler = buildChatHandler({
    loadSkills: async () => skills,
    loadProjects: async () => projects,
    loadPersona: async () => ({ name: "Bean", tags: ["Warm"] }) as Persona,
    converse: async ({ messages, tools }) => {
      systemContent = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      userContent = messages.filter((m) => m.role === "user").map((m) => String(m.content)).join("\n\n");
      const props = (tools[0]!.parameters as { properties: Record<string, { enum?: string[] }> }).properties;
      expect(props.skill?.enum).toEqual(["review-code"]); // "hidden" excluded
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [
      { id: "1", text: "prefers pnpm", createdAt: "2026-07-03T00:00:00.000Z" },
      { id: "2", text: "drinks rooibos", createdAt: "2026-07-03T00:00:00.000Z", subjectId: "29:owner" },
      { id: "3", text: "drinks espresso", createdAt: "2026-07-03T00:00:00.000Z", subjectId: "mia" },
    ],
    ownerSubjectIds: async () => ["disc-owner", "29:owner"],
    dbFile: "/b/memory.json",
  });
  await handler({ history: [], message: "hi" });
  // Recalled memories are user-role data, never system authority.
  expect(userContent).toContain("What you remember (saved preferences and facts");
  expect(userContent).toContain("prefers pnpm");
  // Owner-DM rows read as about the user; other members' private rows as a member (#647).
  expect(userContent).toContain("[2] (about the user) drinks rooibos");
  expect(userContent).toContain("[3] (about a member) drinks espresso");
  expect(systemContent).not.toContain("prefers pnpm");
});

test("chat handler pins the owner's You rows into every recall, whatever the memory size (#650)", async () => {
  let userContent = "";
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse: async ({ messages }) => {
      userContent = messages.filter((m) => m.role === "user").map((m) => String(m.content)).join("\n\n");
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [
      { id: "you", text: "goes by Scen", category: "You", createdAt: "2026-07-01T00:00:00.000Z" },
      ...Array.from({ length: 30 }, (_, i) => ({ id: `f-${i}`, text: `unrelated filler ${i}`, createdAt: "2026-07-03T00:00:00.000Z" })),
    ],
    dbFile: "/b/memory.json",
  });
  await handler({ history: [], message: "what's the weather" });
  expect(userContent).toContain("[you] (about the user) goes by Scen");
});

test("chat handler passes the linked note through to converse (framed user message + proposal slug)", async () => {
  let systemContent = "";
  let noteContent = "";
  const handler = buildChatHandler({
    loadSkills: async () => [{ name: "review-code", description: "r", body: "BODY" }] as Skill[],
    loadProjects: async () => [{ name: "api", path: "/work/api" }] as Project[],
    loadPersona: async () => ({ name: "Bean", tags: ["Warm"] }) as Persona,
    converse: async ({ messages }) => {
      systemContent = messages[0]!.content;
      noteContent = String(messages[1]!.content);
      return { content: "ok", toolCalls: [{ name: "propose_note", args: { title: "T2", body: "B2" } }] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
  });
  const out = await handler({
    history: [], message: "continue",
    linkedNote: { slug: "flaky", title: "Flaky tests", version: 3, body: "old note body" },
  });
  expect(systemContent).toContain("continues from a linked note");
  expect(systemContent).not.toContain("Flaky tests");
  expect(noteContent).toContain('[The linked note "Flaky tests" (v3) is the subject of this chat');
  expect(noteContent).toContain("old note body");
  expect(out.proposedNote?.slug).toBe("flaky");
});

test("chat handler passes delegate availability and web search through to converse", async () => {
  let seenTools: string[] = [];
  let seenWebSearch: boolean | undefined;
  const handler = buildChatHandler({
    loadSkills: async () => [{ name: "review-code", description: "r", body: "BODY" }] as Skill[],
    loadProjects: async () => [{ name: "api", path: "/work/api" }] as Project[],
    loadPersona: async () => ({ name: "Bean", tags: ["Warm"] }) as Persona,
    converse: async ({ tools, webSearch }) => {
      seenWebSearch = webSearch;
      seenTools = tools.map((t) => t.name);
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
    delegateAvailable: () => true,
    webSearch: () => true,
  });
  await handler({ history: [], message: "delegate this" });
  expect(seenTools).toContain("propose_delegate");
  expect(seenWebSearch).toBe(true);
});

test("chat handler offers propose_send only with proposeSend and turns the call into a send card", async () => {
  const base = {
    loadSkills: async () => [] as Skill[],
    loadProjects: async () => [] as Project[],
    loadPersona: async () => ({ name: "Bean", tags: ["Warm"] }) as Persona,
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills", skillsDir: "/b/skills", projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json", projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [], dbFile: "/b/memory.json",
  };
  const offered: string[][] = [];
  const converse: ChatHandlerDeps["converse"] = async ({ tools }) => {
    offered.push(tools.map((t) => t.name));
    return tools.some((t) => t.name === "propose_send")
      ? { content: "", toolCalls: [{ name: "propose_send", args: { destination: "ops", text: "hi" } }] }
      : { content: "ok", toolCalls: [] };
  };
  await buildChatHandler({ ...base, converse } as ChatHandlerDeps)({ history: [], message: "post hi in ops" }, 1, "m1");
  expect(offered[0]).not.toContain("propose_send");
  const seen: string[] = [];
  const withSend = buildChatHandler({
    ...base, converse,
    proposeSend: (destination, body, owner) => { seen.push(destination, body, owner); return { id: "p1", destination, body, options: [] }; },
  } as ChatHandlerDeps);
  // No chat to confirm in (#1539): no card.
  await withSend({ history: [], message: "post hi in ops" });
  expect(offered[1]).not.toContain("propose_send");
  const out = await withSend({ history: [], message: "post hi in ops" }, 1, "m1");
  expect(offered[2]).toContain("propose_send");
  expect(seen).toEqual(["ops", "hi", "m1"]);
  expect(out.sendCard).toEqual({ id: "p1", destination: "ops", body: "hi", options: [] });
  expect(out.proposedSend).toBeUndefined();
});

test("chat handler offers propose_routine only to a client that can save it, and turns the call into a draft card (#982)", async () => {
  const base = {
    loadSkills: async () => [] as Skill[],
    loadProjects: async () => [] as Project[],
    loadPersona: async () => ({ name: "Bean", tags: ["Warm"] }) as Persona,
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills", skillsDir: "/b/skills", projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json", projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [], dbFile: "/b/memory.json",
    loadRoutines: async (): Promise<Routine[]> => [{ name: "old", enabled: false, until: "2020-01-01", cron: "0 9 * * *", steps: [], sinks: {} }],
  };
  const draft = { name: "album", enabled: true, cron: "0 9 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {} };
  const offered: string[][] = [];
  const converse: ChatHandlerDeps["converse"] = async ({ tools }) => {
    offered.push(tools.map((t) => t.name));
    return tools.some((t) => t.name === "propose_routine")
      ? { content: "", toolCalls: [{ name: "propose_routine", args: { json: JSON.stringify(draft) } }] }
      : { content: "ok", toolCalls: [] };
  };
  const seen: { names?: string[]; proposed?: unknown; owner?: string } = {};
  const ops = {
    authoring: (rs: Routine[]) => { seen.names = rs.map((r) => r.name); return { transport: "desktop" as const, existing: ["old"], recipients: [] }; },
    propose: async (p: unknown, owner: string) => { seen.proposed = p; seen.owner = owner; return { id: "d1", name: "album", commitment: false, how: [], tellYou: [] }; },
  };
  const handler = buildChatHandler({ ...base, converse, routineDrafts: (c) => (c === 1 ? ops : undefined) } as ChatHandlerDeps);
  await handler({ history: [], message: "watch it" }, 2, "m1");
  expect(offered[0]).not.toContain("propose_routine");
  const out = await handler({ history: [], message: "watch it" }, 1, "m1");
  expect(offered[1]).toContain("propose_routine");
  expect(seen.names).toEqual(["old"]); // archived names still reach the tool
  expect(seen.proposed).toEqual({ routine: draft, updating: false });
  expect(seen.owner).toBe("m1"); // the card belongs to the chat that asked (#1539)
  expect(out.routineDraft).toMatchObject({ id: "d1" });
  expect(out.proposedRoutine).toBeUndefined();
});

test("buildChatHandler passes todo-driven routine names into converse", async () => {
  const nightlyTodoDriven: Routine = {
    name: "nightly", enabled: true, cron: "0 2 * * *", todoDriven: true,
    steps: [{ kind: "chat", instruction: "x" }], sinks: {},
  };
  const plainRoutine: Routine = {
    name: "plain", enabled: true, cron: "0 8 * * *",
    steps: [{ kind: "chat", instruction: "x" }], sinks: {},
  };
  let seenTools: string[] = [];
  const handler = buildChatHandler({
    loadSkills: async () => [{ name: "review-code", description: "r", body: "BODY" }] as Skill[],
    loadProjects: async () => [{ name: "api", path: "/work/api" }] as Project[],
    loadPersona: async () => ({ name: "Bean", tags: ["Warm"] }) as Persona,
    converse: async ({ tools }) => {
      seenTools = tools.map((t) => t.name);
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
    loadRoutines: async () => [nightlyTodoDriven, plainRoutine],
  });
  await handler({ history: [], message: "queue a task" });
  expect(seenTools).toContain("propose_todo");
});

describe("chat handler sprout runs", () => {
  const watch: Routine = {
    name: "feed-watch", enabled: true, watch: { kind: "command", command: "x" }, todoDriven: true,
    steps: [{ kind: "chat", instruction: "x" }], sinks: { note: true },
  };
  const daily: Routine = { name: "daily", description: "Morning brief", enabled: false, cron: "0 8 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {} };
  const handlerFor = (routines: Routine[], name: string, facts = { pending: 0, seeded: true }, persona = "Bean") => {
    let seenTools: string[] = [];
    const handler = buildChatHandler({
      loadSkills: async () => [] as Skill[],
      loadProjects: async () => [] as Project[],
      loadPersona: async () => ({ name: persona, tags: [] }) as unknown as Persona,
      converse: async ({ tools }) => {
        seenTools = tools.map((t) => t.name);
        return { content: "Here you go", toolCalls: tools.some((t) => t.name === "propose_sprout_run") ? [{ name: "propose_sprout_run", args: { routine: name } }] : [] };
      },
      getModel: () => "m",
      projectSkillsDir: "/b/ps", skillsDir: "/b/s", projectsFile: "/b/p.json", personaFile: "/b/pe.json", projectPersonaFile: "/b/pp.json",
      loadMemories: async () => [], dbFile: "/b/bean.db",
      loadRoutines: async () => routines,
      sproutFacts: async () => facts,
      homeDms: async () => ({ discord: false, teams: true }),
    });
    return { run: () => handler({ history: [], message: "run it" }), tools: () => seenTools };
  };

  it("names Home after the persona plus its DM copies on the card (#1069)", async () => {
    const res = await handlerFor([{ ...daily, enabled: true, feedBrain: true, sinks: {} }], "daily", undefined, "Mr. Bean").run();
    expect(res.sproutRun).toMatchObject({ resultsTo: "this chat, your chat with Mr. Bean and your Teams DM (Seeds & check-ins)" });
  });

  it("freezes the action onto a card", async () => {
    const res = await handlerFor([daily, watch], "daily").run();
    expect(res.proposedSproutRun).toBeUndefined();
    expect(res.sproutRun).toMatchObject({ routine: "daily", action: "run", paused: true });
    expect(res.reply).toBe("Here you go");
    const check = await handlerFor([daily, watch], "feed-watch").run();
    expect(check.sproutRun).toMatchObject({ action: "check", resultsTo: "a note" });
  });

  it("answers a paused or never-reviewed watch with text, not a card", async () => {
    const off = await handlerFor([{ ...watch, enabled: false }], "feed-watch").run();
    expect(off.sproutRun).toBeUndefined();
    expect(off.reply).toBe("feed-watch is off — turn it on in Sprouts.");
    const review = await handlerFor([{ ...watch, enabled: false }], "feed-watch", { pending: 0, seeded: false }).run();
    expect(review.reply).toBe("feed-watch needs its first review in Bean's Sprouts panel.");
  });

  it("leaves archived sprouts out of the catalog; a paused one within the grace stays (#980)", async () => {
    let spec = "";
    const handler = buildChatHandler({
      loadSkills: async () => [] as Skill[], loadProjects: async () => [] as Project[],
      loadPersona: async () => ({ name: "Bean", tags: [] }) as unknown as Persona,
      converse: async ({ tools }) => { spec = JSON.stringify(tools.find((t) => t.name === "propose_sprout_run")); return { content: "ok", toolCalls: [] }; },
      getModel: () => "m",
      projectSkillsDir: "/b/ps", skillsDir: "/b/s", projectsFile: "/b/p.json", personaFile: "/b/pe.json", projectPersonaFile: "/b/pp.json",
      loadMemories: async () => [], dbFile: "/b/bean.db",
      loadRoutines: async () => [
        { ...daily, name: "old-watch", until: "2020-01-01" },
        { ...daily, name: "just-ended", until: new Date(Date.now() - 24 * 60 * 60_000).toISOString() },
      ],
      sproutFacts: async () => ({ pending: 0, seeded: true }),
    });
    await handler({ history: [], message: "run it" });
    expect(spec).toContain("just-ended");
    expect(spec).not.toContain("old-watch");
  });

  it("takes a set time on a typed Home turn only, and spells it out on the card (#1762)", async () => {
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const pending = new Date(Date.now() + 7_200_000).toISOString();
    const pausedUntil = new Date(Date.now() + 86_400_000).toISOString();
    const run = async (routine: Routine, source: "typed" | "loopback", home = true) => {
      const handler = buildChatHandler({
        loadSkills: async () => [] as Skill[], loadProjects: async () => [] as Project[],
        loadPersona: async () => ({ name: "Bean", tags: [] }) as unknown as Persona,
        converse: async ({ tools, messages }) => (tools.some((t) => t.name === "propose_sprout_run") && !messages.some((m) => m.role === "tool")
          ? { content: "Here you go", toolCalls: [{ name: "propose_sprout_run", args: { routine: routine.name, at } }] } : { content: "not here", toolCalls: [] }),
        getModel: () => "m",
        projectSkillsDir: "/b/ps", skillsDir: "/b/s", projectsFile: "/b/p.json", personaFile: "/b/pe.json", projectPersonaFile: "/b/pp.json",
        loadMemories: async () => [], dbFile: "/b/bean.db", loadRoutines: async () => [routine],
        sproutFacts: async () => ({ pending: 0, seeded: true, held: { text: "deploy = busy", canForce: true } }),
        sproutOnce: () => (home ? async () => ({ daily: { history: [], pausedUntil, runOnce: { at: pending, origin: { surface: "desktop" as const } } } }) : undefined),
      });
      return handler({ history: [], message: "run it at 10", source }, 1, "m1");
    };
    const live = { ...daily, enabled: true };
    const { sproutRun } = await run(live, "typed");
    expect(sproutRun).toMatchObject({ action: "run", resultsTo: "this chat", once: { at, replaces: pending } });
    expect(sproutRun!.actionLine).toBe(`Runs once ${sproutRun!.once!.when}`);
    expect(sproutRun!.once!.when).toContain(`(${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
    expect(sproutRun!.notes).toEqual([
      expect.stringMatching(/^Replaces the run set for /), expect.stringMatching(/^Paused until .+\. This run still happens\.$/), expect.stringMatching(/^On hold now: deploy = busy\. .*skipped\.$/),
    ]);
    expect(sproutRun).not.toHaveProperty("held");
    for (const res of [await run(live, "loopback"), await run(live, "typed", false)]) {
      expect(res.sproutRun).toBeUndefined();
      expect(res.reply).toBe("not here");
    }
    // Its end date (#1766): before it nothing changes, in the 7 days after it a note, once archived no card.
    const DAY = 86_400_000;
    const until = (ms: number): string => new Date(Date.parse(at) + ms).toISOString();
    expect((await run({ ...live, until: until(DAY) }, "typed")).sproutRun).toEqual(sproutRun);
    for (const enabled of [true, false]) {
      const noted = await run({ ...live, enabled, until: until(-60_000) }, "typed");
      expect(noted.sproutRun!.notes).toContainEqual(expect.stringMatching(/^Ends .+, \d{4}\. This run still happens\.$/));
      const gone = await run({ ...live, enabled, until: until(-7 * DAY) }, "typed");
      expect(gone.sproutRun).toBeUndefined();
      expect(gone.reply).toMatch(/^daily ended .+, \d{4} and will be archived by then, so it needs a later end date first\. Nothing was scheduled\.$/);
    }
    const refused = await run({ ...watch, name: "daily" }, "typed");
    expect(refused.sproutRun).toBeUndefined();
    expect(refused.reply).toMatch(/^Only ordinary sprouts can run at a set time/);
  });

  it("a set time is offered in Home only, and to a remote shell only once it announced it (#1762)", () => {
    const shell = (features: string[]) => ({ isClient: (c: number) => c < 0, hasFeature: (_: number, f: string) => features.includes(f) });
    expect(canRunSproutOnce(shell([]), 1, HOME_THREAD_ID)).toBe(true);
    expect(canRunSproutOnce(shell(["sproutRunOnce"]), -1, HOME_THREAD_ID)).toBe(true);
    expect(canRunSproutOnce(shell(["coordinationCards"]), -1, HOME_THREAD_ID)).toBe(false);
    expect(canRunSproutOnce(shell([]), 1, "task-chat")).toBe(false);
  });

  it("isn't offered without sproutFacts", async () => {
    let seen: string[] = [];
    const handler = buildChatHandler({
      loadSkills: async () => [] as Skill[], loadProjects: async () => [] as Project[],
      loadPersona: async () => ({ name: "Bean", tags: [] }) as unknown as Persona,
      converse: async ({ tools }) => { seen = tools.map((t) => t.name); return { content: "ok", toolCalls: [] }; },
      getModel: () => "m",
      projectSkillsDir: "/b/ps", skillsDir: "/b/s", projectsFile: "/b/p.json", personaFile: "/b/pe.json", projectPersonaFile: "/b/pp.json",
      loadMemories: async () => [], dbFile: "/b/bean.db", loadRoutines: async () => [daily],
    });
    await handler({ history: [], message: "run it" });
    expect(seen).not.toContain("propose_sprout_run");
  });
});

test("chat handler passes action tools through to converse and executes them", async () => {
  const ran: unknown[] = [];
  const handler = buildChatHandler({
    loadSkills: async () => [{ name: "review-code", description: "r", body: "BODY" }] as Skill[],
    loadProjects: async () => [{ name: "api", path: "/work/api" }] as Project[],
    loadPersona: async () => ({ name: "Bean", tags: ["Warm"] }) as Persona,
    converse: async ({ tools, messages }) => {
      if (messages.at(-1)!.role === "tool") return { content: "done", toolCalls: [] };
      expect(tools.map((t) => t.name)).toContain("set_reminder");
      return { content: "", toolCalls: [{ id: "call_1", name: "set_reminder", args: { text: "t", at: "now" } }] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
    actions: [{
      spec: { name: "set_reminder", description: "d", parameters: { type: "object", properties: {} } },
      run: async (args) => { ran.push(args); return "saved"; },
    }],
  });
  const out = await handler({ history: [], message: "remind me" });
  expect(ran).toEqual([{ text: "t", at: "now" }]);
  expect(out.reply).toBe("done");
});

test("a forget receipt's Undo: memory.append of result.forgotten restores the identical row; a second restore fails loud", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const core = await import("@bean/core");
  const dir = await mkdtemp(join(tmpdir(), "bean-forgot-"));
  try {
    const file = join(dir, "bean.db");
    const row: Memory = { id: "d", text: "dentist on Friday", projectPath: "/work/api", createdAt: "2026-07-03T00:00:00.000Z", subjectId: "bean:owner" };
    await core.appendMemories(file, [row]);
    const handler = buildChatHandler({
      loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
      converse: async ({ messages, tools }) => {
        if (tools.length === 0) return { content: '{"remember": false, "forget": true}', toolCalls: [] };
        return messages.some((m) => m.role === "tool")
          ? { content: "Forgotten.", toolCalls: [] }
          : { content: "", toolCalls: [{ id: "1", name: "forget_memory", args: { ids: ["d"] } }] };
      },
      getModel: () => "m", projectSkillsDir: "/b/ps", skillsDir: "/b/s", projectsFile: "/b/p.json",
      personaFile: "/b/persona.json", projectPersonaFile: "/b/pp.json",
      loadMemories: core.loadMemories, appendMemories: core.appendMemories, deleteMemories: core.deleteMemories,
      dbFile: file,
    });
    const out = await handler({ history: [], message: "forget the dentist", source: "typed" });
    expect(out.forgotten).toEqual([row]);
    expect(await core.loadMemories(file)).toEqual([]);
    const handlers = buildMemoryHandlers({
      loadMemories: core.loadMemories, appendMemories: core.appendMemories, dbFile: file,
    } as Parameters<typeof buildMemoryHandlers>[0]);
    await handlers.append(out.forgotten!);
    expect(await core.loadMemories(file)).toEqual([row]);
    await expect(handlers.append(out.forgotten!)).rejects.toThrow(/UNIQUE/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the chat handler bounds a long history with a rolling summary on the core, local or remote shell alike (#975)", async () => {
  const calls: Array<{ tools: number; messages: Array<{ role: string; content: unknown }> }> = [];
  let failSummary = false;
  const handler = buildChatHandler({
    loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Ponyta", tags: [] }),
    converse: async ({ messages, tools }) => {
      calls.push({ tools: tools.length, messages });
      if (tools.length === 0) {
        if (failSummary) throw new Error("down");
        return { content: "they planned the trip", toolCalls: [] };
      }
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m", projectSkillsDir: "/b/p", skillsDir: "/b/s", projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json", projectPersonaFile: "/b/pp.json", loadMemories: async () => [], dbFile: "/b/memory.json",
  });
  const history: ChatTurn[] = Array.from({ length: 61 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));
  const out = await handler({ history, summary: "they met", message: "next?" });
  expect(out.reply).toBe("ok");
  expect(out.summary).toEqual({ text: "they planned the trip", covers: 41 });
  const sent = calls.at(-1)!.messages.map((m) => m.content);
  expect(sent).toContain(formatSummaryBlock("they planned the trip"));
  expect(sent).not.toContain("turn 40");
  expect(sent).toContain("turn 41");

  // A failed summary call still answers: the old summary and a bounded tail, no new summary.
  failSummary = true;
  const failed = await handler({ history, summary: "they met", message: "next?" });
  expect(failed.reply).toBe("ok");
  expect(failed.summary).toBeUndefined();
  const tail = calls.at(-1)!.messages.map((m) => m.content);
  expect(tail).toContain(formatSummaryBlock("they met"));
  expect(tail).not.toContain("turn 40");
});

test("a gap-flagged message goes to Bean under the core's marker once, and it reads the same as history (#977)", async () => {
  const sent: Array<Array<{ role: string; content: unknown }>> = [];
  const handler = buildChatHandler({
    loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Ponyta", tags: [] }),
    converse: async ({ messages }) => { sent.push(messages); return { content: "ok", toolCalls: [] }; },
    getModel: () => "m", projectSkillsDir: "/b/p", skillsDir: "/b/s", projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json", projectPersonaFile: "/b/pp.json", loadMemories: async () => [], dbFile: "/b/memory.json",
  });
  expect((await handler({ history: [], message: "hi" })).gapMarker).toBeUndefined();
  const out = await handler({ history: [], message: "back again", gap: true });
  const marker = out.gapMarker!;
  expect(marker).toMatch(/^\[— \d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} —\]$/);
  const first = sent.at(-1)!;
  expect(first.at(-1)!.content).toBe(`${marker}\nback again`);
  // The shell keeps the marker on the turn (chatTurns): next turn, every earlier byte is unchanged
  // and the marker reaches the model once.
  await handler({ history: [{ role: "user", content: `${marker}\nback again` }, { role: "assistant", content: "ok" }], message: "and?" });
  const second = sent.at(-1)!;
  expect(second.slice(0, first.length)).toEqual(first);
  expect(second.filter((m) => String(m.content).includes(marker))).toHaveLength(1);
});

test("models handler returns only models the enabled CLIs offer", async () => {
  const handler = buildModelsHandler({
    getAvailableClis: () => ["claude"],
    getCliModels: () => [
      { provider: "claude", models: ["sonnet", "opus", "haiku"] },
      { provider: "opencode", models: ["gpt-5-5"] },
    ],
  });
  const models = await handler();
  expect(models.find((m) => m.id === "sonnet")?.availableOn).toEqual(["claude"]);
  expect(models.find((m) => m.id === "gpt-5-5")).toBeUndefined();
});

test("models handler re-reads clis.json before answering", async () => {
  const cliModels = [{ provider: "claude" as const, models: ["sonnet"] }];
  const handler = buildModelsHandler({
    getAvailableClis: () => ["claude"],
    getCliModels: () => cliModels,
    reload: async () => { cliModels.splice(0, 1, { provider: "claude", models: ["sonnet", "fable"] }); },
  });
  expect((await handler()).map((m) => m.id)).toEqual(["sonnet", "fable"]);
});

test("model memory handlers get/set through the injected store fns against the configured file", async () => {
  const store: Record<string, string> = {};
  const handlers = buildModelMemoryHandlers({
    loadModelMemory: async (file) => { expect(file).toBe("/b/model-memory.json"); return { ...store }; },
    saveModelMemory: async (file, next) => { expect(file).toBe("/b/model-memory.json"); Object.assign(store, next); },
    modelMemoryFile: "/b/model-memory.json",
  });
  expect(await handlers.get("summarize")).toBeUndefined();
  await handlers.set("summarize", "sonnet-4-5");
  expect(await handlers.get("summarize")).toBe("sonnet-4-5");
});

test("concurrent model memory sets on different keys both persist", async () => {
  let disk: Record<string, string> = { keep: "x" };
  const handlers = buildModelMemoryHandlers({
    // Async load/save with a gap between them: unserialized, the second set reads before the first saves.
    loadModelMemory: async () => { await new Promise((r) => setTimeout(r, 5)); return { ...disk }; },
    saveModelMemory: async (_f, next) => { await new Promise((r) => setTimeout(r, 5)); disk = { ...next }; },
    modelMemoryFile: "/b/model-memory.json",
  });
  await Promise.all([handlers.set("live:model:claude", "opus"), handlers.set("desktop:live:project:claude", "/p")]);
  expect(disk).toEqual({ keep: "x", "live:model:claude": "opus", "desktop:live:project:claude": "/p" });
});

test("a failed model memory set doesn't block the next one", async () => {
  let disk: Record<string, string> = {};
  let fail = true;
  const handlers = buildModelMemoryHandlers({
    loadModelMemory: async () => ({ ...disk }),
    saveModelMemory: async (_f, next) => { if (fail) { fail = false; throw new Error("disk full"); } disk = { ...next }; },
    modelMemoryFile: "/b/model-memory.json",
  });
  await expect(handlers.set("a", "1")).rejects.toThrow("disk full");
  await handlers.set("b", "2");
  expect(disk).toEqual({ b: "2" });
});

test("chat handler validates documents before converse: a real PDF reaches it, a spoofed or oversize one is refused", async () => {
  let sawFile: string | undefined;
  let calls = 0;
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse: async ({ messages }) => {
      calls += 1;
      for (const m of messages) {
        if (m.role === "user" && Array.isArray(m.content)) {
          for (const p of m.content) if (p.type === "file") sawFile = p.file.filename;
        }
      }
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
  });
  const pdf = Buffer.from("%PDF-1.4\n%%EOF").toString("base64");
  await handler({ history: [], message: "summarise", documents: [{ data: pdf, filename: "a.pdf" }] });
  expect(sawFile).toBe("a.pdf");
  const spoofed = Buffer.from("not a pdf at all").toString("base64");
  await expect(handler({ history: [], message: "x", documents: [{ data: spoofed, filename: "b.pdf" }] })).rejects.toThrow(/not a PDF/);
  await expect(handler({ history: [], message: "x", documents: [{ data: "A".repeat(14_000_000), filename: "c.pdf" }] })).rejects.toThrow(/10 MB/);
  // A text file (#1628) gets its own checks, whatever the renderer sent.
  await expect(handler({ history: [], message: "x", documents: [{ data: Buffer.from([97, 0]).toString("base64"), filename: "d.csv" }] })).rejects.toThrow(/plain text/);
  expect(calls).toBe(1);
});

test("chat handler sends the request's effort on Bean's model call, and none without one", async () => {
  const seen: (string | undefined)[] = [];
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Ponyta", tags: [] }),
    converse: async ({ effort }) => { seen.push(effort); return { content: "ok", toolCalls: [] }; },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
  });
  await handler({ history: [], message: "think", effort: "high" });
  await handler({ history: [], message: "plain" });
  expect(seen).toEqual(["high", undefined]);
});

test("plant_seed (#1172) rides only typed turns of the chat the host offers it to", async () => {
  let toolNames: string[] = [];
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Ponyta", tags: [] }),
    converse: async ({ tools }) => {
      if (tools.length > 0) toolNames = tools.map((t) => t.name);
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
    seedTools: (mountId) => (mountId === "home" ? ["plant_seed", "resolve_seed", "snooze_seed", "mute_event"].map((name) => ({ spec: { name, description: "d", parameters: {} }, run: async () => "ok" })) : []),
  });
  await handler({ history: [], message: "keep an eye on the refund", source: "typed", incognito: true }, 1, "home");
  expect(toolNames).toEqual(expect.arrayContaining(["plant_seed", "resolve_seed", "snooze_seed", "mute_event"]));
  await handler({ history: [], message: "keep an eye on the refund", source: "typed", incognito: true }, 1, "task");
  expect(toolNames).not.toContain("plant_seed");
  expect(toolNames).not.toContain("resolve_seed");
  expect(toolNames).not.toContain("snooze_seed");
  expect(toolNames).not.toContain("mute_event");
  await handler({ history: [], message: "[delegate result] watch X", source: "loopback" }, 1, "home");
  expect(toolNames).not.toContain("plant_seed");
  expect(toolNames).not.toContain("resolve_seed");
  expect(toolNames).not.toContain("snooze_seed");
  expect(toolNames).not.toContain("mute_event");
});

test("the tracked schedule (#1420) rides Home turns, never a task chat", async () => {
  const seen: boolean[] = [];
  const handler = buildChatHandler({
    loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse: async ({ messages }) => {
      seen.push(messages.some((m) => m.role === "user" && String(m.content).startsWith("Schedule —")));
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m", projectSkillsDir: "/b/ps", skillsDir: "/b/s", projectsFile: "/b/p.json",
    personaFile: "/b/persona.json", projectPersonaFile: "/b/pp.json", loadMemories: async () => [], dbFile: "/b/memory.json",
    schedule: async (mountId) => (mountId === "home" ? [] : undefined),
  });
  await handler({ history: [], message: "am I free at 3?", source: "typed", incognito: true }, 1, "home");
  await handler({ history: [], message: "am I free at 3?", source: "typed", incognito: true }, 1, "task");
  expect(seen).toEqual([true, false]);
});

test("a turn's set reminder and planted Seed come back as Bean lines for its memory episode; a refused call adds none (#1214)", async () => {
  let calls = 0;
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse: async () => {
      calls += 1;
      if (calls > 1) return { content: "done", toolCalls: [] };
      return { content: "", toolCalls: [
        { id: "1", name: "set_reminder", args: { text: "call mom", at: "2026-12-01T09:00:00-08:00" } },
        { id: "2", name: "set_reminder", args: { text: "bad", at: "never" } },
        { id: "3", name: "plant_seed", args: { topicKey: "refund", text: "watch the refund" } },
        { id: "4", name: "plant_seed", args: { topicKey: "full", text: "one too many" } },
        { id: "5", name: "resolve_seed", args: { topicKey: "parcel" } },
        { id: "6", name: "resolve_seed", args: { topicKey: "gone", status: "dismissed" } },
        { id: "7", name: "mute_event", args: { id: "cal:a", muted: true } },
        { id: "8", name: "mute_event", args: { id: "cal:gone", muted: true } },
        { id: "9", name: "plant_seed", args: { topicKey: "asleep", text: "new words" } },
        { id: "10", name: "snooze_seed", args: { topicKey: "refund", until: "2026-12-28" } },
        { id: "11", name: "snooze_seed", args: { topicKey: "refund", until: null } },
        { id: "12", name: "snooze_seed", args: { topicKey: "gone", until: null } },
      ] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
    actions: [{
      spec: { name: "set_reminder", description: "", parameters: { type: "object", properties: {} } },
      run: async (args) => (Number.isNaN(Date.parse((args as { at: string }).at)) ? "error: set_reminder needs { text, at }" : "reminder saved for x"),
    }],
    seedTools: () => [{
      spec: { name: "plant_seed", description: "", parameters: { type: "object", properties: {} } },
      run: async (args) => ((args as { topicKey: string }).topicKey === "full" ? "not planted: Seeds already hold 7 active items" : (args as { topicKey: string }).topicKey === "asleep" ? "existing seed reworded: new words\nIt's still snoozed until Monday, Dec 28, 2026 — tell the owner." : "seed planted: watch the refund"),
    }, {
      spec: { name: "snooze_seed", description: "", parameters: { type: "object", properties: {} } },
      run: async (args) => {
        const { topicKey, until } = args as { topicKey: string; until: string | null };
        return topicKey === "gone" ? 'no active seed "gone" — it may already be crossed off; nothing changed'
          : `${until ? "seed snoozed until Monday, Dec 28, 2026" : "seed awake again"}: refund\nwatch the refund`;
      },
    }, {
      spec: { name: "resolve_seed", description: "", parameters: { type: "object", properties: {} } },
      run: async (args) => ((args as { topicKey: string }).topicKey === "gone" ? 'no active seed "gone" — it may already be crossed off; nothing changed' : "seed done: [parcel] Watching the parcel"),
    }, {
      spec: { name: "mute_event", description: "", parameters: { type: "object", properties: {} } },
      run: async (args) => ((args as { id: string }).id === "cal:gone" ? 'no tracked event with id "cal:gone" — nothing changed' : "heads-up muted: Standup (Mon Dec 21 15:00)\nIt already started, so no heads-up is coming either way."),
    }],
  });
  const tracked: string[] = [];
  await handler({ history: [], message: "remind me", source: "typed" }, undefined, "m1", undefined, undefined, undefined, tracked);
  expect(tracked).toEqual(["[reminder set for 2026-12-01T09:00:00-08:00: call mom]", "[seed planted: watch the refund]", "[seed done: parcel]", "[heads-up muted: Standup (Mon Dec 21 15:00)]",
    "[seed planted: new words]", "[seed snoozed until Monday, Dec 28, 2026: refund]", "[seed awake again: refund]"]);
});

test("desktop recall is the owner's scope: a member's private row never reaches the prompt; remember saves owner-private (#1215)", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const core = await import("@bean/core");
  const dir = await mkdtemp(join(tmpdir(), "bean-owner-scope-"));
  try {
    const file = join(dir, "bean.db");
    const at = "2026-07-03T00:00:00.000Z";
    await core.appendMemories(file, [
      { id: "s", text: "household wifi is bean", createdAt: at },
      { id: "o", text: "owner likes rooibos", createdAt: at, subjectId: "bean:owner" },
      { id: "l", text: "owner said in Discord", createdAt: at, subjectId: "disc-owner" },
      { id: "m", text: "member secret plan", createdAt: at, subjectId: "mia" },
    ]);
    const prompts: string[] = [];
    const handler = buildChatHandler({
      loadSkills: async () => [], loadProjects: async () => [], loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
      converse: async ({ messages, tools }) => {
        if (tools.length === 0) return { content: '{"remember": true, "forget": false}', toolCalls: [] };
        prompts.push(JSON.stringify(messages));
        return messages.some((m) => m.role === "tool")
          ? { content: "Saved.", toolCalls: [] }
          : { content: "", toolCalls: [{ id: "1", name: "remember", args: { text: "Prefers espresso" } }] };
      },
      getModel: () => "m", projectSkillsDir: "/b/ps", skillsDir: "/b/s", projectsFile: "/b/p.json",
      personaFile: "/b/persona.json", projectPersonaFile: "/b/pp.json",
      loadMemories: core.loadMemories, appendMemories: core.appendMemories, deleteMemories: core.deleteMemories,
      ownerSubjectIds: async () => ["bean:owner", "disc-owner"],
      dbFile: file,
    });
    const out = await handler({ history: [], message: "remember that I prefer espresso", source: "typed" });
    expect(prompts[0]).toContain("household wifi is bean");
    expect(prompts[0]).toContain("owner likes rooibos");
    expect(prompts[0]).toContain("owner said in Discord");
    expect(prompts[0]).not.toContain("member secret plan");
    expect(out.remembered?.map((m) => m.subjectId)).toEqual(["bean:owner"]);
    // Persona's admin view still lists every row.
    expect((await core.loadMemories(file)).map((m) => m.id)).toContain("m");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a local window's turn may update a note Bean read; a remote shell's may not (#1428)", async () => {
  let spec = "";
  const retrieve = { spec: { name: "retrieve_note", description: "r", parameters: { type: "object", properties: {} } }, run: async () => "" };
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Bean", tags: [] }),
    converse: async ({ tools }) => { spec = JSON.stringify(tools.find((t) => t.name === "propose_note")); return { content: "ok", toolCalls: [] }; },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
    actions: [retrieve],
  });
  await handler({ history: [], message: "add passport to my trip checklist" }, 7, "m1");
  expect(spec).toContain("updateRef");
  await handler({ history: [], message: "add passport to my trip checklist" }, -1, "m1");
  expect(spec).not.toContain("updateRef");
});

test("a remote shell that keeps note links (#1541) may update a note Bean read; an older one may not", async () => {
  let spec = "";
  const retrieve = { spec: { name: "retrieve_note", description: "r", parameters: { type: "object", properties: {} } }, run: async () => "" };
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Bean", tags: [] }),
    converse: async ({ tools }) => { spec = JSON.stringify(tools.find((t) => t.name === "propose_note")); return { content: "ok", toolCalls: [] }; },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
    actions: [retrieve],
    noteLink: (c) => c === -1,
  });
  await handler({ history: [], message: "add passport to my trip checklist" }, -1, "m1");
  expect(spec).toContain("updateRef");
  await handler({ history: [], message: "add passport to my trip checklist" }, -2, "m1");
  expect(spec).not.toContain("updateRef");
});

// #1508: a mixed `@bean` fan-out names the live agents it also went to, as trailing system text only.
test("coRecipients ride as a trailing 'also addressed' note; the message itself is untouched", async () => {
  const seen: { system: string; trailing: string; last: unknown }[] = [];
  const handler = buildChatHandler({
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse: async ({ messages }) => {
      seen.push({
        system: String(messages[0]!.content),
        trailing: messages.slice(1).filter((m) => m.role === "system").map((m) => String(m.content)).join("\n"),
        last: messages.at(-1)!.content,
      });
      return { content: "ok", toolCalls: [] };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
  });
  const message = "@bean summarize it, @claude @codex review it";
  await handler({ history: [], message });
  // Untrusted wire input: dupes and unknown names drop out, order kept.
  await handler({ history: [], message, coRecipients: ["claude", "codex", "claude", "bogus"] as never });
  await handler({ history: [], message, coRecipients: "claude" as never }, undefined, undefined, undefined, undefined, "follow-up note");
  expect(seen[0]!.trailing).toBe("");
  expect(seen[1]!.trailing).toBe(
    "This message was also addressed to Claude Code, Codex (who may reply separately); answer only your own part — " +
    "don't propose the same task to them or summarize unasked.",
  );
  expect(seen[2]!.trailing).toBe("follow-up note"); // a malformed list adds nothing
  for (const s of seen) expect(s.last).toBe(message);
  expect(seen[1]!.system).toBe(seen[0]!.system); // the cached prefix never changes
});

// #1508 review: the desktop passes its enabled CLIs, so a Claude + Codex plan is valid and beats a competing delegate.
test("a multi-agent plan over the enabled CLIs wins over a competing delegate on the desktop", async () => {
  const steps = [
    { id: "claude-review", kind: "delegate", cli: "claude", instruction: "review it" },
    { id: "codex-review", kind: "delegate", cli: "codex", instruction: "review it" },
  ];
  let planEnum: unknown;
  const deps = (availableClis?: () => ("claude" | "codex")[]) => ({
    loadSkills: async () => [],
    loadProjects: async () => [{ name: "bean", path: "/dev/bean" }],
    loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse: async ({ tools }: { tools: { name: string; parameters: unknown }[] }) => {
      planEnum = (tools.find((t) => t.name === "propose_plan")?.parameters as { properties: { steps: { items: { properties: { cli: { enum: unknown } } } } } })
        .properties.steps.items.properties.cli.enum;
      return {
        content: "",
        toolCalls: [
          { name: "propose_delegate", args: { project: "/dev/bean", instruction: "claude and codex review it" } },
          { name: "propose_plan", args: { project: "/dev/bean", steps } },
        ],
      };
    },
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills",
    skillsDir: "/b/skills",
    projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json",
    projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [],
    dbFile: "/b/memory.json",
    delegateAvailable: () => true,
    planAvailable: () => true,
    ...(availableClis ? { availableClis } : {}),
  }) as unknown as ChatHandlerDeps;
  const out = await buildChatHandler(deps(() => ["claude", "codex"]))({ history: [], message: "@claude @codex review it" }, 1, "m1");
  expect(planEnum).toEqual(["claude", "codex"]);
  expect(out.proposedPlan?.plan.steps).toEqual(steps);
  expect(out.proposedDelegate).toBeUndefined();
  // Without the host's list only claude is offered, so the Codex step can't run and the delegate stands.
  const fallback = await buildChatHandler(deps())({ history: [], message: "@claude @codex review it" }, 1, "m1");
  expect(fallback.proposedPlan).toBeUndefined();
  expect(fallback.proposedDelegate).toBeDefined();
});
