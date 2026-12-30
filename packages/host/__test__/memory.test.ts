import { expect, test, vi } from "vitest";
import { buildMemoryHandlers } from "../src/index.js";
import type { ChatTurn, Memory, MemoryCandidate } from "@bean/core";

function memoryHandlersFor(over: Partial<Parameters<typeof buildMemoryHandlers>[0]> = {}) {
  const appended: Memory[][] = [];
  const deleted: string[][] = [];
  const batches: string[][] = []; // pendingIds() at each landed batch (the dream check)
  let failures = 0;
  const existing: Memory[] = [{ id: "1", text: "prefers pnpm", createdAt: "2026-07-03T00:00:00.000Z" }];
  const handlers = buildMemoryHandlers({
    loadMemories: async () => existing,
    appendMemories: async (_file, additions) => { appended.push(additions); },
    updateMemory: async () => {},
    deleteMemories: async (_file, ids) => { deleted.push(ids); return ids; },
    extractMemories: async (transcript, ex, projects) => {
      expect(ex).toEqual(existing);
      expect(projects).toEqual([{ name: "api", path: "/work/api" }]);
      return { candidates: transcript.length ? [{ text: "new fact", projectPath: undefined }] : [], rejected: 0, failed: false };
    },
    loadProjects: async () => [{ name: "api", path: "/work/api" }],
    converse: async () => ({ content: "", toolCalls: [] }),
    getModel: () => "m",
    autoMemory: () => true,
    onMemoryBatch: (pendingIds) => { batches.push(pendingIds()); },
    onMemoryFailure: () => { failures++; },
    getLastDream: async () => undefined,
    restoreDreamRun: async () => ({ restored: 0, skipped: 0 }),
    dreamDetails: async () => [],
    dbFile: "/b/bean.db",
    projectsFile: "/b/projects.json",
    ...over,
  });
  /** An episode, as memory-episodes.ts asks for it. */
  const remember = (known: string[] = [], commit = (batch: Memory[]): boolean => { appended.push(batch); return true; }): Promise<Memory[]> =>
    handlers.rememberEpisode(typed, known, commit);
  return { handlers, appended, deleted, batches, existing, remember, failures: () => failures };
}

const typed: ChatTurn[] = [{ role: "user", content: "I prefer pnpm", source: "typed" }];

test("an episode is extracted and saved, then Undo deletes exactly that batch", async () => {
  const { handlers, appended, deleted, batches, remember } = memoryHandlersFor();
  const batch = await remember();
  expect(batch.map((m) => m.text)).toEqual(["new fact"]);
  expect(appended).toEqual([batch]);
  expect(batches).toEqual([batch.map((m) => m.id)]);
  expect(handlers.batch()?.ids).toEqual(batch.map((m) => m.id));
  expect(handlers.pendingIds()).toEqual(batch.map((m) => m.id)); // the scheduled dream leaves these alone
  expect(await handlers.undoBatch()).toBe(1);
  expect(deleted).toEqual([batch.map((m) => m.id)]);
  expect(handlers.batch()).toBeUndefined();
  expect(await handlers.undoBatch()).toBe(0);
});

test("autoMemory off: nothing is read, and the episode is over", async () => {
  let extracted = false;
  const { appended, batches, failures, remember } = memoryHandlersFor({ autoMemory: () => false, extractMemories: async () => { extracted = true; return { candidates: [], rejected: 0, failed: true }; } });
  expect(await remember()).toEqual([]);
  expect(extracted).toBe(false);
  expect(appended).toEqual([[]]); // its cursor still moves
  expect(batches).toEqual([]);
  expect(failures()).toBe(0);
});

test("Undo last dream restores the recorded run once; an undone or absent run is a no-op", async () => {
  const restored: string[] = [];
  let digest: { runId: string; at: string; merged: number; rewritten: number; removed: number; undone?: boolean } | undefined =
    { runId: "r1", at: "2026-09-01T00:00:00.000Z", merged: 1, rewritten: 0, removed: 2 };
  const { handlers } = memoryHandlersFor({
    getLastDream: async () => digest,
    restoreDreamRun: async (_f, runId) => { restored.push(runId); return { restored: 2, skipped: 1 }; },
  });
  expect(await handlers.undoLastDream()).toEqual({ restored: 2, skipped: 1 });
  digest = { ...digest!, undone: true };
  expect(await handlers.undoLastDream()).toEqual({ restored: 0, skipped: 0 });
  digest = undefined;
  expect(await handlers.undoLastDream()).toEqual({ restored: 0, skipped: 0 });
  expect(restored).toEqual(["r1"]);
});

