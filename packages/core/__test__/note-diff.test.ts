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
