// @vitest-environment jsdom
import { expect, test, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { ProposedRun } from "@bean/core";
import { ProposalCard } from "../src/renderer/shared/ProposalCard.js";

const mount = (run: ProposedRun, onConfirm = vi.fn()): HTMLElement => {
  const root = document.createElement("div");
  act(() => render(h(ProposalCard, { run, state: "pending", onConfirm, onCancel: () => {} }), root));
  return root;
};
const buttons = (root: HTMLElement): HTMLButtonElement[] => [...root.querySelectorAll("button")];

test("a chat-target card confirms with the edited prompt plus the extra task", () => {
  const onConfirm = vi.fn();
  const root = mount({ skillName: "s", composedPrompt: "go", confidence: 0, target: "chat" }, onConfirm);
  const extra = root.querySelector("input")!;
  act(() => { extra.value = "also this"; extra.dispatchEvent(new Event("input")); });
  act(() => buttons(root)[0]!.click());
  expect(onConfirm).toHaveBeenCalledWith("go\n\n## Task\nalso this");
});

test("a restored pending card that isn't target: chat stays inert (never run as a chat skill)", () => {
  for (const target of ["terminal", undefined] as const) {
    const onConfirm = vi.fn();
    const root = mount({ skillName: "s", projectPath: "/p", composedPrompt: "go", confidence: 0, target }, onConfirm);
    const [confirm, cancel] = buttons(root);
    expect(confirm!.disabled).toBe(true);
    expect(cancel!.textContent).toBe("Expired");
    act(() => confirm!.click());
    expect(onConfirm).not.toHaveBeenCalled();
  }
});
