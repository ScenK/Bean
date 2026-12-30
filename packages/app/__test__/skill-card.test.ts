// @vitest-environment jsdom
import { expect, test } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Skill } from "@bean/core";
import { SkillCard } from "../src/renderer/components/chat/SkillCard.js";

const skills: Skill[] = [{ name: "web", description: "d", body: "b", enabled: true, browser: true }];

function chips(name: string, body: string, edit: { name?: string; body?: string } = {}): string {
  const root = document.createElement("div");
  act(() => render(h(SkillCard, { skill: { name, body, updating: false }, skills, state: "pending", onSave: () => {}, onDismiss: () => {} }), root));
  for (const [el, value] of [[root.querySelector("input")!, edit.name], [root.querySelector("textarea")!, edit.body]] as const) {
    if (value === undefined) continue;
    act(() => { el.value = value; el.dispatchEvent(new Event("input", { bubbles: true })); });
  }
  const text = root.textContent!;
  render(null, root);
  return text;
}

test("the browser chip follows the edited body's frontmatter against the existing skill", () => {
  expect(chips("new", "---\nbrowser: true\n---\n# N")).toContain("🌐 uses your browser");
  expect(chips("new", "# N\n\nbrowser: true")).not.toContain("🌐");
  expect(chips("web", "---\ntarget: terminal\n---\n# W")).toContain("🌐 no longer uses your browser");
  // Live: editing the body or renaming onto the browser skill recomputes it.
  expect(chips("new", "# N", { body: "---\nbrowser: true\n---\n# N" })).toContain("🌐 uses your browser");
  expect(chips("new", "# N", { name: "web" })).toContain("🌐 no longer uses your browser");
});
