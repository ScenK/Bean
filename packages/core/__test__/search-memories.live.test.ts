import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { converse, type ConverseDeps } from "../src/converse.js";
import type { Memory } from "../src/memory/memory.js";
import { searchMemoriesTool } from "../src/memory/search.js";
import { makeMemoryTools } from "../src/memory/tools.js";
import { makeOpenAIConverseWithClient } from "../src/openai-chat.js";
import { DEFAULT_PERSONA } from "../src/persona.js";

// When the model searches, and what it then forgets (#1650), which a fake chat can't show. Billed:
//   BEAN_LIVE_OPENAI_KEY=sk-... [BEAN_LIVE_MODEL=gpt-5.4-nano] pnpm --filter @bean/core exec vitest run search-memories.live
const key = process.env.BEAN_LIVE_OPENAI_KEY;
const model = process.env.BEAN_LIVE_MODEL ?? "gpt-4o-mini";

describe.skipIf(!key)(`searching saved facts (live, ${model})`, () => {
  const garden = { name: "Garden", path: "/work/garden" };
  const texts = [
    "The compost supplier is Greenleaf", "The old seed supplier was Acme Seeds", "Tomatoes go by the south fence", "The gate code changes in March",
  ];
  // Old project facts behind 60 newer ones, so recall leaves some of them out.
  const memories: Memory[] = [
    ...texts.map((text, i) => ({ id: `g${i}`, text, projectPath: garden.path, createdAt: `2026-01-0${i + 1}T00:00:00.000Z` })),
    ...Array.from({ length: 60 }, (_, i) => ({ id: `n${i}`, text: `Watched film number ${i}`, createdAt: `2026-02-01T00:00:${String(i).padStart(2, "0")}.000Z` })),
  ];
  const ask = async (text: string) => {
    const llm: ConverseDeps = { model, chat: makeOpenAIConverseWithClient(new OpenAI({ apiKey: key }) as never) };
    const memoryTools = makeMemoryTools({
      append: async () => {}, forget: async (ids) => ids, memories, projects: [garden], latestUserText: text, classifier: llm, isOwner: true,
    });
    const search = searchMemoriesTool({ memories, projects: [garden], forgotten: memoryTools.forgotten });
    let searches = 0;
    const { reply } = await converse({
      history: [], latestUserText: text, skills: [], projects: [garden], persona: DEFAULT_PERSONA, memories, deps: llm,
      actions: [...memoryTools.tools, { ...search, run: async (args) => { searches++; return search.run(args); } }],
    });
    return { reply, searches, forgotten: memoryTools.forgotten.map((m) => m.id) };
  };

  it.each(["what do you remember about the garden project?", "what have I told you about the garden?"])("%s", async (text) => {
    const { reply, searches, forgotten } = await ask(text);
    expect(searches, reply).toBeGreaterThan(0);
    expect(reply, reply).toMatch(/Greenleaf/i);
    expect(forgotten).toEqual([]);
  }, 90_000);

  it.each(["thanks, that's all for now", "what's 12 times 9?"])("doesn't search on: %s", async (text) => {
    expect((await ask(text)).searches).toBe(0);
  }, 90_000);

  it("forgets one clear match", async () => {
    expect((await ask("forget that Acme Seeds was our old seed supplier")).forgotten).toEqual(["g1"]);
  }, 90_000);

  it("asks when several facts could match", async () => {
    const { reply, forgotten } = await ask("forget the supplier thing");
    expect(forgotten, reply).toEqual([]);
    expect(reply, reply).toMatch(/\?|which/i);
  }, 90_000);
});