test("no candidates means no batch and no bubble", async () => {
  const { handlers, batches, failures, remember } = memoryHandlersFor({ extractMemories: async () => ({ candidates: [], rejected: 2, failed: false }) });
  expect(await remember()).toEqual([]);
  expect(batches).toEqual([]);
  expect(failures()).toBe(0);
  expect(handlers.batch()).toBeUndefined();
});

test("a failed extraction model call raises exactly one failure bubble", async () => {
  const { appended, batches, failures, remember } = memoryHandlersFor({ extractMemories: async () => ({ candidates: [], rejected: 0, failed: true }) });
  await expect(remember()).rejects.toThrow(/extraction/);
  expect(failures()).toBe(1);
  expect(appended).toEqual([]);
  expect(batches).toEqual([]);
});

test("a store failure raises exactly one failure bubble and keeps the previous Undo batch; so does a commit that turns the batch down, silently", async () => {
  const { handlers, batches, failures, remember } = memoryHandlersFor();
  const first = (await remember()).map((m) => m.id);
  let pending: string[] | undefined;
  await expect(remember([], () => { pending = handlers.batch()?.ids; throw new Error("SQLITE_BUSY"); })).rejects.toThrow("SQLITE_BUSY");
  expect(pending).toHaveLength(1); // the Undo batch before its insert lands: a dream leaves it alone
  expect(pending).not.toEqual(first);
  expect(failures()).toBe(1);
  expect(await remember([], () => false)).toEqual([]);
  expect(failures()).toBe(1);
  expect(handlers.batch()?.ids).toEqual(first);
  expect(batches).toEqual([first]);
});

test("isIncognito reports each chat's live chip; a released or unknown chat reads off the record (#1286)", () => {
  const { handlers } = memoryHandlersFor({});
  for (const k of ["a", "b"]) handlers.open(k);
  expect(handlers.isIncognito("a")).toBe(false);
  handlers.setIncognito("a", true);
  expect(handlers.isIncognito("a")).toBe(true);
  expect(handlers.isIncognito("b")).toBe(false);
  handlers.setIncognito("a", false);
  expect(handlers.isIncognito("a")).toBe(false);
  handlers.release("a");
  handlers.setIncognito("a", false); // too late
  expect(handlers.isIncognito("a")).toBe(true);
});

test("facts forgotten or undone in the chat reach extraction as already remembered", async () => {
  let seen: Memory[] = [];
  const { existing, remember } = memoryHandlersFor({
    extractMemories: async (_t, ex) => { seen = ex; return { candidates: [], rejected: 0, failed: false }; },
  });
  await remember(["Lives in Seattle", "Lives in Seattle"]);
  expect(seen.map((m) => m.text)).toEqual([...existing.map((m) => m.text), "Lives in Seattle"]);
});

test("list shows a channel capture under its current destination name, else its capture-time title", async () => {
  const rows: Memory[] = [
    { id: "a", text: "x", createdAt: "2026-07-03T00:00:00.000Z", sourceId: "teams:19:abc", sourceTitle: "Teams chat abc" },
    { id: "b", text: "y", createdAt: "2026-07-03T00:00:00.000Z", sourceId: "teams:19:gone", sourceTitle: "Teams chat gone" },
    { id: "c", text: "z", createdAt: "2026-07-03T00:00:00.000Z" },
  ];
  const { handlers } = memoryHandlersFor({
    loadMemories: async () => rows,
    sourceLabels: () => new Map([["teams:19:abc", "Task Force"]]),
  });
  expect((await handlers.list()).map((m) => m.sourceTitle)).toEqual(["Task Force", "Teams chat gone", undefined]);
});

test("extraction reads the owner's scope (shared + owner subjects, no member rows); saves are owner-private; list stays unscoped (#1215)", async () => {
  const reads: unknown[][] = [];
  const { appended, existing, remember } = memoryHandlersFor({ ownerSubjectIds: async () => ["bean:owner", "u1"] });
  const { handlers: scoped, remember: rememberScoped } = memoryHandlersFor({
    ownerSubjectIds: async () => ["bean:owner", "u1"],
    loadMemories: async (...args) => { reads.push(args); return existing; },
  });
  await rememberScoped();
  expect(reads).toEqual([["/b/bean.db", ["bean:owner", "u1"], { allSources: true }]]);
  await scoped.list();
  expect(reads.at(-1)).toEqual(["/b/bean.db"]);
  const batch = await remember();
  expect(appended).toEqual([batch]);
  expect(batch.map((m) => m.subjectId)).toEqual(["bean:owner"]);
});
