import { expect, test } from "vitest";
import { noteLineDiff } from "../src/note-diff.js";

test("noteLineDiff: unchanged body has no changes", () => {
  expect(noteLineDiff("a\nb\nc", "a\nb\nc")).toEqual({ added: [], removed: [] });
});

test("noteLineDiff: added lines only (blank lines left out)", () => {
  expect(noteLineDiff("a\nc", "a\nb\n\nc\nd")).toEqual({ added: ["b", "d"], removed: [] });
});

test("noteLineDiff: removed lines only", () => {
  expect(noteLineDiff("- [ ] x\n- [ ] y\n- [ ] z", "- [ ] x\n- [ ] z")).toEqual({ added: [], removed: ["- [ ] y"] });
});

test("noteLineDiff: a moved line counts as removed and added", () => {
  expect(noteLineDiff("a\nb\nc", "b\nc\na")).toEqual({ added: ["a"], removed: ["a"] });
});

test("noteLineDiff: moving a blank line changes nothing", () => {
  expect(noteLineDiff("a\n\nb", "a\nb\n")).toEqual({ added: [], removed: [] });
});

test("noteLineDiff: a small edit in a long note diffs only the edit", () => {
  const lines = Array.from({ length: 30_000 }, (_, i) => `line ${i}`);
  const edited = [...lines];
  edited[15_000] = "changed";
  expect(noteLineDiff(lines.join("\n"), edited.join("\n"))).toEqual({ added: ["changed"], removed: ["line 15000"] });
});

test("noteLineDiff: a rewrite over the cell cap falls back to counting lines", () => {
  const before = Array.from({ length: 3_000 }, (_, i) => `old ${i}`);
  const after = Array.from({ length: 3_000 }, (_, i) => `new ${i}`);
  after[0] = "old 5"; // kept line, moved: counted as unchanged in the fallback
  const res = noteLineDiff(before.join("\n"), after.join("\n"));
  expect(res.added).toHaveLength(2_999);
  expect(res.removed).toHaveLength(2_999);
  expect(res.removed).not.toContain("old 5");
});
