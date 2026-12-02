import { expect, test, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, openDb } from "../src/db.js";
import { dbFile } from "../src/config.js";
import {
  appendMemories, claimDreamLease, deleteMemories, dreamDetails, getMemoryMeta, loadMemories, restoreDreamRun,
  shareMemory, updateMemory, updateMemoryCategory, type DreamDigest,
} from "../src/memory/store.js";
import { DREAM_POLICY_VERSION, maybeDream, planDream } from "../src/memory/dream.js";
import { CONSOLIDATE_INSTRUCTIONS } from "../src/memory/consolidate.js";
import { createHash } from "node:crypto";
import { MEMORY_TEXT_MAX } from "../src/memory/extract.js";
import { speakerLabel } from "../src/memory/memory.js";
import type { ConverseDeps, ToolCall } from "../src/converse.js";
import type { Memory } from "../src/memory/memory.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bean-dream-"));
  file = dbFile(dir);
});
afterEach(async () => {
  closeDb(file);
  await rm(dir, { recursive: true, force: true });
});

const DAY = 24 * 3_600_000;
const T0 = Date.parse("2026-09-01T00:00:00.000Z");
const m = (id: string, text: string, createdAt = "2026-08-01T00:00:00.000Z", projectPath?: string): Memory =>
  ({ id, text, createdAt, projectPath });
const five = (): Memory[] => ["a", "b", "c", "d", "e"].map((id) => m(id, `fact ${id}`));

