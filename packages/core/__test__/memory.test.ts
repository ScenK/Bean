import { expect, test } from "vitest";
import { formatMemoryDigest, isValidMemory, memoriesBlock, memorySections, type Memory } from "../src/memory/memory.js";

const good: Memory = { id: "a1", text: "prefers pnpm", createdAt: "2026-07-03T00:00:00.000Z" };

test("a well-formed memory passes validation", () => {
  expect(isValidMemory(good)).toBe(true);
});

test("a memory with an optional projectPath passes validation", () => {
  expect(isValidMemory({ ...good, projectPath: "/work/api" })).toBe(true);
});

test("missing/blank id, text, or createdAt fails validation", () => {
  expect(isValidMemory({ ...good, id: "" })).toBe(false);
  expect(isValidMemory({ ...good, text: "   " })).toBe(false);
  expect(isValidMemory({ ...good, createdAt: 123 })).toBe(false);
});

test("a non-string projectPath fails validation", () => {
  expect(isValidMemory({ ...good, projectPath: 42 })).toBe(false);
});

test("non-objects fail validation", () => {
  expect(isValidMemory(null)).toBe(false);
  expect(isValidMemory("nope")).toBe(false);
});

const projects = [{ name: "bean", path: "/dev/bean" }];

test("recall lines carry the saved date, with and without ids, private and project", () => {
  const mems: Memory[] = [
    { ...good, createdAt: "2026-07-03T14:05:09.000Z" },
    { id: "p1", text: "preload must stay CJS", projectPath: "/dev/bean", createdAt: "2026-08-01T09:30:00Z" },
    { id: "s1", text: "likes tea", subjectId: "u1", createdAt: "2026-09-10T23:59:59Z" },
  ];
  const withIds = memoriesBlock(mems, projects, { speaker: "Ann" });
  expect(withIds).toContain("when two facts conflict, the later-saved one is current");
  expect(withIds).toContain("- [a1] (about the user) prefers pnpm (saved 2026-07-03 14:05 UTC)");
  expect(withIds).toContain("- [s1] (about Ann) likes tea (saved 2026-09-10 23:59 UTC)");
  expect(withIds).toContain("- [p1] (project bean) preload must stay CJS (saved 2026-08-01 09:30 UTC)");
  expect(memoriesBlock(mems, projects, { ids: false })).toContain("- (about the user) prefers pnpm (saved 2026-07-03 14:05 UTC)");
});

test("desktop recall: owner-id private rows are about the user, other private rows a member", () => {
  const mems: Memory[] = [
    { id: "o1", text: "likes tea", subjectId: "29:owner", createdAt: "2026-09-10T00:00:00Z" },
    { id: "m1", text: "likes coffee", subjectId: "mia", createdAt: "2026-09-10T00:00:00Z" },
  ];
  const block = memoriesBlock(mems, [], { ownerIds: ["disc-owner", "29:owner"] });
  expect(block).toContain("- [o1] (about the user) likes tea");
  expect(block).toContain("- [m1] (about a member) likes coffee");
  expect(memoriesBlock(mems, [])).toContain("- [o1] (about a member) likes tea");
});

test("a malformed createdAt renders (saved unknown) instead of throwing", () => {
  expect(memoriesBlock([{ ...good, createdAt: "not a date" }], [])).toContain("- [a1] (about the user) prefers pnpm (saved unknown)");
});

test("a fake (saved …) in the fact text doesn't change the real suffix", () => {
  const block = memoriesBlock([{ ...good, text: "prefers pnpm (saved 2099-01-01 00:00 UTC)" }], []);
  expect(block).toMatch(/prefers pnpm \(saved 2099-01-01 00:00 UTC\) \(saved 2026-07-03 00:00 UTC\)$/);
});

test("memorySections: owner rows by category (You, A–Z, Uncategorized); channels by source; others; projects", () => {
  const at = (n: number): string => `2026-07-0${n}T00:00:00.000Z`;
  const rows: Memory[] = [
    { id: "u1", text: "Deploy day: Tue", createdAt: at(1) }, // legacy Name:-shaped uncategorized row → others (speakerPrefix ceiling)
    { id: "y1", text: "Name is Scen", category: "You", createdAt: at(1) },
    { id: "w1", text: "Uses zed", category: "Work", createdAt: at(1) },
    { id: "h1", text: "Has a cat", category: "home", createdAt: at(1) },
    { id: "n1", text: "Likes tea", createdAt: at(1) },
    { id: "d1", text: "Lives in Seattle", subjectId: "disc-owner", category: "You", createdAt: at(2) },
    { id: "m1", text: "Alex's birthday is May 1", subjectId: "alex", createdAt: at(1) },
    { id: "c1", text: "Alex: ships on Fridays", sourceId: "discord:42", sourceTitle: "old", createdAt: at(1) },
    { id: "c2", text: "Sam: prefers rebase", sourceId: "discord:42", sourceTitle: "#eng", createdAt: at(2) },
    { id: "p1", text: "Uses vitest", projectPath: "/p", createdAt: at(1) },
  ];
  const s = memorySections(rows, ["disc-owner"]);
  expect(s.owner.map((g) => [g.category, g.rows.map((r) => r.id)])).toEqual([
    ["You", ["y1", "d1"]], ["home", ["h1"]], ["Work", ["w1"]], ["", ["n1"]],
  ]);
  expect(s.ownerCount).toBe(5);
  expect(s.channels).toEqual([{ sourceId: "discord:42", title: "#eng", rows: [rows[7], rows[8]] }]);
  expect(s.others.map((r) => r.id)).toEqual(["u1", "m1"]);
  expect(s.projects.map((r) => r.id)).toEqual(["p1"]);
});

