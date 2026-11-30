// @vitest-environment jsdom
import { expect, test, vi } from "vitest";
import type { Skill } from "@bean/core";
import { openSkillInChat } from "../src/renderer/components/skills/SkillsPanel.js";

test("Open in new chat hands the chat the skill by name, whatever its target", async () => {
  const openComponent = vi.fn(async () => {});
  (window as unknown as { bean: unknown }).bean = { openComponent };
  for (const target of ["terminal", "chat"] as const) {
    const skill: Skill = { name: "Review Code", description: "d", body: "BODY", target };
    await openSkillInChat(skill);
  }
  expect(openComponent.mock.calls).toEqual([
    ["chat", { kind: "skill", skill: "Review Code" }],
    ["chat", { kind: "skill", skill: "Review Code" }],
  ]);
});
