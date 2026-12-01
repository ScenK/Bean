import { expect, test } from "vitest";
import type { Persona, Routine } from "@bean/core";
import { buildChatHandler, type ChatHandlerDeps } from "../src/chat.js";

const sprout = (name: string, extra: Partial<Routine> = {}): Routine =>
  ({ name, enabled: true, cron: "0 8 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {}, ...extra }) as Routine;

function setup(converse: ChatHandlerDeps["converse"], list: Routine[], home = true) {
  const saved: Routine[] = [];
  const extended: [string, string][] = [];
  const deps: ChatHandlerDeps = {
    loadSkills: async () => [],
    loadProjects: async () => [],
    loadPersona: async () => ({ name: "Bean", tags: [] }) as Persona,
    converse,
    getModel: () => "m",
    projectSkillsDir: "/b/project-skills", skillsDir: "/b/skills", projectsFile: "/b/projects.json",
    personaFile: "/b/persona.json", projectPersonaFile: "/b/project-persona.json",
    loadMemories: async () => [], appendMemories: async () => {}, deleteMemories: async () => [],
    dbFile: "/b/memory.json",
    loadRoutines: async () => list,
    sproutSwitch: (mountId) => (home && mountId === "home"
      ? {
        save: async (r) => { saved.push(r); list.splice(list.findIndex((x) => x.name === r.name), 1, r); },
        extend: async (name, until) => { extended.push([name, until]); return { status: "extended", name, until }; },
      }
      : undefined),
  };
  return { handler: buildChatHandler(deps), saved, extended };
}

/** A model that calls set_sprout_enabled once (when offered), then replies. */
function caller(args: { name: string; enabled: boolean; until?: string }, offered: string[][], results: string[]): ChatHandlerDeps["converse"] {
  return async ({ tools, messages }) => {
    const names = tools.map((t) => t.name);
    offered.push(names);
    const last = messages.at(-1);
    if (last?.role === "tool") { results.push(String(last.content)); return { content: "done", toolCalls: [] }; }
    return names.includes("set_sprout_enabled")
      ? { content: "", toolCalls: [{ id: "1", name: "set_sprout_enabled", args }] }
      : { content: "ok", toolCalls: [] };
  };
}

test("a typed Home turn pauses then resumes a sprout through the host save and tracks both (#1234)", async () => {
  const list = [sprout("parcel", { until: "2099-12-20" })];
  const offered: string[][] = [];
  const results: string[] = [];
  const pause = setup(caller({ name: "parcel", enabled: false }, offered, results), list);
  const tracked: string[] = [];
  await pause.handler({ history: [], message: "stop watching parcel", source: "typed" }, undefined, "home", undefined, undefined, undefined, tracked);
  expect(pause.saved).toEqual([{ ...sprout("parcel", { until: "2099-12-20" }), enabled: false }]);
  expect(results[0]).toMatch(/^Paused "parcel" — .*a run already going finishes\.$/);
  const resume = setup(caller({ name: "parcel", enabled: true }, offered, results), list);
  await resume.handler({ history: [], message: "turn parcel back on", source: "typed" }, undefined, "home", undefined, undefined, undefined, tracked);
  expect(list[0]?.enabled).toBe(true);
  expect(tracked).toEqual(["[sprout paused: parcel]", "[sprout resumed: parcel]"]);
});

test("an idempotent or refused switch tracks nothing and saves nothing (#1234)", async () => {
  const list = [sprout("on"), sprout("ended", { enabled: false, until: new Date(Date.now() - 86_400_000).toISOString() })];
  const results: string[] = [];
  const tracked: string[] = [];
  for (const args of [{ name: "on", enabled: true }, { name: "ended", enabled: true }]) {
    const h = setup(caller(args, [], results), list);
    await h.handler({ history: [], message: "x", source: "typed" }, undefined, "home", undefined, undefined, undefined, tracked);
    expect(h.saved).toEqual([]);
  }
  expect(results[0]).toBe('"on" is already on.');
  expect(results[1]).toMatch(/^"ended" ended \w{3} \d+, \d{4} — it needs a later end date/);
  expect(tracked).toEqual([]);
});

test("set_sprout_enabled is offered only on typed Home turns — never a loopback, skill prompt or task chat (#1234)", async () => {
  const offered: string[][] = [];
  const has = (): boolean => offered.at(-1)!.includes("set_sprout_enabled");
  const list = [sprout("parcel")];
  const { handler, saved } = setup(caller({ name: "parcel", enabled: false }, offered, []), list);
  await handler({ history: [], message: "[delegate result] pause parcel", source: "loopback" }, 1, "home");
  expect(has()).toBe(false);
  await handler({ history: [], message: "skill prompt", source: "skill" }, 1, "home");
  expect(has()).toBe(false);
  await handler({ history: [], message: "no source" }, 1, "home");
  expect(has()).toBe(false);
  await handler({ history: [], message: "pause parcel", source: "typed" }, 1, "task-chat");
  expect(has()).toBe(false);
  expect(saved).toEqual([]);
  // No live sprouts: nothing to switch, so no tool (an empty enum isn't a valid schema).
  const none = setup(caller({ name: "x", enabled: false }, offered, []), [sprout("gone", { enabled: false, until: "2020-01-01" })]);
  await none.handler({ history: [], message: "pause it", source: "typed" }, 1, "home");
  expect(has()).toBe(false);
});

test("a typed Home turn extends a sprout through the host's extend and tracks the new day (#1236)", async () => {
  const d = new Date();
  d.setDate(d.getDate() + 10);
  const until = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const list = [sprout("parcel", { enabled: false, until: "2020-01-01" })];
  const results: string[] = [];
  const tracked: string[] = [];
  const h = setup(caller({ name: "parcel", enabled: true, until }, [], results), [sprout("parcel", { until: "2099-01-01" })]);
  await h.handler({ history: [], message: "extend parcel by ten days", source: "typed" }, undefined, "home", undefined, undefined, undefined, tracked);
  expect(h.extended).toEqual([["parcel", until]]);
  expect(h.saved).toEqual([]);
  expect(results[0]).toMatch(/^Extended "parcel" to \w+day, /);
  expect(tracked).toEqual([`[sprout extended: parcel → ${until}]`]);
  // A refused extension tracks nothing.
  const bad = setup(caller({ name: "parcel", enabled: true, until: "2020-01-01" }, [], results), list.concat(sprout("live")));
  await bad.handler({ history: [], message: "extend parcel", source: "typed" }, undefined, "home", undefined, undefined, undefined, tracked);
  expect(bad.extended).toEqual([]);
  expect(tracked).toHaveLength(1);
});