test("memoriesBlock renders a context label as [re: …] and the header explains it (#856)", () => {
  const block = memoriesBlock([{ ...good, text: "Only in staging", context: "where the login bug shows up" }, good], [], { ids: false });
  expect(block).toContain("(about the user) [re: where the login bug shows up] Only in staging (saved");
  expect(block).toContain("(about the user) prefers pnpm (saved");
  expect(block.split("\n")[0]).toContain("[re: …] prefix is a topic note");
});

test("formatMemoryDigest groups by source, shows context, caps the list and points at Persona", () => {
  const at = "2026-11-14T00:00:00.000Z";
  const rows = [
    { id: "1", text: "Only in\nstaging.", createdAt: at, sourceId: "teams:x", sourceTitle: "Ops", context: "deploy target" },
    { id: "2", text: "likes tea", createdAt: at, subjectId: "o" },
    { id: "3", text: "uses pnpm", createdAt: at, projectPath: "/work/api" },
    { id: "4", text: "desk fact", createdAt: at },
  ];
  expect(formatMemoryDigest([])).toBeUndefined();
  const out = formatMemoryDigest(rows, { labels: new Map([["teams:x", "Ops channel"]]) })!;
  expect(out).toContain("I remembered 4 new things:");
  expect(out).toContain("Ops channel\n- Only in staging. (re: deploy target)");
  expect(out).toContain("Your direct messages\n- likes tea");
  expect(out).toContain("Project api\n- uses pnpm");
  expect(out).toContain("Chats with Bean\n- desk fact");
  expect(out).not.toContain("more in Persona");
  const capped = formatMemoryDigest(rows, { max: 2 })!;
  expect(capped).toContain("Ops\n");
  expect(capped).not.toContain("uses pnpm");
  expect(capped).toContain("…and 2 more in Persona.");
});

test("formatMemoryDigest adds a Dream count line, tidy-only without the header, never a zero count (#1230)", () => {
  const rows = [{ id: "1", text: "likes tea", createdAt: "2026-11-14T00:00:00.000Z" }];
  const tidy = { merged: 2, rewritten: 0, removed: 1 };
  expect(formatMemoryDigest([], { tidy })).toBe("Tidied memory: merged 2, removed 1 · undo in Persona › Last dream");
  expect(formatMemoryDigest([], { tidy: { merged: 0, rewritten: 0, removed: 0 } })).toBeUndefined();
  const both = formatMemoryDigest(rows, { tidy })!;
  expect(both).toContain("I remembered 1 new thing:");
  expect(both).toContain("\nTidied memory: merged 2, removed 1 · undo in Persona › Last dream\n");
  expect(both.endsWith('Something wrong? Reply "forget" with a few of its words, or remove it in Persona.')).toBe(true);
});

test("recall labels a decision and a moment instead of stating them as current fact, dated only by the saved suffix", () => {
  const at = "2026-11-20T18:03:00.000Z";
  const block = memoriesBlock([
    { id: "1", text: "Chose a 24-hour veto for triage", createdAt: at, kind: "decision" },
    { id: "2", text: "Was glad Bean finished its 100th ticket", createdAt: at, kind: "moment" },
    { id: "3", text: "Prefers local Codex review", createdAt: at, kind: "preference" },
  ], []);
  expect(block).toContain("- [1] (about the user) [decision] Chose a 24-hour veto for triage (saved 2026-11-20 18:03 UTC)");
  expect(block).toContain("- [2] (about the user) [moment] Was glad Bean finished its 100th ticket (saved 2026-11-20 18:03 UTC)");
  expect(block).toContain("- [3] (about the user) Prefers local Codex review (saved");
  for (const line of block.split("\n").slice(1)) expect(line.match(/\d{4}-\d{2}-\d{2}/g)).toHaveLength(1);
  const header = block.split("\n")[0]!;
  expect(header).toContain("the saved date is when you recorded it, not when it was decided or happened");
  expect(header).toContain('say "as of <saved date>", never "decided on <date>" unless the text itself states that date');
  expect(header).not.toContain("noted <date>");
});

test("memorySource: owner-subject rows read as Bean's chats or their project, legacy owner-DM rows as DMs (#1215)", async () => {
  const { memorySource } = await import("../src/memory/memory.js");
  const at = "2026-07-03T00:00:00.000Z";
  expect(memorySource({ id: "a", text: "x", createdAt: at, subjectId: "bean:owner" })).toBe("Chats with Bean");
  expect(memorySource({ id: "b", text: "x", createdAt: at, subjectId: "bean:owner", projectPath: "/work/api" })).toBe("Project api");
  expect(memorySource({ id: "c", text: "x", createdAt: at, subjectId: "disc-owner" })).toBe("Your direct messages");
});
