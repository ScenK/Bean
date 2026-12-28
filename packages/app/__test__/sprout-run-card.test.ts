// @vitest-environment jsdom
import { expect, test } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { SproutRunPlan } from "@bean/core";
import type { CardRecordState } from "@bean/core/card-record";
import { sproutResultLine } from "../src/renderer/components/chat/chat-thread.js";
import { SproutRunCard } from "../src/renderer/components/chat/SproutRunCard.js";

const plan = { routine: "Bean Release", action: "run", actionLine: "Runs its steps once now", resultsTo: "this chat", paused: true, queuesNew: false } as SproutRunPlan;
const mount = (state: "pending" | "sending" | "scheduled" | "running" | "done" | "dismissed", result?: string, outcome?: CardRecordState, over: Partial<SproutRunPlan> = {}, canForce = true): HTMLElement => {
  const root = document.createElement("div");
  act(() => render(h(SproutRunCard, { plan: { ...plan, ...over }, state, result, outcome, canForce, onTrigger: () => {}, onDismiss: () => {} }), root));
  return root;
};
const status = (root: HTMLElement): string => {
  const el = root.querySelector("[role=status]");
  return el ? `${el.firstChild?.textContent} (${el.className.split("--")[1]})` : "";
};

test("a settled sprout card is one header line with its outcome — no disabled buttons", () => {
  const done = mount("done", "Finished", "finished");
  expect(status(done)).toBe("Finished (done)");
  expect(done.querySelectorAll("button")).toHaveLength(0);
  expect(done.textContent).not.toContain("Runs its steps once now");
  expect(done.textContent).not.toContain("FinishedFinished"); // the result isn't repeated under its own status
  expect(status(mount("done", "Needs attention", "needs attention"))).toBe("Needs attention (failed)");
  expect(status(mount("running"))).toBe("Running (running)");
  expect(status(mount("dismissed"))).toBe("Cancelled (idle)");
});

test("a refused, interrupted or unknown end never reads as done; its sentence stays below", () => {
  const refused = mount("done", "it's archived — restore it first", "didn't start");
  expect(status(refused)).toBe("Didn't start (idle)");
  expect(refused.textContent).toContain("restore it first");
  // The explanation rides the live region too, not only the visible line below.
  expect(refused.querySelector("[role=status]")?.textContent).toBe("Didn't start — it's archived — restore it first");
  expect(status(mount("done", "Interrupted — Bean restarted before it finished, nothing was re-run", "interrupted"))).toBe("Interrupted (idle)");
  const unknown = mount("done", "Started — see the Dashboard for how it went", "unknown");
  expect(status(unknown)).toBe("Outcome unknown (idle)");
  expect(unknown.textContent).toContain("see the Dashboard");
});

test("a finished card opens what the run did, and says when that waits on the owner (#1795)", () => {
  const root = document.createElement("div");
  const opened: unknown[] = [];
  (window as unknown as { bean: unknown }).bean = { openComponent: async (...args: unknown[]) => { opened.push(args); } };
  act(() => render(h(SproutRunCard, { plan, state: "done", result: sproutResultLine("ok", true), outcome: "finished", open: { work: "w1" }, canForce: true, onTrigger: () => {}, onDismiss: () => {} }), root));
  expect(status(root)).toBe("Finished, waiting on your Desk (done)");
  expect(root.textContent!.match(/Finished/g)).toHaveLength(1);
  root.querySelector("button")!.click();
  expect(opened).toEqual([["dashboard", { work: "w1" }]]);
});

test("a pending sprout card shows what a tap does and its two buttons", () => {
  const root = mount("pending");
  expect(status(root)).toBe("");
  expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Run", "Cancel"]);
  expect(root.textContent).toContain("Results go to this chat");
});

test("a held card says why; the run past it is offered only where the core takes one (#1673)", () => {
  const first = (root: HTMLElement): string | null | undefined => root.querySelector("button")?.textContent;
  const held = { text: "deploy = busy", on: "deploy", canForce: true };
  const root = mount("pending", undefined, undefined, { held, thenTargets: ["after"] });
  expect(root.querySelector("[role=note]")?.textContent).toBe("On hold: deploy = busy");
  expect(root.textContent).toContain("Then hands off to: after");
  expect(first(root)).toBe("Run anyway");
  expect(first(mount("pending", undefined, undefined, { held, todoDriven: true }))).toBe("Run 1 task anyway");
  expect(first(mount("pending", undefined, undefined, { held: { ...held, canForce: false } }))).toBe("Run");
  expect(first(mount("pending", undefined, undefined, { held }, false))).toBe("Run");
});

test("a set-time card spells out the time and offers Schedule, then says when (#1762)", () => {
  const when = "Fri, Dec 25, 10:00 PM (America/Toronto)";
  const over = { actionLine: `Runs once ${when}`, once: { at: "2026-12-26T03:00:00.000Z", when }, notes: ["Replaces the run set for Sat, Dec 26, 9:00 AM"] };
  const root = mount("pending", undefined, undefined, over);
  expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Schedule", "Cancel"]);
  expect(root.textContent).toContain(over.actionLine);
  expect(root.textContent).toContain(over.notes[0]);
  const done = mount("scheduled", `Scheduled for ${when}`, undefined, over);
  expect(status(done)).toBe("Scheduled (done)");
  expect(done.textContent).toContain(`Scheduled for ${when}`);
  expect(done.querySelectorAll("button")).toHaveLength(0);
  expect(status(mount("sending", undefined, undefined, over))).toBe("Scheduling (running)");
});
