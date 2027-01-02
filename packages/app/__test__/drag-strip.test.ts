import { expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const css = readFileSync(fileURLToPath(new URL("../src/renderer/shared.css", import.meta.url)), "utf8");

// Chromium counts a no-drag box even when it is scrolled out of sight behind the window's drag strip,
// so a no-drag rule that reaches scrolled content makes a long chat's window impossible to drag.
test("no-drag stays on the controls that can sit over the drag strip", () => {
  const selectors = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{[^{}]*app-region:\s*no-drag/g)]
    .map((m) => m[1]!.trim().replace(/\s+/g, " "));
  expect(selectors).toEqual([
    ".bean-list-fold-toggle, :is(dialog, .bean-memory-review, .bean-chip-menu-panel, .bean-slash-menu) :is(button, input, textarea, select, a)",
  ]);
});
