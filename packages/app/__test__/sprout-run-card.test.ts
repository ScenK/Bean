// @vitest-environment jsdom
import { expect, test } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { SproutRunPlan } from "@bean/core";
import { SproutRunCard } from "../src/renderer/components/chat/SproutRunCard.js";

const plan = { routine: "Bean Release", action: "run", actionLine: "Runs its steps once now", resultsTo: "this chat", paused: true, queuesNew: false } as SproutRunPlan;
const mount = (state: "pending" | "running" | "done" | "dismissed", result?: string, failed?: boolean): HTMLElement => {
  const root = document.createElement("div");
  act(() => render(h(SproutRunCard, { plan, state, result, failed, onTrigger: () => {}, onDismiss: () => {} }), root));
  return root;
};
const status = (root: HTMLElement): string => {
  const el = root.querySelector("[role=status]");
  return el ? `${el.textContent} (${el.className.split("--")[1]})` : "";
};

test("a settled sprout card is one header line with its outcome — no disabled buttons", () => {
  const done = mount("done", "Finished");
  expect(status(done)).toBe("Finished (done)");
  expect(done.querySelectorAll("button")).toHaveLength(0);
  expect(done.textContent).not.toContain("Runs its steps once now");
  expect(status(mount("done", "Needs attention"))).toBe("Needs attention (failed)");
  expect(status(mount("running"))).toBe("Running (running)");
  expect(status(mount("dismissed"))).toBe("Cancelled (idle)");
  // A sentence stays below a short status.
  const long = mount("done", "Started — see the Dashboard for how it went", true);
  expect(status(long)).toBe("Failed (failed)");
  expect(long.textContent).toContain("see the Dashboard");
});

test("a pending sprout card shows what a tap does and its two buttons", () => {
  const root = mount("pending");
  expect(status(root)).toBe("");
  expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Run", "Cancel"]);
  expect(root.textContent).toContain("Results go to this chat");
});