function chatCalling(toolCalls: ToolCall[], onCall?: () => Promise<void>): ConverseDeps["chat"] {
  return async () => { await onCall?.(); return { content: "", toolCalls }; };
}
const deps = (chat: ConverseDeps["chat"], nowMs = T0) => ({ dbFile: file, chat, model: "m", now: () => new Date(nowMs) });
const texts = async (): Promise<string[]> => (await loadMemories(file)).map((x) => x.text).sort();
const setMeta = (key: string, value: unknown): void => {
  openDb(file).prepare("INSERT INTO memory_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify(value));
};

test("dream needs ≥5 new memories and then waits 24h", async () => {
  setMeta("dreamPolicyVersion", DREAM_POLICY_VERSION); // a store already reviewed under the current rules
  await appendMemories(file, five().slice(0, 4));
  let calls = 0;
  const chat = chatCalling([{ name: "drop_memory", args: { id: "a" } }], async () => { calls++; });
  expect(await maybeDream(deps(chat))).toBeUndefined();
  expect(calls).toBe(0);

  await appendMemories(file, [m("e", "fact e")]);
  expect((await maybeDream(deps(chat)))?.removed).toBe(1);
  expect(calls).toBe(1);

  // Five more new facts, but under 24h later: no second run.
  await appendMemories(file, ["f", "g", "h", "i", "j"].map((id) => m(id, `fact ${id}`, new Date(T0 + 1000).toISOString())));
  expect(await maybeDream(deps(chat, T0 + DAY - 1))).toBeUndefined();
  expect(calls).toBe(1);
  expect(await maybeDream(deps(chatCalling([]), T0 + DAY + 1))).toBeUndefined(); // ran, but changed nothing
  expect(await getMemoryMeta(file, "lastDreamAt")).toBe(new Date(T0 + DAY + 1).toISOString());
});

test("two concurrent triggers commit exactly once", async () => {
  await appendMemories(file, five());
  let calls = 0;
  const chat = chatCalling([{ name: "drop_memory", args: { id: "a" } }], async () => { calls++; });
  const results = await Promise.all([maybeDream(deps(chat)), maybeDream(deps(chat))]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(calls).toBe(1);
  expect(await texts()).toEqual(["fact b", "fact c", "fact d", "fact e"]);
});

test("a live lease blocks a run; a stale one (>10 min) is taken over", async () => {
  await appendMemories(file, five());
  expect(await claimDreamLease(file, "crashed-run", T0 - 60_000, 10 * 60_000)).toBe(true);
  expect(await maybeDream(deps(chatCalling([{ name: "drop_memory", args: { id: "a" } }])))).toBeUndefined();
  const later = T0 - 60_000 + 10 * 60_000 + 1;
  expect((await maybeDream(deps(chatCalling([{ name: "drop_memory", args: { id: "a" } }]), later)))?.removed).toBe(1);
});

test("a memory appended mid-dream survives", async () => {
  await appendMemories(file, five());
  const chat = chatCalling(
    [{ name: "merge_memories", args: { ids: ["a", "b"], mergedText: "facts a and b" } }],
    () => appendMemories(file, [m("new", "said during the dream")]),
  );
  expect((await maybeDream(deps(chat)))?.merged).toBe(1);
  expect(await texts()).toEqual(["fact c", "fact d", "fact e", "facts a and b", "said during the dream"]);
});

test("a row edited mid-dream aborts the whole run with no partial mutation", async () => {
  await appendMemories(file, five());
  const chat = chatCalling(
    [
      { name: "merge_memories", args: { ids: ["a", "b"], mergedText: "facts a and b" } },
      { name: "drop_memory", args: { id: "c" } },
    ],
    () => updateMemory(file, "c", "fact c, edited"),
  );
  expect(await maybeDream(deps(chat))).toBeUndefined();
  expect(await texts()).toEqual(["fact a", "fact b", "fact c, edited", "fact d", "fact e"]);
  expect(await getMemoryMeta(file, "lastDreamAt")).toBeUndefined();
  expect(await getMemoryMeta(file, "dreamPolicyVersion")).toBeUndefined();
});

test("planDream refuses cross-scope and overlapping merges and caps drops", () => {
  const mems = [
    m("g1", "global one"), m("g2", "global two"),
    m("p1", "bean one", undefined, "/p/bean"), m("q1", "api one", undefined, "/p/api"),
    ...Array.from({ length: 10 }, (_, i) => m(`x${i}`, `stale ${i}`)),
  ];
  const plan = planDream(mems, {
    merges: [
      { ids: ["g1", "p1"], mergedText: "global + project" }, // mixes scopes
      { ids: ["p1", "q1"], mergedText: "two projects" }, // mixes projects
      { ids: ["g1", "g2"], mergedText: "globals merged" },
      { ids: ["g2", "x0"], mergedText: "overlaps the previous group" },
      { ids: ["x1"], mergedText: "stale 1" }, // a no-op rewrite
    ],
    drops: Array.from({ length: 10 }, (_, i) => `x${i}`),
  }, "run", "2026-09-01T00:00:00.000Z");
  expect(plan.groups.filter((g) => g.text)).toEqual([{ ids: ["g1", "g2"], text: "globals merged", projectPath: undefined }]);
  expect(plan.digest.removed).toBe(3); // max(3, 20% of 14 = 2)
});

test("planDream never merges across speaker prefixes, and a merge keeps its prefix", () => {
  const long = speakerLabel("A".repeat(60));
  const mems = [m("l1", `${long}: Prefers coffee`), m("o", "Prefers tea"), m("a1", "Mia: Prefers tea"), m("a2", "Mia: Drinks oolong"), m("b1", "Gus: Prefers tea")];
  const plan = planDream(mems, {
    merges: [
      { ids: ["o", "a1"], mergedText: "Prefers tea" }, // owner + Mia
      { ids: ["a1", "b1"], mergedText: "Mia: Prefers tea" }, // two speakers
      { ids: ["a2"], mergedText: "Drinks oolong" }, // rewrite drops the prefix
      { ids: ["a1", "a2"], mergedText: "Mia: Prefers tea, mostly oolong" },
      { ids: ["o", "l1"], mergedText: "Prefers coffee" }, // a long name capture capped to the parsed width
    ],
    drops: [],
  }, "run", "2026-09-01T00:00:00.000Z");
  expect(plan.groups).toEqual([{ ids: ["a1", "a2"], text: "Mia: Prefers tea, mostly oolong", projectPath: undefined }]);
});

test("Undo last dream restores the run, skips a group edited since, and keeps FTS in step", async () => {
  await appendMemories(file, [...five(), m("r", "trip is next week")]);
  const chat = chatCalling([
    { name: "merge_memories", args: { ids: ["a", "b"], mergedText: "facts a and b" } },
    { name: "merge_memories", args: { ids: ["r"], mergedText: "trip is the week of 2026-08-08" } },
    { name: "drop_memory", args: { id: "c" } },
  ]);
  const digest = (await maybeDream(deps(chat)))!;
  expect(digest).toMatchObject({ merged: 1, rewritten: 1, removed: 1 });
  expect(await dreamDetails(file, digest.runId)).toEqual([
    { before: ["fact a", "fact b"], after: "facts a and b" },
    { before: ["trip is next week"], after: "trip is the week of 2026-08-08" },
    { before: ["fact c"], after: undefined },
  ]);

  // The user edits the rewritten fact before undoing: that group keeps their edit.
  const rewritten = (await loadMemories(file)).find((x) => x.text.startsWith("trip is the week"))!;
  await updateMemory(file, rewritten.id, "trip moved to September");
  expect(await restoreDreamRun(file, digest.runId)).toEqual({ restored: 2, skipped: 1 });
  expect(await texts()).toEqual(["fact a", "fact b", "fact c", "fact d", "fact e", "trip moved to September"]);
  expect(((await getMemoryMeta(file, "lastDream")) as DreamDigest).undone).toBe(true);
  expect(await restoreDreamRun(file, digest.runId)).toEqual({ restored: 0, skipped: 0 }); // idempotent

  const fts = (q: string) => (openDb(file).prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?").get(q) as { n: number }).n;
  expect(fts('"fact a"')).toBe(1);
  expect(fts('"facts a and b"')).toBe(0);
  expect(fts("september")).toBe(1);
  await deleteMemories(file, ["a"]);
  expect(fts('"fact a"')).toBe(0);
});

test("the pending auto-save batch is left out of the run", async () => {
  await appendMemories(file, five());
  let seen = "";
  const chat: ConverseDeps["chat"] = async ({ messages }) => { seen = String(messages[1]!.content); return { content: "", toolCalls: [] }; };
  let pending = ["a"];
  const deferred = maybeDream({ ...deps(chat), exclude: () => pending });
  pending = ["e"]; // a later close replaced the pending batch before the snapshot
  await deferred;
  expect(seen).toContain("fact a");
  expect(seen).not.toContain("fact e"); // read at snapshot time, not when the run was triggered
});

test("a model outage doesn't advance the watermark, so the next close retries", async () => {
  await appendMemories(file, five());
  expect(await maybeDream(deps(async () => { throw new Error("503"); }))).toBeUndefined();
  expect(await getMemoryMeta(file, "lastDreamAt")).toBeUndefined();
  expect(await getMemoryMeta(file, "dreamPolicyVersion")).toBeUndefined();
  expect((await maybeDream(deps(chatCalling([{ name: "drop_memory", args: { id: "a" } }]))))?.removed).toBe(1);
});

test("an old digest is dropped with its pruned history, and only the current last dream is undoable", async () => {
  await appendMemories(file, five());
  const first = (await maybeDream(deps(chatCalling([{ name: "drop_memory", args: { id: "a" } }]))))!;
  await appendMemories(file, ["f", "g", "h", "i", "j"].map((id) => m(id, `fact ${id}`, new Date(T0 + 1000).toISOString())));
  // 31 days later a no-change run prunes the first run's history — its Undo must go too.
  expect(await maybeDream(deps(chatCalling([]), T0 + 31 * DAY))).toBeUndefined();
  expect(await getMemoryMeta(file, "lastDream")).toBeUndefined();
  expect(await restoreDreamRun(file, first.runId)).toEqual({ restored: 0, skipped: 0 });
  expect(await texts()).not.toContain("fact a");
});

test("planDream refuses merges across category or source", () => {
  const mems: Memory[] = [
    { ...m("y1", "likes tea"), category: "You" }, { ...m("y2", "likes green tea"), category: "You" },
    { ...m("w1", "likes oolong"), category: "Work" }, m("u1", "drinks tea"),
    { ...m("s1", "Mia: tea"), sourceId: "discord:1" }, { ...m("s2", "Mia: oolong"), sourceId: "discord:2" },
  ];
  const plan = planDream(mems, {
    merges: [
      { ids: ["y1", "w1"], mergedText: "likes tea and oolong" }, // two categories
      { ids: ["y2", "u1"], mergedText: "drinks green tea" }, // category + uncategorized
      { ids: ["s1", "s2"], mergedText: "Mia: tea, oolong" }, // two sources
      { ids: ["y1", "y2"], mergedText: "likes tea, green mostly" },
    ],
    drops: [],
  }, "run", "2026-09-01T00:00:00.000Z");
  expect(plan.groups).toEqual([{ ids: ["y1", "y2"], text: "likes tea, green mostly", category: "You" }]);
});

test("a dream merge keeps category/source, undo restores them, and a recategorize since survives undo", async () => {
  const src = { sourceId: "discord:42", sourceTitle: "#general" };
  await appendMemories(file, [
    { ...m("a", "Mia: fact a"), ...src, category: "Team" }, { ...m("b", "Mia: fact b"), ...src, category: "Team" },
    { ...m("c", "fact c"), category: "You" }, { ...m("d", "fact d"), category: "You" }, m("e", "fact e"),
  ]);
  const chat = chatCalling([
    { name: "merge_memories", args: { ids: ["a", "b"], mergedText: "Mia: facts a and b" } },
    { name: "merge_memories", args: { ids: ["c", "d"], mergedText: "facts c and d" } },
  ]);
  const digest = (await maybeDream(deps(chat)))!;
  const after = await loadMemories(file);
  expect(after.find((x) => x.text === "Mia: facts a and b")).toMatchObject({ category: "Team", ...src });
  const cd = after.find((x) => x.text === "facts c and d")!;
  expect(cd.category).toBe("You");

  await updateMemoryCategory(file, cd.id, "Hobbies"); // the user's newer decision
  expect(await restoreDreamRun(file, digest.runId)).toEqual({ restored: 1, skipped: 1 });
  const rows = new Map((await loadMemories(file)).map((x) => [x.id, x]));
  expect(rows.get("a")).toEqual({ ...m("a", "Mia: fact a"), ...src, category: "Team" });
  expect(rows.get("b")).toEqual({ ...m("b", "Mia: fact b"), ...src, category: "Team" });
  expect(rows.get(cd.id)?.category).toBe("Hobbies");
  expect(rows.has("c")).toBe(false);
});

test("a row recategorized mid-dream aborts the run", async () => {
  await appendMemories(file, five());
  const chat = chatCalling(
    [{ name: "merge_memories", args: { ids: ["a", "b"], mergedText: "facts a and b" } }],
    () => updateMemoryCategory(file, "a", "You"),
  );
  expect(await maybeDream(deps(chat))).toBeUndefined();
  expect(await texts()).toEqual(["fact a", "fact b", "fact c", "fact d", "fact e"]);
});

test("a dream reviews every shared row, 150 per model call, as one plan", async () => {
  await appendMemories(file, Array.from({ length: 320 }, (_, i) => m(`r${i}`, `fact ${i}`)));
  const seen: number[] = [];
  let clock = T0;
  const chat: ConverseDeps["chat"] = async ({ messages }) => {
    clock += 6 * 60_000; // three calls outlast one 10-min lease: each chunk must renew it
    const body = String(messages[1]!.content);
    expect(body.startsWith("Today is 2026-09-01.")).toBe(true);
    seen.push(body.split("\n").filter((l) => l.startsWith("- [")).length);
    return { content: "", toolCalls: body.includes("[r319]") ? [{ name: "drop_memory", args: { id: "r319" } }] : [] };
  };
  expect(await maybeDream({ ...deps(chat), now: () => new Date(clock) })).toMatchObject({ removed: 1 });
  expect(seen).toEqual([150, 150, 20]);
  expect(await loadMemories(file)).toHaveLength(319);
});

test("planDream merges only equal or empty contexts, keeps the label, and never folds it into the text", () => {
  const mems: Memory[] = [
    { ...m("a", "Only in staging"), context: "where the login bug shows up" },
    { ...m("b", "Happens after deploys"), context: "where the login bug shows up" },
    { ...m("c", "Kind of want it blue"), context: "the new logo color" },
    { ...m("d", "Only on Fridays"), context: "the backup schedule" },
    m("e", "Prefers dark mode"),
    { ...m("f", "Prefers dark themes"), context: "editor theme" },
    { ...m("g", "Only weekdays"), context: "the backup schedule" },
  ];
  const plan = planDream(mems, {
    merges: [
      { ids: ["c", "d"], mergedText: "Only blue, on Fridays" }, // two different labels
      { ids: ["a", "b"], mergedText: "Login bug only in staging, after deploys" }, // borrows "login"
      { ids: ["e", "f"], mergedText: "Prefers dark mode and dark themes" }, // label + unlabeled: ok
      { ids: ["g"], mergedText: "Backup only on weekdays" }, // rewrite that borrows "backup"
    ],
    drops: [],
  }, "run", "2026-09-01T00:00:00.000Z");
  expect(plan.groups).toEqual([{ ids: ["e", "f"], text: "Prefers dark mode and dark themes", context: "editor theme" }]);
});

test("planDream refuses merged text that borrows a short or framing label word", () => {
  const mems: Memory[] = [
    { ...m("a", "Only in staging"), context: "API" }, { ...m("b", "Happens after deploys"), context: "API" },
    { ...m("c", "Only on Fridays"), context: "user backups" }, { ...m("d", "Also on Mondays"), context: "user backups" },
    { ...m("e", "Only in staging"), context: "API" }, { ...m("f", "Only in staging cluster"), context: "API" },
  ];
  const plan = planDream(mems, {
    merges: [
      { ids: ["a", "b"], mergedText: "API only in staging after deploys" },
      { ids: ["c", "d"], mergedText: "User only on Fridays and Mondays" },
      { ids: ["e", "f"], mergedText: "Only in the staging cluster" },
    ],
    drops: [],
  }, "run", "2026-09-01T00:00:00.000Z");
  expect(plan.groups).toEqual([{ ids: ["e", "f"], text: "Only in the staging cluster", context: "API" }]);
});

test("a dream merge and its undo keep context", async () => {
  const ctx = "where the login bug shows up";
  await appendMemories(file, [
    { ...m("a", "Only in staging"), context: ctx }, { ...m("b", "Only in staging cluster"), context: ctx },
    m("c", "fact c"), m("d", "fact d"), m("e", "fact e"),
  ]);
  const digest = (await maybeDream(deps(chatCalling([
    { name: "merge_memories", args: { ids: ["a", "b"], mergedText: "Only in the staging cluster" } },
  ]))))!;
  expect((await loadMemories(file)).find((x) => x.text === "Only in the staging cluster")?.context).toBe(ctx);
  expect(await restoreDreamRun(file, digest.runId)).toEqual({ restored: 1, skipped: 0 });
  const rows = new Map((await loadMemories(file)).map((x) => [x.id, x]));
  expect(rows.get("a")).toEqual({ ...m("a", "Only in staging"), context: ctx });
  expect(rows.get("b")?.context).toBe(ctx);
});

test("planDream never merges across kinds, keeps the kind, and refuses a merge longer than one memory", () => {
  const rows: Memory[] = [
    { ...m("a", "Chose a 24-hour veto for triage"), kind: "decision" },
    { ...m("b", "Triage decisions are made in ticket comments"), kind: "decision" },
    { ...m("c", "Prefers triage reports in full"), kind: "preference" },
    m("d", "Triage runs every 30 minutes"),
  ];
  const plan = planDream(rows, {
    merges: [
      { ids: ["a", "c"], mergedText: "Chose a 24-hour veto and prefers full reports" }, // decision + preference
      { ids: ["b", "d"], mergedText: "Triage decisions happen in comments, every 30 minutes" }, // decision + plain fact
      { ids: ["a", "b"], mergedText: "Chose a 24-hour veto for triage, with decisions made in ticket comments" },
    ],
    drops: [],
  }, "run", "2026-09-01T00:00:00.000Z");
  expect(plan.groups).toEqual([expect.objectContaining({ ids: ["a", "b"], kind: "decision" })]);
  const long = planDream(rows, { merges: [{ ids: ["a", "b"], mergedText: "x".repeat(MEMORY_TEXT_MAX + 1) }], drops: [] }, "run", "2026-09-01T00:00:00.000Z");
  expect(long.groups).toEqual([]);
});

test("a dream merge and its undo keep kind", async () => {
  await appendMemories(file, [
    { ...m("a", "Chose a 24-hour veto"), kind: "decision" }, { ...m("b", "Chose a 24-hour veto for triage"), kind: "decision" },
    m("c", "fact c"), m("d", "fact d"), m("e", "fact e"),
  ]);
  const digest = (await maybeDream(deps(chatCalling([
    { name: "merge_memories", args: { ids: ["a", "b"], mergedText: "Chose a 24-hour veto for Bean triage" } },
  ]))))!;
  expect((await loadMemories(file)).find((x) => x.text === "Chose a 24-hour veto for Bean triage")?.kind).toBe("decision");
  expect(await restoreDreamRun(file, digest.runId)).toEqual({ restored: 1, skipped: 0 });
  expect((await loadMemories(file)).find((x) => x.id === "a")).toEqual({ ...m("a", "Chose a 24-hour veto"), kind: "decision" });
});

test("owner-private rows dream in their own pools, never a member's; a merge keeps its subject and undo restores it (#1215)", async () => {
  const own = (id: string, subjectId: string): Memory => ({ ...m(id, `fact ${id}`), subjectId });
  // Five new member rows alone never make a dream due.
  await appendMemories(file, ["m1", "m2", "m3", "m4", "m5"].map((id) => own(id, "member")));
  const bodies: string[] = [];
  const chat: ConverseDeps["chat"] = async ({ messages }) => {
    const body = String(messages[1]!.content);
    bodies.push(body);
    return { content: "", toolCalls: body.includes("[o1]") ? [{ name: "merge_memories", args: { ids: ["o1", "o2"], mergedText: "facts o1 and o2" } }] : [] };
  };
  // planDream itself never merges across subjects, whatever the proposal says.
  const cross = planDream([m("s1", "fact s1"), own("o1", "bean:owner"), own("l1", "disc-owner")],
    { merges: [{ ids: ["s1", "o1"], mergedText: "x" }, { ids: ["o1", "l1"], mergedText: "y" }], drops: [] }, "r", "2026-09-01T00:00:00.000Z");
  expect(cross.groups).toEqual([]);
  const ownerIds = async () => ["bean:owner", "disc-owner"];
  expect(await maybeDream({ ...deps(chat), ownerIds })).toBeUndefined();
  expect(bodies).toHaveLength(0);

  await appendMemories(file, [m("s1", "fact s1"), m("s2", "fact s2"), own("o1", "bean:owner"), own("o2", "bean:owner"), own("l1", "disc-owner")]);
  const digest = (await maybeDream({ ...deps(chat), ownerIds }))!;
  expect(digest.merged).toBe(1);
  // One call per pool: shared, the owner subject, the legacy owner id — no member row in any.
  expect(bodies).toHaveLength(3);
  expect(bodies.some((b) => b.includes("[m1]"))).toBe(false);
  expect(bodies.map((b) => ["[s1]", "[o1]", "[l1]"].filter((id) => b.includes(id)).length)).toEqual([1, 1, 1]);
  const after = await loadMemories(file);
  expect(after.find((x) => x.text === "facts o1 and o2")?.subjectId).toBe("bean:owner");
  expect(after.map((x) => x.id)).toEqual(expect.arrayContaining(["s1", "l1", "m1"]));

  expect(await restoreDreamRun(file, digest.runId)).toEqual({ restored: 1, skipped: 0 });
  const rows = new Map((await loadMemories(file)).map((x) => [x.id, x]));
  expect([rows.get("o1")?.subjectId, rows.get("o2")?.subjectId]).toEqual(["bean:owner", "bean:owner"]);
});

test("a row shared mid-dream aborts the run; a merged row shared since is kept by undo (#1215)", async () => {
  const own = (id: string): Memory => ({ ...m(id, `fact ${id}`), subjectId: "bean:owner" });
  await appendMemories(file, ["a", "b", "c", "d", "e"].map(own));
  const ownerIds = async () => ["bean:owner"];
  const merge = [{ name: "merge_memories", args: { ids: ["a", "b"], mergedText: "facts a and b" } }];
  expect(await maybeDream({ ...deps(chatCalling(merge, async () => { await shareMemory(file, "a", ["bean:owner"]); })), ownerIds })).toBeUndefined();
  expect(await texts()).toEqual(["fact a", "fact b", "fact c", "fact d", "fact e"]);

  const cdMerge = [{ name: "merge_memories", args: { ids: ["c", "d"], mergedText: "facts c and d" } }];
  const digest = (await maybeDream({ ...deps(chatCalling(cdMerge)), ownerIds }))!;
  const cd = (await loadMemories(file)).find((x) => x.text === "facts c and d")!;
  expect(await shareMemory(file, cd.id, ["bean:owner"])).toBe(1); // the user's newer decision
  expect(await restoreDreamRun(file, digest.runId)).toEqual({ restored: 0, skipped: 1 });
  expect((await loadMemories(file)).find((x) => x.id === cd.id)?.subjectId).toBeUndefined();
});

test("keepNewerThanMs leaves recent rows out of the run", async () => {
  await appendMemories(file, [...five(), m("fresh", "fact fresh", new Date(T0 - 60_000).toISOString())]);
  const bodies: string[] = [];
  const chat: ConverseDeps["chat"] = async ({ messages }) => { bodies.push(String(messages[1]!.content)); return { content: "", toolCalls: [] }; };
  await maybeDream({ ...deps(chat), keepNewerThanMs: 60 * 60_000 });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("[a]");
  expect(bodies[0]).not.toContain("[fresh]");
});

// #1230: quiet stores and rule changes have no "5 new saves" to trigger a review.
test("a quiet store dreams 7 days after the last dream, never when empty", async () => {
  let calls = 0;
  const chat = chatCalling([], async () => { calls++; });
  expect(await maybeDream(deps(chat))).toBeUndefined(); // empty store: nothing to review
  expect(calls).toBe(0);
  setMeta("dreamPolicyVersion", DREAM_POLICY_VERSION);
  setMeta("lastDreamAt", new Date(T0).toISOString());
  await appendMemories(file, [m("a", "fact a")]);
  await maybeDream(deps(chat, T0 + 7 * DAY - 1));
  expect(calls).toBe(0);
  await maybeDream(deps(chat, T0 + 7 * DAY));
  expect(calls).toBe(1);
  expect(await getMemoryMeta(file, "lastDreamAt")).toBe(new Date(T0 + 7 * DAY).toISOString());
});

test("an older policy version re-reviews at once, commits the version even with no change, and never downgrades", async () => {
  setMeta("lastDreamAt", new Date(T0 - 1000).toISOString()); // dreamed a second ago, under no stored version
  await appendMemories(file, [m("a", "fact a")]);
  let calls = 0;
  const chat = chatCalling([], async () => { calls++; });
  expect(await maybeDream(deps(chat))).toBeUndefined(); // ran, changed nothing
  expect(calls).toBe(1);
  expect(await getMemoryMeta(file, "dreamPolicyVersion")).toBe(DREAM_POLICY_VERSION);
  await maybeDream(deps(chat, T0 + 1000));
  expect(calls).toBe(1); // reviewed under these rules: not due again

  setMeta("dreamPolicyVersion", DREAM_POLICY_VERSION + 5); // a newer build reviewed this store
  await maybeDream(deps(chat, T0 + 8 * DAY)); // fallback run
  expect(calls).toBe(2);
  expect(await getMemoryMeta(file, "dreamPolicyVersion")).toBe(DREAM_POLICY_VERSION + 5);
});

test("a fallback-only run drops at most 3; a policy sweep keeps max(3, 20%)", async () => {
  const rows = Array.from({ length: 25 }, (_, i) => m(`r${i}`, `fact ${i}`));
  const dropAll = chatCalling(rows.map((r) => ({ name: "drop_memory", args: { id: r.id } })));
  await appendMemories(file, rows);
  setMeta("lastDreamAt", new Date(T0).toISOString());
  expect((await maybeDream(deps(dropAll, T0 + 1000)))?.removed).toBe(5); // policy sweep: 20% of 25
  expect((await maybeDream(deps(dropAll, T0 + 8 * DAY)))?.removed).toBe(3); // fallback only
});

test("the consolidation rules are pinned to DREAM_POLICY_VERSION", () => {
  // Edited CONSOLIDATE_INSTRUCTIONS? Bump DREAM_POLICY_VERSION, then update both values here.
  const hash = createHash("sha256").update(CONSOLIDATE_INSTRUCTIONS).digest("hex").slice(0, 12);
  expect({ version: DREAM_POLICY_VERSION, hash }).toEqual({ version: 1, hash: "234f2a7dde26" });
});

test("planDream strips echoed factsBlock framing from mergedText and rejects framing-only rewrites", () => {
  const rows: Memory[] = [
    { ...m("d1", "Chose lanes for triage", "2026-11-26T00:00:00.000Z", "/p/bean"), kind: "decision" },
    { ...m("d2", "Triage uses lanes", "2026-11-26T00:00:00.000Z", "/p/bean"), kind: "decision" },
    { ...m("r1", "Only in staging", "2026-11-26T00:00:00.000Z", "/p/bean"), kind: "preference", context: "deploy" },
    { ...m("n1", "Unchanged fact", "2026-11-26T00:00:00.000Z", "/p/bean"), kind: "decision" },
    { ...m("e1", "Fact with framing only", "2026-11-26T00:00:00.000Z", "/p/bean"), kind: "decision" },
    { ...m("p1", "Uses lanes", "2026-11-26T00:00:00.000Z", "/p/bean"), kind: "decision" },
    m("g1", "Keeps a running changelog for every quarterly milestone"),
  ];
  const plan = planDream(rows, {
    merges: [
      { ids: ["d1", "d2"], mergedText: "{decision} {decision} 2026-11-26, chose lanes for triage (project: /p/bean) (project: /p/bean)" },
      { ids: ["r1"], mergedText: "- [r1] (saved 2026-11-26) {preference} [re: deploy] Only in staging cluster (project: /p/bean)" },
      { ids: ["n1"], mergedText: "{decision} Unchanged fact (project: /p/bean)" }, // no-op once stripped
      { ids: ["e1"], mergedText: "- {decision} (project: /p/bean)." }, // empty once stripped
      { ids: ["p1"], mergedText: "- (saved 2026-11-26) {decision} Triage uses lanes (project: /p/bean)." }, // dash without id + trailing period
      { ids: ["g1"], mergedText: "Keeps a running changelog for every quarterly milestone (project: alpha)" }, // global row: literal text preserved
    ],
    drops: [],
  }, "run", "2026-12-01T00:00:00.000Z");
  expect(plan.groups).toEqual([
    { ids: ["d1", "d2"], text: "2026-11-26, chose lanes for triage", projectPath: "/p/bean", kind: "decision" },
    { ids: ["r1"], text: "Only in staging cluster", projectPath: "/p/bean", kind: "preference", context: "deploy" },
    { ids: ["p1"], text: "Triage uses lanes.", projectPath: "/p/bean", kind: "decision" },
    { ids: ["g1"], text: "Keeps a running changelog for every quarterly milestone (project: alpha)", projectPath: undefined },
  ]);
});
